/**
 * @fileoverview Tool for browsing the daily Congressional Record.
 * @module mcp-server/tools/definitions/daily-record
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { formatDailyRecord } from '@/mcp-server/tools/format-helpers.js';
import {
  CONGRESS_PAGE_CAP,
  clampCharacterLimit,
  clampPageLimit,
  congressErrorContracts,
  documentErrorContracts,
  documentFormatInput,
  documentWindowInput,
  documentWindowQuery,
  identityErrorContracts,
  listEnrichment,
  listOrDetail,
  missingIdentityErrorContract,
  normalizeOptionalString,
  noticeIgnoredInputs,
  notifyIfNoMatches,
  numericIdentifier,
  pageLimitInput,
  parseCalendarDate,
  toIdentifierNumber,
} from '@/mcp-server/tools/tool-helpers.js';
import { getCongressApi } from '@/services/congress-api/congress-api-service.js';
import { getCongressDocuments } from '@/services/congress-documents/congress-documents-service.js';
import {
  describeFormat,
  selectDocumentUrl,
} from '@/services/congress-documents/document-formats.js';

const NUMERIC_ISSUE_RE = /^0*[1-9]\d*$/;

const articleIndexSchema = z
  .number()
  .int()
  .nonnegative()
  .describe(
    "The articleIndex 'content' takes to read this article: its 0-based position in the issue's whole article sequence, counted across pages.",
  );

interface ResolvedIssueRef {
  issueNumber: number;
  issueNumberRaw: string;
  volumeNumber: number;
}

/** Extract positive integer `volumeNumber` and numeric `issueNumber` from a date-lookup row. */
function extractIssueRef(row: Record<string, unknown>): ResolvedIssueRef | undefined {
  const { volumeNumber, issueNumber } = row;
  if (
    typeof volumeNumber !== 'number' ||
    !Number.isSafeInteger(volumeNumber) ||
    volumeNumber <= 0
  ) {
    return;
  }
  if (typeof issueNumber !== 'string' || !NUMERIC_ISSUE_RE.test(issueNumber)) return;
  const parsedIssue = Number(issueNumber);
  if (!Number.isSafeInteger(parsedIssue) || parsedIssue <= 0) return;
  return { volumeNumber, issueNumber: parsedIssue, issueNumberRaw: issueNumber };
}

function compareIssueRefs(a: ResolvedIssueRef, b: ResolvedIssueRef): number {
  if (a.volumeNumber !== b.volumeNumber) return a.volumeNumber - b.volumeNumber;
  return a.issueNumber - b.issueNumber;
}

/**
 * Check whether an article row's `text[]` format links contain a URL whose
 * filename stem matches `targetGranuleLower` (case-insensitively), e.g.
 * `.../modified/CREC-2025-05-21-pt2-PgH2235-2.htm` → `crec-2025-05-21-pt2-pgh2235-2`.
 */
