/**
 * @fileoverview Shared cached member roster and client-side filtering pipeline
 * (`current → district → name → page`) for `congressgov_member_lookup`.
 *
 * Composes single-request `CongressApiService` calls; the service class itself
 * stays one request per method. Complete member scopes and extracted House term
 * details are cached per API client (`WeakMap`) for 5 minutes with bounded LRU
 * eviction and single-flight shared loads whose waiters abort independently
 * under their own call budget and `ctx.signal`.
 * @module services/congress-api/member-roster
 */

import type { Context } from '@cyanheads/mcp-ts-core';
import {
  JsonRpcErrorCode,
  McpError,
  requestCancelled,
  serviceUnavailable,
} from '@cyanheads/mcp-ts-core/errors';
import { requestContextService } from '@cyanheads/mcp-ts-core/utils';

import { CALL_BUDGET_MS, withCallBudget } from '@/services/call-budget.js';
import {
  type CongressApiService,
  getCongressApi,
} from '@/services/congress-api/congress-api-service.js';
import type { ListMembersParams, Pagination } from '@/services/congress-api/types.js';
import { congressFirstYear } from '@/utils/congress-calendar.js';
import { type BoundedWords, boundWords, tokenizeWords } from '@/utils/text-normalization.js';

type ApiRecord = Record<string, unknown>;
type Settled<T> = { ok: true; value: T } | { ok: false; error: unknown };

const PAGE_SIZE = 250;
const PAGE_CONCURRENCY = 4;
const DETAIL_CONCURRENCY = 4;
const ROSTER_TTL_MS = 5 * 60 * 1000;
const MAX_CACHED_DETAILS = 256;
const MAX_CACHED_DETAIL_BYTES = 1024 * 1024;
const HOUSE_CHAMBER = 'House of Representatives';

/** Maximum cached member-list scopes per `CongressApiService` instance. */
export const MEMBER_ROSTER_CACHE_MAX_SCOPES = 32;

/** Maximum estimated retained bytes across cached member-list scopes per `CongressApiService` instance (16 MiB). */
export const MEMBER_ROSTER_CACHE_MAX_BYTES = 16 * 1024 * 1024;

/**
 * The most distinct words of a name `filter` that take part in matching — well
 * above the words any member's name holds. Bounds the work one filter costs.
 */
export const MEMBER_FILTER_MAX_WORDS = 32;

/**
 * Trailing generational suffixes stripped from the surname segment before the
 * first comma when running surname fallback (e.g. `Roth Jr., William V.`), so a
 * query like `bob jr` does not match on the suffix alone.
 */
const GENERATIONAL_SUFFIXES: ReadonlySet<string> = new Set(['jr', 'sr', 'ii', 'iii', 'iv', 'v']);

const UPSTREAM_ERROR_RECOVERY = {
  hint: 'Retry after a short delay; the Congress.gov service may be temporarily degraded.',
} as const;

/** Input to {@link queryMemberRoster}. */
export interface MemberRosterQuery {
  congress?: number | undefined;
  currentMember?: boolean | undefined;
  district?: number | undefined;
  /** Caller-trimmed non-blank name query yielding at least one `tokenizeWords` token. */
  filter?: string | undefined;
  limit: number;
  offset: number;
  stateCode?: string | undefined;
}

/** Paged result from {@link queryMemberRoster}, plus notice flags for the tool handler. */
export interface MemberRosterResult {
  data: ApiRecord[];
  /** The words of `filter` matched against names, when a filter was given. */
  filterWords?: BoundedWords;
  historicalDistrict: boolean;
  pagination: Pagination;
  surnameFallback: boolean;
}

interface RosterScope {
  congress?: number | undefined;
  currentMember?: true | undefined;
  district?: number | undefined;
  stateCode?: string | undefined;
}

interface MemberHouseTerm {
  congress: number;
  district: number;
  stateCode: string;
}

interface CacheEntry<T> {
  bytes: number;
  expiresAt: number;
  loadOrder: number;
  value: T;
}

