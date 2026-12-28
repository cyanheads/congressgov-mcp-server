/**
 * @fileoverview Official chamber XML committee roster client backing optional
 * committee-member enrichment on `congressgov_committee_lookup` `get` and
 * member committee-assignment enrichment on `congressgov_member_lookup` `get`.
 *
 * Fetches and parses House Clerk `MemberData.xml` and Senate
 * `cvc_member_data.xml` into a byte- and TTL-bounded in-process `BoundedCache`
 * (4 MiB, 1 h TTL) with single-flight coalescing and waiter-only abort.
 * Optional enrichment waits are bounded by `min(remainingBudget, 5_000)` ms
 * inside the 50-second per-call budget (`call-budget.ts`) and skip network I/O
 * when no budget remains. `senate.gov` 403 and firewall refusal pages fail fast
 * with zero retries (`expectedStatuses: [403]`). Returned snapshots are cloned
 * so callers cannot mutate cached entries.
 *
 * @module services/committee-membership/committee-membership-service
 */

import type { Context } from '@cyanheads/mcp-ts-core';
import {
  JsonRpcErrorCode,
  McpError,
  rateLimited,
  requestCancelled,
  serviceUnavailable,
  timeout,
} from '@cyanheads/mcp-ts-core/errors';
import type { RequestContext } from '@cyanheads/mcp-ts-core/utils';
import {
  BoundedCache,
  defaultIsTransient,
  fetchWithTimeout,
  requestContextService,
  withRetry,
} from '@cyanheads/mcp-ts-core/utils';
import { CALL_BUDGET_MS, readRetryAfter, remainingBudgetMs } from '@/services/call-budget.js';
import { parseHouseMemberDataXml, parseSenateCvcXml, REFUSAL_PAGE_RE } from './parse.js';
import type {
  ChamberCommitteeMembersResult,
  ChamberRoster,
  CommitteeMembershipOptions,
  CommitteeRosterMember,
  MemberCommitteeAssignment,
  MemberCommitteesResult,
  RosterChamber,
  RosterLookupOptions,
} from './types.js';

export const DEFAULT_HOUSE_ROSTER_URL = 'https://clerk.house.gov/xml/lists/MemberData.xml';
export const DEFAULT_SENATE_ROSTER_URL =
  'https://www.senate.gov/legislative/LIS_MEMBER/cvc_member_data.xml';

/** Maximum retained heap bytes across cached chamber rosters. */
export const COMMITTEE_MEMBERSHIP_CACHE_MAX_BYTES = 4 * 1024 * 1024;

/** Cache lifetime for parsed chamber rosters (1 hour). */
export const COMMITTEE_MEMBERSHIP_TTL_MS = 60 * 60 * 1000;

/** Maximum XML response size accepted from either feed (5 MiB). */
export const MAX_ROSTER_RESPONSE_BYTES = 5 * 1024 * 1024;

/** Maximum optional enrichment wait on a cache miss, clamped to the call's remaining budget. */
export const ROSTER_ENRICHMENT_WAIT_MS = 5_000;

const ATTEMPT_TIMEOUT_MS = 10_000;
const MAX_RETRIES = 1;
const BASE_BACKOFF_MS = 500;
const BASE_ROSTER_OVERHEAD_BYTES = 256;
const MAP_ENTRY_OVERHEAD_BYTES = 64;
const ROW_OVERHEAD_BYTES = 96;

const FEED_LABEL: Readonly<Record<RosterChamber, string>> = {
  house: 'House Clerk MemberData.xml',
  senate: 'Senate cvc_member_data.xml',
};

