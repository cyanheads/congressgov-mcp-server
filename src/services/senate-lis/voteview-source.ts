/**
 * @fileoverview Voteview's Senate roll call files, the source `SenateVoteService`
 * falls back to when the Senate LIS feed can't be read.
 *
 * Voteview (UCLA) publishes each congress as three CSV files — roll calls, member
 * positions, members — about 3 MB together for a recent congress. They are
 * fetched together, parsed once, and cached per congress for an hour, in a cache
 * bounded by the bytes each parsed congress keeps alive. Concurrent calls for a
 * congress share one load: each waits on it under its own call budget and
 * cancellation, so one caller giving up never fails another, and the load is
 * aborted only when no caller is left waiting on it.
 *
 * Voteview adds votes after the Senate takes them, so every answer names
 * Voteview's latest vote for the congress, and a vote after it is not found
 * rather than guessed at.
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
  defaultIsTransient,
  fetchWithTimeout,
  requestContextService,
  withRetry,
} from '@cyanheads/mcp-ts-core/utils';
import { CALL_BUDGET_MS, withCallBudget } from '@/services/call-budget.js';
import { currentCongressNumber, ordinal } from '@/utils/congress-calendar.js';
import type { ParsedRollCallVote, SenateVoteSource, SenateVoteSummary } from './types.js';
import {
  latestVoteviewRollCall,
  parseVoteviewCongressWithMembers,
  parseVoteviewMembers,
  type VoteviewCongress,
  type VoteviewMembers,
  voteviewRollCallVote,
  voteviewSessionVotes,
} from './voteview-parse.js';

const DEFAULT_BASE_URL = 'https://voteview.com/static/data/out';

/** Voteview's home page, shared by `source` and `scoreSource` attribution. */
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
 * A parsed recent congress keeps at most about 1.3 MB alive by its
 * `retainedBytes` account (the 119th: 1.27 MB), so this holds a dozen or more.
 */
export const VOTEVIEW_CACHE_MAX_BYTES = 16 * 1024 * 1024;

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

const CONGRESS_CANCEL_MESSAGE = "The wait for Voteview's Senate vote files was cancelled.";
const MEMBERS_CANCEL_MESSAGE = "The wait for Voteview's Senate members file was cancelled.";

/** Marks parse-format errors thrown by `startMembersLoad` without matching message text. */
const malformedErrors = new WeakSet<Error>();

type FileKind = 'members' | 'rollcalls' | 'votes';
type CacheKey = `c:${number}` | `m:${number}`;
type Settled<T> = { ok: true; value: T } | { ok: false; error: unknown };

interface LoadedMembers {
  readonly loadedAt: number;
  readonly members: VoteviewMembers;
}

interface LoadedCongress {
  readonly data: VoteviewCongress;
  readonly loadedAt: number;
  readonly members: VoteviewMembers;
}

/** One in-flight fetch of a Voteview resource, shared by every call waiting on it. */
interface SharedLoad<T> {
  readonly controller: AbortController;
  readonly settled: Promise<Settled<T>>;
  waiters: number;
}

interface CongressSharedLoad extends SharedLoad<LoadedCongress> {
  resolvedMembers?: LoadedMembers;
}

interface MembersSharedLoad extends SharedLoad<LoadedMembers> {
  persist: boolean;
}

interface CongressCacheEntry {
  readonly data: VoteviewCongress;
  readonly kind: 'congress';
  readonly loadedAt: number;
  readonly members: VoteviewMembers;
  readonly retainedBytes: number;
}

interface MembersCacheEntry {
  readonly data: VoteviewMembers;
  readonly kind: 'members';
  readonly loadedAt: number;
  readonly retainedBytes: number;
}

type CacheEntry = CongressCacheEntry | MembersCacheEntry;

export interface VoteviewMembersOptions {
  /**
   * Maximum milliseconds this caller will wait on an uncached members load,
   * clamped to the call's remaining budget. Skips fetching when `<= 0` ms remain.
   * Omit to wait under the full remaining call budget.
   */
  maxWaitMs?: number;
}

export interface VoteviewVoteParams {
  congress: number;
  session: number;
  voteNumber: number;
}