interface LoadOutcome<T> {
  bytes: number;
  cacheable: boolean;
  value: T;
}

interface SharedLoad<T> {
  readonly controller: AbortController;
  readonly settled: Promise<Settled<T>>;
  waiters: number;
}

interface MemberRosterCache {
  details: SingleFlightCache<MemberHouseTerm[]>;
  scopes: SingleFlightCache<ApiRecord[]>;
}

const serviceCaches = new WeakMap<CongressApiService, MemberRosterCache>();

function getCache(api: CongressApiService): MemberRosterCache {
  let cache = serviceCaches.get(api);
  if (!cache) {
    cache = {
      scopes: new SingleFlightCache<ApiRecord[]>(
        MEMBER_ROSTER_CACHE_MAX_SCOPES,
        MEMBER_ROSTER_CACHE_MAX_BYTES,
        ROSTER_TTL_MS,
      ),
      details: new SingleFlightCache<MemberHouseTerm[]>(
        MAX_CACHED_DETAILS,
        MAX_CACHED_DETAIL_BYTES,
        ROSTER_TTL_MS,
      ),
    };
    serviceCaches.set(api, cache);
  }
  return cache;
}

/**
 * Process-local TTL + dual-bounded (entries and estimated bytes) LRU cache with
 * single-flight coalescing. Each caller waits under its own call budget and
 * `AbortSignal`; the shared load aborts only when its last waiter leaves, and
 * failed, aborted, or uncacheable loads are never stored. Every read returns a
 * `structuredClone` so caller mutations cannot corrupt cached or sibling data.
 */
class SingleFlightCache<T> {
  private readonly maxEntries: number;
  private readonly maxBytes: number;
  private readonly ttlMs: number;
  private readonly cache = new Map<string, CacheEntry<T>>();
  private readonly loads = new Map<string, SharedLoad<T>>();
  private cachedBytes = 0;
  private nextLoadOrder = 0;

  constructor(maxEntries: number, maxBytes: number, ttlMs: number) {
    this.maxEntries = maxEntries;
    this.maxBytes = maxBytes;
    this.ttlMs = ttlMs;
  }

  async getOrLoad(
    key: string,
    ctx: Context,
    description: string,
    loader: (loadCtx: Context, signal: AbortSignal) => Promise<LoadOutcome<T>>,
  ): Promise<T> {
    if (ctx.signal?.aborted) throw requestCancelled('The member roster read was cancelled.');

    const cached = this.cache.get(key);
    if (cached) {
      this.cache.delete(key);
      if (cached.expiresAt > Date.now()) {
        this.cache.set(key, cached);
        return structuredClone(cached.value);
      }
      this.cachedBytes -= cached.bytes;
    }

    /** Reject an already-spent call budget before starting or joining an upstream load. */
    if (!(Date.parse(ctx.timestamp) + CALL_BUDGET_MS - Date.now() > 0)) {
      await withCallBudget(
        () => Promise.reject(new Error('unreachable')),
        this.waitOptions(ctx, description, key),
      );
    }

    const load = this.loads.get(key) ?? this.startLoad(key, ctx, loader);
    const value = await this.waitFor(key, load, ctx, description);
    return structuredClone(value);
  }

  private startLoad(
    key: string,
    ctx: Context,
    loader: (loadCtx: Context, signal: AbortSignal) => Promise<LoadOutcome<T>>,
  ): SharedLoad<T> {
    const controller = new AbortController();
    const loadOrder = ++this.nextLoadOrder;
    const loadCtx = createLoadContext(ctx, controller.signal);
    const settled = loader(loadCtx, controller.signal).then(
      (outcome): Settled<T> => {
        this.finish(key, load);
        if (outcome.cacheable && !controller.signal.aborted) {
          this.store(key, outcome.value, outcome.bytes, loadOrder);
        }
        return { ok: true, value: outcome.value };
      },
      (error: unknown): Settled<T> => {
        this.finish(key, load);
        return { ok: false, error };
      },
    );
    const load: SharedLoad<T> = { controller, settled, waiters: 0 };
    this.loads.set(key, load);
    return load;
  }

