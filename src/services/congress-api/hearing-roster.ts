/**
 * @fileoverview Complete printed-hearing scope loader for filtered
 * `congressgov_hearings` `list` calls. Fetches page 1 first (so empty scopes
 * skip any companion load), then walks remaining 250-row pages with bounded
 * concurrency alongside an optional companion loader (GovInfo titles),
 * deduplicates by `(chamber, jacketNumber)`, re-reads a centered page at any
 * 250-row boundary when a duplicate appears, and caches complete scopes per
 * `CongressApiService` (`WeakMap`, 1-hour TTL, bounded LRU, cloned on return).
 * @module services/congress-api/hearing-roster
 */

import type { Context } from '@cyanheads/mcp-ts-core';
import { requestCancelled } from '@cyanheads/mcp-ts-core/errors';
import {
  type CongressApiService,
  getCongressApi,
} from '@/services/congress-api/congress-api-service.js';
import type { HEARING_CHAMBERS } from '@/services/congress-api/types.js';

type ApiRecord = Record<string, unknown>;
type HearingChamber = (typeof HEARING_CHAMBERS)[number];

const PAGE_SIZE = 250;
const PAGE_CONCURRENCY = 6;
const ROSTER_TTL_MS = 60 * 60 * 1000;
const POSITIVE_DIGITS_RE = /^0*[1-9]\d*$/;

/** Maximum complete hearing scopes retained per `CongressApiService` instance (LRU). */
export const HEARING_ROSTER_MAX_SCOPES = 32;

/** Scope of a printed hearing list walk. */
export interface HearingScope {
  chamber?: HearingChamber | undefined;
  congress: number;
}

/** Complete, deduplicated hearing scope. */
export interface HearingRoster {
  data: ApiRecord[];
  pagination: { count: number; nextOffset: null };
}

interface CachedRoster {
  readonly expiresAt: number;
  readonly loadOrder: number;
  readonly roster: HearingRoster;
}

interface ScopedRows {
  readonly complete: boolean;
  readonly count: number;
  readonly data: ApiRecord[];
}

/** Roster entries belong to the `CongressApiService` instance that served them. */
const rosterCaches = new WeakMap<CongressApiService, Map<string, CachedRoster>>();
let nextLoadOrder = 0;

function isNativeAbortSignal(signal: unknown): signal is AbortSignal {
  return typeof AbortSignal !== 'undefined' && signal instanceof AbortSignal;
}

/**
 * Fetch the complete printed-hearing set for `scope`, invoking `onNonEmpty`
 * only once the scope is confirmed non-empty (from cache or after page 1) and
 * running it concurrently with any remaining Congress.gov pages.
 */