export class VoteviewSource {
  private readonly baseUrl: string;
  private readonly maxBytes: number;
  /** Insertion order is recency: a hit moves its entry to the end. */
  private readonly cache = new Map<CacheKey, CacheEntry>();
  private cachedBytes = 0;
  private readonly loads = new Map<number, CongressSharedLoad>();
  private readonly memberLoads = new Map<number, MembersSharedLoad>();

  constructor(maxBytes: number = VOTEVIEW_CACHE_MAX_BYTES, baseUrl: string = DEFAULT_BASE_URL) {
    this.maxBytes = maxBytes;
    this.baseUrl = baseUrl.replace(/\/$/, '');
  }

  /**
   * A session's votes, ascending by vote number.
   *
   * @throws {McpError} `NotFound` when Voteview has no vote for the session.
   */
  async sessionVotes(
    congress: number,
    session: number,
    ctx: Context | undefined,
    signal: AbortSignal | undefined,
  ): Promise<{ votes: SenateVoteSummary[]; source: SenateVoteSource }> {
    const data = await this.congressData(congress, ctx, signal);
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
    return { votes, source: sourceOf(data, latest) };
  }

  /**
   * One vote and its roster.
   *
   * @throws {McpError} `NotFound` when the vote is not in Voteview — after its
   * latest vote, or past the end of its session.
   */
  async rollCallVote(
    params: VoteviewVoteParams,
    ctx: Context | undefined,
    signal: AbortSignal | undefined,
  ): Promise<ParsedRollCallVote & { source: SenateVoteSource }> {
    const data = await this.congressData(params.congress, ctx, signal);
    const latest = latestVoteviewRollCall(data);
    const found = voteviewRollCallVote(data, params.session, params.voteNumber);
    if (found && latest) return { ...found, source: sourceOf(data, latest) };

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
   *
   * When `options.maxWaitMs` is set, only this caller's wait is aborted if that
   * sub-budget (clamped to the remaining call budget) elapses, leaving the shared
   * load running for any other waiter.
   *
   * @throws {McpError} `RequestCancelled` on caller abort, `RateLimited` on 429,
   * `Timeout` (`upstream_timeout`) on budget/wait expiry, or `ServiceUnavailable`
   * (`upstream_error`, `retryable: false` on 404 or malformed CSV).
   */
  async members(
    congress: number,
    ctx: Context | undefined,
    signal: AbortSignal | undefined,
    options?: VoteviewMembersOptions,
  ): Promise<VoteviewMembers> {
    if (signal?.aborted) throw requestCancelled(MEMBERS_CANCEL_MESSAGE);
    const cached = this.cachedMembers(congress);
    if (cached) return cached.members;

    const inFlightResolved = this.loads.get(congress)?.resolvedMembers;
    if (inFlightResolved && Date.now() - inFlightResolved.loadedAt < CACHE_TTL_MS) {
      this.storeMembers(congress, inFlightResolved);
      return inFlightResolved.members;
    }

    if (options?.maxWaitMs !== undefined) {
      const remainingMs = remainingBudgetMs(ctx);
      const waitMs =
        remainingMs === undefined ? options.maxWaitMs : Math.min(remainingMs, options.maxWaitMs);
      if (!(waitMs > 0)) {
        throw timeout(
          `Voteview's members file for the ${ordinal(congress)} Congress was not requested because no enrichment wait time remained.`,
          { reason: 'upstream_timeout', retryable: true, recovery: CROSSWALK_RECOVERY },
        );
      }
      const waiter = new AbortController();
      const onCallerAbort = () => waiter.abort(signal?.reason);
      signal?.addEventListener('abort', onCallerAbort, { once: true });
      const timer = setTimeout(
        () => waiter.abort(new DOMException('Enrichment wait timed out.', 'TimeoutError')),
        waitMs,
      );
      let outcome: Settled<LoadedMembers>;
      try {
        const load = this.getOrStartMembersLoad(congress, true);
        outcome = await awaitSharedLoad(
          this.memberLoads,
          congress,
          load,
          waiter.signal,
          MEMBERS_CANCEL_MESSAGE,
        );
      } catch (error) {
        if (signal?.aborted) throw requestCancelled(MEMBERS_CANCEL_MESSAGE);
        if (waiter.signal.aborted) {
          throw timeout(
            `Voteview's members file for the ${ordinal(congress)} Congress did not arrive within the enrichment wait timeout.`,
            { reason: 'upstream_timeout', retryable: true, recovery: CROSSWALK_RECOVERY },
            { cause: error },
          );
        }
        throw error;
      } finally {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onCallerAbort);
      }
      if (!outcome.ok) throw toCrosswalkError(outcome.error, congress);
      return outcome.value.members;
    }

    const operation = `VoteviewSource wait S${congress} members`;
    const outcome = await withCallBudget(
      (attempt) =>
        awaitSharedLoad(
          this.memberLoads,
          congress,
          this.getOrStartMembersLoad(congress, true),
          attempt.signal,
          MEMBERS_CANCEL_MESSAGE,
        ),
      {
        call: ctx,
        /** The wait has no timeout of its own: the call's budget is what bounds it. */
        attemptTimeoutMs: CALL_BUDGET_MS,
        upstream: 'Voteview',
        request: `the Senate members file for the ${ordinal(congress)} Congress`,
        recovery: CROSSWALK_RECOVERY,
        operation,
        context: this.requestContext(ctx, operation),
        maxRetries: 0,
        ...(signal ? { signal } : {}),
      },
    );
    if (!outcome.ok) throw toCrosswalkError(outcome.error, congress);
    return outcome.value.members;
  }

