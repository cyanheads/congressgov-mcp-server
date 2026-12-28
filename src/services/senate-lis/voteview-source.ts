/**
 * @fileoverview Voteview's per-congress House and Senate roll call CSV source.
 *
 * Voteview (UCLA) publishes each congress and chamber as three CSV files —
 * `{H,S}{congress}_rollcalls.csv`, `{H,S}{congress}_votes.csv`, and
 * `{H,S}{congress}_members.csv`. This source serves:
 * - Senate LIS fallback (`sessionVotes`, `rollCallVote`) when senate.gov cannot answer
 * - Standalone `members` (`S{congress}_members.csv`) for Senate LIS bioguideId / DW-NOMINATE enrichment
 * - Standalone `rollcalls` (`H{congress}_rollcalls.csv`) for House `list` question/title enrichment (#166)
 * - Full per-congress data (`fetchCongressData`) for both chambers' `list` member-position & `againstParty` enrichment (#165)
 *
 * All entries share one `@cyanheads/mcp-ts-core/utils` `BoundedCache` (`name: 'voteview'`,
 * 16 MiB, 1 h TTL) with single-flight waiter-only abort, bidirectional reuse across
 * standalone components and full-congress loads (zero duplicate file fetches), and
 * immediate discard of raw `votes.csv` text on parse.
 *
 * @module services/senate-lis/voteview-source
 */

