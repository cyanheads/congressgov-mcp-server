/**
 * @fileoverview Tool for browsing congressional committees and their activity.
 * @module mcp-server/tools/definitions/committee-lookup
 */

import type { Context } from '@cyanheads/mcp-ts-core';
import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode, McpError, requestCancelled } from '@cyanheads/mcp-ts-core/errors';

import { formatCommittees } from '@/mcp-server/tools/format-helpers.js';
import {
  addNotice,
  anyLetterCase,
  buildEffectiveQuery,
  clampPageLimit,
  congressErrorContracts,
  identityErrorContracts,
  invalidDateRangeErrorContract,
  invalidFilterErrorContract,
  listEnrichment,
  listOrDetail,
  missingIdentityErrorContract,
  missingScopeErrorContract,
  normalizeOptionalString,
  noticeIgnoredInputs,
  noticeOmittedWords,
  notifyIfNoMatches,
  pageLimitInput,
  validateDateTimeRange,
  validateIsoDateTime,
} from '@/mcp-server/tools/tool-helpers.js';
import {
  getCommitteeMembership,
  isOperationalRosterError,
} from '@/services/committee-membership/committee-membership-service.js';
import { compareRosterMembers } from '@/services/committee-membership/parse.js';
import type { RosterChamber } from '@/services/committee-membership/types.js';
import {
  fetchAllCommittees,
  findRosterRow,
  inferChamberFromCode,
  listedChamber,
  readCommittee,
  rosterChamber,
} from '@/services/congress-api/committee-roster.js';
import { getCongressApi } from '@/services/congress-api/congress-api-service.js';
import type { Chamber } from '@/services/congress-api/types.js';
import {
  APOSTROPHE_CODE_POINTS,
  type BoundedWords,
  boundWords,
} from '@/utils/text-normalization.js';

// ── Client-side committee name filter ────────────────────────────────────────

const COMBINING_MARK_RE = /\p{M}+/gu;
/**
 * A run of separators: characters other than letters and digits, plus every apostrophe
 * form. U+02BC MODIFIER LETTER APOSTROPHE is a letter to Unicode, so without the second
 * class it would join `childrenʼs` into one word where `children's` splits.
 */
const NON_WORD_RUN_RE = new RegExp(
  `(?:[^\\p{L}\\p{N}]|[${Array.from(APOSTROPHE_CODE_POINTS, (cp) => String.fromCodePoint(cp)).join('')}])+`,
  'gu',
);

/**
 * Normalize a committee name or `filter` for matching: its lowercase letter and
 * digit words, compatibility forms folded (`Ａrmed` reads `armed`, `ﬁnance` reads
 * `finance`), every combining mark stripped, joined by single spaces. Any other
 * character separates words, apostrophes and `_` included, so `Children's` reads
 * `children s`. A value with no letter or digit reads as `''`.
 */
export function normalizeForMatch(str: string): string {
  /**
   * Strip combining marks before and after NFKD to keep normalization linear.
   * Lowercasing follows NFKD, which can yield capitals (`㎒` reads `MHz`), and the
   * last strip takes the marks NFKD and lowercasing add (`İ` lowercases to `i` + U+0307).
   */
  return str
    .replace(COMBINING_MARK_RE, '')
    .normalize('NFKD')
    .toLowerCase()
    .replace(COMBINING_MARK_RE, '')
    .split(NON_WORD_RUN_RE)
    .filter(Boolean)
    .join(' ');
}

/**
 * The most distinct words of a `filter`, or of a committee name given as
 * `committeeCode`, that take part in matching — well above the words any
 * committee name holds. Bounds the work one value costs.
 */
const MAX_MATCHED_WORDS = 32;

/**
 * The distinct normalized words of `value` in order of first appearance: the first
 * `MAX_MATCHED_WORDS` take part in matching, and `omitted` counts the rest.
 */
function filterWords(value: string): BoundedWords {
  return boundWords(normalizeForMatch(value).split(' ').filter(Boolean), MAX_MATCHED_WORDS);
}

/** A normalized word and its character bigrams, for fuzzy matching. */
type Word = { text: string; bigrams: Set<string> };

function toWord(text: string): Word {
  const bigrams = new Set<string>();
  for (let i = 0; i < text.length - 1; i++) bigrams.add(text.slice(i, i + 2));
  return { text, bigrams };
}

/**
 * Bigram-Dice similarity of two words. A one-character word has no bigrams, so it is
 * similar only to itself. Counting walks the smaller set, which bounds each
 * comparison by the shorter word.
 */
function wordSimilarity(a: Word, b: Word): number {
  if (a.bigrams.size === 0 || b.bigrams.size === 0) return a.text === b.text ? 1 : 0;
  const [fewer, more] = a.bigrams.size <= b.bigrams.size ? [a, b] : [b, a];
  let shared = 0;
  for (const bigram of fewer.bigrams) if (more.bigrams.has(bigram)) shared++;
  return (2 * shared) / (a.bigrams.size + b.bigrams.size);
}