  /** The congress from the cache, else from a load shared with every concurrent call. */
  private async congressData(
    congress: number,
    ctx: Context | undefined,
    signal: AbortSignal | undefined,
  ): Promise<VoteviewCongress> {
    const cached = this.getCached(`c:${congress}`);
    if (cached?.kind === 'congress') return cached.data;
    const operation = `VoteviewSource wait S${congress}`;
    /**
     * Only the wait runs under the budget. The load's own failure is rethrown
     * after it, untouched: inside the budget's ladder, a Voteview attempt timeout
     * in its cause chain would read as the budget running out.
     */
    const outcome = await withCallBudget(
      (attempt) =>
        awaitSharedLoad(
          this.loads,
          congress,
          this.loads.get(congress) ?? this.startCongressLoad(congress),
          attempt.signal,
          CONGRESS_CANCEL_MESSAGE,
        ),
      {
        call: ctx,
        /** The wait has no timeout of its own: the call's budget is what bounds it. */
        attemptTimeoutMs: CALL_BUDGET_MS,
        upstream: 'Voteview',
        request: `the Senate vote files for the ${ordinal(congress)} Congress`,
        recovery: UNAVAILABLE_RECOVERY,
        operation,
        context: this.requestContext(ctx, operation),
        maxRetries: 0,
        ...(signal ? { signal } : {}),
      },
    );
    if (!outcome.ok) throw outcome.error;
    return outcome.value.data;
  }

  private getCached(key: CacheKey): CacheEntry | undefined {
    const cached = this.cache.get(key);
    if (!cached) return;
    this.cache.delete(key);
    if (Date.now() - cached.loadedAt < CACHE_TTL_MS) {
      this.cache.set(key, cached);
      return cached;
    }
    this.cachedBytes -= cached.retainedBytes;
    return;
  }

  private cachedMembers(congress: number): LoadedMembers | undefined {
    const full = this.getCached(`c:${congress}`);
    if (full?.kind === 'congress') return { loadedAt: full.loadedAt, members: full.members };
    const standalone = this.getCached(`m:${congress}`);
    if (standalone?.kind === 'members') {
      return { loadedAt: standalone.loadedAt, members: standalone.data };
    }
    return;
  }

  private startCongressLoad(congress: number): CongressSharedLoad {
    const controller = new AbortController();
    const onMembersResolved = (loaded: LoadedMembers): void => {
      load.resolvedMembers = loaded;
    };
    const settled = this.fetchCongress(congress, controller.signal, onMembersResolved).then(
      (value): Settled<LoadedCongress> => {
        this.finish(this.loads, congress, load);
        if (!load.controller.signal.aborted) this.storeCongress(congress, value);
        return { ok: true, value };
      },
      (error: unknown): Settled<LoadedCongress> => {
        this.finish(this.loads, congress, load);
        return { ok: false, error };
      },
    );
    const load: CongressSharedLoad = { controller, settled, waiters: 0 };
    this.loads.set(congress, load);
    return load;
  }

