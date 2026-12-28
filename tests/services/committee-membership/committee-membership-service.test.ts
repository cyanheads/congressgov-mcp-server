/**
 * @fileoverview Tests for `CommitteeMembershipService` — caching, TTL, byte
 * bounds, single-flight waiter-only abort, read-only snapshot isolation,
 * truncation rejection, `senate.gov` 403/refusal fail-fast, transient retries
 * with `Retry-After`, response byte ceiling, and call-budget clamping (#167).
 * @module tests/services/committee-membership/committee-membership-service.test
 */

import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CommitteeMembershipService,
  DEFAULT_HOUSE_ROSTER_URL,
  DEFAULT_SENATE_ROSTER_URL,
  getCommitteeMembership,
  initCommitteeMembership,
  ROSTER_ENRICHMENT_WAIT_MS,
} from '@/services/committee-membership/committee-membership-service.js';
import {
  CALL_BUDGET_MS,
  retryAfterResponse,
  stalledHeadersFetch,
  track,
  useFakeClock,
} from '../../helpers/budget-fixtures.js';
import {
  HOUSE_FIXTURE_XML,
  HOUSE_TRUNCATED_TWO_RECORD_XML,
  SENATE_ACCESS_DENIED_HTML,
  SENATE_FIXTURE_XML,
  SENATE_TRUNCATED_TWO_RECORD_XML,
  SENATE_UNAUTHORIZED_HTML,
} from './fixtures.js';

function xmlResponse(body: string, status = 200, extraHeaders?: Record<string, string>): Response {
  return new Response(body, {
    status,
    headers: { 'content-type': 'text/xml; charset=utf-8', ...extraHeaders },
  });
}