/** Estimate retained heap bytes of a parsed chamber roster for `BoundedCache`. */
export function estimateRosterBytes(roster: ChamberRoster): number {
  let bytes = BASE_ROSTER_OVERHEAD_BYTES + 2 * (roster.asOf?.length ?? 0);
  for (const [code, members] of roster.byCommittee) {
    bytes += MAP_ENTRY_OVERHEAD_BYTES + 2 * code.length;
    for (const m of members) {
      bytes +=
        ROW_OVERHEAD_BYTES +
        2 *
          (m.bioguideId.length +
            m.name.length +
            m.party.length +
            m.state.length +
            m.chamber.length +
            (m.role?.length ?? 0));
    }
  }
  for (const [bioguideId, assignments] of roster.byMember) {
    bytes += MAP_ENTRY_OVERHEAD_BYTES + 2 * bioguideId.length;
    for (const a of assignments) {
      bytes +=
        ROW_OVERHEAD_BYTES +
        2 *
          (a.systemCode.length +
            a.name.length +
            (a.parentSystemCode?.length ?? 0) +
            (a.role?.length ?? 0));
    }
  }
  return bytes;
}

/** Freeze every cached array and row object so internal cache state is immutable. */
function freezeRoster(roster: ChamberRoster): ChamberRoster {
  for (const members of roster.byCommittee.values()) {
    for (const member of members) Object.freeze(member);
    Object.freeze(members);
  }
  for (const assignments of roster.byMember.values()) {
    for (const assignment of assignments) Object.freeze(assignment);
    Object.freeze(assignments);
  }
  return Object.freeze(roster);
}

/** Return an isolated deep copy of a chamber roster (Maps, arrays, and row objects). */
function cloneRoster(roster: ChamberRoster): ChamberRoster {
  const byCommittee = new Map<string, CommitteeRosterMember[]>();
  for (const [code, members] of roster.byCommittee) {
    byCommittee.set(
      code,
      members.map((m) => ({ ...m })),
    );
  }
  const byMember = new Map<string, MemberCommitteeAssignment[]>();
  for (const [bioguideId, assignments] of roster.byMember) {
    byMember.set(
      bioguideId,
      assignments.map((a) => ({ ...a })),
    );
  }
  return {
    chamber: roster.chamber,
    ...(roster.asOf !== undefined ? { asOf: roster.asOf } : {}),
    byCommittee,
    byMember,
  };
}

/**
 * Whether `error` is an operational XML-roster failure that optional enrichment
 * may degrade on. Caller cancellations (`RequestCancelled` / aborted signal)
 * and programmer errors (non-`McpError` or `InternalError`) return `false` and
 * must propagate.
 */
export function isOperationalRosterError(error: unknown, signal?: AbortSignal): error is McpError {
  if (signal?.aborted) return false;
  if (!(error instanceof McpError)) return false;
  return (
    error.code === JsonRpcErrorCode.ServiceUnavailable ||
    error.code === JsonRpcErrorCode.Timeout ||
    error.code === JsonRpcErrorCode.RateLimited
  );
}

/** Client for official House Clerk and Senate committee membership XML feeds. */
export class CommitteeMembershipService {
  private readonly urls: Readonly<Record<RosterChamber, string>>;
  private readonly maxResponseBytes: number;
  private readonly cache: BoundedCache<ChamberRoster>;

  constructor(options?: CommitteeMembershipOptions) {
    this.urls = {
      house: options?.houseUrl ?? DEFAULT_HOUSE_ROSTER_URL,
      senate: options?.senateUrl ?? DEFAULT_SENATE_ROSTER_URL,
    };
    this.maxResponseBytes = options?.maxResponseBytes ?? MAX_ROSTER_RESPONSE_BYTES;
    this.cache = new BoundedCache<ChamberRoster>({
      name: 'committee-membership',
      maxBytes: options?.maxBytes ?? COMMITTEE_MEMBERSHIP_CACHE_MAX_BYTES,
      ttlMs: options?.ttlMs ?? COMMITTEE_MEMBERSHIP_TTL_MS,
      sizeOf: estimateRosterBytes,
      ...(options?.now ? { now: options.now } : {}),
    });
  }