export async function fetchAllHearings<TCompanion = undefined>(
  scope: HearingScope,
  ctx: Context,
  onNonEmpty?: (signal: AbortSignal) => Promise<TCompanion>,
): Promise<{ roster: HearingRoster; companion: TCompanion | undefined }> {
  if (ctx.signal?.aborted) throw requestCancelled('The hearing roster read was cancelled.');
  const api = getCongressApi();
  let cache = rosterCaches.get(api);
  if (!cache) {
    cache = new Map();
    rosterCaches.set(api, cache);
  }

  const key = `${scope.congress}/${scope.chamber ?? ''}`;
  const cached = cache.get(key);
  if (cached) {
    cache.delete(key);
    if (cached.expiresAt > Date.now()) {
      cache.set(key, cached);
      const roster = structuredClone(cached.roster);
      if (roster.pagination.count === 0 || !onNonEmpty) return { roster, companion: undefined };
      const nativeSignal = isNativeAbortSignal(ctx.signal) ? ctx.signal : undefined;
      const companion = await onNonEmpty(nativeSignal ?? new AbortController().signal);
      if (ctx.signal?.aborted) throw requestCancelled('The hearing roster read was cancelled.');
      return { roster, companion };
    }
  }

  const loadOrder = ++nextLoadOrder;
  const firstPage = await api.listHearings(
    { congress: scope.congress, chamber: scope.chamber, limit: PAGE_SIZE, offset: 0 },
    ctx,
  );
  if (ctx.signal?.aborted) throw requestCancelled('The hearing roster read was cancelled.');

  const count = firstPage.pagination.count;
  if (count === 0) {
    const empty: HearingRoster = { data: [], pagination: { count: 0, nextOffset: null } };
    if (firstPage.data.length === 0 && firstPage.pagination.nextOffset == null) {
      storeRoster(cache, key, empty, loadOrder);
    }
    return { roster: empty, companion: undefined };
  }

  const remainingOffsets: number[] = [];
  if (firstPage.pagination.nextOffset != null) {
    for (let offset = firstPage.pagination.nextOffset; offset < count; offset += PAGE_SIZE) {
      remainingOffsets.push(offset);
    }
  }

  const sibling = new AbortController();
  const nativeSignal = isNativeAbortSignal(ctx.signal) ? ctx.signal : undefined;
  const pageSignal = nativeSignal
    ? AbortSignal.any([nativeSignal, sibling.signal])
    : sibling.signal;
  const pageCtx: Context = { ...ctx, signal: pageSignal };
  const shouldStop = () => pageSignal.aborted || Boolean(ctx.signal?.aborted);
  const companionPromise = onNonEmpty
    ? onNonEmpty(pageSignal)
    : Promise.resolve(undefined as TCompanion | undefined);
  const pagesPromise = loadRemainingAndRepair(
    api,
    scope,
    firstPage,
    remainingOffsets,
    count,
    shouldStop,
    pageCtx,
  );
  /** Attach rejection handlers immediately so aborting the sibling after the first failure never emits an unhandled rejection. */
  companionPromise.catch(() => undefined);
  pagesPromise.catch(() => undefined);

  let scoped: ScopedRows;
  let companion: TCompanion | undefined;
  try {
    [scoped, companion] = await Promise.all([pagesPromise, companionPromise]);
  } catch (error) {
    sibling.abort();
    throw error;
  }
  if (ctx.signal?.aborted) throw requestCancelled('The hearing roster read was cancelled.');

  const roster: HearingRoster = {
    data: scoped.data,
    pagination: { count: scoped.count, nextOffset: null },
  };
  if (scoped.complete) storeRoster(cache, key, roster, loadOrder);
  return { roster, companion };
}

async function loadRemainingAndRepair(
  api: CongressApiService,
  scope: HearingScope,
  firstPage: { data: ApiRecord[]; pagination: { count: number; nextOffset: number | null } },
  remainingOffsets: readonly number[],
  count: number,
  shouldStop: () => boolean,
  ctx: Context,
): Promise<ScopedRows> {
  let consistent = firstPage.data.length === Math.min(PAGE_SIZE, count);
  const tailPages = await mapWithConcurrency(
    remainingOffsets,
    PAGE_CONCURRENCY,
    shouldStop,
    (offset) =>
      api.listHearings(
        { congress: scope.congress, chamber: scope.chamber, limit: PAGE_SIZE, offset },
        ctx,
      ),
  );
  if (shouldStop()) return { data: [], count, complete: false };

  const pages: ApiRecord[][] = [firstPage.data];
  for (let i = 0; i < remainingOffsets.length; i++) {
    const offset = remainingOffsets[i] as number;
    const page = tailPages[i];
    if (!page) {
      consistent = false;
      continue;
    }
    if (page.pagination.count !== count) consistent = false;
    if (page.data.length !== Math.min(PAGE_SIZE, count - offset)) consistent = false;
    pages.push(page.data);
  }

  const read = pages.flat();
  const data = distinctRows(read);
  if (data.length === read.length) return finalizeScope(data, count, consistent);

  const affected = affectedBoundaryIndices(pages);
  if (affected.length === 0) return finalizeScope(data, count, consistent);

  const boundaries = affected.map((index) => remainingOffsets[index] as number);
  const centred = await mapWithConcurrency(boundaries, PAGE_CONCURRENCY, shouldStop, (boundary) =>
    api.listHearings(
      {
        congress: scope.congress,
        chamber: scope.chamber,
        limit: PAGE_SIZE,
        offset: Math.max(0, boundary - PAGE_SIZE / 2),
      },
      ctx,
    ),
  );
  if (shouldStop()) return { data: [], count, complete: false };

  const merged = distinctRows([...data, ...centred.flatMap((page) => page?.data ?? [])]);
  const repaired = merged.length > data.length ? merged.toSorted(newestFirst) : merged;
  ctx.log.info('Hearing roster re-read at its page boundaries', {
    congress: scope.congress,
    ...(scope.chamber ? { chamber: scope.chamber } : {}),
    boundaries,
    repeatedRows: read.length - data.length,
    restoredRows: repaired.length - data.length,
  });
  return finalizeScope(
    repaired,
    count,
    consistent && centred.every((page) => page !== undefined && page.pagination.count === count),
  );
}

