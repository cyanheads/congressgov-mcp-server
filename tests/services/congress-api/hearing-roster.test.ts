/**
 * @fileoverview Tests for the printed hearing scope roster — page-1-first empty
 * shortcut, concurrent companion loading, 250-row boundary re-read on tied
 * `updateDate` duplicates, `(chamber, jacketNumber)` deduplication, per-client
 * `WeakMap` cache, 1-hour TTL, 32-scope LRU eviction, mutation isolation, and
 * cancellation/failure propagation.
 * @module tests/services/congress-api/hearing-roster.test
 */

import { JsonRpcErrorCode, rateLimited, requestCancelled } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetServerConfig } from '@/config/server-config.js';
import { initCongressApi } from '@/services/congress-api/congress-api-service.js';
import {
  fetchAllHearings,
  HEARING_ROSTER_MAX_SCOPES,
} from '@/services/congress-api/hearing-roster.js';
import { LIVE_SIGNALS } from '../../helpers/abort-reasons.js';
import { jsonResponse, useFakeClock } from '../../helpers/budget-fixtures.js';

type HearingRow = {
  chamber: string;
  congress: number;
  jacketNumber: number;
  updateDate: string;
  nested?: { tag: string };
};

function makeRows(count: number, congress = 118, chamber = 'Senate'): HearingRow[] {
  const baseMs = Date.parse('2026-12-16T00:00:00Z');
  return Array.from({ length: count }, (_, i) => ({
    chamber,
    congress,
    jacketNumber: 10_000 + i,
    updateDate: new Date(baseMs - i * 1000).toISOString(),
  }));
}