  private getOrStartMembersLoad(congress: number, persist: boolean): MembersSharedLoad {
    const existing = this.memberLoads.get(congress);
    if (existing) {
      if (persist) existing.persist = true;
      return existing;
    }
    const controller = new AbortController();
    const settled = this.fetchMembers(congress, controller.signal).then(
      (value): Settled<LoadedMembers> => {
        this.finish(this.memberLoads, congress, load);
        if (load.persist && !load.controller.signal.aborted) this.storeMembers(congress, value);
        return { ok: true, value };
      },
      (error: unknown): Settled<LoadedMembers> => {
        this.finish(this.memberLoads, congress, load);
        return { ok: false, error };
      },
    );
    const load: MembersSharedLoad = { controller, persist, settled, waiters: 0 };
    this.memberLoads.set(congress, load);
    return load;
  }

  private finish<T>(map: Map<number, SharedLoad<T>>, congress: number, load: SharedLoad<T>): void {
    if (map.get(congress) === load) map.delete(congress);
  }

  private storeCongress(congress: number, loaded: LoadedCongress): void {
    if (loaded.data.retainedBytes > this.maxBytes) return;
    /** Full-congress `retainedBytes` includes `members`, so absorb any standalone entry first. */
    const membersKey: CacheKey = `m:${congress}`;
    const existingMembers = this.cache.get(membersKey);
    if (existingMembers) {
      this.cache.delete(membersKey);
      this.cachedBytes -= existingMembers.retainedBytes;
    }
    this.storeEntry(`c:${congress}`, {
      data: loaded.data,
      kind: 'congress',
      loadedAt: loaded.loadedAt,
      members: loaded.members,
      retainedBytes: loaded.data.retainedBytes,
    });
  }

  private storeMembers(congress: number, loaded: LoadedMembers): void {
    const full = this.cache.get(`c:${congress}`);
    if (
      full?.kind === 'congress' &&
      Date.now() - full.loadedAt < CACHE_TTL_MS &&
      full.loadedAt >= loaded.loadedAt
    ) {
      return;
    }
    this.storeEntry(`m:${congress}`, {
      data: loaded.members,
      kind: 'members',
      loadedAt: loaded.loadedAt,
      retainedBytes: loaded.members.retainedBytes,
    });
  }

  private storeEntry(key: CacheKey, entry: CacheEntry): void {
    const previous = this.cache.get(key);
    if (previous) {
      this.cache.delete(key);
      this.cachedBytes -= previous.retainedBytes;
    }
    if (entry.retainedBytes > this.maxBytes) return;
    this.cache.set(key, entry);
    this.cachedBytes += entry.retainedBytes;
    for (const [candidateKey, candidate] of this.cache) {
      if (this.cachedBytes <= this.maxBytes) break;
      this.cache.delete(candidateKey);
      this.cachedBytes -= candidate.retainedBytes;
    }
  }

  private async fetchMembers(congress: number, signal: AbortSignal): Promise<LoadedMembers> {
    const text = await this.fetchFile(congress, 'members', signal);
    try {
      return { loadedAt: Date.now(), members: parseVoteviewMembers(text) };
    } catch (error) {
      const failure = serviceUnavailable(
        `Voteview's Senate vote files for the ${ordinal(congress)} Congress are not in the format this server reads.`,
        { reason: 'upstream_error', retryable: false, recovery: UNAVAILABLE_RECOVERY },
        { cause: error },
      );
      malformedErrors.add(failure);
      throw failure;
    }
  }

  private async acquireMembersForCongress(
    congress: number,
    signal: AbortSignal,
    onResolved: (loaded: LoadedMembers) => void,
  ): Promise<LoadedMembers> {
    const load = this.getOrStartMembersLoad(congress, false);
    const outcome = await awaitSharedLoad(
      this.memberLoads,
      congress,
      load,
      signal,
      MEMBERS_CANCEL_MESSAGE,
    );
    if (!outcome.ok) throw outcome.error;
    onResolved(outcome.value);
    return outcome.value;
  }