  /**
   * Return an isolated snapshot of one chamber's current committee roster.
   * Serves from cache when fresh; otherwise shares one in-flight load via
   * `BoundedCache.getOrLoad` under a waiter-only wait bounded by
   * `min(remainingBudget, maxWaitMs)`.
   */
  async getRoster(
    chamber: RosterChamber,
    ctx?: Context,
    options?: RosterLookupOptions,
  ): Promise<ChamberRoster> {
    return cloneRoster(await this.loadInternalRoster(chamber, ctx, options));
  }

  /**
   * Look up one committee's members in `chamber`'s roster, returning freshly
   * cloned rows or `undefined` when the committee is absent from the feed.
   */
  async getCommitteeMembers(
    chamber: RosterChamber,
    systemCode: string,
    ctx?: Context,
    options?: RosterLookupOptions,
  ): Promise<ChamberCommitteeMembersResult> {
    const roster = await this.loadInternalRoster(chamber, ctx, options);
    const members = roster.byCommittee.get(systemCode.toLowerCase());
    return {
      ...(roster.asOf !== undefined ? { asOf: roster.asOf } : {}),
      members: members ? members.map((m) => ({ ...m })) : undefined,
    };
  }

  /**
   * Look up one member's committee assignments in `chamber`'s roster
   * (case-insensitive `bioguideId`), returning freshly cloned assignments
   * (`[]` for active in-roster zero-assignment members) or `undefined` when
   * absent from the feed.
   */
  async getMemberCommittees(
    chamber: RosterChamber,
    bioguideId: string,
    ctx?: Context,
    options?: RosterLookupOptions,
  ): Promise<MemberCommitteesResult> {
    const roster = await this.loadInternalRoster(chamber, ctx, options);
    const assignments = roster.byMember.get(bioguideId.toUpperCase());
    return {
      ...(roster.asOf !== undefined ? { asOf: roster.asOf } : {}),
      committees: assignments ? assignments.map((a) => ({ ...a })) : undefined,
    };
  }

  private async loadInternalRoster(
    chamber: RosterChamber,
    ctx: Context | undefined,
    options: RosterLookupOptions | undefined,
  ): Promise<ChamberRoster> {
    const callerSignal = ctx?.signal;
    if (callerSignal?.aborted) {
      throw requestCancelled(`The ${FEED_LABEL[chamber]} lookup was cancelled.`);
    }

    const cached = this.cache.get(chamber);
    if (cached !== undefined) return cached;

    const requestedWaitMs = options?.maxWaitMs ?? ROSTER_ENRICHMENT_WAIT_MS;
    const remainingMs = remainingBudgetMs(ctx);
    const waitMs =
      remainingMs === undefined ? requestedWaitMs : Math.min(remainingMs, requestedWaitMs);
    if (!(waitMs > 0)) {
      throw timeout(
        `${FEED_LABEL[chamber]} was not requested because no enrichment wait time remained.`,
        { reason: 'upstream_timeout', retryable: true },
      );
    }

    const waiter = new AbortController();
    let waitTimedOut = false;
    const onCallerAbort = (): void => {
      waiter.abort(callerSignal?.reason);
    };
    callerSignal?.addEventListener('abort', onCallerAbort, { once: true });
    const timer = setTimeout(() => {
      waitTimedOut = true;
      waiter.abort(new DOMException('Roster enrichment wait timed out.', 'TimeoutError'));
    }, waitMs);

    try {
      return await this.cache.getOrLoad(
        chamber,
        (loadSignal) => this.fetchAndParse(chamber, loadSignal),
        { signal: waiter.signal },
      );
    } catch (error) {
      if (error instanceof McpError && error.code === JsonRpcErrorCode.RequestCancelled) {
        throw error;
      }
      if (callerSignal?.aborted) {
        throw requestCancelled(`The ${FEED_LABEL[chamber]} lookup was cancelled.`, undefined, {
          cause: error,
        });
      }
      if (waitTimedOut || waiter.signal.aborted) {
        throw timeout(
          `${FEED_LABEL[chamber]} did not arrive within the enrichment wait timeout.`,
          { reason: 'upstream_timeout', retryable: true },
          { cause: error },
        );
      }
      throw error;
    } finally {
      clearTimeout(timer);
      callerSignal?.removeEventListener('abort', onCallerAbort);
    }
  }