const FUZZY_THRESHOLD = 0.5;
const FUZZY_MAX_RESULTS = 5;

type ApiRecord = Record<string, unknown>;

/**
 * Match a committee list against normalized words using a two-pass strategy:
 * 1. Primary: every word appears in the normalized committee name.
 * 2. Fuzzy fallback (only when primary is empty): each word must meet the
 *    bigram-Dice floor against a name word. Rank by mean word similarity, then
 *    normalized name and system code, keeping at most five approximate matches.
 *
 * Never throws — no match returns an empty array.
 */
function matchCommittees<T extends ApiRecord>(items: T[], words: string[]): T[] {
  const primary = primaryCommitteeMatches(items, words);
  return primary.length > 0 ? primary : fuzzyCommitteeMatches(items, words);
}

function normalizedCommitteeName(item: ApiRecord): string {
  return typeof item.name === 'string' ? normalizeForMatch(item.name) : '';
}

/** All tokens appear in the name, in any order. */
function primaryCommitteeMatches<T extends ApiRecord>(items: T[], tokens: string[]): T[] {
  return items.filter((item) => {
    const name = normalizedCommitteeName(item);
    return tokens.every((token) => name.includes(token));
  });
}

function fuzzyCommitteeMatches<T extends ApiRecord>(items: T[], tokens: string[]): T[] {
  const queryWords = tokens.map(toWord);
  const scored = items
    .map((item) => {
      const name = normalizedCommitteeName(item);
      const nameWords = name.split(' ').filter(Boolean).map(toWord);
      const tokenScores = queryWords.map((query) =>
        Math.max(0, ...nameWords.map((candidate) => wordSimilarity(query, candidate))),
      );
      const qualifies = tokenScores.every((score) => score >= FUZZY_THRESHOLD);
      const score = tokenScores.reduce((sum, value) => sum + value, 0) / tokenScores.length;
      const code = typeof item.systemCode === 'string' ? item.systemCode : '';
      return { item, name, code, score, qualifies };
    })
    .filter(({ qualifies }) => qualifies)
    .sort(
      (a, b) => b.score - a.score || a.name.localeCompare(b.name) || a.code.localeCompare(b.code),
    )
    .slice(0, FUZZY_MAX_RESULTS);

  return scored.map(({ item }) => ({ ...item, approximate: true }));
}

/**
 * The shape most committee system codes take: chamber-prefixed letters + a
 * 2-digit suffix (`hsju00`, `ssbk13`). A value of this shape is read as a code
 * in its prefix's chamber with no roster read. Any other value goes to the
 * roster: it is a code when a row's `systemCode` equals it (`n79043125`,
 * `sp2k00`), and otherwise a committee name for the resolver — testing for the
 * code shape rather than for whitespace is what lets single-token names
 * ('Judiciary') resolve. Resolves cyanheads/congressgov-mcp-server#46 and #114.
 *
 * Matched case-insensitively: upstream `systemCode` values are lowercase, so an
 * uppercased code is normalized rather than mistaken for a name.
 */
const COMMITTEE_CODE_SHAPE = /^[a-z]{2,6}\d{2}$/i;

/** `chamber` in any letter case: committee rows carry 'House', 'Senate', 'Joint', and the advertised enum stays lowercase. */
const ChamberEnum = anyLetterCase(z.enum(['house', 'senate', 'joint']));

const membersAsOfSchema = z
  .object({
    house: z
      .string()
      .optional()
      .describe(
        'House Clerk MemberData.xml publish date (YYYY-MM-DD) when House members are included.',
      ),
    senate: z
      .string()
      .optional()
      .describe(
        'Senate cvc_member_data.xml last-update date (YYYY-MM-DD) when Senate members are included.',
      ),
  })
  .optional()
  .describe(
    "Publication date(s) (YYYY-MM-DD) of the official chamber XML roster(s) backing committee.members on 'get'. Absent when members are not returned.",
  );

function renderMembersAsOf(asOf: { house?: string; senate?: string } | undefined): string {
  if (!asOf) return '';
  const parts = [
    asOf.house ? `House ${asOf.house}` : undefined,
    asOf.senate ? `Senate ${asOf.senate}` : undefined,
  ].filter(Boolean);
  return parts.length > 0 ? `**Members as of:** ${parts.join(', ')}` : '';
}

