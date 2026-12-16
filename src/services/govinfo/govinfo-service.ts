/**
 * @fileoverview GovInfo `CHRG` collection client for printed hearing titles and
 * issue dates. Kept isolated from `CongressApiService` so GovInfo calls never
 * spend Congress.gov's rate-limit bucket, while reusing `CONGRESS_API_KEY` via
 * the `X-Api-Key` header only and sharing each call's 50-second budget
 * (`call-budget.ts`).
 *
 * Each congress's `CHRG` listing is walked once via cursor pagination
 * (`pageSize=1000`, `offsetMark=*`), parsed into a `jacketNumber -> metadata`
 * map, and cached for one hour in a byte-bounded LRU (16 MiB). Concurrent calls
 * for the same congress share one in-flight load whose `AbortController` fires
 * only when its last waiter leaves; every returned map is cloned so caller
 * mutations cannot corrupt cached entries.
 *
 * @module services/govinfo/govinfo-service
 */

import type { Context } from '@cyanheads/mcp-ts-core';
import {
  configurationError,
  JsonRpcErrorCode,
  McpError,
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
import { getServerConfig } from '@/config/server-config.js';
import { CALL_BUDGET_MS, type CallBudgetOptions, withCallBudget } from '@/services/call-budget.js';
import { ordinal } from '@/utils/congress-calendar.js';

const DEFAULT_BASE_URL = 'https://api.govinfo.gov';
const COLLECTION_PATH = '/collections/CHRG/1970-01-01T00:00:00Z';
const PAGE_SIZE = 1000;
const CACHE_TTL_MS = 60 * 60 * 1000;
const ATTEMPT_TIMEOUT_MS = 10_000;
const MAX_ATTEMPTS = 2;
const BASE_BACKOFF_MS = 1000;

/** Approximate fixed heap bytes per cached jacket entry (Map slot, object header, keys). */
const ENTRY_OVERHEAD_BYTES = 64;

/** Maximum retained UTF-16 bytes across all cached congress maps (matches `VoteviewSource`). */
export const GOVINFO_CACHE_MAX_BYTES = 16 * 1024 * 1024;

/** Maximum wait for optional enrichment on unfiltered `congressgov_hearings` `list` calls. */
export const GOVINFO_ENRICHMENT_WAIT_MS = 10_000;

/**
 * Matches GovInfo `CHRG` package identifiers (with optional `GPO-` prefix and
 * leading zeros on the jacket number). Adjacent tokens are disjoint, so matching
 * runs in linear time; `GOVPUB-*` identifiers do not match.
 */
const PACKAGE_ID_RE = /^(?:GPO-)?CHRG-(\d+)(?:shrg|hhrg|jhrg)0*([1-9]\d*)$/i;
const HTML_RESPONSE_RE = /^\s*<(!DOCTYPE\s+html|html[\s>])/i;

const API_KEY_REJECTED_RECOVERY = {
  hint: 'This is a server configuration problem, not a request problem: the operator must replace CONGRESS_API_KEY with a valid api.data.gov key (https://api.data.gov/signup/) or unset it to fall back to the rate-limited DEMO_KEY, then restart the server.',
} as const;

const RATE_LIMITED_RECOVERY = {
  hint: 'Follow Retry-After when supplied; otherwise wait and reduce request frequency. GovInfo enforces a separate quota from Congress.gov (DEMO_KEY allows 10 requests/hour; valid upstream response headers govern registered keys, documented up to 36,000/hour for GovInfo keys).',
} as const;

const UPSTREAM_ERROR_RECOVERY = {
  hint: 'Retry after a short delay; GovInfo may be temporarily degraded. Omit filter to browse un-enriched Congress.gov hearing rows.',
} as const;

/** Metadata attached to a matching Congress.gov printed hearing list row. */
export interface GovInfoHearingMeta {
  dateIssued?: string;
  title?: string;
}

/** Options controlling how long one caller waits on a GovInfo load. */
export interface GovInfoTitlesOptions {
  /** Cap on this caller's wait (in ms), clamped below the remaining call budget. */
  maxWaitMs?: number | undefined;
  /** Additional cancellation signal scoped to this caller's wait (never cancels other waiters). */
  signal?: AbortSignal | undefined;
}

type Settled<T> = { ok: true; value: T } | { ok: false; error: unknown };

interface CachedCongress {
  readonly data: Map<number, GovInfoHearingMeta>;
  readonly loadedAt: number;
  readonly retainedBytes: number;
}

interface SharedLoad {
  readonly controller: AbortController;
  readonly settled: Promise<Settled<Map<number, GovInfoHearingMeta>>>;
  waiters: number;
}

interface CollectionPage {
  readonly nextPage: string | null | undefined;
  readonly packages: readonly Record<string, unknown>[];
}

/**
 * Parse a GovInfo `CHRG` `packageId` into its numeric jacket number for `congress`.
 * Accepts optional `GPO-` prefixes and leading-zero jacket numbers; returns
 * `undefined` for other congresses, `GOVPUB-*` IDs, trailing suffixes, or
 * integers outside JavaScript's safe-integer range.
 */
export function parseHearingPackageId(packageId: string, congress: number): number | undefined {
  const match = PACKAGE_ID_RE.exec(packageId);
  if (!match) return;
  const congressDigits = (match[1] as string).replace(/^0+/, '');
  const jacketDigits = match[2] as string;
  if (congressDigits !== String(congress)) return;
  const jacketNumber = Number(jacketDigits);
  if (!Number.isSafeInteger(jacketNumber) || String(jacketNumber) !== jacketDigits) return;
  return jacketNumber;
}

/** Isolated client for GovInfo's `CHRG` printed hearings collection. */
export class GovInfoService {
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly origin: string;
  private readonly maxBytes: number;
  /** Insertion order is recency: a hit moves its entry to the end. */
  private readonly cache = new Map<number, CachedCongress>();
  private cachedBytes = 0;
  private readonly loads = new Map<number, SharedLoad>();

  constructor(baseUrl: string = DEFAULT_BASE_URL, maxBytes: number = GOVINFO_CACHE_MAX_BYTES) {
    this.apiKey = getServerConfig().apiKey;
    this.baseUrl = baseUrl.replace(/\/$/, '');
    this.origin = new URL(this.baseUrl).origin;
    this.maxBytes = maxBytes;
  }

  /**
   * Return a cloned `jacketNumber -> { title?, dateIssued? }` map for `congress`.
   * Serves from cache while fresh, else joins or starts a single in-flight load
   * under the caller's cancellation signal, call budget, and optional `maxWaitMs`.
   */
  async getHearingTitles(
    congress: number,
    ctx?: Context,
    options?: GovInfoTitlesOptions,
  ): Promise<Map<number, GovInfoHearingMeta>> {
    const callerSignal = isNativeAbortSignal(ctx?.signal) ? ctx.signal : undefined;
    const extraSignal = isNativeAbortSignal(options?.signal) ? options.signal : undefined;
    if (callerSignal?.aborted || extraSignal?.aborted) {
      throw requestCancelled('The GovInfo hearing titles lookup was cancelled.');
    }

    const cached = this.cache.get(congress);
    if (cached) {
      this.cache.delete(congress);
      if (Date.now() - cached.loadedAt < CACHE_TTL_MS) {
        this.cache.set(congress, cached);
        return cloneTitleMap(cached.data);
      }
      this.cachedBytes -= cached.retainedBytes;
    }
    const waitSignal =
      callerSignal && extraSignal
        ? AbortSignal.any([callerSignal, extraSignal])
        : (callerSignal ?? extraSignal);

    const maxWaitMs = options?.maxWaitMs;
    if (maxWaitMs !== undefined && !(maxWaitMs > 0)) {
      throw enrichmentWaitExpired(congress, maxWaitMs);
    }

    if (ctx !== undefined && !(Date.parse(ctx.timestamp) + CALL_BUDGET_MS - Date.now() > 0)) {
      await withCallBudget(
        async () => undefined,
        this.waitBudgetOptions(congress, ctx, waitSignal),
      );
    }

    const load = this.loads.get(congress) ?? this.startLoad(congress);
    const data = await this.waitFor(load, congress, ctx, waitSignal, maxWaitMs);
    return cloneTitleMap(data);
  }

  private startLoad(congress: number): SharedLoad {
    const controller = new AbortController();
    const settled = this.fetchCongress(congress, controller.signal).then(
      (value): Settled<Map<number, GovInfoHearingMeta>> => {
        this.finish(congress, load);
        if (!controller.signal.aborted) this.store(congress, value);
        return { ok: true, value };
      },
      (error: unknown): Settled<Map<number, GovInfoHearingMeta>> => {
        this.finish(congress, load);
        return { ok: false, error };
      },
    );
    const load: SharedLoad = { controller, settled, waiters: 0 };
    this.loads.set(congress, load);
    return load;
  }

  private finish(congress: number, load: SharedLoad): void {
    if (this.loads.get(congress) === load) this.loads.delete(congress);
  }

  /**
   * Wait on a shared load under this caller's own budget, optional enrichment cap,
   * and cancellation signal. Only the last waiter leaving an unfinished load aborts
   * the underlying fetch; the load's own error is rethrown outside `withCallBudget`
   * so an attempt timeout inside it is not relabeled as a 50-second budget expiry.
   */
  private async waitFor(
    load: SharedLoad,
    congress: number,
    ctx: Context | undefined,
    signal: AbortSignal | undefined,
    maxWaitMs: number | undefined,
  ): Promise<Map<number, GovInfoHearingMeta>> {
    load.waiters++;
    let outcome: Settled<Map<number, GovInfoHearingMeta>>;
    try {
      outcome = await withCallBudget(
        (attempt) => settledOrAborted(load.settled, attempt.signal, maxWaitMs, congress),
        this.waitBudgetOptions(congress, ctx, signal),
      );
    } finally {
      load.waiters--;
      if (load.waiters === 0 && this.loads.get(congress) === load) {
        this.loads.delete(congress);
        load.controller.abort(new DOMException('No call is waiting on this load.', 'AbortError'));
      }
    }
    if (!outcome.ok) throw outcome.error;
    return outcome.value;
  }

  private waitBudgetOptions(
    congress: number,
    ctx: Context | undefined,
    signal: AbortSignal | undefined,
  ): CallBudgetOptions {
    const operation = `GovInfoService wait CHRG ${congress}`;
    return {
      call: ctx,
      attemptTimeoutMs: CALL_BUDGET_MS,
      upstream: 'GovInfo',
      request: `the hearing titles for the ${ordinal(congress)} Congress`,
      recovery: UPSTREAM_ERROR_RECOVERY,
      operation,
      context: this.requestContext(ctx, operation),
      maxRetries: 0,
      ...(signal ? { signal } : {}),
    };
  }

  private store(congress: number, data: Map<number, GovInfoHearingMeta>): void {
    const previous = this.cache.get(congress);
    if (previous) {
      this.cache.delete(congress);
      this.cachedBytes -= previous.retainedBytes;
    }
    const retainedBytes = estimateRetainedBytes(data);
    if (retainedBytes > this.maxBytes) return;
    this.cache.set(congress, { data, retainedBytes, loadedAt: Date.now() });
    this.cachedBytes += retainedBytes;
    for (const [key, entry] of this.cache) {
      if (this.cachedBytes <= this.maxBytes) break;
      this.cache.delete(key);
      this.cachedBytes -= entry.retainedBytes;
    }
  }

  private async fetchCongress(
    congress: number,
    signal: AbortSignal,
  ): Promise<Map<number, GovInfoHearingMeta>> {
    const seenMarks = new Set<string>(['*']);
    const seenPackageIds = new Set<string>();
    const seenJacketTitle = new Map<number, string | undefined>();
    const collidedJackets = new Set<number>();
    const collidedDates = new Set<number>();
    const byJacket = new Map<number, GovInfoHearingMeta>();
    let offsetMark = '*';

    for (;;) {
      const url = this.buildPageUrl(congress, offsetMark);
      const page = await this.fetchPage(url, congress, signal);
      if (page.packages.length === 0) break;

      for (const pkg of page.packages) {
        const packageId = typeof pkg.packageId === 'string' ? pkg.packageId : undefined;
        if (!packageId || seenPackageIds.has(packageId)) continue;
        seenPackageIds.add(packageId);

        const jacket = parseHearingPackageId(packageId, congress);
        if (jacket === undefined || collidedJackets.has(jacket)) continue;

        const title =
          typeof pkg.title === 'string' && pkg.title.trim().length > 0 ? pkg.title : undefined;
        const dateIssued =
          typeof pkg.dateIssued === 'string' && pkg.dateIssued.trim().length > 0
            ? pkg.dateIssued
            : undefined;

        if (seenJacketTitle.has(jacket)) {
          const priorTitle = seenJacketTitle.get(jacket);
          if (priorTitle !== title) {
            collidedJackets.add(jacket);
            byJacket.delete(jacket);
            continue;
          }
          const existing = byJacket.get(jacket);
          if (
            existing?.dateIssued !== undefined &&
            dateIssued !== undefined &&
            existing.dateIssued !== dateIssued
          ) {
            collidedDates.add(jacket);
            if (existing.title !== undefined) byJacket.set(jacket, { title: existing.title });
            else byJacket.delete(jacket);
          } else if (
            !collidedDates.has(jacket) &&
            existing?.dateIssued === undefined &&
            dateIssued !== undefined
          ) {
            byJacket.set(jacket, {
              ...(existing?.title !== undefined ? { title: existing.title } : {}),
              dateIssued,
            });
          }
          continue;
        }

        seenJacketTitle.set(jacket, title);
        if (title !== undefined || dateIssued !== undefined) {
          byJacket.set(jacket, {
            ...(title !== undefined ? { title } : {}),
            ...(dateIssued !== undefined ? { dateIssued } : {}),
          });
        }
      }

      if (page.nextPage == null || page.nextPage === '') break;
      const nextMark = this.extractNextOffsetMark(page.nextPage);
      if (seenMarks.has(nextMark)) {
        throw invalidGovInfoResponse('GovInfo returned a repeating nextPage cursor.');
      }
      seenMarks.add(nextMark);
      offsetMark = nextMark;
    }

    return byJacket;
  }

  private buildPageUrl(congress: number, offsetMark: string): URL {
    /** `X-Api-Key` is sent as a header in `fetchPage`, never in the query string. */
    const url = new URL(`${this.baseUrl}${COLLECTION_PATH}`);
    url.searchParams.set('congress', String(congress));
    url.searchParams.set('pageSize', String(PAGE_SIZE));
    url.searchParams.set('offsetMark', offsetMark);
    return url;
  }

  /**
   * Verify `nextPage` stays on the configured origin and extract only its
   * `offsetMark` cursor so the next request is rebuilt against `this.baseUrl`.
   */
  private extractNextOffsetMark(nextPage: string): string {
    let parsed: URL;
    try {
      parsed = new URL(nextPage);
    } catch (error) {
      throw invalidGovInfoResponse('GovInfo returned a malformed nextPage link.', { cause: error });
    }
    if (parsed.origin !== this.origin) {
      throw invalidGovInfoResponse(
        'GovInfo returned a nextPage link pointing to a different origin.',
      );
    }
    const offsetMark = parsed.searchParams.get('offsetMark');
    if (!offsetMark) {
      throw invalidGovInfoResponse(
        'GovInfo returned a nextPage link without an offsetMark cursor.',
      );
    }
    return offsetMark;
  }

  private fetchPage(url: URL, congress: number, signal: AbortSignal): Promise<CollectionPage> {
    const operation = `GovInfoService GET CHRG ${congress}`;
    const context = this.requestContext(undefined, operation);
    return withRetry(
      async ({ signal: attemptSignal }) => {
        let text: string;
        try {
          /** Reject 3xx redirects so `X-Api-Key` can never follow a hop to another origin. */
          const response = await fetchWithTimeout(url, ATTEMPT_TIMEOUT_MS, context, {
            headers: { Accept: 'application/json', 'X-Api-Key': this.apiKey },
            redirect: 'error',
            signal: attemptSignal,
          });
          text = await response.text();
        } catch (error) {
          if (
            attemptSignal.aborted ||
            (error instanceof McpError && error.code === JsonRpcErrorCode.RequestCancelled)
          ) {
            throw error;
          }
          throw classifyGovInfoError(error);
        }
        return parseCollectionPage(text);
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

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function invalidGovInfoResponse(message: string, options?: { cause: unknown }): McpError {
  return serviceUnavailable(
    message,
    { reason: 'upstream_error', retryable: false, recovery: UPSTREAM_ERROR_RECOVERY },
    options,
  );
}

function parseCollectionPage(text: string): CollectionPage {
  const trimmed = text.trim();
  if (!trimmed || HTML_RESPONSE_RE.test(trimmed)) {
    throw invalidGovInfoResponse('GovInfo returned invalid JSON.');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch (error) {
    throw invalidGovInfoResponse('GovInfo returned invalid JSON.', { cause: error });
  }
  if (
    !isPlainRecord(parsed) ||
    !Array.isArray(parsed.packages) ||
    !parsed.packages.every(isPlainRecord)
  ) {
    throw invalidGovInfoResponse('GovInfo returned an unexpected hearing collection response.');
  }
  const nextPage = parsed.nextPage;
  if (nextPage !== undefined && nextPage !== null && typeof nextPage !== 'string') {
    throw invalidGovInfoResponse('GovInfo returned an unexpected nextPage value.');
  }
  return { packages: parsed.packages, nextPage };
}

function readUpstreamBody(error: McpError): string | undefined {
  for (let current: unknown = error; current instanceof McpError; current = current.cause) {
    if (typeof current.data?.body === 'string') return current.data.body;
  }
  return;
}

function readGatewayKeyCode(body: string | undefined): string | undefined {
  if (!body) return;
  try {
    const parsed: unknown = JSON.parse(body);
    const code =
      isPlainRecord(parsed) && isPlainRecord(parsed.error) ? parsed.error.code : undefined;
    return typeof code === 'string' && code.startsWith('API_KEY_') ? code : undefined;
  } catch {
    return;
  }
}

function classifyGovInfoError(error: unknown): McpError {
  const mcp = error instanceof McpError ? error : undefined;
  const status = typeof mcp?.data?.status === 'number' ? mcp.data.status : undefined;
  const suffix = status !== undefined ? ` (HTTP ${status})` : '';
  const opts = { cause: error };

  if (
    mcp &&
    (mcp.code === JsonRpcErrorCode.Unauthorized ||
      mcp.code === JsonRpcErrorCode.Forbidden ||
      status === 401 ||
      status === 403)
  ) {
    const upstreamCode = readGatewayKeyCode(readUpstreamBody(mcp));
    if (upstreamCode !== undefined) {
      return configurationError(
        `GovInfo's api.data.gov gateway rejected the server's API key with ${upstreamCode}${suffix}.`,
        {
          ...(status !== undefined ? { status } : {}),
          retryable: false,
          upstreamCode,
          reason: 'api_key_rejected',
          recovery: API_KEY_REJECTED_RECOVERY,
        },
        opts,
      );
    }
  }

  if (mcp?.code === JsonRpcErrorCode.RateLimited || status === 429) {
    const retryAfter = typeof mcp?.data?.retryAfter === 'string' ? mcp.data.retryAfter : undefined;
    const asked = retryAfter === undefined ? '' : `, Retry-After ${retryAfter}`;
    return rateLimited(
      `GovInfo API quota reached (HTTP 429${asked}). GovInfo enforces a separate quota from Congress.gov, shared across clients using the same key or demo IP (DEMO_KEY is limited to 10 requests/hour).`,
      {
        status: 429,
        reason: 'rate_limited',
        ...(retryAfter === undefined ? {} : { retryAfter }),
        recovery: RATE_LIMITED_RECOVERY,
      },
      opts,
    );
  }

  if (status !== undefined && status >= 400 && status < 500) {
    return serviceUnavailable(
      `GovInfo returned an unexpected client error (HTTP ${status}).`,
      { status, reason: 'upstream_error', retryable: false, recovery: UPSTREAM_ERROR_RECOVERY },
      opts,
    );
  }

  if (
    (status !== undefined && status >= 300 && status < 400) ||
    mcp?.code === JsonRpcErrorCode.InvalidRequest
  ) {
    return serviceUnavailable(
      `GovInfo returned an unexpected redirect${suffix}.`,
      {
        ...(status !== undefined ? { status } : {}),
        reason: 'upstream_error',
        retryable: false,
        recovery: UPSTREAM_ERROR_RECOVERY,
      },
      opts,
    );
  }

  if (mcp?.code === JsonRpcErrorCode.Timeout) {
    return timeout(
      status === undefined
        ? `GovInfo did not complete the request within the ${ATTEMPT_TIMEOUT_MS}-millisecond deadline.`
        : `GovInfo returned a timeout response (HTTP ${status}).`,
      {
        ...(status !== undefined ? { status } : {}),
        reason: 'upstream_timeout',
        retryable: true,
        ...(mcp.data?.errorSource === 'FetchSignalTimeout'
          ? { errorSource: 'FetchSignalTimeout' }
          : {}),
        recovery: UPSTREAM_ERROR_RECOVERY,
      },
      opts,
    );
  }

  return serviceUnavailable(
    `GovInfo returned an unexpected error${suffix}.`,
    {
      ...(status !== undefined ? { status } : {}),
      reason: 'upstream_error',
      ...(mcp?.data?.retryable === false ? { retryable: false } : {}),
      recovery: UPSTREAM_ERROR_RECOVERY,
    },
    opts,
  );
}

function enrichmentWaitExpired(congress: number, maxWaitMs: number): McpError {
  const seconds = Math.max(0, maxWaitMs) / 1000;
  return timeout(
    `GovInfo did not return hearing titles for the ${ordinal(congress)} Congress within the ${seconds}-second enrichment wait.`,
    { reason: 'upstream_timeout', retryable: true, recovery: UPSTREAM_ERROR_RECOVERY },
  );
}

async function settledOrAborted<T>(
  settled: Promise<Settled<T>>,
  signal: AbortSignal,
  maxWaitMs: number | undefined,
  congress: number,
): Promise<Settled<T>> {
  const { promise: ended, reject } = Promise.withResolvers<never>();
  const onAbort = () =>
    reject(requestCancelled('The wait for GovInfo hearing titles was cancelled.'));
  let timer: ReturnType<typeof setTimeout> | undefined;
  if (signal.aborted) {
    onAbort();
  } else {
    signal.addEventListener('abort', onAbort, { once: true });
    if (maxWaitMs !== undefined) {
      timer = setTimeout(() => reject(enrichmentWaitExpired(congress, maxWaitMs)), maxWaitMs);
    }
  }
  try {
    return await Promise.race([settled, ended]);
  } finally {
    signal.removeEventListener('abort', onAbort);
    if (timer !== undefined) clearTimeout(timer);
  }
}

function estimateRetainedBytes(data: ReadonlyMap<number, GovInfoHearingMeta>): number {
  let total = ENTRY_OVERHEAD_BYTES;
  for (const meta of data.values()) {
    total +=
      ENTRY_OVERHEAD_BYTES + 2 * ((meta.title?.length ?? 0) + (meta.dateIssued?.length ?? 0));
  }
  return total;
}

function cloneTitleMap(
  source: ReadonlyMap<number, GovInfoHearingMeta>,
): Map<number, GovInfoHearingMeta> {
  const copy = new Map<number, GovInfoHearingMeta>();
  for (const [jacket, meta] of source) copy.set(jacket, { ...meta });
  return copy;
}

function isNativeAbortSignal(value: unknown): value is AbortSignal {
  if (
    typeof AbortSignal !== 'function' ||
    typeof AbortSignal.prototype.throwIfAborted !== 'function' ||
    !value
  ) {
    return false;
  }
  try {
    AbortSignal.prototype.throwIfAborted.call(value);
    return true;
  } catch (error) {
    return !(error instanceof TypeError);
  }
}

let _service: GovInfoService | undefined;

/** Initialize the process-wide `GovInfoService` singleton inside `createApp()` `setup()`. */
export function initGovInfo(baseUrl?: string, maxBytes?: number): void {
  _service = new GovInfoService(baseUrl, maxBytes);
}

/** Return the initialized `GovInfoService` singleton. */
export function getGovInfo(): GovInfoService {
  if (!_service) throw new Error('GovInfoService not initialized — call initGovInfo() in setup()');
  return _service;
}