import type { Context } from '@cyanheads/mcp-ts-core';
import {
  JsonRpcErrorCode,
  McpError,
  notFound,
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
import {
  CALL_BUDGET_MS,
  readRetryAfter,
  remainingBudgetMs,
  withCallBudget,
} from '@/services/call-budget.js';
import { currentCongressNumber, ordinal } from '@/utils/congress-calendar.js';
import type {
  ParsedRollCallVote,
  SenateVoteSource,
  SenateVoteSummary,
  VoteviewAttribution,
  VoteviewChamber,
} from './types.js';
import {
  latestVoteviewRollCall,
  parseVoteviewCongressFromParsed,
  parseVoteviewMembers,
  parseVoteviewRollcalls,
  type VoteviewCongress,
  type VoteviewMembers,
  type VoteviewRollCall,
  type VoteviewRollcalls,
  voteviewRollCallVote,
  voteviewSessionVotes,
} from './voteview-parse.js';

const DEFAULT_BASE_URL = 'https://voteview.com/static/data/out';

/** Voteview's home page, shared by `source`, `scoreSource`, and `enrichmentSource` attribution. */
export const VOTEVIEW_URL = 'https://voteview.com/';

/** The citation Voteview asks for on its data page (voteview.com/data, 2026-11-04). */
export const VOTEVIEW_CITATION =
  'Lewis, Jeffrey B., Keith Poole, Howard Rosenthal, Adam Boche, Aaron Rudkin, and Luke Sonnet (2026). Voteview: Congressional Roll-Call Votes Database. https://voteview.com/';

/**
 * Voteview rewrites its files in a batch after a day's votes (the 2026-09-30
 * votes were in files modified 2026-10-01 07:01 UTC), so an hour-old copy is at
 * most an hour behind Voteview itself.
 */
const CACHE_TTL_MS = 60 * 60 * 1000;

/**
 * A parsed recent congress keeps ~1.2–2.6 MiB alive by its `retainedBytes`
 * account (discarding raw `votes.csv` immediately after parsing), so 16 MiB
 * holds several active congresses across both chambers.
 */
export const VOTEVIEW_CACHE_MAX_BYTES = 16 * 1024 * 1024;

/** Maximum wait for optional Voteview enrichment (unfiltered LIS `members` and House `list` #166). */
export const ENRICHMENT_TIMEOUT_MS = 5_000;

/** Mirrors `BoundedCache`'s per-entry bookkeeping charge (`200 + 2 * key.length`). */
const BOUNDED_CACHE_ENTRY_OVERHEAD = 200;

/** One file's whole exchange; the 119th's 2.6 MB votes file took 0.5 s on 2026-11-04. */
const FILE_TIMEOUT_MS = 20_000;
const MAX_ATTEMPTS = 2;
const BASE_BACKOFF_MS = 1000;

export const UNAVAILABLE_RECOVERY = {
  hint: "Retry after a short delay; House votes (chamber 'house') are unaffected.",
} as const;
const RATE_LIMITED_RECOVERY = {
  hint: "Follow Retry-After when supplied, otherwise wait before retrying; House votes (chamber 'house') are unaffected.",
} as const;
const LIST_RECOVERY = {
  hint: "Use operation 'list' with chamber 'senate' to see the Senate votes Voteview has for the congress and session, then retry.",
} as const;
const CROSSWALK_RECOVERY = {
  hint: 'Retry using stateCode (optionally with party) to find the senator by name in the returned rows, or retry later.',
} as const;
const CROSSWALK_RATE_LIMITED_RECOVERY = {
  hint: 'Follow Retry-After when supplied, or retry using stateCode (optionally with party) to find the senator by name in the returned rows.',
} as const;
const MEMBER_LIST_RECOVERY = {
  hint: "Omit bioguideId to browse session votes without per-member positions, or use operation 'members' for one roll call at a time.",
} as const;
const MEMBER_LIST_RATE_LIMITED_RECOVERY = {
  hint: 'Follow Retry-After when supplied, or omit bioguideId to browse session votes without per-member positions.',
} as const;
const ROLLCALL_ENRICHMENT_RECOVERY = {
  hint: 'Retry after a short delay; House roll call rows are returned from Congress.gov without question or title.',
} as const;

/** Marks parse-format errors thrown by CSV parsers without matching message text. */
const malformedErrors = new WeakSet<Error>();

type FileKind = 'members' | 'rollcalls' | 'votes';
type CongressKey = `c:${VoteviewChamber}:${number}`;
type MembersKey = `m:${VoteviewChamber}:${number}`;
type RollcallsKey = `r:${VoteviewChamber}:${number}`;
type CacheKey = CongressKey | MembersKey | RollcallsKey;
type Settled<T> = { ok: true; value: T } | { ok: false; error: unknown };

interface LoadedMembers {
  readonly data: VoteviewMembers;
  readonly kind: 'members';
  readonly loadedAt: number;
  readonly persist: boolean;
}

interface LoadedRollcalls {
  readonly data: VoteviewRollcalls;
  readonly kind: 'rollcalls';
  readonly loadedAt: number;
  readonly persist: boolean;
}

interface LoadedCongress {
  readonly data: VoteviewCongress;
  readonly kind: 'congress';
  readonly loadedAt: number;
  readonly members: VoteviewMembers;
  readonly persist: boolean;
  readonly rollcalls: VoteviewRollcalls;
}

type CacheEntry = LoadedCongress | LoadedMembers | LoadedRollcalls;

interface InFlightComponents {
  members?: LoadedMembers;
  rollcalls?: LoadedRollcalls;
}

export interface VoteviewWaitOptions {
  /**
   * Maximum milliseconds this caller will wait on an uncached load, clamped to
   * the call's remaining budget. Skips fetching when `<= 0` ms remain. Omit to
   * wait under the full remaining call budget.
   */
  maxWaitMs?: number;
}

export type VoteviewMembersOptions = VoteviewWaitOptions;

export interface VoteviewVoteParams {
  congress: number;
  session: number;
  voteNumber: number;
}

function chamberPrefix(chamber: VoteviewChamber): 'H' | 'S' {
  return chamber === 'house' ? 'H' : 'S';
}

function chamberLabel(chamber: VoteviewChamber): 'House' | 'Senate' {
  return chamber === 'house' ? 'House' : 'Senate';
}

function congressKey(chamber: VoteviewChamber, congress: number): CongressKey {
  return `c:${chamber}:${congress}`;
}

function membersKey(chamber: VoteviewChamber, congress: number): MembersKey {
  return `m:${chamber}:${congress}`;
}

function rollcallsKey(chamber: VoteviewChamber, congress: number): RollcallsKey {
  return `r:${chamber}:${congress}`;
}

function congressCancelMessage(chamber: VoteviewChamber): string {
  return `The wait for Voteview's ${chamberLabel(chamber)} vote files was cancelled.`;
}

function membersCancelMessage(chamber: VoteviewChamber): string {
  return `The wait for Voteview's ${chamberLabel(chamber)} members file was cancelled.`;
}

function rollcallsCancelMessage(chamber: VoteviewChamber): string {
  return `The wait for Voteview's ${chamberLabel(chamber)} roll calls file was cancelled.`;
}

/** Build standard Voteview attribution (`source` or `enrichmentSource`) for a congress. */
export function voteviewAttribution(
  congress: number,
  latest: Pick<VoteviewRollCall, 'session' | 'voteNumber' | 'date'>,
): VoteviewAttribution {
  return {
    name: 'Voteview',
    url: VOTEVIEW_URL,
    congress,
    latestVote: { session: latest.session, voteNumber: latest.voteNumber, date: latest.date },
    citation: VOTEVIEW_CITATION,
  };
}

export class VoteviewSource {
  private readonly baseUrl: string;
  private readonly maxBytes: number;
  private readonly cache: BoundedCache<CacheEntry>;
  /**
   * Count of active standalone `members` / `rollcalls` waiters per key. A
   * component started solely for a full-congress load does not persist on its
   * own unless a standalone waiter also demanded it (so a failed or oversized
   * congress load never leaves orphan partial entries in the cache).
   */
  private readonly standaloneWaiters = new Map<MembersKey | RollcallsKey, number>();
  /**
   * Components already resolved inside an in-flight full-congress load while
   * `votes.csv` is still downloading, so an arriving standalone caller reuses
   * them immediately with zero extra fetches.
   */
  private readonly inFlightComponents = new Map<CongressKey, InFlightComponents>();

  constructor(maxBytes: number = VOTEVIEW_CACHE_MAX_BYTES, baseUrl: string = DEFAULT_BASE_URL) {
    this.maxBytes = maxBytes;
    this.baseUrl = baseUrl.replace(/\/$/, '');
    this.cache = new BoundedCache<CacheEntry>({
      name: 'voteview',
      maxBytes,
      ttlMs: (entry) =>
        entry.persist ? Math.max(0, CACHE_TTL_MS - (Date.now() - entry.loadedAt)) : 0,
      sizeOf: (entry) => entry.data.retainedBytes,
    });
  }

  /**
   * A Senate session's votes, ascending by vote number (LIS fallback path).
   *
   * @throws {McpError} `NotFound` when Voteview has no vote for the session.
   */
  async sessionVotes(
    congress: number,
    session: number,
    ctx: Context | undefined,
    signal: AbortSignal | undefined,
  ): Promise<{ votes: SenateVoteSummary[]; source: SenateVoteSource }> {
    const { votes, source } = await this.sessionVotesWithCongress(congress, session, ctx, signal);
    return { votes, source };
  }

  /**
   * Like `sessionVotes`, also returning the loaded `VoteviewCongress` so a
   * Senate LIS-fallback `list` call with `bioguideId` reuses the parsed record
   * directly even if the congress exceeded `maxBytes`.
   */
  async sessionVotesWithCongress(
    congress: number,
    session: number,
    ctx: Context | undefined,
    signal: AbortSignal | undefined,
  ): Promise<{
    votes: SenateVoteSummary[];
    source: SenateVoteSource;
    congressData: VoteviewCongress;
  }> {
    const data = await this.loadCongress('senate', congress, ctx, signal, UNAVAILABLE_RECOVERY);
    const latest = latestVoteviewRollCall(data);
    const votes = voteviewSessionVotes(data, session);
    if (!latest || votes.length === 0) {
      throw notFound(
        `No Senate roll call votes for the ${ordinal(congress)} Congress, session ${session} are in Voteview, which serves Senate votes while the Senate LIS feed can't be read. ${latestClause(data)}`,
        {
          congress,
          session,
          ...(latest ? { latestVote: latestVoteOf(latest) } : {}),
          reason: 'not_found',
          recovery: LIST_RECOVERY,
        },
      );
    }
    return { votes, source: voteviewAttribution(data.congress, latest), congressData: data };
  }

  /**
   * One Senate vote and its roster (LIS fallback path).
   *
   * @throws {McpError} `NotFound` when the vote is not in Voteview — after its
   * latest vote, or past the end of its session.
   */
  async rollCallVote(
    params: VoteviewVoteParams,
    ctx: Context | undefined,
    signal: AbortSignal | undefined,
  ): Promise<ParsedRollCallVote & { source: SenateVoteSource }> {
    const data = await this.loadCongress(
      'senate',
      params.congress,
      ctx,
      signal,
      UNAVAILABLE_RECOVERY,
    );
    const latest = latestVoteviewRollCall(data);
    const found = voteviewRollCallVote(data, params.session, params.voteNumber);
    if (found && latest) {
      return { ...found, source: voteviewAttribution(data.congress, latest) };
    }

    const afterLatest =
      !latest ||
      params.session > latest.session ||
      (params.session === latest.session && params.voteNumber > latest.voteNumber);
    const sessionEnd = data.rollCalls.findLast((r) => r.session === params.session)?.voteNumber;
    const where = `Senate roll call vote ${params.voteNumber} of the ${ordinal(params.congress)} Congress, session ${params.session}`;
    throw notFound(
      afterLatest || sessionEnd === undefined
        ? `${where} is not in Voteview, which serves Senate votes while the Senate LIS feed can't be read. ${latestClause(data)}`
        : `${where} was not found; in Voteview, which serves Senate votes while the Senate LIS feed can't be read, session ${params.session} runs through vote ${sessionEnd}.`,
      {
        ...params,
        ...(latest ? { latestVote: latestVoteOf(latest) } : {}),
        reason: 'not_found',
        recovery: LIST_RECOVERY,
      },
    );
  }

  /**
   * One congress's parsed Senate members file (`S{congress}_members.csv`), shared
   * bidirectionally with `fetchCongress` (cached and in-flight) without pulling
   * `rollcalls` or `votes`.
   */
  members(
    congress: number,
    ctx: Context | undefined,
    signal: AbortSignal | undefined,
    options?: VoteviewMembersOptions,
  ): Promise<VoteviewMembers> {
    return this.fetchMembers('senate', congress, ctx, signal, options);
  }

  /**
   * One congress's parsed `{H,S}{congress}_members.csv`, shared bidirectionally
   * with full-congress loads.
   *
   * @throws {McpError} `RequestCancelled` on caller abort, `RateLimited` on 429,
   * `Timeout` (`upstream_timeout`) on budget/wait expiry, or `ServiceUnavailable`
   * (`upstream_error`, `retryable: false` on 404 or malformed CSV).
   */
  async fetchMembers(
    chamber: VoteviewChamber,
    congress: number,
    ctx: Context | undefined,
    signal: AbortSignal | undefined,
    options?: VoteviewWaitOptions,
  ): Promise<VoteviewMembers> {
    const cancelMsg = membersCancelMessage(chamber);
    if (signal?.aborted) throw requestCancelled(cancelMsg);

    const cKey = congressKey(chamber, congress);
    const mKey = membersKey(chamber, congress);
    const full = this.cache.get(cKey);
    if (full?.kind === 'congress') return full.members;
    const standalone = this.cache.get(mKey);
    if (standalone?.kind === 'members') return standalone.data;

    const inFlight = this.inFlightComponents.get(cKey)?.members;
    if (inFlight && Date.now() - inFlight.loadedAt < CACHE_TTL_MS) {
      this.storeStandaloneIfFresh(cKey, mKey, { ...inFlight, persist: true });
      return inFlight.data;
    }

    const entry = await this.waitStandalone(
      mKey,
      (loadSignal) => this.fetchMembersEntry(chamber, congress, mKey, loadSignal),
      {
        ctx,
        signal,
        maxWaitMs: options?.maxWaitMs,
        cancelMessage: cancelMsg,
        operation: `VoteviewSource wait ${chamberPrefix(chamber)}${congress} members`,
        request: `the ${chamberLabel(chamber)} members file for the ${ordinal(congress)} Congress`,
        recovery: CROSSWALK_RECOVERY,
        noTimeMessage: `Voteview's members file for the ${ordinal(congress)} Congress was not requested because no enrichment wait time remained.`,
        waitExpiredMessage: `Voteview's members file for the ${ordinal(congress)} Congress did not arrive within the enrichment wait timeout.`,
        translateError: (error) => toCrosswalkError(error, congress),
      },
    );
    return entry.data;
  }

  /**
   * One congress's parsed `{H,S}{congress}_rollcalls.csv` (~150–380 KB, never
   * `votes.csv`), reused from cached or in-flight full-congress data without
   * re-fetching.
   */
  async fetchRollcalls(
    chamber: VoteviewChamber,
    congress: number,
    ctx: Context | undefined,
    signal: AbortSignal | undefined,
    options?: VoteviewWaitOptions,
  ): Promise<VoteviewRollcalls> {
    const cancelMsg = rollcallsCancelMessage(chamber);
    if (signal?.aborted) throw requestCancelled(cancelMsg);

    const cKey = congressKey(chamber, congress);
    const rKey = rollcallsKey(chamber, congress);
    const full = this.cache.get(cKey);
    if (full?.kind === 'congress') return full.rollcalls;
    const standalone = this.cache.get(rKey);
    if (standalone?.kind === 'rollcalls') return standalone.data;

    const inFlight = this.inFlightComponents.get(cKey)?.rollcalls;
    if (inFlight && Date.now() - inFlight.loadedAt < CACHE_TTL_MS) {
      this.storeStandaloneIfFresh(cKey, rKey, { ...inFlight, persist: true });
      return inFlight.data;
    }

    const entry = await this.waitStandalone(
      rKey,
      (loadSignal) => this.fetchRollcallsEntry(chamber, congress, rKey, loadSignal),
      {
        ctx,
        signal,
        maxWaitMs: options?.maxWaitMs,
        cancelMessage: cancelMsg,
        operation: `VoteviewSource wait ${chamberPrefix(chamber)}${congress} rollcalls`,
        request: `the ${chamberLabel(chamber)} roll calls file for the ${ordinal(congress)} Congress`,
        recovery: ROLLCALL_ENRICHMENT_RECOVERY,
        noTimeMessage: `Voteview's ${chamberLabel(chamber)} roll calls file for the ${ordinal(congress)} Congress was not requested because no enrichment wait time remained.`,
        waitExpiredMessage: `Voteview's ${chamberLabel(chamber)} roll calls file for the ${ordinal(congress)} Congress did not arrive within the enrichment wait timeout.`,
        translateError: (error) => error,
      },
    );
    return entry.data;
  }

  /**
   * Full per-congress House or Senate data (`{rollcalls, members, votes}`) under
   * the full remaining 50 s call budget for `#165` `list` + `bioguideId`, failing
   * closed with member-list error wording (distinct from Senate LIS fallback).
   */
  fetchCongressData(
    chamber: VoteviewChamber,
    congress: number,
    ctx: Context | undefined,
    signal: AbortSignal | undefined,
  ): Promise<VoteviewCongress> {
    return this.loadCongress(chamber, congress, ctx, signal, MEMBER_LIST_RECOVERY, (error) =>
      toMemberListError(error, chamber, congress),
    );
  }

  private async loadCongress(
    chamber: VoteviewChamber,
    congress: number,
    ctx: Context | undefined,
    signal: AbortSignal | undefined,
    recovery: { hint: string },
    translateError?: (error: unknown) => unknown,
  ): Promise<VoteviewCongress> {
    const cKey = congressKey(chamber, congress);
    const cached = this.cache.get(cKey);
    if (cached?.kind === 'congress') return cached.data;
    const operation = `VoteviewSource wait ${chamberPrefix(chamber)}${congress}`;
    /**
     * Only the wait runs under the budget. The load's own failure is rethrown
     * after it, untouched: inside the budget's ladder, a Voteview attempt timeout
     * in its cause chain would read as the budget running out.
     */
    const outcome = await withCallBudget<Settled<CacheEntry>>(
      async (attempt) => {
        try {
          const entry = await this.cache.getOrLoad(
            cKey,
            (loadSignal) => this.fetchCongressEntry(chamber, congress, cKey, loadSignal),
            { signal: attempt.signal },
          );
          return { ok: true, value: entry };
        } catch (error) {
          if (attempt.signal.aborted) {
            if (signal?.aborted) throw requestCancelled(congressCancelMessage(chamber));
            throw error;
          }
          return { ok: false, error };
        }
      },
      {
        call: ctx,
        /** The wait has no timeout of its own: the call's budget is what bounds it. */
        attemptTimeoutMs: CALL_BUDGET_MS,
        upstream: 'Voteview',
        request: `the ${chamberLabel(chamber)} vote files for the ${ordinal(congress)} Congress`,
        recovery,
        operation,
        context: this.requestContext(ctx, operation),
        maxRetries: 0,
        ...(signal ? { signal } : {}),
      },
    );
    if (!outcome.ok) throw translateError ? translateError(outcome.error) : outcome.error;
    return (outcome.value as LoadedCongress).data;
  }

  private async waitStandalone<T extends LoadedMembers | LoadedRollcalls>(
    key: MembersKey | RollcallsKey,
    loader: (signal: AbortSignal) => Promise<T>,
    opts: {
      ctx: Context | undefined;
      signal: AbortSignal | undefined;
      maxWaitMs: number | undefined;
      cancelMessage: string;
      operation: string;
      request: string;
      recovery: { hint: string };
      noTimeMessage: string;
      waitExpiredMessage: string;
      translateError: (error: unknown) => unknown;
    },
  ): Promise<T> {
    if (opts.maxWaitMs !== undefined) {
      const remainingMs = remainingBudgetMs(opts.ctx);
      const waitMs =
        remainingMs === undefined ? opts.maxWaitMs : Math.min(remainingMs, opts.maxWaitMs);
      if (!(waitMs > 0)) {
        throw timeout(opts.noTimeMessage, {
          reason: 'upstream_timeout',
          retryable: true,
          recovery: opts.recovery,
        });
      }
      const waiter = new AbortController();
      const onCallerAbort = () => waiter.abort(opts.signal?.reason);
      opts.signal?.addEventListener('abort', onCallerAbort, { once: true });
      const timer = setTimeout(
        () => waiter.abort(new DOMException('Enrichment wait timed out.', 'TimeoutError')),
        waitMs,
      );
      this.addStandaloneWaiter(key);
      try {
        return (await this.cache.getOrLoad(key, loader, { signal: waiter.signal })) as T;
      } catch (error) {
        if (opts.signal?.aborted) throw requestCancelled(opts.cancelMessage);
        if (waiter.signal.aborted) {
          throw timeout(
            opts.waitExpiredMessage,
            { reason: 'upstream_timeout', retryable: true, recovery: opts.recovery },
            { cause: error },
          );
        }
        throw opts.translateError(error);
      } finally {
        this.releaseStandaloneWaiter(key);
        clearTimeout(timer);
        opts.signal?.removeEventListener('abort', onCallerAbort);
      }
    }

    this.addStandaloneWaiter(key);
    try {
      const outcome = await withCallBudget<Settled<CacheEntry>>(
        async (attempt) => {
          try {
            const value = await this.cache.getOrLoad(key, loader, { signal: attempt.signal });
            return { ok: true, value };
          } catch (error) {
            if (attempt.signal.aborted) {
              if (opts.signal?.aborted) throw requestCancelled(opts.cancelMessage);
              throw error;
            }
            return { ok: false, error };
          }
        },
        {
          call: opts.ctx,
          attemptTimeoutMs: CALL_BUDGET_MS,
          upstream: 'Voteview',
          request: opts.request,
          recovery: opts.recovery,
          operation: opts.operation,
          context: this.requestContext(opts.ctx, opts.operation),
          maxRetries: 0,
          ...(opts.signal ? { signal: opts.signal } : {}),
        },
      );
      if (!outcome.ok) throw opts.translateError(outcome.error);
      return outcome.value as T;
    } finally {
      this.releaseStandaloneWaiter(key);
    }
  }

  private addStandaloneWaiter(key: MembersKey | RollcallsKey): void {
    this.standaloneWaiters.set(key, (this.standaloneWaiters.get(key) ?? 0) + 1);
  }

  private releaseStandaloneWaiter(key: MembersKey | RollcallsKey): void {
    const next = (this.standaloneWaiters.get(key) ?? 1) - 1;
    if (next <= 0) this.standaloneWaiters.delete(key);
    else this.standaloneWaiters.set(key, next);
  }

  private hasStandaloneWaiter(key: MembersKey | RollcallsKey): boolean {
    return (this.standaloneWaiters.get(key) ?? 0) > 0;
  }

  private fitsInCache(key: CacheKey, retainedBytes: number): boolean {
    return (
      BOUNDED_CACHE_ENTRY_OVERHEAD + 2 * key.length + Math.ceil(retainedBytes) <= this.maxBytes
    );
  }

  private storeStandaloneIfFresh(
    cKey: CongressKey,
    key: MembersKey | RollcallsKey,
    entry: LoadedMembers | LoadedRollcalls,
  ): void {
    const full = this.cache.get(cKey);
    if (full?.kind === 'congress' && full.loadedAt >= entry.loadedAt) return;
    this.cache.set(key, entry);
  }

  private async fetchMembersEntry(
    chamber: VoteviewChamber,
    congress: number,
    mKey: MembersKey,
    signal: AbortSignal,
  ): Promise<LoadedMembers> {
    const text = await this.fetchFile(chamber, congress, 'members', signal);
    let members: VoteviewMembers;
    try {
      members = parseVoteviewMembers(text, chamber);
    } catch (error) {
      throw malformedVoteviewError(chamber, congress, error);
    }
    return {
      kind: 'members',
      data: members,
      loadedAt: Date.now(),
      persist: this.hasStandaloneWaiter(mKey),
    };
  }

  private async fetchRollcallsEntry(
    chamber: VoteviewChamber,
    congress: number,
    rKey: RollcallsKey,
    signal: AbortSignal,
  ): Promise<LoadedRollcalls> {
    const text = await this.fetchFile(chamber, congress, 'rollcalls', signal);
    let rollcalls: VoteviewRollcalls;
    try {
      rollcalls = parseVoteviewRollcalls(congress, text, chamber);
    } catch (error) {
      throw malformedVoteviewError(chamber, congress, error);
    }
    return {
      kind: 'rollcalls',
      data: rollcalls,
      loadedAt: Date.now(),
      persist: this.hasStandaloneWaiter(rKey),
    };
  }

  /**
   * Fetch a congress's files together (reusing cached or in-flight `rollcalls`
   * and `members`), parse `votes.csv` in one pass, and discard `votes.csv` text.
   * A sibling failure aborts the other files via a linked controller without
   * disturbing any standalone waiter still sharing `members` or `rollcalls`.
   */
  private async fetchCongressEntry(
    chamber: VoteviewChamber,
    congress: number,
    cKey: CongressKey,
    signal: AbortSignal,
  ): Promise<LoadedCongress> {
    const rKey = rollcallsKey(chamber, congress);
    const mKey = membersKey(chamber, congress);
    const components: InFlightComponents = {};
    this.inFlightComponents.set(cKey, components);

    const sibling = new AbortController();
    const linked = AbortSignal.any([signal, sibling.signal]);

    const rollcallsPromise = (
      this.cache.getOrLoad(
        rKey,
        (loadSignal) => this.fetchRollcallsEntry(chamber, congress, rKey, loadSignal),
        { signal: linked },
      ) as Promise<LoadedRollcalls>
    ).then((loaded) => {
      components.rollcalls = loaded;
      return loaded;
    });

    const membersPromise = (
      this.cache.getOrLoad(
        mKey,
        (loadSignal) => this.fetchMembersEntry(chamber, congress, mKey, loadSignal),
        { signal: linked },
      ) as Promise<LoadedMembers>
    ).then((loaded) => {
      components.members = loaded;
      return loaded;
    });

    const votesPromise = this.fetchFile(chamber, congress, 'votes', linked);

    let loadedRollcalls: LoadedRollcalls;
    let votesText: string;
    let loadedMembers: LoadedMembers;
    try {
      [loadedRollcalls, votesText, loadedMembers] = await Promise.all([
        rollcallsPromise,
        votesPromise,
        membersPromise,
      ]);
    } catch (error) {
      sibling.abort();
      await Promise.allSettled([rollcallsPromise, membersPromise, votesPromise]);
      throw error;
    } finally {
      if (this.inFlightComponents.get(cKey) === components) {
        this.inFlightComponents.delete(cKey);
      }
    }

    let data: VoteviewCongress;
    try {
      data = parseVoteviewCongressFromParsed(
        congress,
        loadedRollcalls.data,
        votesText,
        loadedMembers.data,
      );
    } catch (error) {
      throw malformedVoteviewError(chamber, congress, error);
    }

    /**
     * Full-congress `retainedBytes` includes `rollcalls` and `members`. When the
     * congress entry fits in the cache, drop any standalone component entries
     * before `BoundedCache` inserts `cKey` so bytes are never double-counted.
     */
    if (this.fitsInCache(cKey, data.retainedBytes)) {
      if (this.cache.get(mKey) !== undefined) this.cache.delete(mKey);
      if (this.cache.get(rKey) !== undefined) this.cache.delete(rKey);
    }

    return {
      kind: 'congress',
      data,
      loadedAt: Math.min(loadedRollcalls.loadedAt, loadedMembers.loadedAt, Date.now()),
      members: loadedMembers.data,
      rollcalls: loadedRollcalls.data,
      persist: true,
    };
  }

  private fetchFile(
    chamber: VoteviewChamber,
    congress: number,
    kind: FileKind,
    signal: AbortSignal,
  ): Promise<string> {
    const file = `${chamberPrefix(chamber)}${congress}_${kind}.csv`;
    const url = `${this.baseUrl}/${kind}/${file}`;
    const operation = `VoteviewSource GET ${file}`;
    const context = this.requestContext(undefined, operation);
    const label = chamberLabel(chamber);
    return withRetry(
      async ({ signal: attemptSignal }) => {
        try {
          const response = await fetchWithTimeout(url, FILE_TIMEOUT_MS, context, {
            headers: { Accept: 'text/csv, */*' },
            signal: attemptSignal,
          });
          return await response.text();
        } catch (error) {
          /**
           * The caller gone, the load abandoned, a sibling file failed: an end,
           * rethrown as it came, never a failure to classify.
           */
          if (
            attemptSignal.aborted ||
            (error instanceof McpError && error.code === JsonRpcErrorCode.RequestCancelled)
          ) {
            throw error;
          }
          const retryAfter = readRetryAfter(error);
          /**
           * `fetchWithTimeout` maps a 429 to `RateLimited`, which `isTransient`
           * never retries. Preserve whole-second `retryAfter` on `error.data`
           * (rendered in the `content[]` trailer as `retry after <n> s`) and
           * name it in the message for callers inspecting either surface.
           */
          if (error instanceof McpError && error.code === JsonRpcErrorCode.RateLimited) {
            const asked = retryAfter === undefined ? '' : `, Retry-After ${retryAfter} s`;
            const message =
              chamber === 'senate'
                ? `Voteview, which serves Senate votes while the Senate LIS feed can't be read, is rate-limiting this server (HTTP 429${asked}).`
                : `Voteview is rate-limiting requests for its House vote files (HTTP 429${asked}).`;
            throw rateLimited(
              message,
              {
                reason: 'rate_limited',
                ...(retryAfter === undefined ? {} : { retryAfter }),
                recovery:
                  chamber === 'senate' ? RATE_LIMITED_RECOVERY : MEMBER_LIST_RATE_LIMITED_RECOVERY,
              },
              { cause: error },
            );
          }
          if (error instanceof McpError && error.data?.status === 404) {
            const message =
              chamber === 'senate'
                ? `Voteview has no Senate roll call votes for the ${ordinal(congress)} Congress, and the Senate LIS feed can't be read.`
                : `Voteview has no House roll call votes for the ${ordinal(congress)} Congress.`;
            throw notFound(
              message,
              {
                congress,
                reason: 'not_found',
                recovery: {
                  hint: `Check the congress number. Voteview adds a congress once the ${label} has voted in it; retry later for a congress that has just begun.`,
                },
              },
              { cause: error },
            );
          }
          /** Non-retriable 4xx statuses (other than 404/408/425/429) fail fast on the first attempt. */
          const status =
            error instanceof McpError && typeof error.data?.status === 'number'
              ? error.data.status
              : undefined;
          const nonRetryableClientError =
            status !== undefined &&
            status >= 400 &&
            status < 500 &&
            status !== 408 &&
            status !== 425;
          /** Any other status, a network failure, or a body broken off mid-read (`TypeError: terminated`). */
          throw serviceUnavailable(
            'Voteview is temporarily unavailable.',
            {
              reason: 'upstream_error',
              recovery: chamber === 'senate' ? UNAVAILABLE_RECOVERY : ROLLCALL_ENRICHMENT_RECOVERY,
              ...(retryAfter === undefined ? {} : { retryAfter }),
              ...(nonRetryableClientError ||
              (error instanceof McpError && error.data?.retryable === false)
                ? { retryable: false }
                : {}),
            },
            { cause: error },
          );
        }
      },
      {
        operation,
        context,
        signal,
        maxRetries: MAX_ATTEMPTS - 1,
        baseDelayMs: BASE_BACKOFF_MS,
        isTransient: (error: unknown) =>
          !(error instanceof McpError && error.code === JsonRpcErrorCode.RateLimited) &&
          defaultIsTransient(error),
      },
    );
  }

  private requestContext(ctx: Context | undefined, operation: string): RequestContext {
    return requestContextService.createRequestContext({
      operation,
      ...(ctx ? { parentContext: ctx } : {}),
    });
  }
}

function malformedVoteviewError(
  chamber: VoteviewChamber,
  congress: number,
  cause: unknown,
): McpError {
  const failure = serviceUnavailable(
    `Voteview's ${chamberLabel(chamber)} vote files for the ${ordinal(congress)} Congress are not in the format this server reads.`,
    { reason: 'upstream_error', retryable: false, recovery: UNAVAILABLE_RECOVERY },
    { cause },
  );
  malformedErrors.add(failure);
  return failure;
}

function translateVoteviewFailure(
  error: unknown,
  opts: {
    beVerb: 'is' | 'are';
    label: string;
    rateLimitedRecovery: { hint: string };
    rateLimitTarget: string;
    recovery: { hint: string };
    tail: string;
  },
): unknown {
  if (!(error instanceof McpError)) return error;
  if (error.code === JsonRpcErrorCode.RequestCancelled) return error;
  if (error.code === JsonRpcErrorCode.Timeout && error.data?.reason === 'upstream_timeout') {
    return error;
  }
  const retryAfter = readRetryAfter(error);
  if (error.code === JsonRpcErrorCode.RateLimited) {
    const asked = retryAfter === undefined ? '' : `, Retry-After ${retryAfter} s`;
    return rateLimited(
      `Voteview is rate-limiting requests for ${opts.rateLimitTarget} (HTTP 429${asked}), ${opts.tail}`,
      {
        reason: 'rate_limited',
        ...(retryAfter === undefined ? {} : { retryAfter }),
        recovery: opts.rateLimitedRecovery,
      },
      { cause: error },
    );
  }
  if (error.code === JsonRpcErrorCode.NotFound) {
    return serviceUnavailable(
      `${opts.label} ${opts.beVerb} not available (HTTP 404), ${opts.tail}`,
      { reason: 'upstream_error', retryable: false, recovery: opts.recovery },
      { cause: error },
    );
  }
  const message = malformedErrors.has(error)
    ? `${opts.label} ${opts.beVerb} not in the format this server reads, ${opts.tail}`
    : `${opts.label} ${opts.beVerb} temporarily unavailable, ${opts.tail}`;
  return serviceUnavailable(
    message,
    {
      reason: 'upstream_error',
      recovery: opts.recovery,
      ...(retryAfter === undefined ? {} : { retryAfter }),
      ...(error.data?.retryable === false ? { retryable: false } : {}),
    },
    { cause: error },
  );
}

/**
 * Translate a shared `S{congress}_members.csv` failure into the crosswalk wording
 * for an LIS-served `members` call filtered by `bioguideId`, without altering the
 * fallback wording seen by any concurrent `fetchCongress` waiter.
 */
function toCrosswalkError(error: unknown, congress: number): unknown {
  return translateVoteviewFailure(error, {
    label: `Voteview's members file for the ${ordinal(congress)} Congress`,
    beVerb: 'is',
    rateLimitTarget: 'its members file',
    tail: 'so Senate positions cannot be filtered by bioguideId.',
    recovery: CROSSWALK_RECOVERY,
    rateLimitedRecovery: CROSSWALK_RATE_LIMITED_RECOVERY,
  });
}

/**
 * Translate a Voteview congress load failure into fail-closed wording for
 * `list` + `bioguideId` (#165) in either chamber, without claiming the Senate
 * LIS feed is unavailable or leaving House callers with Senate fallback hints.
 */
function toMemberListError(error: unknown, chamber: VoteviewChamber, congress: number): unknown {
  return translateVoteviewFailure(error, {
    label: `Voteview's ${chamberLabel(chamber)} vote files for the ${ordinal(congress)} Congress`,
    beVerb: 'are',
    rateLimitTarget: `its ${chamberLabel(chamber)} vote files`,
    tail: 'so session votes cannot be enriched with bioguideId.',
    recovery: MEMBER_LIST_RECOVERY,
    rateLimitedRecovery: MEMBER_LIST_RATE_LIMITED_RECOVERY,
  });
}

function latestVoteOf(rollCall: { session: number; voteNumber: number; date: string }) {
  return { session: rollCall.session, voteNumber: rollCall.voteNumber, date: rollCall.date };
}

/**
 * Where Voteview's coverage of the congress ends, as a sentence. Only a congress
 * still sitting can gain votes, so only its clause says more will come.
 */
function latestClause(data: VoteviewCongress): string {
  const latest = latestVoteviewRollCall(data);
  if (!latest) {
    return `Voteview has no Senate vote for the ${ordinal(data.congress)} Congress yet; it adds votes after the Senate takes them.`;
  }
  const more =
    data.congress >= currentCongressNumber() ? '; it adds votes after the Senate takes them' : '';
  return `Its latest Senate vote for the ${ordinal(data.congress)} Congress is session ${latest.session} vote ${latest.voteNumber} (${latest.date})${more}.`;
}

let _source: VoteviewSource | undefined;

/** Initialize the process-wide `VoteviewSource` singleton inside `createApp()` `setup()`. */
export function initVoteviewSource(maxBytes?: number, baseUrl?: string): void {
  _source = new VoteviewSource(maxBytes, baseUrl);
}

/** Return the initialized `VoteviewSource` singleton. */
export function getVoteviewSource(): VoteviewSource {
  if (!_source) {
    throw new Error('VoteviewSource not initialized — call initVoteviewSource() in setup()');
  }
  return _source;
}

/**
 * Return the initialized `VoteviewSource` singleton if `initVoteviewSource()` has
 * run, else `undefined`. Used by `initSenateVoteService()` so tests that only
 * call `initSenateVoteService()` still fall back cleanly to an isolated instance.
 */
export function peekVoteviewSource(): VoteviewSource | undefined {
  return _source;
}