export const committeeLookupTool = tool('congressgov_committee_lookup', {
  title: 'Congress.gov Committee Lookup',
  description: `Browse congressional committees and their legislation, reports, and nominations. Use 'list' (with optional 'filter' for name→code resolution) to discover committee codes — the systemCode on each row, such as 'hsju00' or the historical 'n79043125' — then 'get' or drill into 'bills', 'reports', or 'nominations' ('nominations' is Senate-only). 'get' for current committees also attaches 'committee.members' (bioguideId, name, party, state, chamber, optional rank/role) and 'membersAsOf' from official House Clerk and Senate XML rosters for current House committees/subcommittees, full Senate committees, and full Joint committees; historical committees omit members, and current Senate or Joint subcommittees omit members with a scope notice (official chamber XML rosters do not publish Senate or Joint subcommittees). 'get' and sub-resources only need committeeCode: the chamber is read from the code's prefix, or from the committee roster when the prefix names no chamber or one that does not hold the code; pass chamber explicitly to override. 'bills' and 'reports' take fromDateTime/toDateTime, a window on the dates Congress.gov updated each row: a row with any update inside the window matches, so a window returns rows added in it plus older rows touched in it. Congress.gov lists a committee's bills roughly from least to most recently updated; 'bills' defaults to order='recent', which reverses that list, and order='oldest' keeps it. Upstream omits bill titles from the 'bills' sub-resource — rows carry only {congress, type, number, actionDate, relationshipType, updateDate, url}; chain 'congressgov_bill_lookup get' per row to retrieve titles and policy area.`,
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
  errors: [
    ...congressErrorContracts,
    ...identityErrorContracts,
    missingIdentityErrorContract,
    missingScopeErrorContract,
    invalidDateRangeErrorContract,
    invalidFilterErrorContract,
    {
      code: JsonRpcErrorCode.ValidationError,
      reason: 'incompatible_chamber',
      retryable: false,
      severity: 'notice',
      when: 'The nominations operation was requested for a committee outside the Senate chamber.',
      recovery:
        'Pass chamber set to senate or supply a Senate committee code to retrieve committee nominations.',
    },
  ],
  input: z.object({
    operation: z
      .enum(['list', 'get', 'bills', 'reports', 'nominations'])
      .describe('Which data to retrieve.'),
    congress: z
      .number()
      .int()
      .positive()
      .optional()
      .describe(
        "Congress number, for 'list' only — Congress.gov offers no congress filter on a committee's bills, reports, or nominations.",
      ),
    chamber: ChamberEnum.optional().describe(
      "Chamber filter for 'list'. For 'get' and sub-resources, the committee's chamber, inferred when omitted; set it to resolve a committee name given as committeeCode among that chamber's committees only.",
    ),
    committeeCode: z
      .string()
      .regex(
        /[A-Za-z0-9]/,
        "committeeCode must contain a letter or digit. Pass a code like 'hsju00', or a committee name to resolve.",
      )
      .optional()
      .describe(
        "Committee system code: the systemCode of a 'list' row, e.g. 'hsju00' or 'n79043125', matched case-insensitively. Required for 'get' and sub-resources; 'list' refuses it. Any other value with a letter or digit is treated as a committee name and resolved automatically — single-word names ('Judiciary') included — or use operation:'list' with filter to browse.",
      ),
    // Provisional param name — tracking fleet-wide convention in cyanheads/mcp-ts-core#186.
    filter: z
      .string()
      .optional()
      .describe(
        `Filter committee-list results by name (e.g., 'transportation', 'armed services'), for 'list' only. Case- and accent-insensitive, with compatibility forms such as fullwidth letters and ligatures folded; any character other than a letter or digit separates words, and every word must appear in the name, alone or inside a longer word ('ice' matches 'Justice'). Repeated words count once, and at most ${MAX_MATCHED_WORDS} distinct words are matched. When no name holds every word, up to ${FUZZY_MAX_RESULTS} names whose words closely match every filter word return, and fuzzy-matched rows are labeled approximate; if none comes close, the page is empty. Blank is unset; a value with no letter or digit is rejected.`,
      ),
    fromDateTime: z
      .string()
      .optional()
      .describe(
        "Start of the update-date window for 'bills' and 'reports' (ISO 8601 date, e.g. 2025-03-01, or UTC date-time, e.g. 2025-03-01T00:00:00Z; a plain date expands to T00:00:00Z): a row matches when Congress.gov updated it at any time inside the window, so older rows touched in the window match too, and each matched row carries an updateDate from inside the window rather than its latest. Ignored by 'list', 'get', and 'nominations'.",
      ),
    toDateTime: z
      .string()
      .optional()
      .describe(
        "End of the update-date window for 'bills' and 'reports' (ISO 8601 date, e.g. 2025-03-01, or UTC date-time, e.g. 2025-03-01T23:59:59Z; a plain date expands to T23:59:59Z). Same semantics as fromDateTime. Ignored by 'list', 'get', and 'nominations'.",
      ),
    limit: pageLimitInput(),
    offset: z.number().int().min(0).default(0).describe('Pagination offset.'),
    order: z
      .enum(['recent', 'oldest'])
      .default('recent')
      .describe(
        "Row order for the 'bills' sub-resource. Congress.gov lists a committee's bills roughly from least to most recently updated: 'recent' (default) reverses that list, so the rows it lists last come first, and 'oldest' keeps it. Ignored by other operations.",
      ),
  }),
  output: listOrDetail(
    { committee: 'record' },
    'Committee record for `get` (name, chamber, subcommittees, history, sub-resource counts, and optional current `members` roster); absent for `list` and sub-resources.',
  ),
  enrichment: {
    ...listEnrichment,
    membersAsOf: membersAsOfSchema,
  },
  enrichmentTrailer: {
    membersAsOf: { render: renderMembersAsOf },
  },
  format: formatCommittees,

  async handler(input, ctx) {
    const api = getCongressApi();
    const fromDateTime = validateIsoDateTime(
      normalizeOptionalString(input.fromDateTime),
      'fromDateTime',
    );
    const toDateTime = validateIsoDateTime(normalizeOptionalString(input.toDateTime), 'toDateTime');
    validateDateTimeRange(fromDateTime, toDateTime);

    if (input.operation === 'list') {
      if (input.committeeCode !== undefined) {
        const value = input.committeeCode.trim();
        throw ctx.fail(
          'incompatible_identity',
          COMMITTEE_CODE_SHAPE.test(value)
            ? "'list' does not use committeeCode. Remove committeeCode to browse, or use 'get', 'bills', 'reports', or 'nominations' with committeeCode."
            : `'list' does not use committeeCode. To find a committee by name, pass it as filter: '${value}'; or use 'get' with committeeCode, which resolves a name to its code.`,
          { field: 'committeeCode', operation: input.operation },
        );
      }
      const filter = normalizeOptionalString(input.filter);
      const words = filter === undefined ? undefined : filterWords(filter);
      if (words?.matched.length === 0) {
        throw ctx.fail(
          'invalid_filter',
          `Filter '${filter}' contains no letter or digit to match against.`,
          { field: 'filter', value: filter },
        );
      }
      noticeIgnoredInputs(ctx, input.operation, { fromDateTime, toDateTime });
      if (words) noticeOmittedWords(ctx, 'filter', words);
      const limit = clampPageLimit(ctx, input.limit);
      // When filtering, page through the complete scoped committee set before
      // matching client-side — the roster (455 House, 818 all chambers) exceeds
      // the 250-row request cap, so a single fetch drops matches past row 250.
      const result = filter
        ? await fetchAllCommittees({ congress: input.congress, chamber: input.chamber }, ctx)
        : await api.listCommittees(
            {
              congress: input.congress,
              chamber: input.chamber,
              limit,
              offset: input.offset,
            },
            ctx,
          );

      const matched = words
        ? matchCommittees(result.data as ApiRecord[], words.matched)
        : result.data;
      // The filtered set is matched against every fetched row, so it is paginated
      // here rather than upstream — `count` stays the full match total while `data`
      // carries only the caller's window. Resolves cyanheads/congressgov-mcp-server#44.
      const windowEnd = input.offset + limit;
      const listResult = filter
        ? {
            ...result,
            data: matched.slice(input.offset, windowEnd),
            pagination: {
              count: matched.length,
              nextOffset: windowEnd < matched.length ? windowEnd : null,
            },
          }
        : result;
      ctx.log.info('Committees listed', {
        count: matched.length,
        shown: listResult.data.length,
        total: result.pagination.count,
        filter,
      });
      ctx.enrich.echo(
        buildEffectiveQuery('committees', {
          congress: input.congress,
          chamber: input.chamber,
          filter,
        }),
      );
      ctx.enrich.total(listResult.pagination.count);
      notifyIfNoMatches(
        ctx,
        listResult,
        filter
          ? `No committees matched '${filter}'. Call 'list' without filter to browse all committees.`
          : 'No committees found. Try removing the chamber filter or check the congress number.',
      );
      return listResult;
    }

    if (!input.committeeCode) {
      throw ctx.fail(
        'missing_identity',
        `The '${input.operation}' operation requires committeeCode. Use 'list' to discover available committees.`,
        { operation: input.operation, committeeCode: input.committeeCode },
      );
    }

    /** The update-date window reaches only 'bills' and 'reports'; Congress.gov ignores it on 'nominations' (#119). */
    const windowApplies = input.operation === 'bills' || input.operation === 'reports';
    const window = windowApplies ? { fromDateTime, toDateTime } : {};
    noticeIgnoredInputs(
      ctx,
      input.operation,
      {
        congress: input.congress,
        filter: normalizeOptionalString(input.filter),
        ...(windowApplies ? {} : { fromDateTime, toDateTime }),
      },
      input.operation !== 'get' && input.congress !== undefined
        ? 'Results span every congress.'
        : undefined,
    );

    let committeeCode = input.committeeCode.trim();
    let resolvedChamber: Chamber | undefined;
    let resolvedDetail: CommitteeDetail | undefined;
    const direct = COMMITTEE_CODE_SHAPE.test(committeeCode);
    if (direct) {
      committeeCode = committeeCode.toLowerCase();
    } else {
      // Page the complete committee set — the chamber's when one is set, as 'list'
      // with filter does, else every chamber's — so a roster code or a name matches
      // rows past the 250-row request cap. Resolves cyanheads/congressgov-mcp-server#108.
      const all = await fetchAllCommittees({ chamber: input.chamber }, ctx);
      const resolution = await resolveCommittee(all.data, committeeCode, input.chamber, ctx);
      if (resolution.kind === 'candidates') {
        ctx.enrich.echo(
          buildEffectiveQuery('committee name resolution', {
            name: committeeCode,
            chamber: input.chamber,
          }),
        );
        addNotice(ctx, resolution.notice);
        ctx.enrich.total(resolution.matches.length);
        ctx.log.info('Committee name resolution — candidates returned', {
          name: committeeCode,
          chamber: input.chamber,
          count: resolution.matches.length,
        });
        return {
          data: resolution.matches,
          pagination: { count: resolution.matches.length, nextOffset: null },
        };
      }
      if (resolution.kind === 'name') {
        resolvedDetail = resolution.detail;
        ctx.log.info('Committee name resolved', {
          name: committeeCode,
          chamber: input.chamber,
          resolvedCode: resolution.code,
          approximate: resolution.approximate,
        });
        addNotice(
          ctx,
          `Resolved '${committeeCode}' → ${resolution.code} (${resolution.name})${resolution.approximate ? ' (approximate match)' : ''}.`,
        );
      }
      committeeCode = resolution.code;
      resolvedChamber = resolution.chamber;
    }

    const inferred = input.chamber ?? resolvedChamber ?? inferChamberFromCode(committeeCode);
    if (!inferred) {
      throw ctx.fail(
        'missing_scope',
        `Could not infer chamber from committeeCode '${committeeCode}'. Pass chamber explicitly ('house', 'senate', or 'joint').`,
        { field: 'committeeCode', committeeCode },
      );
    }
    let chamber: Chamber = inferred;
    /** A code given directly with no `chamber` is read in its prefix's chamber until that chamber proves not to hold it (#111). */
    let fromPrefix = direct && input.chamber === undefined;

    if (input.operation === 'nominations' && chamber !== 'senate') {
      const listed = fromPrefix ? await listedChamber(committeeCode, ctx) : undefined;
      if (listed !== 'senate') {
        throw ctx.fail(
          'incompatible_chamber',
          "Nominations are only referred to Senate committees. Use chamber='senate' or a Senate committee code.",
          { field: 'chamber', chamber },
        );
      }
      noticeListedChamber(ctx, committeeCode, listed, chamber);
      chamber = listed;
      fromPrefix = false;
    }

    /** Run `read` in `chamber`, or, for a direct code with no `chamber`, in whichever chamber holds it. */
    const readIn = async <T>(
      read: (inChamber: Chamber) => Promise<T>,
    ): Promise<{ value: T; chamber: Chamber }> => {
      if (!fromPrefix) return { value: await read(chamber), chamber };
      const committee = await readCommittee(committeeCode, read, ctx);
      if (committee.chamber !== chamber) {
        noticeListedChamber(ctx, committeeCode, committee.chamber, chamber);
      }
      return committee;
    };
    const windowed = windowApplies && (fromDateTime !== undefined || toDateTime !== undefined);
    const noneFound = (noun: string) =>
      windowed
        ? `No ${noun} found for committee ${committeeCode} with an update inside the fromDateTime/toDateTime window. Widen or remove the window.`
        : `No ${noun} found for committee ${committeeCode}.`;

    if (input.operation === 'get') {
      const { value: detailResult, chamber: detailChamber } =
        resolvedDetail !== undefined
          ? { value: resolvedDetail, chamber }
          : await readIn((inChamber) => api.getCommittee(inChamber, committeeCode, ctx));
      const result = await enrichCommitteeDetail(detailResult, detailChamber, committeeCode, ctx);
      ctx.log.info('Committee retrieved', { committeeCode, chamber: detailChamber });
      ctx.enrich.echo(`committee ${committeeCode}`);
      ctx.enrich.total(1);
      return result;
    }

    const limit = clampPageLimit(ctx, input.limit);
    if (input.operation === 'bills' && input.order === 'recent') {
      const { value: recentResult } = await readIn((inChamber) =>
        fetchCommitteeBillsRecent(
          {
            chamber: inChamber,
            committeeCode,
            limit,
            offset: input.offset,
            ...window,
          },
          ctx,
        ),
      );
      ctx.enrich.echo(
        buildEffectiveQuery(`bills for committee ${committeeCode}`, { order: 'recent', ...window }),
      );
      ctx.enrich.total(recentResult.pagination.count);
      notifyIfNoMatches(ctx, recentResult, noneFound('bills'));
      return recentResult;
    }

    const subResource = input.operation;
    const { value: result } = await readIn((inChamber) =>
      api.getCommitteeSubResource(
        {
          chamber: inChamber,
          committeeCode,
          subResource,
          limit,
          offset: input.offset,
          ...window,
        },
        ctx,
      ),
    );
    ctx.log.info('Committee sub-resource retrieved', { committeeCode, subResource });
    ctx.enrich.echo(buildEffectiveQuery(`${subResource} for committee ${committeeCode}`, window));
    ctx.enrich.total(result.pagination.count);
    notifyIfNoMatches(ctx, result, noneFound(subResource));
    return result;
  },
});