  private finish(key: string, load: SharedLoad<T>): void {
    if (this.loads.get(key) === load) this.loads.delete(key);
  }

  private async waitFor(
    key: string,
    load: SharedLoad<T>,
    ctx: Context,
    description: string,
  ): Promise<T> {
    load.waiters++;
    let outcome: Settled<T>;
    try {
      outcome = await withCallBudget(
        (attempt) => settledOrAborted(load.settled, attempt.signal),
        this.waitOptions(ctx, description, key),
      );
    } finally {
      load.waiters--;
      if (load.waiters === 0 && this.loads.get(key) === load) {
        this.loads.delete(key);
        load.controller.abort(new DOMException('No call is waiting on this load.', 'AbortError'));
      }
    }
    if (ctx.signal?.aborted) throw requestCancelled('The member roster read was cancelled.');
    if (!outcome.ok) throw outcome.error;
    return outcome.value;
  }

  private waitOptions(ctx: Context, description: string, key: string) {
    const operation = `MemberRoster wait ${key}`;
    const signal = ctx.signal;
    return {
      attemptTimeoutMs: CALL_BUDGET_MS,
      call: ctx,
      context: requestContextService.createRequestContext({ operation, parentContext: ctx }),
      maxRetries: 0,
      operation,
      recovery: UPSTREAM_ERROR_RECOVERY,
      request: description,
      upstream: 'Congress.gov',
      ...(signal ? { signal } : {}),
    };
  }

  private store(key: string, value: T, bytes: number, loadOrder: number): void {
    const now = Date.now();
    for (const [existingKey, existing] of this.cache) {
      if (existing.expiresAt <= now) {
        this.cache.delete(existingKey);
        this.cachedBytes -= existing.bytes;
      }
    }
    const previous = this.cache.get(key);
    if (previous && previous.loadOrder > loadOrder) return;
    if (bytes > this.maxBytes || this.maxEntries <= 0) return;
    if (previous) {
      this.cache.delete(key);
      this.cachedBytes -= previous.bytes;
    }
    while (this.cache.size >= this.maxEntries || this.cachedBytes + bytes > this.maxBytes) {
      const oldest = this.cache.entries().next();
      if (oldest.done) break;
      this.cache.delete(oldest.value[0]);
      this.cachedBytes -= oldest.value[1].bytes;
    }
    this.cache.set(key, {
      bytes,
      expiresAt: now + this.ttlMs,
      loadOrder,
      value: structuredClone(value),
    });
    this.cachedBytes += bytes;
  }
}

/**
 * Resolve a filtered member list through the pipeline
 * `current → district → name → page`, reusing cached scopes and detail House
 * terms across compatible queries. `pagination.count` matches the full filtered
 * list before paging.
 */
