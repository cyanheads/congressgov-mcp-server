/**
 * @fileoverview Unit tests for `GovInfoService` (`CHRG` collection cursoring,
 * `packageId` parsing, security guards, retry/error classification, LRU cache
 * with mutation isolation, single-flight waiter-only abort, and linear-time
 * regex scaling).
 * @module tests/services/govinfo/govinfo-service.test
 */

import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetServerConfig } from '@/config/server-config.js';
import {
  GovInfoService,
  getGovInfo,
  initGovInfo,
  parseHearingPackageId,
} from '@/services/govinfo/govinfo-service.js';
import {
  ABORT_REASONS,
  abortedWith,
  LIVE_SIGNALS,
  signalAwareFetch,
} from '../../helpers/abort-reasons.js';
import {
  CALL_BUDGET_MS,
  jsonResponse,
  retryAfterResponse,
  stalledHeadersFetch,
  track,
  useFakeClock,
} from '../../helpers/budget-fixtures.js';

const BASE = 'https://govinfo.test';
const COLLECTION_PATH = '/collections/CHRG/1970-01-01T00:00:00Z';

function headerOf(init: RequestInit | undefined, name: string): string | null {
  return new Headers(init?.headers).get(name);
}

describe('parseHearingPackageId', () => {
  it.each([
    ['CHRG-118shrg59593', 118, 59593],
    ['CHRG-118hhrg54226', 118, 54226],
    ['CHRG-118jhrg40895', 118, 40895],
    ['CHRG-118SHRG49104042', 118, 49104042],
    ['CHRG-118shrg049104057', 118, 49104057],
    ['GPO-CHRG-105jhrg41800', 105, 41800],
    ['gpo-chrg-0105JHRG00042', 105, 42],
    ['CHRG-118shrg59593', 117, undefined],
    ['GOVPUB-Y1_2-b393b36e6ae38f2f0f0434b83bbf1e49', 105, undefined],
    ['GOVPUB-Y1_3-918b35593bff13e5c76336af9d4c4185', 100, undefined],
    ['CHRG-118shrg00000', 118, undefined],
    ['CHRG-118shrg59593-pt2', 118, undefined],
    ['CHRG-118shrg9007199254740992', 118, undefined],
    ['CHRG-118shrg9007199254740993', 118, undefined],
    ['', 118, undefined],
  ] as const)('parses %s for congress %d -> %s', (id, congress, expected) => {
    expect(parseHearingPackageId(id, congress)).toBe(expected);
  });

  it('scales linearly across long inputs', { timeout: 0 }, () => {
    const minCpuUs = (input: string, runs = 5): number => {
      let best = Number.POSITIVE_INFINITY;
      for (let r = 0; r < runs; r++) {
        const start = process.threadCpuUsage();
        parseHearingPackageId(input, 118);
        const delta = process.threadCpuUsage(start);
        const total = delta.user + delta.system;
        if (total < best) best = total;
      }
      return best;
    };

    const shapes: Array<{ name: string; build: (n: number) => string }> = [
      {
        name: 'repeated prefix without suffix',
        build: (n) => 'GPO-CHRG-'.repeat(Math.ceil(n / 9)),
      },
      { name: 'long congress digit run', build: (n) => `CHRG-${'1'.repeat(n)}shrg1` },
      { name: 'long leading zero run', build: (n) => `CHRG-118shrg${'0'.repeat(n)}x` },
      { name: 'long jacket digit run', build: (n) => `CHRG-118shrg${'9'.repeat(n)}!` },
      { name: 'single long line ending in break', build: (n) => `CHRG-118shrg${'5'.repeat(n)}\n` },
      { name: 'repeated line breaks', build: (n) => '  \r\n'.repeat(Math.floor(n / 4)) },
    ];

    for (const shape of shapes) {
      for (let size = 10_000; size <= 320_000; size *= 2) {
        const base = Math.max(minCpuUs(shape.build(5_000)), 500);
        const cur = minCpuUs(shape.build(size));
        expect(cur, `${shape.name} at ${size}`).toBeLessThan(2_000_000);
        expect(cur / base, `${shape.name} ratio at ${size}`).toBeLessThan(256);
      }
    }
  });
});