type CommitteeDetail = Awaited<ReturnType<ReturnType<typeof getCongressApi>['getCommittee']>>;
type NamedCommittee = ApiRecord & { name: string; systemCode: string };

function isSubcommitteeRecord(committee: ApiRecord): boolean {
  return (
    (typeof committee.type === 'string' && committee.type.toLowerCase() === 'subcommittee') ||
    committee.parent != null
  );
}

function degradedRosterClause(chamber: RosterChamber, error: McpError): string {
  const feed =
    chamber === 'house'
      ? 'The House Clerk committee roster XML'
      : 'The Senate committee roster XML';
  if (error.code === JsonRpcErrorCode.Timeout) return `${feed} did not arrive in time`;
  if (chamber === 'senate' && (error.data?.status === 403 || error.data?.refused === true)) {
    return 'senate.gov refused the request for its committee roster XML';
  }
  return `${feed} was unavailable`;
}

function asOperationalRosterError(error: unknown, signal: AbortSignal | undefined): McpError {
  if (isOperationalRosterError(error, signal)) return error;
  if (error instanceof McpError && error.code === JsonRpcErrorCode.RequestCancelled) {
    throw error;
  }
  if (signal?.aborted) {
    throw requestCancelled('The committee roster lookup was cancelled.', undefined, {
      cause: error,
    });
  }
  throw error;
}