export async function queryMemberRoster(
  params: MemberRosterQuery,
  ctx: Context,
): Promise<MemberRosterResult> {
  if (ctx.signal?.aborted) throw requestCancelled('The member roster read was cancelled.');

  const api = getCongressApi();
  const cache = getCache(api);
  const historicalDistrict =
    params.district !== undefined && params.congress === undefined && params.currentMember !== true;

  const baseScope: RosterScope = {
    ...(params.congress !== undefined ? { congress: params.congress } : {}),
    ...(params.stateCode !== undefined ? { stateCode: params.stateCode } : {}),
    ...(historicalDistrict && params.district !== undefined ? { district: params.district } : {}),
  };

  /** Stage 1: current-status resolution. */
  let rows: ApiRecord[];
  if (params.currentMember === false) {
    const [allRows, currentRows] = await withSiblingAbort(ctx, (branchCtx) =>
      Promise.all([
        loadScope(api, cache, baseScope, branchCtx),
        loadScope(api, cache, { ...baseScope, currentMember: true }, branchCtx),
      ]).then((pair) => {
        if (ctx.signal?.aborted) {
          throw requestCancelled('The member roster read was cancelled.');
        }
        return pair;
      }),
    );
    const currentIds = new Set<string>();
    for (const row of currentRows) {
      const id = normalizedBioguideId(row);
      if (id !== undefined) currentIds.add(id);
    }
    rows = allRows.filter((row) => {
      const id = normalizedBioguideId(row);
      return id === undefined || !currentIds.has(id);
    });
  } else {
    const scope: RosterScope =
      params.currentMember === true ? { ...baseScope, currentMember: true } : baseScope;
    rows = await loadScope(api, cache, scope, ctx);
  }

  /** Stage 2: district accuracy (historical district keeps `/member/{stateCode}/{district}` rows as-is). */
  if (params.district !== undefined && params.stateCode !== undefined && !historicalDistrict) {
    rows =
      params.congress !== undefined
        ? await filterByCongressDistrict(
            api,
            cache,
            rows,
            params.congress,
            params.stateCode,
            params.district,
            ctx,
          )
        : rows.filter(
            (row) => isLatestOpenHouseSpan(row) && rowDistrictOrAtLarge(row) === params.district,
          );
  }

  /** Stage 3: name filtering with surname fallback on zero primary matches. */
  let surnameFallback = false;
  let filterWords: BoundedWords | undefined;
  if (params.filter !== undefined) {
    filterWords = boundWords(tokenizeWords(params.filter), MEMBER_FILTER_MAX_WORDS);
    const matched = filterByName(rows, filterWords.matched);
    rows = matched.rows;
    surnameFallback = matched.surnameFallback;
  }

  /** Stage 4: pagination slice over the filtered set. */
  const windowEnd = params.offset + params.limit;
  const paged = rows.slice(params.offset, windowEnd);
  return {
    data: paged,
    ...(filterWords ? { filterWords } : {}),
    historicalDistrict,
    pagination: {
      count: rows.length,
      nextOffset: windowEnd < rows.length ? windowEnd : null,
    },
    surnameFallback,
  };
}

function scopeCacheKey(scope: RosterScope): string {
  return `${scope.congress ?? ''}/${scope.stateCode?.toUpperCase() ?? ''}/${scope.district ?? ''}/${scope.currentMember ? 'true' : ''}`;
}

function toListMembersParams(scope: RosterScope, offset: number): ListMembersParams {
  return {
    ...(scope.congress !== undefined ? { congress: scope.congress } : {}),
    ...(scope.stateCode !== undefined ? { stateCode: scope.stateCode } : {}),
    ...(scope.district !== undefined ? { district: scope.district } : {}),
    ...(scope.currentMember ? { currentMember: true } : {}),
    limit: PAGE_SIZE,
    offset,
  };
}