describe('fetchAllHearings', () => {
  const fetchMock = vi.fn<typeof fetch>();

  beforeEach(() => {
    vi.useRealTimers();
    resetServerConfig();
    vi.stubEnv('CONGRESS_API_KEY', 'test-api-key');
    fetchMock.mockReset();
    fetchMock.mockImplementation((url) =>
      Promise.reject(new Error(`unmocked fetch: ${String(url)}`)),
    );
    vi.stubGlobal('fetch', fetchMock);
    initCongressApi();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    resetServerConfig();
  });

  it('returns empty without calling onNonEmpty when page 1 reports count 0, and caches it', async () => {
    fetchMock.mockImplementationOnce(async (url) => {
      const parsed = new URL(String(url));
      expect(parsed.pathname).toBe('/v3/hearing/120/senate');
      expect(parsed.searchParams.get('limit')).toBe('250');
      expect(parsed.searchParams.get('offset')).toBe('0');
      return jsonResponse({ hearings: [], pagination: { count: 0 } });
    });
    const onNonEmpty = vi.fn(async () => 'should-not-run');
    const first = await fetchAllHearings(
      { congress: 120, chamber: 'senate' },
      createMockContext(),
      onNonEmpty,
    );
    expect(first).toEqual({
      roster: { data: [], pagination: { count: 0, nextOffset: null } },
      companion: undefined,
    });
    expect(onNonEmpty).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    const second = await fetchAllHearings(
      { congress: 120, chamber: 'senate' },
      createMockContext(),
      onNonEmpty,
    );
    expect(second.roster.pagination.count).toBe(0);
    expect(onNonEmpty).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('fetches page 1 first, then starts onNonEmpty concurrently with remaining pages', async () => {
    const events: string[] = [];
    const rows = makeRows(520, 118, 'House');
    let releasePage2: (() => void) | undefined;
    fetchMock.mockImplementation((url) => {
      const parsed = new URL(String(url));
      expect(parsed.pathname).toBe('/v3/hearing/118/house');
      const offset = Number(parsed.searchParams.get('offset'));
      const limit = Number(parsed.searchParams.get('limit'));
      events.push(`page:${offset}`);
      const slice = rows.slice(offset, offset + limit);
      const body = {
        hearings: slice,
        pagination: {
          count: rows.length,
          ...(offset + limit < rows.length
            ? { next: `https://api.congress.gov${parsed.pathname}` }
            : {}),
        },
      };
      if (offset === 250) {
        return new Promise<Response>((resolve) => {
          releasePage2 = () => resolve(jsonResponse(body));
        });
      }
      return Promise.resolve(jsonResponse(body));
    });

    let companionStarted: (() => void) | undefined;
    const companionReady = new Promise<void>((resolve) => {
      companionStarted = resolve;
    });
    const onNonEmpty = vi.fn(async () => {
      events.push('companion:start');
      companionStarted?.();
      return 'titles-map';
    });

    const pending = fetchAllHearings(
      { congress: 118, chamber: 'house' },
      createMockContext(),
      onNonEmpty,
    );
    await companionReady;
    // Page 1 completed first; companion started while page 2 is still blocked.
    expect(events[0]).toBe('page:0');
    expect(events).toContain('companion:start');
    releasePage2?.();
    const result = await pending;
    expect(result.companion).toBe('titles-map');
    expect(result.roster.data).toHaveLength(520);
    expect(result.roster.pagination).toEqual({ count: 520, nextOffset: null });
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('deduplicates by (chamber, jacketNumber) and re-reads only the affected 250-row boundary centered on it', async () => {
    const tiedAt = '2026-01-28T04:49:12Z';
    const baseMs = Date.parse(tiedAt);
    const newer = Array.from({ length: 248 }, (_, i) => ({
      chamber: 'Senate',
      congress: 118,
      jacketNumber: 1000 + i,
      updateDate: new Date(baseMs + (300 - i) * 1000).toISOString(),
    }));
    const tied = [1, 2, 3, 4].map((n) => ({
      chamber: n === 4 ? 'House' : 'Senate',
      congress: 118,
      jacketNumber: n === 4 ? 1000 : 2000 + n, // shares jacket 1000 with Senate row, distinct chamber!
      updateDate: tiedAt,
    }));
    const older = Array.from({ length: 300 }, (_, i) => ({
      chamber: 'NoChamber',
      congress: 118,
      jacketNumber: 3000 + i,
      updateDate: new Date(baseMs - (i + 1) * 1000).toISOString(),
    }));
    const all = [...newer, ...tied, ...older]; // 552 rows total (boundaries at 250 and 500)
    const offsets: number[] = [];

    fetchMock.mockImplementation(async (url) => {
      const parsed = new URL(String(url));
      expect(parsed.pathname).toBe('/v3/hearing/118');
      const offset = Number(parsed.searchParams.get('offset'));
      const limit = Number(parsed.searchParams.get('limit'));
      offsets.push(offset);
      // Reverse tied ordering on offset 250 only, repeating tied[0..1] and dropping tied[2..3].
      const ordered = offset === 250 ? [...newer, ...tied.toReversed(), ...older] : all;
      const slice = ordered.slice(offset, offset + limit);
      return jsonResponse({
        hearings: slice,
        pagination: {
          count: all.length,
          ...(offset + limit < all.length
            ? { next: 'https://api.congress.gov/v3/hearing/118' }
            : {}),
        },
      });
    });

    const { roster } = await fetchAllHearings({ congress: 118 }, createMockContext());
    expect(roster.data).toHaveLength(552);
    expect(offsets).toContain(125); // centered on boundary 250
    expect(offsets).not.toContain(375); // boundary 500 had no duplicate
    const keys = new Set(roster.data.map((r) => `${String(r.chamber)}:${String(r.jacketNumber)}`));
    expect(keys.has('Senate:1000')).toBe(true);
    expect(keys.has('House:1000')).toBe(true);
    expect(keys.size).toBe(552);

    // Repaired complete scope is cached.
    fetchMock.mockClear();
    const cached = await fetchAllHearings({ congress: 118 }, createMockContext());
    expect(cached.roster.data).toHaveLength(552);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('does not cache an inconsistent count change mid-walk', async () => {
    let calls = 0;
    fetchMock.mockImplementation(async (url) => {
      calls++;
      const offset = Number(new URL(String(url)).searchParams.get('offset'));
      if (offset === 0) {
        return jsonResponse({
          hearings: makeRows(250),
          pagination: { count: 260, next: 'https://api.congress.gov/v3/hearing/118' },
        });
      }
      return jsonResponse({
        hearings: makeRows(10).map((r, i) => ({ ...r, jacketNumber: 20_000 + i })),
        pagination: { count: 261 },
      });
    });
    await fetchAllHearings({ congress: 118 }, createMockContext());
    expect(calls).toBe(2);
    await fetchAllHearings({ congress: 118 }, createMockContext());
    expect(calls).toBe(4);
  });

  it('isolates returned clones, scopes cache per CongressApiService, expires after 1 hour, and evicts LRU past 32 scopes', async () => {
    useFakeClock();
    vi.setSystemTime(new Date('2026-12-16T00:00:00Z'));
    fetchMock.mockImplementation(async (url) => {
      const parts = new URL(String(url)).pathname.split('/');
      const congress = Number(parts[3]);
      return jsonResponse({
        hearings: [
          {
            chamber: 'Senate',
            congress,
            jacketNumber: congress,
            updateDate: '2026-01-01T00:00:00Z',
            nested: { tag: `orig-${congress}` },
          },
        ],
        pagination: { count: 1 },
      });
    });

    const first = await fetchAllHearings({ congress: 1 }, createMockContext());
    (first.roster.data[0]?.nested as { tag: string }).tag = 'mutated';
    first.roster.data.push({ chamber: 'House', jacketNumber: 999 });

    const second = await fetchAllHearings({ congress: 1 }, createMockContext());
    expect(second.roster.data).toHaveLength(1);
    expect((second.roster.data[0]?.nested as { tag: string } | undefined)?.tag).toBe('orig-1');
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Fill cache to capacity (1..32), touch 1 so 2 becomes LRU, insert 33.
    for (let c = 2; c <= HEARING_ROSTER_MAX_SCOPES; c++) {
      await fetchAllHearings({ congress: c }, createMockContext());
    }
    expect(fetchMock).toHaveBeenCalledTimes(HEARING_ROSTER_MAX_SCOPES);
    await fetchAllHearings({ congress: 1 }, createMockContext()); // hit -> MRU
    await fetchAllHearings({ congress: HEARING_ROSTER_MAX_SCOPES + 1 }, createMockContext()); // evicts 2
    expect(fetchMock).toHaveBeenCalledTimes(HEARING_ROSTER_MAX_SCOPES + 1);

    await fetchAllHearings({ congress: 1 }, createMockContext()); // still cached
    expect(fetchMock).toHaveBeenCalledTimes(HEARING_ROSTER_MAX_SCOPES + 1);
    await fetchAllHearings({ congress: 2 }, createMockContext()); // evicted -> refetched
    expect(fetchMock).toHaveBeenCalledTimes(HEARING_ROSTER_MAX_SCOPES + 2);

    // TTL expiry after 1 hour.
    vi.advanceTimersByTime(60 * 60 * 1000);
    await fetchAllHearings({ congress: 2 }, createMockContext());
    expect(fetchMock).toHaveBeenCalledTimes(HEARING_ROSTER_MAX_SCOPES + 3);

    // New CongressApiService instance gets an empty WeakMap bucket.
    initCongressApi();
    await fetchAllHearings({ congress: 2 }, createMockContext());
    expect(fetchMock).toHaveBeenCalledTimes(HEARING_ROSTER_MAX_SCOPES + 4);
  });

  it('aborts companion when a Congress.gov page fails, and propagates companion errors cleanly', async () => {
    fetchMock.mockImplementation(async (url) => {
      const offset = Number(new URL(String(url)).searchParams.get('offset'));
      if (offset === 0) {
        return jsonResponse({
          hearings: makeRows(250),
          pagination: { count: 300, next: 'https://api.congress.gov/v3/hearing/118' },
        });
      }
      return new Response('bad request', { status: 400 });
    });

    let companionSignal: AbortSignal | undefined;
    await expect(
      fetchAllHearings({ congress: 118 }, createMockContext(), (signal) => {
        companionSignal = signal;
        return new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(new Error('companion aborted')), {
            once: true,
          });
        });
      }),
    ).rejects.toMatchObject({ code: JsonRpcErrorCode.InvalidParams });
    expect(companionSignal?.aborted).toBe(true);

    // Companion fails immediately on a single-page non-empty scope.
    fetchMock.mockReset();
    fetchMock.mockImplementationOnce(async () =>
      jsonResponse({ hearings: makeRows(2), pagination: { count: 2 } }),
    );
    const companionErr = rateLimited('GovInfo limited', {
      reason: 'rate_limited',
      retryAfter: '30',
    });
    await expect(
      fetchAllHearings({ congress: 119 }, createMockContext(), async () => {
        throw companionErr;
      }),
    ).rejects.toBe(companionErr);

    // Pre-aborted caller never hits fetch.
    fetchMock.mockReset();
    const ctrl = new AbortController();
    ctrl.abort();
    await expect(
      fetchAllHearings({ congress: 119 }, createMockContext({ signal: ctrl.signal })),
    ).rejects.toMatchObject({ code: JsonRpcErrorCode.RequestCancelled });
    expect(fetchMock).not.toHaveBeenCalled();

    /** Companion failure aborts already in-flight tail page fetches. */
    initCongressApi();
    fetchMock.mockReset();
    const tailSignals: AbortSignal[] = [];
    fetchMock.mockImplementation(async (url, init) => {
      const offset = Number(new URL(String(url)).searchParams.get('offset'));
      if (offset === 0) {
        return jsonResponse({
          hearings: makeRows(250),
          pagination: { count: 750, next: 'https://api.congress.gov/v3/hearing/117' },
        });
      }
      if (init?.signal) tailSignals.push(init.signal);
      return new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new Error('tail aborted')), {
          once: true,
        });
      });
    });
    await expect(
      fetchAllHearings({ congress: 117 }, createMockContext(), async () => {
        await Promise.resolve();
        throw companionErr;
      }),
    ).rejects.toBe(companionErr);
    expect(tailSignals.length).toBeGreaterThan(0);
    expect(tailSignals.every((sig) => sig.aborted)).toBe(true);

    /** Warm cache hit forwards caller ctx.signal to the companion loader. */
    initCongressApi();
    fetchMock.mockReset();
    fetchMock.mockImplementationOnce(async () =>
      jsonResponse({ hearings: makeRows(2), pagination: { count: 2 } }),
    );
    await fetchAllHearings({ congress: 116 }, createMockContext());
    const hitCtrl = new AbortController();
    let seenSignal: AbortSignal | undefined;
    await fetchAllHearings(
      { congress: 116 },
      createMockContext({ signal: hitCtrl.signal }),
      async (sig) => {
        seenSignal = sig;
        hitCtrl.abort();
        return 'ok';
      },
    ).catch(() => undefined);
    expect(seenSignal?.aborted).toBe(true);
  });

  /**
   * #155: the walk hands the caller's own signal to every page request and to
   * the companion, so an abort with any reason — a TypeError included — ends
   * the in-flight requests and the call as cancelled.
   */
  it('a TypeError abort mid-walk cancels the in-flight tail pages and the companion', async () => {
    const controller = new AbortController();
    const tailSignals: AbortSignal[] = [];
    const { promise: tailsStarted, resolve: startedTails } = Promise.withResolvers<void>();
    fetchMock.mockImplementation(async (url, init) => {
      const offset = Number(new URL(String(url)).searchParams.get('offset'));
      if (offset === 0) {
        return jsonResponse({
          hearings: makeRows(250),
          pagination: { count: 750, next: 'https://api.congress.gov/v3/hearing/115' },
        });
      }
      if (init?.signal) tailSignals.push(init.signal);
      if (tailSignals.length === 2) startedTails();
      return new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), {
          once: true,
        });
      });
    });
    let companionSignal: AbortSignal | undefined;
    const walk = fetchAllHearings(
      { congress: 115 },
      createMockContext({ signal: controller.signal }),
      /** Settles on abort as the GovInfo companion does: cancelled, not with the raw reason. */
      (signal) => {
        companionSignal = signal;
        return new Promise((_resolve, reject) => {
          signal.addEventListener(
            'abort',
            () => reject(requestCancelled('The companion was cancelled.')),
            { once: true },
          );
        });
      },
    ).catch((error: unknown) => error);

    await tailsStarted;
    controller.abort(new TypeError('boom'));

    expect(await walk).toMatchObject({ code: JsonRpcErrorCode.RequestCancelled });
    expect(tailSignals).toHaveLength(2);
    expect(tailSignals.every((signal) => signal.aborted)).toBe(true);
    expect(companionSignal?.aborted).toBe(true);
    expect(companionSignal?.reason).toBeInstanceOf(TypeError);
  });

  it.each(LIVE_SIGNALS)(
    '%s walks every page and runs the companion under a live signal',
    async (_label, signal) => {
      const rows = makeRows(300);
      fetchMock.mockImplementation(async (url) => {
        const offset = Number(new URL(String(url)).searchParams.get('offset'));
        return jsonResponse({
          hearings: rows.slice(offset, offset + 250),
          pagination: {
            count: 300,
            ...(offset === 0 ? { next: 'https://api.congress.gov/v3/hearing/114' } : {}),
          },
        });
      });
      let companionSignal: AbortSignal | undefined;

      const { roster, companion } = await fetchAllHearings(
        { congress: 114 },
        createMockContext({ signal: signal() }),
        async (pageSignal) => {
          companionSignal = pageSignal;
          return 'titles';
        },
      );

      expect(roster.pagination.count).toBe(300);
      expect(roster.data).toHaveLength(300);
      expect(companion).toBe('titles');
      expect(companionSignal?.aborted).toBe(false);
      expect(fetchMock).toHaveBeenCalledTimes(2);
    },
  );
});