/**
 * Optionally enrich a current committee detail record with `members` and
 * `membersAsOf` from official chamber XML feeds. Historical committees make
 * zero XML requests; current Senate or Joint subcommittees make zero XML
 * requests and emit a scope notice; full Joint committees read both feeds
 * concurrently and return partial results with an accurate notice when one feed
 * fails or omits the committee. Only caller cancellation and programmer errors
 * propagate.
 */
async function enrichCommitteeDetail(
  detail: CommitteeDetail,
  chamber: Chamber,
  fallbackCode: string,
  ctx: Context,
): Promise<CommitteeDetail> {
  const raw = detail.committee;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return detail;
  const committee = raw as ApiRecord;
  if (committee.isCurrent !== true) return detail;

  if ((chamber === 'senate' || chamber === 'joint') && isSubcommitteeRecord(committee)) {
    addNotice(
      ctx,
      chamber === 'senate'
        ? 'Committee member rosters are not available for Senate subcommittees; official Senate XML rosters cover full committees only.'
        : 'Committee member rosters are not available for Joint subcommittees; official House Clerk and Senate XML rosters cover full joint committees only.',
    );
    return detail;
  }

  const systemCode = (
    typeof committee.systemCode === 'string' && committee.systemCode.trim()
      ? committee.systemCode.trim()
      : fallbackCode
  ).toLowerCase();
  const membership = getCommitteeMembership();

  if (chamber === 'house' || chamber === 'senate') {
    try {
      const { members, asOf } = await membership.getCommitteeMembers(chamber, systemCode, ctx);
      if (members && members.length > 0) {
        if (asOf !== undefined) {
          ctx.enrich({ membersAsOf: chamber === 'house' ? { house: asOf } : { senate: asOf } });
        }
        return { ...detail, committee: { ...committee, members } };
      }
      addNotice(
        ctx,
        `Committee ${systemCode} was not found in the current ${chamber === 'house' ? 'House Clerk' : 'Senate'} committee roster, so member assignments were omitted.`,
      );
      return detail;
    } catch (error) {
      const operational = asOperationalRosterError(error, ctx.signal);
      ctx.log.warning('Committee roster enrichment degraded', {
        chamber,
        systemCode,
        reason: operational.data?.reason,
      });
      addNotice(
        ctx,
        `${degradedRosterClause(chamber, operational)}, so committee members were omitted.`,
      );
      return detail;
    }
  }

  const [houseSettled, senateSettled] = await Promise.allSettled([
    membership.getCommitteeMembers('house', systemCode, ctx),
    membership.getCommitteeMembers('senate', systemCode, ctx),
  ]);

  const houseErr =
    houseSettled.status === 'rejected'
      ? asOperationalRosterError(houseSettled.reason, ctx.signal)
      : undefined;
  const senateErr =
    senateSettled.status === 'rejected'
      ? asOperationalRosterError(senateSettled.reason, ctx.signal)
      : undefined;
  if (ctx.signal?.aborted) throw requestCancelled('The committee roster lookup was cancelled.');

  if (houseErr) {
    ctx.log.warning('House committee roster enrichment degraded on joint committee', {
      systemCode,
      reason: houseErr.data?.reason,
    });
  }
  if (senateErr) {
    ctx.log.warning('Senate committee roster enrichment degraded on joint committee', {
      systemCode,
      reason: senateErr.data?.reason,
    });
  }

  const houseMembers =
    houseSettled.status === 'fulfilled' && houseSettled.value.members?.length
      ? houseSettled.value.members
      : undefined;
  const senateMembers =
    senateSettled.status === 'fulfilled' && senateSettled.value.members?.length
      ? senateSettled.value.members
      : undefined;

  const combined = [...(houseMembers ?? []), ...(senateMembers ?? [])].sort(compareRosterMembers);
  if (combined.length > 0) {
    const houseAsOf =
      houseMembers && houseSettled.status === 'fulfilled' ? houseSettled.value.asOf : undefined;
    const senateAsOf =
      senateMembers && senateSettled.status === 'fulfilled' ? senateSettled.value.asOf : undefined;
    if (houseAsOf !== undefined || senateAsOf !== undefined) {
      ctx.enrich({
        membersAsOf: {
          ...(houseAsOf !== undefined ? { house: houseAsOf } : {}),
          ...(senateAsOf !== undefined ? { senate: senateAsOf } : {}),
        },
      });
    }
    if (houseErr) {
      addNotice(ctx, `${degradedRosterClause('house', houseErr)}; returning Senate members only.`);
    } else if (!houseMembers) {
      addNotice(
        ctx,
        `Committee ${systemCode} is not listed in the current House Clerk committee roster; returning Senate members only.`,
      );
    }
    if (senateErr) {
      addNotice(ctx, `${degradedRosterClause('senate', senateErr)}; returning House members only.`);
    } else if (!senateMembers) {
      addNotice(
        ctx,
        `Committee ${systemCode} is not listed in the current Senate committee roster; returning House members only.`,
      );
    }
    return { ...detail, committee: { ...committee, members: combined } };
  }

  if (houseErr && senateErr) {
    addNotice(
      ctx,
      'House Clerk and Senate committee roster XML feeds were unavailable, so committee members were omitted.',
    );
  } else if (houseErr) {
    addNotice(
      ctx,
      `${degradedRosterClause('house', houseErr)}, and committee ${systemCode} was not found in the current Senate committee roster, so committee members were omitted.`,
    );
  } else if (senateErr) {
    addNotice(
      ctx,
      `${degradedRosterClause('senate', senateErr)}, and committee ${systemCode} was not found in the current House Clerk committee roster, so committee members were omitted.`,
    );
  } else {
    addNotice(
      ctx,
      `Committee ${systemCode} was not found in the current House Clerk or Senate committee rosters, so member assignments were omitted.`,
    );
  }
  return detail;
}