describe('GovInfoService', () => {
  const fetchMock = vi.fn<typeof fetch>();

  beforeEach(() => {
    vi.useRealTimers();
    resetServerConfig();
    vi.stubEnv('CONGRESS_API_KEY', 'secret-govinfo-key');
    fetchMock.mockReset();
    fetchMock.mockImplementation((url) =>
      Promise.reject(new Error(`unmocked fetch: ${String(url)}`)),
    );
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    resetServerConfig();
  });

  it('walks nextPage cursors, sends X-Api-Key only as a header, rebuilds URLs, and attaches fields independently', async () => {
    const cursor = 'AoJ499OBmqIDPwRDSFJHLTExOHNocmc1NTgxNQ==';
    const seenUrls: URL[] = [];
    fetchMock.mockImplementation(async (url, init) => {
      const parsed = new URL(String(url));
      seenUrls.push(parsed);
      expect(headerOf(init, 'x-api-key')).toBe('secret-govinfo-key');
      expect(parsed.searchParams.has('api_key')).toBe(false);
      expect(parsed.searchParams.has('apiKey')).toBe(false);
      expect(parsed.searchParams.has('injected')).toBe(false);
      expect(parsed.pathname).toBe(COLLECTION_PATH);
      expect(parsed.searchParams.get('congress')).toBe('118');
      expect(parsed.searchParams.get('pageSize')).toBe('1000');
      const mark = parsed.searchParams.get('offsetMark');
      if (mark === '*') {
        return jsonResponse({
          count: 4,
          nextPage: `${BASE}/collections/CHRG/1990-01-01T00:00:00Z?offsetMark=${encodeURIComponent(cursor)}&pageSize=1&injected=1&api_key=leak`,
          packages: [
            {
              packageId: 'CHRG-118shrg59593',
              title: 'The Financial Stability Oversight Council Annual Report to Congress',
              dateIssued: '2024-02-08',
              docClass: 'SHRG',
            },
            {
              packageId: 'CHRG-118hhrg54226',
              title: null,
              dateIssued: '2023-11-30',
            },
            {
              packageId: 'CHRG-118hhrg52186',
              title: 'LINE ONE\n LINE TWO',
              dateIssued: '   ',
            },
          ],
        });
      }
      if (mark === cursor) {
        return jsonResponse({
          count: 4,
          nextPage: null,
          packages: [
            {
              packageId: 'CHRG-118shrg049104057',
              title: 'Department of Homeland Security Appropriations for Fiscal Year 2024',
              dateIssued: '2023-03-29',
            },
            {
              packageId: 'CHRG-118shrg59593',
              title: 'The Financial Stability Oversight Council Annual Report to Congress',
              dateIssued: '2024-02-08',
            },
            {
              packageId: 'GOVPUB-Y1_2-b393b36e6ae38f2f0f0434b83bbf1e49',
              title: 'Ignored hex package',
              dateIssued: '1997-01-01',
            },
            {
              packageId: 'CHRG-117shrg99999',
              title: 'Wrong congress',
              dateIssued: '2022-01-01',
            },
          ],
        });
      }
      throw new Error(`unexpected offsetMark: ${mark}`);
    });

    const service = new GovInfoService(`${BASE}/`);
    const map = await service.getHearingTitles(118, createMockContext());
    expect(seenUrls).toHaveLength(2);
    expect(seenUrls[0]?.searchParams.get('offsetMark')).toBe('*');
    expect(seenUrls[1]?.searchParams.get('offsetMark')).toBe(cursor);
    expect(map.get(59593)).toEqual({
      title: 'The Financial Stability Oversight Council Annual Report to Congress',
      dateIssued: '2024-02-08',
    });
    expect(map.get(54226)).toEqual({ dateIssued: '2023-11-30' });
    expect('title' in (map.get(54226) ?? {})).toBe(false);
    expect(map.get(52186)).toEqual({ title: 'LINE ONE\n LINE TWO' });
    expect('dateIssued' in (map.get(52186) ?? {})).toBe(false);
    expect(map.get(49104057)?.title).toBe(
      'Department of Homeland Security Appropriations for Fiscal Year 2024',
    );
    expect(map.size).toBe(4);
  });

  it('drops colliding distinct packageIds with different titles and handles empty collections', async () => {
    fetchMock.mockImplementation(async (url) => {
      const congress = new URL(String(url)).searchParams.get('congress');
      if (congress === '120') {
        return jsonResponse({
          count: 0,
          message: 'No results found',
          nextPage: null,
          previousPage: null,
          packages: [],
        });
      }
      if (congress === '118') {
        return jsonResponse({
          count: 9,
          nextPage: null,
          packages: [
            { packageId: 'CHRG-118shrg10001', title: 'First Title', dateIssued: '2024-01-01' },
            { packageId: 'CHRG-118hhrg10001', title: 'Second Title', dateIssued: '2024-01-02' },
            { packageId: 'CHRG-118jhrg10001', title: 'First Title', dateIssued: '2024-01-03' },
            { packageId: 'CHRG-118shrg10002', title: 'Same Title', dateIssued: '2024-01-01' },
            { packageId: 'CHRG-118hhrg10002', title: 'Same Title', dateIssued: '2024-02-02' },
            { packageId: 'CHRG-118jhrg10002', title: 'Same Title', dateIssued: '2024-03-03' },
            { packageId: 'CHRG-118shrg10003', title: null, dateIssued: '2024-01-01' },
            { packageId: 'CHRG-118hhrg10003', title: null, dateIssued: '2024-02-02' },
            { packageId: 'CHRG-118jhrg10003', title: null, dateIssued: '2024-03-03' },
          ],
        });
      }
      throw new Error(`unmocked ${congress}`);
    });

    const service = new GovInfoService(BASE);
    const empty = await service.getHearingTitles(120);
    expect(empty.size).toBe(0);
    const collided = await service.getHearingTitles(118);
    expect(collided.has(10001)).toBe(false);
    expect(collided.get(10002)).toEqual({ title: 'Same Title' });
    expect(collided.has(10003)).toBe(false);

    /** Warm cache still respects an already-aborted caller or option signal. */
    const aborted = new AbortController();
    aborted.abort();
    await expect(
      service.getHearingTitles(118, createMockContext({ signal: aborted.signal })),
    ).rejects.toMatchObject({ code: JsonRpcErrorCode.RequestCancelled });
    await expect(
      service.getHearingTitles(118, createMockContext(), { signal: aborted.signal }),
    ).rejects.toMatchObject({ code: JsonRpcErrorCode.RequestCancelled });
  });

  it.each([
    [
      'cross-origin host',
      'https://evil.example/collections/CHRG/1970-01-01T00:00:00Z?offsetMark=b',
    ],
    ['scheme downgrade', 'http://govinfo.test/collections/CHRG/1970-01-01T00:00:00Z?offsetMark=b'],
    ['missing offsetMark', `${BASE}${COLLECTION_PATH}?congress=118&pageSize=1000`],
    ['malformed URL', 'not a url'],
    ['repeating start cursor', `${BASE}${COLLECTION_PATH}?offsetMark=*`],
  ])(
    'rejects unsafe or invalid nextPage (%s) without a second fetch or caching',
    async (_label, nextPage) => {
      fetchMock.mockImplementation(async () =>
        jsonResponse({
          count: 2,
          nextPage,
          packages: [{ packageId: 'CHRG-118shrg59593', title: 'FSOC' }],
        }),
      );
      const service = new GovInfoService(BASE);
      await expect(service.getHearingTitles(118)).rejects.toMatchObject({
        code: JsonRpcErrorCode.ServiceUnavailable,
        data: { reason: 'upstream_error', retryable: false },
      });
      expect(fetchMock).toHaveBeenCalledTimes(1);
      await expect(service.getHearingTitles(118)).rejects.toBeInstanceOf(McpError);
      expect(fetchMock).toHaveBeenCalledTimes(2);
    },
  );

  it('rejects a repeating non-initial offsetMark cycle', async () => {
    fetchMock.mockImplementation(async (url) => {
      const mark = new URL(String(url)).searchParams.get('offsetMark');
      const next = mark === '*' ? 'm2' : 'm2';
      return jsonResponse({
        count: 2,
        nextPage: `${BASE}${COLLECTION_PATH}?offsetMark=${next}`,
        packages: [{ packageId: `CHRG-118shrg${mark === '*' ? 1 : 2}`, title: 'Row' }],
      });
    });
    const service = new GovInfoService(BASE);
    await expect(service.getHearingTitles(118)).rejects.toMatchObject({
      data: { reason: 'upstream_error', retryable: false },
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('does not follow HTTP 302 redirects and never leaks X-Api-Key', async () => {
    fetchMock.mockImplementation(async (url) => {
      const parsed = new URL(String(url));
      if (parsed.origin !== BASE) throw new Error(`leaked request to ${parsed.origin}`);
      return new Response(null, {
        status: 302,
        headers: { location: 'https://evil.example/steal' },
      });
    });
    const service = new GovInfoService(BASE);
    await expect(service.getHearingTitles(118)).rejects.toMatchObject({
      code: JsonRpcErrorCode.ServiceUnavailable,
      data: { reason: 'upstream_error', retryable: false },
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('retries transient 5xx and network failures once (2 attempts) and succeeds on recovery', async () => {
    useFakeClock();
    let calls = 0;
    fetchMock.mockImplementation(async () => {
      calls++;
      if (calls === 1) return new Response('unavailable', { status: 503 });
      return jsonResponse({
        count: 1,
        nextPage: null,
        packages: [{ packageId: 'CHRG-118shrg59593', title: 'Recovered' }],
      });
    });
    const service = new GovInfoService(BASE);
    const pending = service.getHearingTitles(118);
    await vi.runAllTimersAsync();
    const map = await pending;
    expect(calls).toBe(2);
    expect(map.get(59593)).toEqual({ title: 'Recovered' });
  });

  it('honors Retry-After on a transient 503, fails fast past maxDelayMs with retryAfter intact, and ignores invalid values', async () => {
    useFakeClock();
    const start = Date.now();
    let calls = 0;
    fetchMock.mockImplementation(async () => {
      calls++;
      if (calls === 1) return retryAfterResponse(503, 10);
      return jsonResponse({
        count: 1,
        nextPage: null,
        packages: [{ packageId: 'CHRG-118shrg59593', title: 'After Wait' }],
      });
    });
    const recovered = track(new GovInfoService(BASE).getHearingTitles(118));
    await vi.runAllTimersAsync();
    expect(recovered.state.error).toBeUndefined();
    expect(recovered.state.value?.get(59593)).toEqual({ title: 'After Wait' });
    expect(calls).toBe(2);
    expect((recovered.state.settledAt as number) - start).toBe(10_000);

    // Retry-After exceeding withRetry's 30 s maxDelayMs fails fast without retrying and keeps data.retryAfter.
    fetchMock.mockReset();
    fetchMock.mockResolvedValueOnce(retryAfterResponse(503, 45));
    const failFastStart = Date.now();
    const fastFail = track(new GovInfoService(BASE).getHearingTitles(119));
    await vi.runAllTimersAsync();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fastFail.state.settledAt).toBe(failFastStart);
    expect(fastFail.state.error).toMatchObject({
      code: JsonRpcErrorCode.ServiceUnavailable,
      data: { status: 503, reason: 'upstream_error', retryAfter: 45 },
    });

    // Invalid/negative Retry-After headers are dropped on 429 and fall back to normal ~1 s backoff on 503.
    for (const bad of ['-5', 'NaN', 'Infinity', '1.5']) {
      fetchMock.mockReset();
      fetchMock.mockResolvedValueOnce(
        new Response('too many', { status: 429, headers: { 'retry-after': bad } }),
      );
      const err = (await new GovInfoService(BASE)
        .getHearingTitles(117)
        .catch((e: unknown) => e)) as McpError;
      expect(err.code, bad).toBe(JsonRpcErrorCode.RateLimited);
      expect(err.message, bad).not.toContain('Retry-After');
      expect(err.data, bad).not.toHaveProperty('retryAfter');
    }

    fetchMock.mockReset();
    let bad503Calls = 0;
    fetchMock.mockImplementation(async () => {
      bad503Calls++;
      if (bad503Calls === 1) {
        return new Response('unavailable', { status: 503, headers: { 'retry-after': '-5' } });
      }
      return jsonResponse({
        count: 1,
        nextPage: null,
        packages: [{ packageId: 'CHRG-116shrg59593', title: 'Backoff Recovery' }],
      });
    });
    const backoffStart = Date.now();
    const backoffCall = track(new GovInfoService(BASE).getHearingTitles(116));
    await vi.runAllTimersAsync();
    expect(backoffCall.state.value?.get(59593)).toEqual({ title: 'Backoff Recovery' });
    expect((backoffCall.state.settledAt as number) - backoffStart).toBeLessThanOrEqual(1_250);
  });

  it('maps 429 (with Retry-After), 401/403 API_KEY_*, non-key 403, 400, 408, 501, and malformed bodies without retrying', async () => {
    const cases: Array<{
      label: string;
      response: () => Response;
      code: JsonRpcErrorCode;
      reason: string;
      extra?: Record<string, unknown>;
    }> = [
      {
        label: '429 with Retry-After',
        response: () =>
          new Response('too many', { status: 429, headers: { 'retry-after': '120' } }),
        code: JsonRpcErrorCode.RateLimited,
        reason: 'rate_limited',
        extra: { retryAfter: 120 },
      },
      {
        label: '403 API_KEY_INVALID',
        response: () =>
          new Response(JSON.stringify({ error: { code: 'API_KEY_INVALID', message: 'bad key' } }), {
            status: 403,
            headers: { 'content-type': 'application/json' },
          }),
        code: JsonRpcErrorCode.ConfigurationError,
        reason: 'api_key_rejected',
        extra: { upstreamCode: 'API_KEY_INVALID', retryable: false },
      },
      {
        label: '401 API_KEY_MISSING',
        response: () =>
          new Response(JSON.stringify({ error: { code: 'API_KEY_MISSING', message: 'missing' } }), {
            status: 401,
            headers: { 'content-type': 'application/json' },
          }),
        code: JsonRpcErrorCode.ConfigurationError,
        reason: 'api_key_rejected',
        extra: { upstreamCode: 'API_KEY_MISSING', retryable: false },
      },
      {
        label: '403 non-key',
        response: () => new Response('Forbidden', { status: 403 }),
        code: JsonRpcErrorCode.ServiceUnavailable,
        reason: 'upstream_error',
        extra: { status: 403, retryable: false },
      },
      {
        label: '400 bad request',
        response: () => new Response('missing offsetMark', { status: 400 }),
        code: JsonRpcErrorCode.ServiceUnavailable,
        reason: 'upstream_error',
        extra: { status: 400, retryable: false },
      },
      {
        label: '408 client timeout (4xx not retried)',
        response: () => new Response('request timeout', { status: 408 }),
        code: JsonRpcErrorCode.ServiceUnavailable,
        reason: 'upstream_error',
        extra: { status: 408, retryable: false },
      },
      {
        label: '501 not implemented',
        response: () => new Response('not implemented', { status: 501 }),
        code: JsonRpcErrorCode.ServiceUnavailable,
        reason: 'upstream_error',
        extra: { status: 501, retryable: false },
      },
      {
        label: 'malformed JSON',
        response: () => new Response('{broken', { status: 200 }),
        code: JsonRpcErrorCode.ServiceUnavailable,
        reason: 'upstream_error',
        extra: { retryable: false },
      },
      {
        label: 'HTML error page',
        response: () => new Response('<!DOCTYPE html><html>err</html>', { status: 200 }),
        code: JsonRpcErrorCode.ServiceUnavailable,
        reason: 'upstream_error',
        extra: { retryable: false },
      },
      {
        label: 'non-array packages',
        response: () => jsonResponse({ count: 1, packages: 'bad' }),
        code: JsonRpcErrorCode.ServiceUnavailable,
        reason: 'upstream_error',
        extra: { retryable: false },
      },
      {
        label: 'non-object package element',
        response: () => jsonResponse({ count: 1, packages: ['bad'] }),
        code: JsonRpcErrorCode.ServiceUnavailable,
        reason: 'upstream_error',
        extra: { retryable: false },
      },
    ];

    for (const [index, tc] of cases.entries()) {
      fetchMock.mockClear();
      fetchMock.mockImplementationOnce(async () => tc.response());
      const service = new GovInfoService(BASE);
      let caught: unknown;
      try {
        await service.getHearingTitles(110 + index);
      } catch (error) {
        caught = error;
      }
      expect(caught, tc.label).toBeInstanceOf(McpError);
      const mcp = caught as McpError;
      expect(mcp.code, tc.label).toBe(tc.code);
      expect(mcp.message, tc.label).toMatch(/GovInfo/);
      expect(mcp.message, tc.label).not.toContain('secret-govinfo-key');
      if (tc.extra?.retryAfter !== undefined) {
        expect(mcp.message, tc.label).toContain(`, Retry-After ${String(tc.extra.retryAfter)} s`);
      }
      expect(mcp.data, tc.label).toMatchObject({ reason: tc.reason, ...tc.extra });
      if (tc.reason === 'upstream_error') {
        expect(mcp.data?.recovery, tc.label).toEqual({
          hint: 'Retry after a short delay; GovInfo may be temporarily degraded. Omit filter to browse un-enriched Congress.gov hearing rows.',
        });
      }
      expect(fetchMock, tc.label).toHaveBeenCalledTimes(1);
    }
  });

  it('caches per congress for 1 hour, isolates returned mutations, and evicts the LRU entry by retained bytes', async () => {
    useFakeClock();
    vi.setSystemTime(new Date('2026-12-16T00:00:00Z'));
    fetchMock.mockImplementation(async (url) => {
      const congress = Number(new URL(String(url)).searchParams.get('congress'));
      return jsonResponse({
        count: 1,
        nextPage: null,
        packages: [
          { packageId: `CHRG-${congress}shrg1`, title: `Title-${congress}`.padEnd(40, 'x') },
        ],
      });
    });

    // One entry is 64 (map) + 64 (entry) + 80 (40 UTF-16 chars) = 208 bytes; budget 450 holds two.
    const service = new GovInfoService(BASE, 450);
    const first = await service.getHearingTitles(117);
    const entry = first.get(1)!;
    entry.title = 'MUTATED';
    first.set(999, { title: 'INJECTED' });
    first.delete(1);

    const again = await service.getHearingTitles(117);
    expect(again.get(1)?.title).toBe('Title-117'.padEnd(40, 'x'));
    expect(again.has(999)).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await service.getHearingTitles(118); // cache: [117, 118]
    await service.getHearingTitles(117); // promotes 117 -> [118, 117]
    await service.getHearingTitles(119); // evicts 118 -> [117, 119]
    expect(fetchMock).toHaveBeenCalledTimes(3);

    await service.getHearingTitles(117); // hit
    expect(fetchMock).toHaveBeenCalledTimes(3);
    await service.getHearingTitles(118); // miss (was evicted)
    expect(fetchMock).toHaveBeenCalledTimes(4);

    vi.advanceTimersByTime(60 * 60 * 1000);
    await service.getHearingTitles(118); // expired
    expect(fetchMock).toHaveBeenCalledTimes(5);
  });

  it('shares one in-flight load, keeps it alive when one waiter expires or aborts, and aborts only when waiters reach zero', async () => {
    useFakeClock();
    vi.setSystemTime(new Date('2026-12-16T00:00:00Z'));
    let upstreamSignal: AbortSignal | undefined;
    let resolveUpstream: ((res: Response) => void) | undefined;
    fetchMock.mockImplementation((_url, init) => {
      upstreamSignal = init?.signal ?? undefined;
      return new Promise<Response>((resolve, reject) => {
        resolveUpstream = resolve;
        upstreamSignal?.addEventListener('abort', () => reject(upstreamSignal?.reason), {
          once: true,
        });
      });
    });

    const service = new GovInfoService(BASE);
    const ctxShort = createMockContext();
    const abortCtrl = new AbortController();
    const ctxAbort = createMockContext({ signal: abortCtrl.signal });
    const ctxLong = createMockContext();

    // Use 5s (under the 10s per-attempt timeout) so attempt 1's own timer stays unarmed.
    const shortWait = track(service.getHearingTitles(118, ctxShort, { maxWaitMs: 5_000 }));
    const abortedWait = track(service.getHearingTitles(118, ctxAbort));
    const longWait = track(service.getHearingTitles(118, ctxLong));
    expect(fetchMock).toHaveBeenCalledTimes(1);

    abortCtrl.abort();
    await abortedWait.done;
    expect(abortedWait.state.error).toMatchObject({ code: JsonRpcErrorCode.RequestCancelled });
    expect(upstreamSignal?.aborted).toBe(false);

    await vi.advanceTimersByTimeAsync(5_000);
    await shortWait.done;
    expect(shortWait.state.error).toMatchObject({
      code: JsonRpcErrorCode.Timeout,
      data: { reason: 'upstream_timeout' },
    });
    expect(upstreamSignal?.aborted).toBe(false);

    resolveUpstream?.(
      jsonResponse({
        count: 1,
        nextPage: null,
        packages: [{ packageId: 'CHRG-118shrg59593', title: 'Shared Result' }],
      }),
    );
    await longWait.done;
    expect(longWait.state.value?.get(59593)).toEqual({ title: 'Shared Result' });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Separate congress where the sole waiter aborts -> underlying fetch aborts and nothing caches.
    const soleAbort = new AbortController();
    const sole = track(
      service.getHearingTitles(119, createMockContext({ signal: soleAbort.signal })),
    );
    expect(fetchMock).toHaveBeenCalledTimes(2);
    soleAbort.abort();
    await sole.done;
    expect(upstreamSignal?.aborted).toBe(true);
    expect(sole.state.error).toMatchObject({ code: JsonRpcErrorCode.RequestCancelled });
  });

  it('retries 504 timeouts once (2 attempts) to upstream_timeout, and retries 503 twice before failing without caching', async () => {
    useFakeClock();
    vi.setSystemTime(new Date('2026-12-16T00:00:00Z'));
    fetchMock.mockImplementation(async (url) => {
      const congress = new URL(String(url)).searchParams.get('congress');
      if (congress === '118') return new Response('gateway timeout', { status: 504 });
      if (congress === '119') return new Response('unavailable', { status: 503 });
      throw new Error(`unmocked ${congress}`);
    });
    const service = new GovInfoService(BASE);

    const t504 = track(service.getHearingTitles(118));
    await vi.runAllTimersAsync();
    await t504.done;
    expect(t504.state.error).toMatchObject({
      code: JsonRpcErrorCode.Timeout,
      data: { reason: 'upstream_timeout', status: 504 },
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);

    fetchMock.mockClear();
    const t503 = track(service.getHearingTitles(119));
    await vi.runAllTimersAsync();
    await t503.done;
    expect(t503.state.error).toMatchObject({
      code: JsonRpcErrorCode.ServiceUnavailable,
      data: { reason: 'upstream_error', status: 503 },
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('skips caching a single congress whose retained bytes exceed maxBytes', async () => {
    fetchMock.mockImplementation(async () =>
      jsonResponse({
        count: 1,
        nextPage: null,
        packages: [{ packageId: 'CHRG-118shrg1', title: 'x'.repeat(200) }],
      }),
    );
    const service = new GovInfoService(BASE, 100);
    const first = await service.getHearingTitles(118);
    expect(first.get(1)?.title).toHaveLength(200);
    await service.getHearingTitles(118);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('respects remaining 50s call budget when shorter than maxWaitMs and skips fetch if already aborted or expired', async () => {
    useFakeClock();
    const started = new Date('2026-12-16T00:00:00Z');
    vi.setSystemTime(started);
    const service = new GovInfoService(BASE);

    const preAborted = new AbortController();
    preAborted.abort();
    await expect(
      service.getHearingTitles(118, createMockContext({ signal: preAborted.signal })),
    ).rejects.toMatchObject({ code: JsonRpcErrorCode.RequestCancelled });
    expect(fetchMock).not.toHaveBeenCalled();

    const expiredCtx = createMockContext();
    vi.setSystemTime(new Date(started.getTime() + CALL_BUDGET_MS + 1));
    await expect(service.getHearingTitles(118, expiredCtx)).rejects.toMatchObject({
      code: JsonRpcErrorCode.Timeout,
      data: { reason: 'upstream_timeout', budgetMs: CALL_BUDGET_MS, retryAttempts: 0 },
    });
    expect(fetchMock).not.toHaveBeenCalled();

    vi.setSystemTime(started);
    const almostExpiredCtx = createMockContext();
    vi.setSystemTime(new Date(started.getTime() + CALL_BUDGET_MS - 3_000));
    fetchMock.mockImplementation(stalledHeadersFetch);
    const call = track(service.getHearingTitles(118, almostExpiredCtx, { maxWaitMs: 10_000 }));
    await vi.advanceTimersByTimeAsync(3_000);
    await call.done;
    expect(call.state.error).toMatchObject({
      code: JsonRpcErrorCode.Timeout,
      data: { reason: 'upstream_timeout', budgetMs: CALL_BUDGET_MS },
    });
  });

  /** #155: every reason a caller's signal can abort with ends the lookup before any request. */
  describe('caller cancellation', () => {
    const titled = () =>
      jsonResponse({
        count: 1,
        nextPage: null,
        packages: [{ packageId: 'CHRG-118shrg1', title: 'A Hearing' }],
      });
    /** The two ways a caller's cancellation reaches the lookup: its context, or the per-wait option. */
    const viaCtx = (signal: AbortSignal) => [createMockContext({ signal }), undefined] as const;
    const viaOption = (signal: AbortSignal) => [createMockContext(), { signal }] as const;

    beforeEach(() => {
      fetchMock.mockImplementation(signalAwareFetch(titled));
    });

    it.each(
      ABORT_REASONS.flatMap(([label, reason]) => [
        [`ctx.signal aborted with ${label}`, () => viaCtx(abortedWith(reason()))] as const,
        [`options.signal aborted with ${label}`, () => viaOption(abortedWith(reason()))] as const,
      ]),
    )('%s rejects RequestCancelled with no request', async (_label, args) => {
      const [ctx, options] = args();

      await expect(
        new GovInfoService(BASE).getHearingTitles(118, ctx, options),
      ).rejects.toMatchObject({ code: JsonRpcErrorCode.RequestCancelled });
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it.each(LIVE_SIGNALS)(
      '%s on ctx or options answers with one request each',
      async (_label, signal) => {
        await expect(
          new GovInfoService(BASE).getHearingTitles(118, ...viaCtx(signal())),
        ).resolves.toEqual(new Map([[1, { title: 'A Hearing' }]]));
        await expect(
          new GovInfoService(BASE).getHearingTitles(118, ...viaOption(signal())),
        ).resolves.toEqual(new Map([[1, { title: 'A Hearing' }]]));
        expect(fetchMock).toHaveBeenCalledTimes(2);
      },
    );
  });

  it('exposes initGovInfo and getGovInfo singleton lifecycle', () => {
    initGovInfo(BASE);
    expect(getGovInfo()).toBeInstanceOf(GovInfoService);
  });

  describe('searchDocuments (POST /search)', () => {
    /** Real headline GovInfo response shape (from fixture 01_auth_and_headline.json). */
    const HEADLINE_PAGE = {
      count: 10,
      offsetMark: 'AoIIP91Vdj8EQ1JQVC0xMTlocnB0MTY4LUNSUFQtMTE5aHJwdDE2OC1wdDE=',
      results: [
        {
          title: 'The Federal Government in the Age of Artificial Intelligence',
          packageId: 'CHRG-119hhrg60818',
          granuleId: 'CHRG-119hhrg60818',
          dateIssued: '2025-06-05',
          collectionCode: 'CHRG',
        },
        {
          title: 'American Artificial Intelligence Leadership and Uniformity Act',
          packageId: 'BILLS-119hr5388ih',
          granuleId: null,
          dateIssued: '2025-09-16',
          collectionCode: 'BILLS',
        },
        {
          title: 'One Big Beautiful Bill Act',
          packageId: 'BILLS-119hr1rh',
          granuleId: null,
          dateIssued: '2025-05-20',
          collectionCode: 'BILLS',
        },
        {
          title: 'ONE BIG BEAUTIFUL BILL ACT',
          packageId: 'CREC-2025-05-21',
          granuleId: 'CREC-2025-05-21-pt2-PgH2235-2',
          dateIssued: '2025-05-21',
          collectionCode: 'CREC',
        },
        {
          title: 'ONE BIG BEAUTIFUL BILL ACT',
          packageId: 'CRPT-119hrpt106',
          granuleId: 'CRPT-119hrpt106-pt2',
          dateIssued: '2025-05-20',
          collectionCode: 'CRPT',
        },
      ],
    };

    it('posts translated query, explicit sorts, resultLevel, and X-Api-Key header, parses all 4 collection IDs, and omits trailing nextCursor on final page', async () => {
      let seenUrl: URL | undefined;
      let seenInit: RequestInit | undefined;
      fetchMock.mockImplementationOnce(async (rawUrl, init) => {
        seenUrl = new URL(String(rawUrl));
        seenInit = init;
        return jsonResponse({ ...HEADLINE_PAGE, count: 5 });
      });

      const service = new GovInfoService(BASE);
      const res = await service.searchDocuments(
        {
          query: '"political subdivision thereof may enforce" "artificial intelligence"',
          congress: 119,
          limit: 20,
        },
        createMockContext(),
      );

      expect(seenUrl?.pathname).toBe('/search');
      expect(seenUrl?.search).toBe('');
      expect(seenInit?.method).toBe('POST');
      /** `fetchWithTimeout` maps `redirect: 'error'` to `'manual'` internally so 3xx is rejected without following. */
      expect(seenInit?.redirect).not.toBe('follow');
      expect(headerOf(seenInit, 'x-api-key')).toBe('secret-govinfo-key');
      expect(headerOf(seenInit, 'content-type')).toBe('application/json');
      const seenBody = JSON.parse(String(seenInit?.body)) as Record<string, unknown>;
      expect(seenBody).toEqual({
        query:
          '("political subdivision thereof may enforce" AND "artificial intelligence") AND collection:(BILLS OR CREC OR CRPT OR CHRG) AND congress:119',
        pageSize: 20,
        offsetMark: '*',
        resultLevel: 'default',
        sorts: [{ field: 'score', sortOrder: 'DESC' }],
      });
      expect(res.pagination).toEqual({ count: 5 });
      expect('nextCursor' in res.pagination).toBe(false);
      expect(res.data).toEqual([
        {
          collectionCode: 'CHRG',
          packageId: 'CHRG-119hhrg60818',
          granuleId: 'CHRG-119hhrg60818',
          title: 'The Federal Government in the Age of Artificial Intelligence',
          dateIssued: '2025-06-05',
          congress: 119,
          chamber: 'house',
          jacketNumber: 60818,
        },
        {
          collectionCode: 'BILLS',
          packageId: 'BILLS-119hr5388ih',
          title: 'American Artificial Intelligence Leadership and Uniformity Act',
          dateIssued: '2025-09-16',
          congress: 119,
          billType: 'hr',
          billNumber: 5388,
          textVersionCode: 'ih',
        },
        {
          collectionCode: 'BILLS',
          packageId: 'BILLS-119hr1rh',
          title: 'One Big Beautiful Bill Act',
          dateIssued: '2025-05-20',
          congress: 119,
          billType: 'hr',
          billNumber: 1,
          textVersionCode: 'rh',
        },
        {
          collectionCode: 'CREC',
          packageId: 'CREC-2025-05-21',
          granuleId: 'CREC-2025-05-21-pt2-PgH2235-2',
          title: 'ONE BIG BEAUTIFUL BILL ACT',
          dateIssued: '2025-05-21',
          date: '2025-05-21',
        },
        {
          collectionCode: 'CRPT',
          packageId: 'CRPT-119hrpt106',
          granuleId: 'CRPT-119hrpt106-pt2',
          title: 'ONE BIG BEAUTIFUL BILL ACT',
          dateIssued: '2025-05-20',
          congress: 119,
          reportType: 'hrpt',
          reportNumber: 106,
          part: 2,
        },
      ]);
    });

    it('emits opaque nextCursor across pages, sends publishdate DESC for newest, and omits nextCursor once seen reaches count', async () => {
      const seenOffsets: string[] = [];
      fetchMock.mockImplementation(async (_url, init) => {
        const body = JSON.parse(String(init?.body)) as {
          offsetMark: string;
          sorts: unknown;
        };
        expect(body.sorts).toEqual([{ field: 'publishdate', sortOrder: 'DESC' }]);
        seenOffsets.push(body.offsetMark);
        if (body.offsetMark === '*') {
          return jsonResponse({
            count: 4,
            offsetMark: 'MARK_PAGE_2',
            results: [
              { collectionCode: 'BILLS', packageId: 'BILLS-119hr1enr', granuleId: null },
              { collectionCode: 'BILLS', packageId: 'BILLS-119hr2enr', granuleId: null },
            ],
          });
        }
        return jsonResponse({
          count: 4,
          offsetMark: 'TRAILING_NON_NULL_MARK',
          results: [
            { collectionCode: 'BILLS', packageId: 'BILLS-119hr3enr', granuleId: null },
            { collectionCode: 'BILLS', packageId: 'BILLS-119hr4enr', granuleId: null },
          ],
        });
      });

      const service = new GovInfoService(BASE);
      const page1 = await service.searchDocuments({
        query: 'tariffs',
        sort: 'newest',
        limit: 2,
      });
      expect(page1.pagination.count).toBe(4);
      expect(page1.pagination.nextCursor).toBeTruthy();

      const page2 = await service.searchDocuments({
        query: 'tariffs',
        sort: 'newest',
        limit: 2,
        cursor: page1.pagination.nextCursor,
      });
      expect(seenOffsets).toEqual(['*', 'MARK_PAGE_2']);
      expect(page2.data.map((h) => h.packageId)).toEqual(['BILLS-119hr3enr', 'BILLS-119hr4enr']);
      expect(page2.pagination).toEqual({ count: 4 });
      expect('nextCursor' in page2.pagination).toBe(false);
    });

    it('rejects bad query, bad cursor, and bad dates before issuing any fetch', async () => {
      const service = new GovInfoService(BASE);
      await expect(
        service.searchDocuments({ query: '"collection:CFR"', limit: 10 }),
      ).rejects.toMatchObject({ data: { reason: 'invalid_query' } });
      await expect(
        service.searchDocuments({ query: 'tariffs', cursor: 'bad-cursor', limit: 10 }),
      ).rejects.toMatchObject({ data: { reason: 'invalid_cursor' } });
      await expect(
        service.searchDocuments({
          query: 'tariffs',
          fromDate: '2025-07-01',
          toDate: '2025-01-01',
          limit: 10,
        }),
      ).rejects.toMatchObject({ data: { reason: 'invalid_date_range' } });
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('retries transient 503 with Retry-After, never retries 429, and attaches search-specific recovery hints (never hearing-filter hints)', async () => {
      useFakeClock();
      let calls = 0;
      fetchMock.mockImplementation(async () => {
        calls++;
        if (calls === 1) return retryAfterResponse(503, 5);
        return jsonResponse({ count: 0, offsetMark: null, results: [] });
      });

      const service = new GovInfoService(BASE);
      const recovered = track(service.searchDocuments({ query: 'tariffs', limit: 10 }));
      await vi.runAllTimersAsync();
      expect(recovered.state.value).toEqual({ data: [], pagination: { count: 0 } });
      expect(calls).toBe(2);

      // Exhausted 500 carries search-specific recovery (no hearing-filter text).
      fetchMock.mockReset();
      fetchMock.mockImplementation(async () => new Response('boom', { status: 500 }));
      const failed = track(service.searchDocuments({ query: 'tariffs', limit: 10 }));
      await vi.runAllTimersAsync();
      const err500 = failed.state.error as McpError;
      expect(err500.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
      expect(err500.data?.reason).toBe('upstream_error');
      const hint = (err500.data?.recovery as { hint?: string } | undefined)?.hint;
      expect(hint).toContain('GovInfo search');
      expect(hint).not.toContain('Omit filter');
      expect(fetchMock).toHaveBeenCalledTimes(2);

      // 429 is never retried and carries numeric retryAfter.
      fetchMock.mockReset();
      fetchMock.mockResolvedValueOnce(
        new Response('quota', { status: 429, headers: { 'retry-after': '42' } }),
      );
      await expect(service.searchDocuments({ query: 'tariffs', limit: 10 })).rejects.toMatchObject({
        code: JsonRpcErrorCode.RateLimited,
        data: { reason: 'rate_limited', retryAfter: 42 },
      });
      expect(fetchMock).toHaveBeenCalledTimes(1);

      // 403 API_KEY_INVALID maps to api_key_rejected without retrying.
      fetchMock.mockReset();
      fetchMock.mockResolvedValueOnce(
        new Response(JSON.stringify({ error: { code: 'API_KEY_INVALID' } }), { status: 403 }),
      );
      await expect(service.searchDocuments({ query: 'tariffs', limit: 10 })).rejects.toMatchObject({
        code: JsonRpcErrorCode.ConfigurationError,
        data: { reason: 'api_key_rejected', upstreamCode: 'API_KEY_INVALID', retryable: false },
      });
      expect(fetchMock).toHaveBeenCalledTimes(1);

      // 302 redirect fails upstream_error without following.
      fetchMock.mockReset();
      fetchMock.mockResolvedValueOnce(
        new Response(null, { status: 302, headers: { location: 'https://evil.example/x' } }),
      );
      await expect(service.searchDocuments({ query: 'tariffs', limit: 10 })).rejects.toMatchObject({
        code: JsonRpcErrorCode.ServiceUnavailable,
        data: { reason: 'upstream_error', retryable: false },
      });
      expect(fetchMock).toHaveBeenCalledTimes(1);

      // Malformed body fails upstream_error with search recovery hint.
      fetchMock.mockReset();
      fetchMock.mockResolvedValueOnce(jsonResponse({ count: 'bad', results: [] }));
      const badBody = (await service
        .searchDocuments({ query: 'tariffs', limit: 10 })
        .catch((e: unknown) => e)) as McpError;
      expect(badBody.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
      const badHint = (badBody.data?.recovery as { hint?: string } | undefined)?.hint;
      expect(badHint).toContain('GovInfo search');
      expect(badHint).not.toContain('Omit filter');
    });

    it('enforces the 50s call budget and respects caller cancellation with every abort reason', async () => {
      useFakeClock();
      const started = new Date('2026-12-28T00:00:00Z');
      vi.setSystemTime(started);
      const service = new GovInfoService(BASE);

      const expiredCtx = createMockContext();
      vi.setSystemTime(new Date(started.getTime() + CALL_BUDGET_MS + 1));
      await expect(
        service.searchDocuments({ query: 'tariffs', limit: 10 }, expiredCtx),
      ).rejects.toMatchObject({
        code: JsonRpcErrorCode.Timeout,
        data: { reason: 'upstream_timeout', budgetMs: CALL_BUDGET_MS, retryAttempts: 0 },
      });
      expect(fetchMock).not.toHaveBeenCalled();

      vi.setSystemTime(started);
      const almostExpired = createMockContext();
      vi.setSystemTime(new Date(started.getTime() + CALL_BUDGET_MS - 2_000));
      fetchMock.mockImplementation(stalledHeadersFetch);
      const pending = track(
        service.searchDocuments({ query: 'tariffs', limit: 10 }, almostExpired),
      );
      await vi.advanceTimersByTimeAsync(2_000);
      await pending.done;
      expect(pending.state.error).toMatchObject({
        code: JsonRpcErrorCode.Timeout,
        data: { reason: 'upstream_timeout', budgetMs: CALL_BUDGET_MS },
      });

      vi.useRealTimers();
      fetchMock.mockReset();
      fetchMock.mockImplementation(
        signalAwareFetch(() => jsonResponse({ count: 0, offsetMark: null, results: [] })),
      );
      for (const [label, reason] of ABORT_REASONS) {
        await expect(
          service.searchDocuments(
            { query: 'tariffs', limit: 10 },
            createMockContext({ signal: abortedWith(reason()) }),
          ),
          label,
        ).rejects.toMatchObject({ code: JsonRpcErrorCode.RequestCancelled });
      }
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });
});