  private fetchAndParse(chamber: RosterChamber, loadSignal: AbortSignal): Promise<ChamberRoster> {
    const operation = `CommitteeMembershipService GET ${chamber}`;
    const requestContext = requestContextService.createRequestContext({ operation });

    return withRetry(
      ({ signal: attemptSignal, remainingMs }) =>
        this.fetchOnce(
          chamber,
          requestContext,
          attemptSignal,
          Math.min(ATTEMPT_TIMEOUT_MS, remainingMs),
        ),
      {
        operation,
        context: requestContext,
        signal: loadSignal,
        deadlineMs: CALL_BUDGET_MS,
        maxRetries: MAX_RETRIES,
        baseDelayMs: BASE_BACKOFF_MS,
        isTransient: (error: unknown) =>
          !(error instanceof McpError && error.code === JsonRpcErrorCode.RateLimited) &&
          defaultIsTransient(error),
      },
    );
  }

  private async fetchOnce(
    chamber: RosterChamber,
    requestContext: RequestContext,
    attemptSignal: AbortSignal,
    timeoutMs: number,
  ): Promise<ChamberRoster> {
    let response: Response;
    try {
      response = await fetchWithTimeout(this.urls[chamber], timeoutMs, requestContext, {
        headers: { Accept: 'application/xml, text/xml, */*' },
        signal: attemptSignal,
        expectedStatuses: chamber === 'senate' ? [403] : [],
      });
    } catch (error) {
      throw this.classifyFetchError(chamber, error, attemptSignal);
    }

    const xml = await this.readBoundedText(response, chamber, attemptSignal);
    if (chamber === 'senate' && REFUSAL_PAGE_RE.test(xml)) {
      throw serviceUnavailable(
        'senate.gov refused the request for Senate cvc_member_data.xml (it answered with its firewall page).',
        { reason: 'upstream_error', retryable: false, refused: true },
      );
    }

    try {
      const parsed = chamber === 'house' ? parseHouseMemberDataXml(xml) : parseSenateCvcXml(xml);
      return freezeRoster(parsed);
    } catch (error) {
      throw serviceUnavailable(
        `${FEED_LABEL[chamber]} could not be parsed as a complete committee roster.`,
        { reason: 'upstream_error', retryable: false },
        { cause: error },
      );
    }
  }

  private classifyFetchError(
    chamber: RosterChamber,
    error: unknown,
    attemptSignal: AbortSignal,
  ): unknown {
    if (
      attemptSignal.aborted ||
      (error instanceof McpError && error.code === JsonRpcErrorCode.RequestCancelled)
    ) {
      return error;
    }
    const mcp = error instanceof McpError ? error : undefined;
    const status = typeof mcp?.data?.status === 'number' ? mcp.data.status : undefined;
    const retryAfter = readRetryAfter(mcp);

    if (chamber === 'senate' && status === 403) {
      return serviceUnavailable(
        'senate.gov refused the request for Senate cvc_member_data.xml (HTTP 403).',
        { reason: 'upstream_error', retryable: false, status: 403 },
        { cause: error },
      );
    }
    if (mcp?.code === JsonRpcErrorCode.RateLimited || status === 429) {
      return rateLimited(
        `${FEED_LABEL[chamber]} rate-limited the request (HTTP 429).`,
        {
          reason: 'rate_limited',
          status: 429,
          ...(retryAfter !== undefined ? { retryAfter } : {}),
        },
        { cause: error },
      );
    }
    if (status !== undefined && status >= 400 && status < 500 && status !== 408 && status !== 425) {
      return serviceUnavailable(
        `${FEED_LABEL[chamber]} returned HTTP ${status}.`,
        { reason: 'upstream_error', retryable: false, status },
        { cause: error },
      );
    }
    if (mcp?.code === JsonRpcErrorCode.Timeout) {
      return timeout(
        `${FEED_LABEL[chamber]} timed out.`,
        {
          reason: 'upstream_timeout',
          retryable: true,
          ...(status !== undefined ? { status } : {}),
          ...(retryAfter !== undefined ? { retryAfter } : {}),
        },
        { cause: error },
      );
    }
    return serviceUnavailable(
      `${FEED_LABEL[chamber]} is temporarily unavailable.`,
      {
        reason: 'upstream_error',
        ...(status !== undefined ? { status } : {}),
        ...(retryAfter !== undefined ? { retryAfter } : {}),
        ...(mcp?.data?.retryable === false ? { retryable: false } : {}),
      },
      { cause: error },
    );
  }