/** What a `committeeCode` value outside the code shape names among the roster rows in scope. */
type CommitteeResolution =
  | { kind: 'code'; code: string; chamber: Chamber | undefined }
  | {
      kind: 'name';
      code: string;
      chamber: Chamber | undefined;
      name: string;
      approximate: boolean;
      detail: CommitteeDetail | undefined;
    }
  | { kind: 'candidates'; matches: ApiRecord[]; notice: string };

/**
 * Resolve a `committeeCode` value outside the code shape against the roster rows
 * in scope. A row whose systemCode equals it makes it a code (`n79043125`,
 * `sp2k00`), read in the chamber that row lists (#114). Anything else is a
 * committee name. Match top-level rows, preserving literal names such as
 * Senate's Joint Atomic Energy Committee before interpreting a leading chamber
 * as a qualifier. A scoped approximate hit remains a candidate (#108).
 */
async function resolveCommittee(
  rows: ApiRecord[],
  value: string,
  chamber: Chamber | undefined,
  ctx: Context,
): Promise<CommitteeResolution> {
  const listed = findRosterRow(rows, value);
  if (listed) {
    return {
      kind: 'code',
      code: value.toLowerCase(),
      chamber: rosterChamber(listed),
    };
  }

  const parents = rows.filter(
    (row): row is NamedCommittee =>
      row.parent == null && typeof row.systemCode === 'string' && typeof row.name === 'string',
  );
  const words = filterWords(value);
  noticeOmittedWords(ctx, 'committeeCode', words);
  const tokens = words.matched;
  const [first, ...remaining] = tokens;
  let matches = primaryCommitteeMatches(parents, tokens);
  let nameChamber = chamber;
  if (matches.length === 0) {
    if (
      remaining.length > 0 &&
      (first === 'house' || first === 'senate' || first === 'joint') &&
      (!chamber || chamber === first)
    ) {
      nameChamber = first;
      matches = matchCommittees(
        parents.filter((row) => rosterChamber(row) === first),
        remaining,
      );
    } else {
      // An explicit chamber can contain a literal name beginning with a different chamber word.
      matches = fuzzyCommitteeMatches(parents, tokens);
    }
  }

  const lone = matches[0];
  if (lone && matches.length === 1 && !(nameChamber && lone.approximate === true)) {
    return resolvedCommitteeName(lone);
  }
  let statusUnknown = false;
  if (
    lone &&
    matches.length > 1 &&
    matches.every(
      (match) =>
        match.approximate !== true &&
        normalizedCommitteeName(match) === normalizedCommitteeName(lone),
    )
  ) {
    const current = await resolveCurrentCommittee(matches, ctx);
    if (current && current !== 'unknown') return current;
    statusUnknown = current === 'unknown';
  }

  const scope = nameChamber ? ` in the ${nameChamber} chamber` : '';
  const widen = chamber
    ? ' Remove chamber to search every chamber.'
    : nameChamber
      ? ' Remove the chamber qualifier to search every chamber.'
      : '';
  const notice =
    matches.length === 0
      ? `No committee code or name matched '${value}'${scope}.${widen} Pass a systemCode from operation:'list' (e.g. 'hsju00'), or use operation:'list' with filter to find a committee by name.`
      : matches.length === 1
        ? `No committee name matched '${value}'${scope}; the committee listed is an approximate match. Use its systemCode if it is the one you meant, or remove ${chamber ? 'chamber' : 'the chamber qualifier'} to search every chamber.`
        : `'${value}' matched ${matches.length} committees${scope}.${statusUnknown ? ' Congress.gov did not confirm which committee is current.' : ''} Use the systemCode from one of these results, or narrow your name.`;
  return { kind: 'candidates', matches, notice };
}