function loadScope(
  api: CongressApiService,
  cache: MemberRosterCache,
  scope: RosterScope,
  ctx: Context,
): Promise<ApiRecord[]> {
  const key = scopeCacheKey(scope);
  return cache.scopes.getOrLoad(key, ctx, 'the member roster', async (loadCtx, signal) => {
    const first = await api.listMembers(toListMembersParams(scope, 0), loadCtx);
    const count = first.pagination.count;
    const validCount = Number.isSafeInteger(count) && count >= 0;
    let consistent = validCount;
    const expectedFirst = validCount ? Math.min(PAGE_SIZE, count) : 0;
    if (first.data.length !== expectedFirst) consistent = false;
    if (count > PAGE_SIZE && first.pagination.nextOffset !== PAGE_SIZE) consistent = false;
    if (count <= PAGE_SIZE && first.pagination.nextOffset !== null) consistent = false;

    const remainingOffsets: number[] = [];
    const nextOffset = first.pagination.nextOffset;
    if (validCount && count > PAGE_SIZE && nextOffset !== null) {
      const startOffset =
        Number.isSafeInteger(nextOffset) && nextOffset > 0 ? nextOffset : PAGE_SIZE;
      for (let offset = startOffset; offset < count; offset += PAGE_SIZE) {
        remainingOffsets.push(offset);
      }
    }

    const remainingPages =
      remainingOffsets.length > 0
        ? await mapWithConcurrency(
            remainingOffsets,
            PAGE_CONCURRENCY,
            signal,
            (offset, workerSignal) =>
              api.listMembers(toListMembersParams(scope, offset), {
                ...loadCtx,
                signal: workerSignal,
              }),
          )
        : [];

    for (let i = 0; i < remainingPages.length; i++) {
      const offset = remainingOffsets[i];
      const page = remainingPages[i];
      if (offset === undefined || page === undefined) {
        consistent = false;
        continue;
      }
      if (page.pagination.count !== count) consistent = false;
      if (page.data.length !== Math.min(PAGE_SIZE, count - offset)) consistent = false;
    }

    const raw = [first, ...remainingPages].flatMap((page) => page.data);
    const data = distinctMembers(raw);
    const complete =
      consistent &&
      data.length === count &&
      data.every((row) => normalizedBioguideId(row) !== undefined);
    return { value: data, cacheable: complete, bytes: estimateBytes(data) };
  });
}

function loadHouseTerms(
  api: CongressApiService,
  cache: MemberRosterCache,
  bioguideId: string,
  ctx: Context,
): Promise<MemberHouseTerm[]> {
  const key = bioguideId.toUpperCase();
  return cache.details.getOrLoad(key, ctx, `member detail ${key}`, async (loadCtx) => {
    let detail: Awaited<ReturnType<CongressApiService['getMember']>>;
    try {
      detail = await api.getMember(bioguideId, loadCtx);
    } catch (error) {
      if (error instanceof McpError && error.code === JsonRpcErrorCode.NotFound) {
        throw serviceUnavailable(
          'Congress.gov returned HTTP 404 when verifying a member listed in the roster.',
          { bioguideId: key, reason: 'upstream_error', recovery: UPSTREAM_ERROR_RECOVERY },
          { cause: error },
        );
      }
      throw error;
    }
    const member = detail.member;
    const rawTerms = isApiRecord(member) ? memberTerms(member) : undefined;
    if (rawTerms === undefined) {
      throw serviceUnavailable('Congress.gov returned an incomplete member detail response.', {
        bioguideId: key,
        reason: 'upstream_error',
        recovery: UPSTREAM_ERROR_RECOVERY,
      });
    }
    const terms: MemberHouseTerm[] = [];
    for (const term of rawTerms) {
      if (
        term.chamber === HOUSE_CHAMBER &&
        typeof term.congress === 'number' &&
        typeof term.stateCode === 'string'
      ) {
        terms.push({
          congress: term.congress,
          district: typeof term.district === 'number' ? term.district : 0,
          stateCode: term.stateCode.toUpperCase(),
        });
      }
    }
    return { value: terms, cacheable: true, bytes: estimateBytes(terms) };
  });
}