  private async readBoundedText(
    response: Response,
    chamber: RosterChamber,
    attemptSignal: AbortSignal,
  ): Promise<string> {
    const contentLengthHeader = response.headers.get('content-length');
    if (contentLengthHeader !== null) {
      const advertised = Number(contentLengthHeader);
      if (Number.isFinite(advertised) && advertised > this.maxResponseBytes) {
        await response.body?.cancel().catch(() => undefined);
        throw serviceUnavailable(
          `${FEED_LABEL[chamber]} exceeded the ${this.maxResponseBytes}-byte response ceiling.`,
          { reason: 'upstream_error', retryable: false, maxBytes: this.maxResponseBytes },
        );
      }
    }

    const reader = response.body?.getReader();
    if (!reader) {
      const text = await response.text();
      if (new TextEncoder().encode(text).byteLength > this.maxResponseBytes) {
        throw serviceUnavailable(
          `${FEED_LABEL[chamber]} exceeded the ${this.maxResponseBytes}-byte response ceiling.`,
          { reason: 'upstream_error', retryable: false, maxBytes: this.maxResponseBytes },
        );
      }
      return text;
    }

    const decoder = new TextDecoder('utf-8');
    const chunks: string[] = [];
    let bytesRead = 0;

    for (;;) {
      let chunk: Awaited<ReturnType<typeof reader.read>>;
      try {
        chunk = await reader.read();
      } catch (error) {
        if (
          attemptSignal.aborted ||
          (error instanceof McpError && error.code === JsonRpcErrorCode.RequestCancelled)
        ) {
          throw error;
        }
        throw serviceUnavailable(
          `${FEED_LABEL[chamber]} response ended before the XML body completed.`,
          { reason: 'upstream_error' },
          { cause: error },
        );
      }
      if (chunk.done) break;
      if (!chunk.value) continue;
      bytesRead += chunk.value.byteLength;
      if (bytesRead > this.maxResponseBytes) {
        await reader.cancel().catch(() => undefined);
        throw serviceUnavailable(
          `${FEED_LABEL[chamber]} exceeded the ${this.maxResponseBytes}-byte response ceiling.`,
          { reason: 'upstream_error', retryable: false, maxBytes: this.maxResponseBytes },
        );
      }
      chunks.push(decoder.decode(chunk.value, { stream: true }));
    }

    chunks.push(decoder.decode());
    return chunks.join('');
  }
}

let _service: CommitteeMembershipService | undefined;

/** Initialize the process-wide `CommitteeMembershipService` singleton inside `createApp()` `setup()`. */
export function initCommitteeMembership(options?: CommitteeMembershipOptions): void {
  _service = new CommitteeMembershipService(options);
}

/** Return the `CommitteeMembershipService` singleton, lazy-initializing with defaults if needed. */
export function getCommitteeMembership(): CommitteeMembershipService {
  if (!_service) _service = new CommitteeMembershipService();
  return _service;
}