function resolvedCommitteeName(row: NamedCommittee, detail?: CommitteeDetail) {
  return {
    kind: 'name',
    code: row.systemCode,
    chamber: rosterChamber(row),
    name: row.name,
    approximate: row.approximate === true,
    detail,
  } as const;
}

/**
 * The roster has no current flag. Read only the tied identities, stopping on a
 * second current committee or on uncertainty. The reads share the originating
 * call's budget and never guess status from an update date or code shape.
 */
async function resolveCurrentCommittee(matches: NamedCommittee[], ctx: Context) {
  const api = getCongressApi();
  let current: ReturnType<typeof resolvedCommitteeName> | undefined;
  for (const row of matches) {
    const chamber = rosterChamber(row);
    if (!chamber) return 'unknown';
    let detail: CommitteeDetail;
    try {
      detail = await api.getCommittee(chamber, row.systemCode, ctx);
    } catch (error) {
      if (
        !ctx.signal?.aborted &&
        error instanceof McpError &&
        (error.code === JsonRpcErrorCode.NotFound ||
          error.code === JsonRpcErrorCode.ServiceUnavailable ||
          error.code === JsonRpcErrorCode.RateLimited ||
          error.code === JsonRpcErrorCode.Timeout ||
          (error.code === JsonRpcErrorCode.InvalidParams &&
            error.data?.reason === 'invalid_request'))
      ) {
        return 'unknown';
      }
      throw error;
    }
    if (ctx.signal?.aborted) throw requestCancelled('The committee detail read was cancelled.');
    const isCurrent = detail.committee?.isCurrent;
    if (isCurrent === false) continue;
    if (isCurrent !== true) return 'unknown';
    if (current) return;
    current = resolvedCommitteeName(row, detail);
  }
  return current;
}