  /** Fetch the congress files together (reusing cached or in-flight members); a failure cancels the others. */
  private async fetchCongress(
    congress: number,
    signal: AbortSignal,
    onMembersResolved: (loaded: LoadedMembers) => void,
  ): Promise<LoadedCongress> {
    const sibling = new AbortController();
    const linked = AbortSignal.any([signal, sibling.signal]);
    const cached = this.cachedMembers(congress);
    const membersPromise = cached
      ? Promise.resolve(cached)
      : this.acquireMembersForCongress(congress, linked, onMembersResolved);
    let rollcalls: string;
    let votes: string;
    let loadedMembers: LoadedMembers;
    try {
      [rollcalls, votes, loadedMembers] = await Promise.all([
        this.fetchFile(congress, 'rollcalls', linked),
        this.fetchFile(congress, 'votes', linked),
        membersPromise,
      ]);
    } catch (error) {
      sibling.abort();
      await membersPromise.catch(() => {
        // Ensure the shared members waiter unwinds before reporting the sibling failure.
      });
      throw error;
    }
    try {
      const data = parseVoteviewCongressWithMembers(
        congress,
        rollcalls,
        votes,
        loadedMembers.members,
      );
      return {
        data,
        loadedAt: Math.min(loadedMembers.loadedAt, Date.now()),
        members: loadedMembers.members,
      };
    } catch (error) {
      throw serviceUnavailable(
        `Voteview's Senate vote files for the ${ordinal(congress)} Congress are not in the format this server reads.`,
        { reason: 'upstream_error', retryable: false, recovery: UNAVAILABLE_RECOVERY },
        { cause: error },
      );
    }
  }