describe('CommitteeMembershipService', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('fetches, parses, caches for TTL, and returns read-only isolated snapshots', async () => {
    let nowMs = 1_700_000_000_000;
    const fetchMock = vi.fn(async (url: string | URL) => {
      const target = String(url);
      if (target === DEFAULT_HOUSE_ROSTER_URL) return xmlResponse(HOUSE_FIXTURE_XML);
      if (target === DEFAULT_SENATE_ROSTER_URL) return xmlResponse(SENATE_FIXTURE_XML);
      throw new Error(`unexpected URL: ${target}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    const service = new CommitteeMembershipService({
      ttlMs: 60_000,
      now: () => nowMs,
    });
    const ctx = createMockContext();

    const first = await service.getRoster('house', ctx);
    expect(first.asOf).toBe('2026-12-03');
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Mutate returned Map, array, and member object aggressively
    const judiciary = first.byCommittee.get('hsju00')!;
    (judiciary[0] as { name: string }).name = 'MUTATED';
    judiciary.push({
      bioguideId: 'X000000',
      name: 'Injected',
      party: 'X',
      state: 'XX',
      chamber: 'house',
    });
    first.byCommittee.clear();
    first.byMember.clear();

    // Second read hits cache and returns intact data
    const second = await service.getCommitteeMembers('house', 'HSJU00', ctx);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(second.asOf).toBe('2026-12-03');
    expect(second.members).toHaveLength(3);
    expect(second.members?.[0]?.name).toBe('Jim Jordan');

    // Mutating returned members array/item also cannot affect the cache
    (second.members![0] as { name: string }).name = 'MUTATED_AGAIN';
    second.members!.length = 0;
    const third = await service.getCommitteeMembers('house', 'hsju00', ctx);
    expect(third.members).toHaveLength(3);
    expect(third.members?.[0]?.name).toBe('Jim Jordan');

    // After TTL expires, next call re-fetches
    nowMs += 60_001;
    await service.getRoster('house', ctx);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('evicts cached entries under a tight BoundedCache maxBytes ceiling', async () => {
    const fetchMock = vi.fn(async (url: string | URL) =>
      String(url) === DEFAULT_HOUSE_ROSTER_URL
        ? xmlResponse(HOUSE_FIXTURE_XML)
        : xmlResponse(SENATE_FIXTURE_XML),
    );
    vi.stubGlobal('fetch', fetchMock);

    // Budget fits one small fixture roster (~8-12 KiB) but not both at once
    const service = new CommitteeMembershipService({ maxBytes: 15_000 });
    const ctx = createMockContext();

    await service.getRoster('house', ctx);
    await service.getRoster('senate', ctx);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // Re-reading house misses if evicted to make room for senate
    await service.getRoster('house', ctx);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('coalesces concurrent misses with single-flight waiter-only abort', async () => {
    const { promise: pendingFetch, resolve: resolveFetch } = Promise.withResolvers<Response>();
    let fetchSignal: AbortSignal | undefined;
    const fetchMock = vi.fn(async (_url: string | URL, init?: RequestInit) => {
      fetchSignal = init?.signal ?? undefined;
      return pendingFetch;
    });
    vi.stubGlobal('fetch', fetchMock);

    const service = new CommitteeMembershipService();
    const controllerA = new AbortController();
    const controllerB = new AbortController();
    const ctxA = createMockContext({ signal: controllerA.signal });
    const ctxB = createMockContext({ signal: controllerB.signal });

    const callA = service.getCommitteeMembers('house', 'hsju00', ctxA);
    const callB = service.getCommitteeMembers('house', 'hsju00', ctxB);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Caller A aborts; shared load stays alive for Caller B
    controllerA.abort();
    await expect(callA).rejects.toMatchObject({ code: JsonRpcErrorCode.RequestCancelled });
    expect(fetchSignal?.aborted).toBe(false);

    // Underlying fetch resolves -> Caller B succeeds and caches the roster
    resolveFetch(xmlResponse(HOUSE_FIXTURE_XML));
    const resultB = await callB;
    expect(resultB.members).toHaveLength(3);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('aborts the shared underlying fetch when the last waiter leaves', async () => {
    let fetchSignal: AbortSignal | undefined;
    const fetchMock = vi.fn((url: string | URL, init?: RequestInit) => {
      fetchSignal = init?.signal ?? undefined;
      return stalledHeadersFetch(url, init);
    });
    vi.stubGlobal('fetch', fetchMock);

    const service = new CommitteeMembershipService();
    const controller = new AbortController();
    const ctx = createMockContext({ signal: controller.signal });

    const pending = service.getRoster('senate', ctx);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    controller.abort();
    await expect(pending).rejects.toMatchObject({ code: JsonRpcErrorCode.RequestCancelled });
    expect(fetchSignal?.aborted).toBe(true);
  });

  it('fails fast with zero retries on senate.gov HTTP 403 and firewall refusal HTML, and never caches', async () => {
    const responses = [
      new Response(SENATE_UNAUTHORIZED_HTML, {
        status: 403,
        headers: { 'content-type': 'text/html' },
      }),
      new Response(SENATE_UNAUTHORIZED_HTML, {
        status: 200,
        headers: { 'content-type': 'text/html' },
      }),
      new Response(SENATE_ACCESS_DENIED_HTML, {
        status: 200,
        headers: { 'content-type': 'text/html' },
      }),
      xmlResponse(SENATE_FIXTURE_XML),
    ];
    const fetchMock = vi.fn(async () => responses.shift()!);
    vi.stubGlobal('fetch', fetchMock);

    const service = new CommitteeMembershipService();
    const ctx = createMockContext();

    // 1. HTTP 403 fails fast (1 attempt, retryable: false)
    const err403 = await service.getRoster('senate', ctx).catch((e) => e);
    expect(err403).toBeInstanceOf(McpError);
    expect(err403.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
    expect(err403.data?.retryable).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // 2. HTTP 200 "Senate.gov - Unauthorized" fails fast (1 attempt)
    const errUnauth = await service.getRoster('senate', ctx).catch((e) => e);
    expect(errUnauth.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
    expect(errUnauth.data?.retryable).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // 3. HTTP 200 "Access Denied" fails fast (1 attempt)
    const errDenied = await service.getRoster('senate', ctx).catch((e) => e);
    expect(errDenied.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
    expect(errDenied.data?.retryable).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(3);

    // 4. Subsequent valid XML succeeds (proving failures were never cached)
    const ok = await service.getRoster('senate', ctx);
    expect(ok.asOf).toBe('2026-12-28');
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it('rejects truncated two-record XML with zero retries and never caches it', async () => {
    let houseCalls = 0;
    let senateCalls = 0;
    const fetchMock = vi.fn(async (url: string | URL) => {
      if (String(url) === DEFAULT_HOUSE_ROSTER_URL) {
        houseCalls++;
        return houseCalls === 1
          ? xmlResponse(HOUSE_TRUNCATED_TWO_RECORD_XML)
          : xmlResponse(HOUSE_FIXTURE_XML);
      }
      senateCalls++;
      return senateCalls === 1
        ? xmlResponse(SENATE_TRUNCATED_TWO_RECORD_XML)
        : xmlResponse(SENATE_FIXTURE_XML);
    });
    vi.stubGlobal('fetch', fetchMock);

    const service = new CommitteeMembershipService();
    const ctx = createMockContext();

    await expect(service.getRoster('house', ctx)).rejects.toMatchObject({
      code: JsonRpcErrorCode.ServiceUnavailable,
      data: { reason: 'upstream_error', retryable: false },
    });
    expect(houseCalls).toBe(1);

    await expect(service.getRoster('senate', ctx)).rejects.toMatchObject({
      code: JsonRpcErrorCode.ServiceUnavailable,
      data: { reason: 'upstream_error', retryable: false },
    });
    expect(senateCalls).toBe(1);

    // Next calls succeed — truncated XML was never cached
    const houseOk = await service.getRoster('house', ctx);
    const senateOk = await service.getRoster('senate', ctx);
    expect(houseOk.asOf).toBe('2026-12-03');
    expect(senateOk.asOf).toBe('2026-12-28');
    expect(houseCalls).toBe(2);
    expect(senateCalls).toBe(2);
  });

  it('retries transient 503 once honoring Retry-After and does not retry 429', async () => {
    useFakeClock();
    let houseAttempts = 0;
    let senateAttempts = 0;
    const fetchMock = vi.fn(async (url: string | URL) => {
      if (String(url) === DEFAULT_HOUSE_ROSTER_URL) {
        houseAttempts++;
        if (houseAttempts === 1) return retryAfterResponse(503, 1);
        return xmlResponse(HOUSE_FIXTURE_XML);
      }
      senateAttempts++;
      return retryAfterResponse(429, 30);
    });
    vi.stubGlobal('fetch', fetchMock);

    const service = new CommitteeMembershipService();
    const ctx = createMockContext();

    const houseCall = track(service.getRoster('house', ctx));
    await vi.advanceTimersByTimeAsync(1_500);
    await houseCall.done;
    expect(houseCall.state.value?.asOf).toBe('2026-12-03');
    expect(houseAttempts).toBe(2);

    const senateErr = await service.getRoster('senate', ctx).catch((e) => e);
    expect(senateErr).toBeInstanceOf(McpError);
    expect(senateErr.code).toBe(JsonRpcErrorCode.RateLimited);
    expect(senateErr.data?.retryAfter).toBe(30);
    expect(senateAttempts).toBe(1);
  });

  it('enforces the response byte ceiling on Content-Length and mid-stream', async () => {
    let calls = 0;
    let canceled = false;
    let pulls = 0;
    const fetchMock = vi.fn(async () => {
      calls++;
      if (calls === 1) {
        // Oversized advertised Content-Length
        return xmlResponse('<MemberData></MemberData>', 200, { 'content-length': '999999' });
      }
      // Unclosed streamed response exceeding ceiling without Content-Length
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          pulls++;
          controller.enqueue(new Uint8Array(600));
        },
        cancel() {
          canceled = true;
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { 'content-type': 'text/xml' },
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    const service = new CommitteeMembershipService({ maxResponseBytes: 1_000 });
    const ctx = createMockContext();

    await expect(service.getRoster('house', ctx)).rejects.toMatchObject({
      code: JsonRpcErrorCode.ServiceUnavailable,
      data: { reason: 'upstream_error', retryable: false, maxBytes: 1_000 },
    });
    await expect(service.getRoster('house', ctx)).rejects.toMatchObject({
      code: JsonRpcErrorCode.ServiceUnavailable,
      data: { reason: 'upstream_error', retryable: false, maxBytes: 1_000 },
    });
    expect(canceled).toBe(true);
    expect(pulls).toBeLessThanOrEqual(3);
    expect(calls).toBe(2);
  });

  it('caps optional enrichment wait to 5 s, clamps to remaining call budget, and skips fetch when <= 0 ms remain', async () => {
    useFakeClock();
    const fetchMock = vi.fn(stalledHeadersFetch);
    vi.stubGlobal('fetch', fetchMock);

    const service = new CommitteeMembershipService();

    // 1. Fresh 50 s budget -> waits exactly 5 s, then fails upstream_timeout and aborts sole fetch
    const freshCtx = createMockContext();
    const start1 = Date.now();
    const call1 = track(service.getRoster('house', freshCtx));
    await vi.advanceTimersByTimeAsync(ROSTER_ENRICHMENT_WAIT_MS);
    await call1.done;
    expect((call1.state.settledAt as number) - start1).toBe(ROSTER_ENRICHMENT_WAIT_MS);
    expect(call1.state.error).toMatchObject({
      code: JsonRpcErrorCode.Timeout,
      data: { reason: 'upstream_timeout' },
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // 2. Only 2 s left of 50 s budget -> clamps wait to 2 s
    const nearlySpentCtx = createMockContext();
    await vi.advanceTimersByTimeAsync(CALL_BUDGET_MS - 2_000);
    const start2 = Date.now();
    const call2 = track(service.getRoster('house', nearlySpentCtx));
    await vi.advanceTimersByTimeAsync(2_000);
    await call2.done;
    expect((call2.state.settledAt as number) - start2).toBe(2_000);
    expect(call2.state.error).toMatchObject({ code: JsonRpcErrorCode.Timeout });
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // 3. 0 ms left of 50 s budget -> skips fetch entirely
    const spentCtx = createMockContext();
    await vi.advanceTimersByTimeAsync(CALL_BUDGET_MS);
    await expect(service.getRoster('house', spentCtx)).rejects.toMatchObject({
      code: JsonRpcErrorCode.Timeout,
      data: { reason: 'upstream_timeout' },
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('lazy-initializes via getCommitteeMembership and resets via initCommitteeMembership', () => {
    const first = getCommitteeMembership();
    expect(getCommitteeMembership()).toBe(first);
    initCommitteeMembership();
    const second = getCommitteeMembership();
    expect(second).not.toBe(first);
  });
});