function noticeListedChamber(ctx: Context, code: string, listed: Chamber, prefix: Chamber): void {
  ctx.log.info('Committee read in its roster chamber', {
    committeeCode: code,
    prefixChamber: prefix,
    chamber: listed,
  });
  addNotice(
    ctx,
    `Read ${code} in the ${listed} chamber, where the committee roster lists it; its code prefix names the ${prefix} chamber.`,
  );
}

/**
 * Fetch committee bills in newest-first order.
 *
 * Congress.gov lists a committee's bills roughly from least to most recently
 * updated and ignores sort parameters. To surface the latest activity, probe the
 * total count (limit=1), then fetch the tail of the list and reverse it
 * client-side. `offset` / `limit` on input refer to the reversed (recent) view —
 * offset=0 always returns the page Congress.gov lists last. The update-date
 * window, when given, goes on both requests: filtered rows keep the unfiltered
 * list's order and page stably by offset, so the tail read lands on the
 * filtered total the probe counted.
 */
async function fetchCommitteeBillsRecent(
  params: {
    chamber: Chamber;
    committeeCode: string;
    limit: number;
    offset: number;
    fromDateTime?: string | undefined;
    toDateTime?: string | undefined;
  },
  ctx: Context,
) {
  const api = getCongressApi();
  const window = { fromDateTime: params.fromDateTime, toDateTime: params.toDateTime };
  const probe = await api.getCommitteeSubResource(
    {
      chamber: params.chamber,
      committeeCode: params.committeeCode,
      subResource: 'bills',
      limit: 1,
      offset: 0,
      ...window,
    },
    ctx,
  );

  const total = probe.pagination.count;
  if (total === 0 || params.offset >= total) {
    return { data: [], pagination: { count: total, nextOffset: null } };
  }

  const absOffset = Math.max(0, total - params.offset - params.limit);
  const effectiveLimit = Math.min(params.limit, total - params.offset);

  const result = await api.getCommitteeSubResource(
    {
      chamber: params.chamber,
      committeeCode: params.committeeCode,
      subResource: 'bills',
      limit: effectiveLimit,
      offset: absOffset,
      ...window,
    },
    ctx,
  );

  const reversed = result.data.toReversed();
  const nextOffset = params.offset + effectiveLimit < total ? params.offset + effectiveLimit : null;

  ctx.log.info('Committee bills retrieved (recent order)', {
    committeeCode: params.committeeCode,
    total,
    returned: reversed.length,
    offset: params.offset,
  });

  return {
    ...result,
    data: reversed,
    pagination: { count: total, nextOffset },
  };
}