  private fetchFile(congress: number, kind: FileKind, signal: AbortSignal): Promise<string> {
    const file = `S${congress}_${kind}.csv`;
    const url = `${this.baseUrl}/${kind}/${file}`;
    const operation = `VoteviewSource GET ${file}`;
    const context = this.requestContext(undefined, operation);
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
          /**
           * `fetchWithTimeout` maps a 429 to `RateLimited`, which `isTransient`
           * never retries. The message names Voteview's Retry-After too, since
           * `content[]` renders the message but not `data.retryAfter`.
           */
          if (error instanceof McpError && error.code === JsonRpcErrorCode.RateLimited) {
            const retryAfter =
              typeof error.data?.retryAfter === 'string' ? error.data.retryAfter : undefined;
            const asked = retryAfter === undefined ? '' : `, Retry-After ${retryAfter}`;
            throw rateLimited(
              `Voteview, which serves Senate votes while the Senate LIS feed can't be read, is rate-limiting this server (HTTP 429${asked}).`,
              {
                reason: 'rate_limited',
                ...(retryAfter === undefined ? {} : { retryAfter }),
                recovery: RATE_LIMITED_RECOVERY,
              },
              { cause: error },
            );
          }
          if (error instanceof McpError && error.data?.status === 404) {
            throw notFound(
              `Voteview has no Senate roll call votes for the ${ordinal(congress)} Congress, and the Senate LIS feed can't be read.`,
              {
                congress,
                reason: 'not_found',
                recovery: {
                  hint: 'Check the congress number. Voteview adds a congress once the Senate has voted in it; retry later for a congress that has just begun.',
                },
              },
              { cause: error },
            );
          }
          /** Any other status, a network failure, or a body broken off mid-read (`TypeError: terminated`). */
          throw serviceUnavailable(
            'Voteview is temporarily unavailable.',
            {
              reason: 'upstream_error',
              recovery: UNAVAILABLE_RECOVERY,
              ...(error instanceof McpError && error.data?.retryable === false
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

function remainingBudgetMs(ctx: Context | undefined): number | undefined {
  if (ctx === undefined) return;
  return Math.min(Date.parse(ctx.timestamp) + CALL_BUDGET_MS - Date.now(), CALL_BUDGET_MS);
}

/**
 * Wait on a shared load under `signal`, releasing the waiter synchronously on
 * abort so the last caller leaving cancels the underlying request immediately.
 */
async function awaitSharedLoad<T>(
  map: Map<number, SharedLoad<T>>,
  congress: number,
  load: SharedLoad<T>,
  signal: AbortSignal,
  cancelMessage: string,
): Promise<Settled<T>> {
  load.waiters++;
  let released = false;
  const release = (): void => {
    if (released) return;
    released = true;
    load.waiters--;
    if (load.waiters === 0 && map.get(congress) === load) {
      map.delete(congress);
      load.controller.abort(new DOMException('No call is waiting on this load.', 'AbortError'));
    }
  };
  if (signal.aborted) {
    release();
    throw requestCancelled(cancelMessage);
  }
  signal.addEventListener('abort', release, { once: true });
  try {
    return await settledOrAborted(load.settled, signal, cancelMessage);
  } finally {
    signal.removeEventListener('abort', release);
    release();
  }
}

/**
 * Translate a shared `S{congress}_members.csv` failure into the crosswalk wording
 * for an LIS-served `members` call filtered by `bioguideId`, without altering the
 * fallback wording seen by any concurrent `fetchCongress` waiter.
 */
function toCrosswalkError(error: unknown, congress: number): unknown {
  if (!(error instanceof McpError)) return error;
  if (error.code === JsonRpcErrorCode.RequestCancelled) return error;
  if (error.code === JsonRpcErrorCode.Timeout && error.data?.reason === 'upstream_timeout') {
    return error;
  }
  const label = `Voteview's members file for the ${ordinal(congress)} Congress`;
  if (error.code === JsonRpcErrorCode.RateLimited) {
    const retryAfter =
      typeof error.data?.retryAfter === 'string' ? error.data.retryAfter : undefined;
    const asked = retryAfter === undefined ? '' : `, Retry-After ${retryAfter}`;
    return rateLimited(
      `Voteview is rate-limiting requests for its members file (HTTP 429${asked}), so Senate positions cannot be filtered by bioguideId.`,
      {
        reason: 'rate_limited',
        ...(retryAfter === undefined ? {} : { retryAfter }),
        recovery: CROSSWALK_RATE_LIMITED_RECOVERY,
      },
      { cause: error },
    );
  }
  if (error.code === JsonRpcErrorCode.NotFound) {
    return serviceUnavailable(
      `${label} is not available (HTTP 404), so Senate positions cannot be filtered by bioguideId.`,
      { reason: 'upstream_error', retryable: false, recovery: CROSSWALK_RECOVERY },
      { cause: error },
    );
  }
  const message = malformedErrors.has(error)
    ? `${label} is not in the format this server reads, so Senate positions cannot be filtered by bioguideId.`
    : `${label} is temporarily unavailable, so Senate positions cannot be filtered by bioguideId.`;
  return serviceUnavailable(
    message,
    {
      reason: 'upstream_error',
      recovery: CROSSWALK_RECOVERY,
      ...(error.data?.retryable === false ? { retryable: false } : {}),
    },
    { cause: error },
  );
}

/**
 * Resolve with the load's outcome, or reject as cancelled as soon as `signal`
 * aborts — leaving the load to its other waiters.
 */
async function settledOrAborted<T>(
  settled: Promise<Settled<T>>,
  signal: AbortSignal,
  cancelMessage: string,
): Promise<Settled<T>> {
  const { promise: aborted, reject } = Promise.withResolvers<never>();
  const onAbort = () => reject(requestCancelled(cancelMessage));
  if (signal.aborted) onAbort();
  else signal.addEventListener('abort', onAbort, { once: true });
  try {
    return await Promise.race([settled, aborted]);
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}

function latestVoteOf(rollCall: { session: number; voteNumber: number; date: string }) {
  return { session: rollCall.session, voteNumber: rollCall.voteNumber, date: rollCall.date };
}

function sourceOf(
  data: VoteviewCongress,
  latest: { session: number; voteNumber: number; date: string },
): SenateVoteSource {
  return {
    name: 'Voteview',
    url: VOTEVIEW_URL,
    congress: data.congress,
    latestVote: latestVoteOf(latest),
    citation: VOTEVIEW_CITATION,
  };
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