function articleMatchesGranuleId(
  article: Record<string, unknown>,
  targetGranuleLower: string,
): boolean {
  if (!Array.isArray(article.text)) return false;
  for (const entry of article.text) {
    if (!entry || typeof entry !== 'object') continue;
    const rawUrl = (entry as { url?: unknown }).url;
    if (typeof rawUrl !== 'string' || rawUrl.trim() === '') continue;
    const url = rawUrl.trim();
    const queryStart = url.search(/[?#]/);
    const path = queryStart === -1 ? url : url.slice(0, queryStart);
    const basename = path.slice(path.lastIndexOf('/') + 1);
    const dot = basename.lastIndexOf('.');
    const stem = dot > 0 ? basename.slice(0, dot) : basename;
    if (stem.toLowerCase() === targetGranuleLower) return true;
  }
  return false;
}

export const dailyRecordTool = tool('congressgov_daily_record', {
  title: 'Congress.gov Daily Record',
  description: `Browse the daily Congressional Record — floor speeches, debates, and legislative text published each day Congress is in session. 'list' returns recent issues, each carrying volumeNumber and issueNumber so it chains directly into 'articles' or 'content'. 'issues' lists the issues in a volume (by volumeNumber) or finds every issue published on a 'date' (YYYY-MM-DD). 'articles' lists an issue's individual speeches and debate sections with their format URLs and 0-based articleIndex (by volumeNumber + issueNumber, or by 'date' when a single issue was published that day); 'content' then reads the selected article as one bounded character window at a time, addressed by articleIndex (default 0) or by GovInfo granuleId (e.g., CREC-2025-05-21-pt2-PgH2235-2 from congressgov_search_documents).`,
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
  errors: [
    ...congressErrorContracts,
    ...documentErrorContracts,
    ...identityErrorContracts,
    missingIdentityErrorContract,
    {
      code: JsonRpcErrorCode.ValidationError,
      reason: 'invalid_date_range',
      retryable: false,
      severity: 'notice',
      when: 'The supplied date is malformed or not a real calendar date.',
      recovery:
        'Pass a valid calendar date formatted as YYYY-MM-DD (for example, 2023-12-14) with no time component.',
    },
    {
      code: JsonRpcErrorCode.ValidationError,
      reason: 'conflicting_identity',
      retryable: false,
      severity: 'notice',
      when: 'The date parameter was supplied alongside volumeNumber or issueNumber, or both articleIndex and granuleId were supplied for the content operation.',
      recovery:
        "Pass either date alone or volumeNumber (plus issueNumber for 'articles' or 'content'), and on 'content' pass either articleIndex or granuleId (or omit both to read article 0).",
    },
    {
      code: JsonRpcErrorCode.ValidationError,
      reason: 'ambiguous_date',
      retryable: false,
      severity: 'notice',
      when: 'More than one Congressional Record issue was published on the supplied date.',
      recovery:
        'Retry with the volumeNumber and issueNumber of one of the listed issues instead of date, or call issues with that date to inspect all matches.',
    },
  ],
  input: z.object({
    operation: z
      .enum(['list', 'issues', 'articles', 'content'])
      .describe('Which data to retrieve.'),
    volumeNumber: numericIdentifier(
      "Volume number. Required for 'issues', 'articles', and 'content' unless 'date' is supplied; cannot be combined with 'date'. Accepts a number or the digit-string form list rows carry.",
    ).optional(),
    issueNumber: numericIdentifier(
      "Issue number within a volume. Required for 'articles' and 'content' unless 'date' is supplied; cannot be combined with 'date'. Refused by 'list' and ignored by 'issues'. List rows carry this as a string (e.g. \"109\") — both forms are accepted.",
    ).optional(),
    date: z
      .string()
      .optional()
      .describe(
        "Publication date (YYYY-MM-DD, no time component) for 'issues', 'articles', and 'content' — alternative to volumeNumber (and issueNumber). Cannot be combined with volumeNumber or issueNumber, and rejected by 'list'. Blank or whitespace-only values are treated as unset. Transition days between Congresses publish two issues: 'issues' returns all of them, while 'articles' and 'content' fail with ambiguous_date listing the sorted volumeNumber and issueNumber pairs.",
      ),
    limit: pageLimitInput(),
    offset: z.number().int().min(0).default(0).describe('Pagination offset.'),
    articleIndex: z
      .number()
      .int()
      .min(0)
      .optional()
      .describe(
        "Which article 'content' reads, 0-based across the issue's whole article sequence; each 'articles' row carries the articleIndex that reads it. Defaults to 0 when neither articleIndex nor granuleId is supplied; cannot be combined with granuleId. Ignored by other operations.",
      ),
    granuleId: z
      .string()
      .optional()
      .describe(
        "GovInfo Congressional Record granule identifier (e.g., 'CREC-2025-05-21-pt2-PgH2235-2' from congressgov_search_documents) selecting one article on 'content' (case-insensitive, matched against published article format URLs). Cannot be combined with articleIndex on 'content', rejected on 'list', and ignored on 'issues' and 'articles'. Blank values are treated as unset.",
      ),
    ...documentFormatInput,
    ...documentWindowInput,
  }),
  output: listOrDetail(
    { content: 'record' },
    '{text, format, sourceUrl, documentTitle, totalCharacters, offset, truncated, nextOffset} for `content` — one exact character window of an article; absent for `list`, `issues`, and `articles`, which carry `data` + `pagination`. A search adds found; a miss omits text and the window bounds.',
    {
      data: z
        .array(
          z
            .object({
              articleIndex: articleIndexSchema.optional(),
            })
            .passthrough()
            .describe(
              "Upstream JSON record: a daily Congressional Record issue (`list`, `issues`) or an article row (`articles`). Each `articles` row carries `articleIndex`, the index 'content' reads it by.",
            ),
        )
        .optional()
        .describe('Result rows for `list`, `issues`, and `articles`.'),
    },
  ),
  enrichment: listEnrichment,
  format: formatDailyRecord,

  async handler(input, ctx) {
    const api = getCongressApi();

    const rawDate = normalizeOptionalString(input.date);
    const granuleId = normalizeOptionalString(input.granuleId);
    const parsedDate = rawDate === undefined ? undefined : parseCalendarDate(rawDate);
    if (rawDate !== undefined && !parsedDate) {
      throw ctx.fail(
        'invalid_date_range',
        `'date' must be a valid calendar date formatted as YYYY-MM-DD (for example, 2023-12-14) with no time component. Got: ${rawDate}`,
        { field: 'date', value: rawDate },
      );
    }

    /**
     * 'list' refuses issueNumber and granuleId below and 'issues' with date fails
     * conflicting_identity, so only an 'issues' volume lookup names issueNumber ignored,
     * and 'issues'/'articles' name granuleId ignored.
     */
    noticeIgnoredInputs(ctx, input.operation, {
      find: input.operation === 'content' ? undefined : input.find,
      issueNumber:
        input.operation === 'issues' && parsedDate === undefined ? input.issueNumber : undefined,
      granuleId:
        input.operation === 'issues' || input.operation === 'articles' ? granuleId : undefined,
    });

    if (input.operation === 'list') {
      if (input.volumeNumber !== undefined) {
        throw ctx.fail(
          'incompatible_identity',
          "'list' does not use volumeNumber. Remove volumeNumber to browse, or use 'issues' with volumeNumber (then 'articles' or 'content' with issueNumber).",
          { field: 'volumeNumber', operation: input.operation },
        );
      }
      if (parsedDate !== undefined) {
        throw ctx.fail(
          'incompatible_identity',
          "'list' does not use date. Remove date to browse, or use 'issues', 'articles', or 'content' with date.",
          { field: 'date', operation: input.operation },
        );
      }
      if (input.issueNumber !== undefined) {
        throw ctx.fail(
          'incompatible_identity',
          "'list' does not use issueNumber. Remove issueNumber to browse, or use 'articles' or 'content' with volumeNumber and issueNumber (or date).",
          { field: 'issueNumber', operation: input.operation },
        );
      }
      if (granuleId !== undefined) {
        throw ctx.fail(
          'incompatible_identity',
          "'list' does not use granuleId. Remove granuleId to browse, or use 'content' with date (or volumeNumber and issueNumber) and granuleId.",
          { field: 'granuleId', operation: input.operation },
        );
      }
      const result = await api.listDailyRecord(
        { limit: clampPageLimit(ctx, input.limit), offset: input.offset },
        ctx,
      );
      ctx.log.info('Daily record listed');
      ctx.enrich.echo('Congressional Record issues');
      ctx.enrich.total(result.pagination.count);
      notifyIfNoMatches(ctx, result, 'No Congressional Record issues found.');
      return result;
    }

    if (
      input.operation === 'content' &&
      input.articleIndex !== undefined &&
      granuleId !== undefined
    ) {
      throw ctx.fail(
        'conflicting_identity',
        "Do not combine 'articleIndex' with 'granuleId'. Pass either 'articleIndex' or 'granuleId', or omit both to read article 0.",
        {
          field: 'granuleId',
          operation: input.operation,
          articleIndex: input.articleIndex,
          granuleId,
        },
      );
    }

    let volumeNumber: number;
    let issueNumber: number;
    let resolvedDate: string | undefined;

    if (parsedDate !== undefined) {
      if (input.volumeNumber !== undefined || input.issueNumber !== undefined) {
        throw ctx.fail(
          'conflicting_identity',
          "Do not combine 'date' with volumeNumber or issueNumber. Pass either 'date' alone or volumeNumber (plus issueNumber for 'articles' or 'content').",
          {
            field: 'date',
            operation: input.operation,
            ...(input.volumeNumber !== undefined ? { volumeNumber: input.volumeNumber } : {}),
            ...(input.issueNumber !== undefined ? { issueNumber: input.issueNumber } : {}),
          },
        );
      }
      resolvedDate = parsedDate.normalized;
      const { data: matched } = await api.getDailyIssuesByDate(
        { year: parsedDate.year, month: parsedDate.month, day: parsedDate.day },
        ctx,
      );

      if (input.operation === 'issues') {
        const limit = clampPageLimit(ctx, input.limit);
        const paged = matched.slice(input.offset, input.offset + limit);
        const nextOffset =
          input.offset + paged.length < matched.length ? input.offset + paged.length : null;
        const result = { data: paged, pagination: { count: matched.length, nextOffset } };
        ctx.log.info('Daily record issues retrieved by date', {
          date: resolvedDate,
          count: matched.length,
        });
        ctx.enrich.echo(`issues for ${resolvedDate}`);
        ctx.enrich.total(matched.length);
        notifyIfNoMatches(
          ctx,
          result,
          `No Congressional Record issue was published on ${resolvedDate}.`,
        );
        return result;
      }

      if (matched.length === 0) {
        if (input.operation === 'content') {
          throw ctx.fail(
            'document_unavailable',
            `No Congressional Record issue was published on ${resolvedDate}.`,
            {
              date: resolvedDate,
              recovery: {
                hint: "Use 'issues' with another date or call 'list' to browse available Congressional Record issues.",
              },
            },
          );
        }
        const empty = { data: [], pagination: { count: 0, nextOffset: null } };
        ctx.log.info('Daily record articles lookup matched no issue', { date: resolvedDate });
        ctx.enrich.echo(`articles for ${resolvedDate}`);
        ctx.enrich.total(0);
        notifyIfNoMatches(
          ctx,
          empty,
          `No Congressional Record issue was published on ${resolvedDate}.`,
        );
        return empty;
      }

      const refs: ResolvedIssueRef[] = [];
      for (const row of matched) {
        const ref = extractIssueRef(row);
        if (!ref) {
          throw ctx.fail(
            'upstream_error',
            `Congress.gov returned a Congressional Record issue for ${resolvedDate} without a valid volumeNumber and numeric issueNumber.`,
            { date: resolvedDate, operation: input.operation },
          );
        }
        refs.push(ref);
      }

      if (refs.length > 1) {
        const sorted = refs.toSorted(compareIssueRefs);
        const candidates = sorted.map((ref) => ({
          volumeNumber: ref.volumeNumber,
          issueNumber: ref.issueNumberRaw,
        }));
        const summary = candidates
          .map((row) => `volume ${row.volumeNumber}, issue ${row.issueNumber}`)
          .join('; ');
        throw ctx.fail(
          'ambiguous_date',
          `Multiple Congressional Record issues were published on ${resolvedDate}: ${summary}. Pass volumeNumber and issueNumber for the issue you want instead of date.`,
          { date: resolvedDate, operation: input.operation, issues: candidates },
        );
      }

      const resolved = refs[0] as ResolvedIssueRef;
      volumeNumber = resolved.volumeNumber;
      issueNumber = resolved.issueNumber;
    } else {
      if (!input.volumeNumber) {
        const message =
          input.operation === 'issues'
            ? "The 'issues' operation requires volumeNumber or date. Use 'list' to browse recent Congressional Record issues."
            : `The '${input.operation}' operation requires date, or both volumeNumber and issueNumber. Use 'list' to browse recent Congressional Record issues.`;
        throw ctx.fail('missing_identity', message, {
          field: 'volumeNumber',
          operation: input.operation,
        });
      }

      /** List rows carry `volumeNumber`/`issueNumber` as strings; the service takes numbers. */
      volumeNumber = toIdentifierNumber(input.volumeNumber);

      if (input.operation === 'issues') {
        const result = await api.getDailyIssues(
          {
            volumeNumber,
            limit: clampPageLimit(ctx, input.limit),
            offset: input.offset,
          },
          ctx,
        );
        ctx.log.info('Daily record issues retrieved', { volumeNumber });
        ctx.enrich.echo(`issues for volume ${volumeNumber}`);
        ctx.enrich.total(result.pagination.count);
        notifyIfNoMatches(ctx, result, `No issues found for volume ${volumeNumber}.`);
        return result;
      }

      if (!input.issueNumber) {
        throw ctx.fail(
          'missing_identity',
          `The '${input.operation}' operation requires both volumeNumber and issueNumber (or pass date alone). Use 'issues' to see available issues within a volume.`,
          { field: 'issueNumber' },
        );
      }

      issueNumber = toIdentifierNumber(input.issueNumber);
    }

    const dateSuffix = resolvedDate ? ` (${resolvedDate})` : '';

    if (input.operation === 'content') {
      let article: Record<string, unknown> | undefined;
      let resolvedIndex: number | undefined;

      if (granuleId !== undefined) {
        const targetGranuleLower = granuleId.toLowerCase();
        let walkOffset = 0;
        let totalArticles = 0;
        for (;;) {
          const page = await api.getDailyArticles(
            { volumeNumber, issueNumber, limit: CONGRESS_PAGE_CAP, offset: walkOffset },
            ctx,
          );
          totalArticles = page.pagination.count;
          for (let i = 0; i < page.data.length; i++) {
            const candidate = page.data[i] as Record<string, unknown>;
            if (articleMatchesGranuleId(candidate, targetGranuleLower)) {
              article = candidate;
              resolvedIndex = walkOffset + i;
              break;
            }
          }
          if (article !== undefined) break;
          const next = page.pagination.nextOffset;
          if (next === null || next <= walkOffset || page.data.length === 0) break;
          walkOffset = next;
        }
        if (!article) {
          throw ctx.fail(
            'document_unavailable',
            `No article matching granuleId '${granuleId}' in volume ${volumeNumber}, issue ${issueNumber}${dateSuffix} — checked ${totalArticles} article(s).`,
            {
              ...ctx.recoveryFor('document_unavailable'),
              granuleId,
              volumeNumber,
              issueNumber,
              ...(resolvedDate ? { date: resolvedDate } : {}),
              available: totalArticles,
            },
          );
        }
      } else {
        resolvedIndex = input.articleIndex ?? 0;
        /** One upstream page of exactly the selected article — not the whole issue. */
        const articles = await api.getDailyArticles(
          { volumeNumber, issueNumber, limit: 1, offset: resolvedIndex },
          ctx,
        );
        article = articles.data[0];
        if (!article) {
          throw ctx.fail(
            'document_unavailable',
            `No article at index ${resolvedIndex} in volume ${volumeNumber}, issue ${issueNumber} — the issue holds ${articles.pagination.count} article(s).`,
            {
              ...ctx.recoveryFor('document_unavailable'),
              articleIndex: resolvedIndex,
              available: articles.pagination.count,
            },
          );
        }
      }

      /** Articles carry their format links on `text[]`, not `formats[]`. */
      const url = selectDocumentUrl(article.text, input.format);
      if (!url) {
        throw ctx.fail(
          'format_unavailable',
          `This article publishes no '${input.format}' document (looked for ${describeFormat(input.format)}). The Congressional Record publishes Formatted Text and PDF only.`,
          {
            format: input.format,
            ...(granuleId !== undefined ? { granuleId } : { articleIndex: resolvedIndex }),
          },
        );
      }

      const document = await getCongressDocuments().fetchDocument(
        {
          url,
          characterOffset: input.characterOffset,
          characterLimit: clampCharacterLimit(ctx, input.characterLimit),
          find: input.find,
          reading: 'gpo',
        },
        ctx,
      );
      const articleTitle =
        typeof article.title === 'string' && article.title.trim() !== ''
          ? article.title
          : granuleId !== undefined
            ? `Volume ${volumeNumber}, issue ${issueNumber}, ${granuleId}`
            : `Volume ${volumeNumber}, issue ${issueNumber}, article ${resolvedIndex}`;
      ctx.log.info('Daily record article content retrieved', {
        volumeNumber,
        issueNumber,
        ...(resolvedDate ? { date: resolvedDate } : {}),
        ...(granuleId !== undefined ? { granuleId } : {}),
        articleIndex: resolvedIndex,
        format: input.format,
        totalCharacters: document.totalCharacters,
      });
      ctx.enrich.echo(
        documentWindowQuery(
          granuleId !== undefined
            ? `granule ${granuleId} of volume ${volumeNumber}, issue ${issueNumber}${dateSuffix}`
            : `article ${resolvedIndex} of volume ${volumeNumber}, issue ${issueNumber}${dateSuffix}`,
          input.format,
          document,
        ),
      );
      ctx.enrich.total(document.totalCharacters);
      return {
        content: {
          ...document,
          format: input.format,
          sourceUrl: url,
          documentTitle: articleTitle,
        },
      };
    }

    const result = await api.getDailyArticles(
      {
        volumeNumber,
        issueNumber,
        limit: clampPageLimit(ctx, input.limit),
        offset: input.offset,
      },
      ctx,
    );
    const data = result.data.map((row, i) => ({ ...row, articleIndex: input.offset + i }));
    ctx.log.info('Daily record articles retrieved', {
      volumeNumber,
      issueNumber,
      ...(resolvedDate ? { date: resolvedDate } : {}),
    });
    ctx.enrich.echo(`articles for volume ${volumeNumber}, issue ${issueNumber}${dateSuffix}`);
    ctx.enrich.total(result.pagination.count);
    notifyIfNoMatches(
      ctx,
      result,
      `No articles found for volume ${volumeNumber}, issue ${issueNumber}.`,
    );
    return { ...result, data };
  },
});