async function filterByCongressDistrict(
  api: CongressApiService,
  cache: MemberRosterCache,
  rows: readonly ApiRecord[],
  congress: number,
  stateCode: string,
  district: number,
  ctx: Context,
): Promise<ApiRecord[]> {
  const firstYear = congressFirstYear(congress);
  const stateCodeUpper = stateCode.toUpperCase();
  const candidates = new Map<string, string>();

  for (const row of rows) {
    if (row.district != null) continue;
    if (!hasOverlappingHouseSpan(row, firstYear)) continue;
    if (typeof row.bioguideId !== 'string' || row.bioguideId.length === 0) {
      throw serviceUnavailable(
        'Congress.gov returned a member row without a bioguideId for district resolution.',
        {
          congress,
          stateCode: stateCodeUpper,
          reason: 'upstream_error',
          recovery: UPSTREAM_ERROR_RECOVERY,
        },
      );
    }
    const key = row.bioguideId.toUpperCase();
    if (!candidates.has(key)) candidates.set(key, row.bioguideId);
  }

  const termsById = new Map<string, readonly MemberHouseTerm[]>();
  const candidateEntries = Array.from(candidates.entries());
  if (candidateEntries.length > 0) {
    const resolved = await withSiblingAbort(ctx, (branchCtx, branchSignal) =>
      mapWithConcurrency(
        candidateEntries,
        DETAIL_CONCURRENCY,
        branchSignal,
        async ([key, rawId], workerSignal) => {
          const terms = await loadHouseTerms(api, cache, rawId, {
            ...branchCtx,
            signal: workerSignal,
          });
          return [key, terms] as const;
        },
      ),
    );
    for (const [key, terms] of resolved) termsById.set(key, terms);
  }

  return rows.filter((row) => {
    if (row.district != null) return row.district === district;
    const id = normalizedBioguideId(row);
    if (id === undefined) return false;
    const terms = termsById.get(id);
    if (!terms) return false;
    return terms.some(
      (term) =>
        term.congress === congress &&
        term.stateCode === stateCodeUpper &&
        term.district === district,
    );
  });
}

function hasOverlappingHouseSpan(row: ApiRecord, firstYear: number): boolean {
  const spans = memberTerms(row);
  if (!spans) return false;
  return spans.some(
    (span) =>
      span.chamber === HOUSE_CHAMBER &&
      typeof span.startYear === 'number' &&
      span.startYear < firstYear + 2 &&
      (span.endYear == null || (typeof span.endYear === 'number' && span.endYear >= firstYear)),
  );
}

function isLatestOpenHouseSpan(row: ApiRecord): boolean {
  const spans = memberTerms(row);
  if (!spans) return false;
  let latest: ApiRecord | undefined;
  let latestStart = Number.NEGATIVE_INFINITY;
  for (const span of spans) {
    if (span.endYear != null) continue;
    const start = typeof span.startYear === 'number' ? span.startYear : Number.NEGATIVE_INFINITY;
    if (latest === undefined || start >= latestStart) {
      latest = span;
      latestStart = start;
    }
  }
  return latest?.chamber === HOUSE_CHAMBER;
}

function rowDistrictOrAtLarge(row: ApiRecord): number | undefined {
  if (row.district == null) return 0;
  return typeof row.district === 'number' ? row.district : undefined;
}

function filterByName(
  rows: readonly ApiRecord[],
  queryTokens: readonly string[],
): { rows: ApiRecord[]; surnameFallback: boolean } {
  if (queryTokens.length === 0) return { rows: [], surnameFallback: false };

  const primary = rows.filter((row) => {
    if (typeof row.name !== 'string') return false;
    const nameTokens = new Set(tokenizeWords(row.name));
    return queryTokens.every((token) => nameTokens.has(token));
  });
  if (primary.length > 0) return { rows: primary, surnameFallback: false };

  const fallback = rows.filter((row) => {
    if (typeof row.name !== 'string') return false;
    const surnameTokens = new Set(extractSurnameTokens(row.name));
    return queryTokens.some((token) => surnameTokens.has(token));
  });
  return { rows: fallback, surnameFallback: fallback.length > 0 };
}

function extractSurnameTokens(name: string): string[] {
  const comma = name.indexOf(',');
  const surname = comma === -1 ? name : name.slice(0, comma);
  const tokens = tokenizeWords(surname);
  while (tokens.length > 1) {
    const tail = tokens[tokens.length - 1];
    if (tail === undefined || !GENERATIONAL_SUFFIXES.has(tail)) break;
    tokens.pop();
  }
  return tokens;
}

function memberTerms(record: ApiRecord): ApiRecord[] | undefined {
  const raw = record.terms;
  if (Array.isArray(raw)) return raw.filter(isApiRecord);
  if (isApiRecord(raw) && Array.isArray(raw.item)) return raw.item.filter(isApiRecord);
  return;
}