/** Return sorted boundary indices spanned by any key repeated across distinct pages. */
function affectedBoundaryIndices(pages: readonly (readonly ApiRecord[])[]): number[] {
  const firstPageByKey = new Map<string, number>();
  const affected = new Set<number>();
  for (let pageIndex = 0; pageIndex < pages.length; pageIndex++) {
    for (const row of pages[pageIndex] ?? []) {
      const key = hearingRowKey(row);
      if (key === undefined) continue;
      const prior = firstPageByKey.get(key);
      if (prior === undefined) {
        firstPageByKey.set(key, pageIndex);
      } else {
        for (let boundary = prior; boundary < pageIndex; boundary++) affected.add(boundary);
      }
    }
  }
  return [...affected].toSorted((a, b) => a - b);
}

function finalizeScope(data: ApiRecord[], count: number, consistent: boolean): ScopedRows {
  return {
    complete:
      consistent && data.length === count && data.every((row) => hearingRowKey(row) !== undefined),
    count,
    data,
  };
}

/** Parse a hearing row's `jacketNumber` as a positive safe integer, rejecting imprecise digit strings. */
export function rowJacketNumber(row: ApiRecord): number | undefined {
  const jacket = row.jacketNumber;
  if (typeof jacket === 'number' && Number.isSafeInteger(jacket) && jacket > 0) return jacket;
  if (typeof jacket === 'string' && POSITIVE_DIGITS_RE.test(jacket)) {
    const normalized = jacket.replace(/^0+/, '');
    const parsed = Number(normalized);
    if (Number.isSafeInteger(parsed) && String(parsed) === normalized) return parsed;
  }
  return;
}

/** Deduplication key `(chamber, jacketNumber)`, case-insensitive on chamber. */
function hearingRowKey(row: ApiRecord): string | undefined {
  if (typeof row.chamber !== 'string' || row.chamber.trim().length === 0) return;
  const jacket = rowJacketNumber(row);
  return jacket === undefined ? undefined : `${row.chamber.toLowerCase()}:${jacket}`;
}

/** Keep each `(chamber, jacketNumber)` at its first appearance; unkeyed rows pass through. */
function distinctRows(rows: readonly ApiRecord[]): ApiRecord[] {
  const seen = new Set<string>();
  return rows.filter((row) => {
    const key = hearingRowKey(row);
    if (key === undefined) return true;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** Newest `updateDate` first; rows sharing one instant retain their order. */
function newestFirst(a: ApiRecord, b: ApiRecord): number {
  const left = String(a.updateDate ?? '');
  const right = String(b.updateDate ?? '');
  return left === right ? 0 : left < right ? 1 : -1;
}

function storeRoster(
  cache: Map<string, CachedRoster>,
  key: string,
  roster: HearingRoster,
  loadOrder: number,
): void {
  if ((cache.get(key)?.loadOrder ?? 0) >= loadOrder) return;
  const now = Date.now();
  for (const [cachedKey, entry] of cache) {
    if (entry.expiresAt <= now) cache.delete(cachedKey);
  }
  cache.delete(key);
  while (cache.size >= HEARING_ROSTER_MAX_SCOPES) {
    const oldest = cache.keys().next();
    if (oldest.done) break;
    cache.delete(oldest.value);
  }
  cache.set(key, { roster: structuredClone(roster), expiresAt: now + ROSTER_TTL_MS, loadOrder });
}

async function mapWithConcurrency<TInput, TOutput>(
  items: readonly TInput[],
  concurrency: number,
  shouldStop: () => boolean,
  worker: (item: TInput) => Promise<TOutput>,
): Promise<TOutput[]> {
  if (items.length === 0) return [];
  const results = new Array<TOutput>(items.length);
  let nextIndex = 0;
  const run = async (): Promise<void> => {
    while (nextIndex < items.length) {
      if (shouldStop()) return;
      const index = nextIndex++;
      results[index] = await worker(items[index] as TInput);
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, run));
  return results;
}