function normalizedBioguideId(row: ApiRecord): string | undefined {
  return typeof row.bioguideId === 'string' && row.bioguideId.length > 0
    ? row.bioguideId.toUpperCase()
    : undefined;
}

function distinctMembers(rows: readonly ApiRecord[]): ApiRecord[] {
  const seen = new Set<string>();
  return rows.filter((row) => {
    const id = normalizedBioguideId(row);
    if (id === undefined) return true;
    if (seen.has(id)) return false;
    seen.add(id);
    return true;
  });
}

function isApiRecord(value: unknown): value is ApiRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Iterative rough retained-byte estimator for JSON-shaped records: UTF-16 code
 * units for strings plus fixed allowances for arrays, objects, properties, and
 * primitives (~3.3 MiB for the live 2,697-row unscoped roster vs 1.19 MiB compact JSON).
 */
function estimateBytes(root: unknown): number {
  const stack: unknown[] = [root];
  let total = 0;
  while (stack.length > 0) {
    const value = stack.pop();
    if (typeof value === 'string') {
      total += value.length * 2;
    } else if (typeof value !== 'object' || value === null) {
      total += 8;
    } else if (Array.isArray(value)) {
      total += 32;
      for (const item of value) stack.push(item);
    } else {
      total += 64;
      for (const [key, entry] of Object.entries(value)) {
        total += key.length * 2 + 16;
        stack.push(entry);
      }
    }
  }
  return total;
}

/**
 * Fresh context for a shared single-flight load so the initiating caller's
 * elapsed budget, abort signal, auth, and session never bleed into or shorten a
 * load shared with concurrent waiters.
 */
function createLoadContext(ctx: Context, signal: AbortSignal): Context {
  const { auth: _auth, sessionId: _sessionId, ...base } = ctx;
  const request = requestContextService.createRequestContext({ operation: 'memberRoster.load' });
  return {
    ...base,
    requestId: request.requestId,
    timestamp: request.timestamp,
    signal,
  };
}

async function withSiblingAbort<T>(
  ctx: Context,
  run: (branchCtx: Context, branchSignal: AbortSignal) => Promise<T>,
): Promise<T> {
  const sibling = new AbortController();
  const branchSignal = ctx.signal ? AbortSignal.any([ctx.signal, sibling.signal]) : sibling.signal;
  const branchCtx: Context = { ...ctx, signal: branchSignal };
  try {
    return await run(branchCtx, branchSignal);
  } catch (error) {
    sibling.abort();
    throw error;
  }
}

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  signal: AbortSignal,
  fn: (item: T, workerSignal: AbortSignal) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let nextIndex = 0;
  const workerCount = Math.min(concurrency, items.length);
  const sibling = new AbortController();
  const linked = AbortSignal.any([signal, sibling.signal]);

  const worker = async (): Promise<void> => {
    while (nextIndex < items.length) {
      if (linked.aborted) return;
      const index = nextIndex++;
      const item = items[index];
      if (item === undefined) continue;
      results[index] = await fn(item, linked);
    }
  };

  try {
    await Promise.all(Array.from({ length: workerCount }, () => worker()));
  } catch (error) {
    sibling.abort();
    throw error;
  }
  if (signal.aborted) throw requestCancelled('The member roster read was cancelled.');
  return results;
}

/** Resolve with the shared load's outcome, or reject as cancelled as soon as `signal` aborts. */
async function settledOrAborted<T>(
  settled: Promise<Settled<T>>,
  signal: AbortSignal,
): Promise<Settled<T>> {
  const { promise: aborted, reject } = Promise.withResolvers<never>();
  const onAbort = () =>
    reject(requestCancelled('The wait for Congress.gov member data was cancelled.'));
  if (signal.aborted) onAbort();
  else signal.addEventListener('abort', onAbort, { once: true });
  try {
    return await Promise.race([settled, aborted]);
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}
