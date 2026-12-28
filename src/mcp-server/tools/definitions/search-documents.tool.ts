/**
 * @fileoverview Always-registered full-text search tool over GovInfo's
 * legislative collections (`BILLS`, `CREC`, `CRPT`, `CHRG`). Returns parsed
 * Congress.gov chaining identifiers so callers can jump directly into `content`
 * reads on `congressgov_bill_lookup`, `congressgov_daily_record`,
 * `congressgov_committee_reports`, or `congressgov_hearings`.
 * @module mcp-server/tools/definitions/search-documents
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { escapeMarkdownInline } from '@cyanheads/mcp-ts-core/utils';
import {
  anyLetterCase,
  buildEffectiveQuery,
  clampPageLimit,
  listEnrichment,
  normalizeOptionalString,
  notifyIfNoMatches,
  pageLimitInput,
} from '@/mcp-server/tools/tool-helpers.js';
import { BILL_TYPE_CODES, HEARING_CHAMBERS } from '@/services/congress-api/types.js';
import {
  type GovInfoSearchHit,
  type GovInfoSearchResult,
  getGovInfo,
} from '@/services/govinfo/govinfo-service.js';
import {
  GOVINFO_SEARCH_COLLECTIONS,
  GOVINFO_SEARCH_SORTS,
  MAX_GOVINFO_GROUP_DEPTH,
  MAX_GOVINFO_QUERY_WORDS,
} from '@/services/govinfo/search-query.js';

const SEARCH_DOCUMENTS_PAGE_CAP = 100;

const searchDocumentHitSchema = z
  .object({
    collectionCode: z
      .string()
      .describe(
        'GovInfo collection code (BILLS, CREC, CRPT, or CHRG; historical dual-indexed records may carry semicolon-delimited values such as SERIALSET;CRPT or GOVPUB;CHRG).',
      ),
    packageId: z.string().describe('GovInfo package identifier (e.g., BILLS-119hr1rh).'),
    granuleId: z
      .string()
      .optional()
      .describe(
        'GovInfo granule identifier when present (e.g., CREC-2025-05-21-pt2-PgH2235-2 for a Congressional Record article, or CRPT-119hrpt106-pt2 for a committee report part).',
      ),
    title: z.string().optional().describe('Document or section title from GovInfo.'),
    dateIssued: z.string().optional().describe('Publication issue date (YYYY-MM-DD) from GovInfo.'),
    congress: z
      .number()
      .int()
      .positive()
      .optional()
      .describe('Parsed Congress number for BILLS, CRPT, and CHRG hits when parseable.'),
    billType: z
      .enum(BILL_TYPE_CODES)
      .optional()
      .describe('Parsed bill type code for BILLS hits (chains into congressgov_bill_lookup).'),
    billNumber: z
      .number()
      .int()
      .positive()
      .optional()
      .describe('Parsed bill number for BILLS hits (chains into congressgov_bill_lookup).'),
    textVersionCode: z
      .string()
      .optional()
      .describe(
        "Parsed bill text version code for BILLS hits (e.g., 'ih', 'rh', 'enr'; chains into congressgov_bill_lookup operation 'content').",
      ),
    date: z
      .string()
      .optional()
      .describe(
        "Parsed Congressional Record issue date (YYYY-MM-DD) for CREC hits (chains with granuleId into congressgov_daily_record operation 'content').",
      ),
    reportType: z
      .enum(['hrpt', 'srpt', 'erpt'])
      .optional()
      .describe(
        'Parsed committee report type for CRPT hits (chains into congressgov_committee_reports).',
      ),
    reportNumber: z
      .number()
      .int()
      .positive()
      .optional()
      .describe(
        'Parsed committee report number for CRPT hits (chains into congressgov_committee_reports).',
      ),
    part: z
      .number()
      .int()
      .positive()
      .optional()
      .describe(
        'Parsed committee report part number for CRPT hits (defaults to 1 when granuleId carries no -ptN suffix; chains into congressgov_committee_reports).',
      ),
    chamber: z
      .enum(HEARING_CHAMBERS)
      .optional()
      .describe(
        "Parsed printed hearing chamber for CHRG hits ('house', 'senate', or 'nochamber'; chains into congressgov_hearings).",
      ),
    jacketNumber: z
      .number()
      .int()
      .positive()
      .optional()
      .describe(
        'Parsed printed hearing jacket number for CHRG hits (chains into congressgov_hearings).',
      ),
  })
  .describe('One matched GovInfo legislative document with parsed Congress.gov chaining fields.');

const searchDocumentsOutput = z.object({
  data: z.array(searchDocumentHitSchema).describe('Matched legislative documents for this page.'),
  pagination: z
    .object({
      count: z.number().int().nonnegative().describe('Total matching documents across all pages.'),
      nextCursor: z
        .string()
        .optional()
        .describe(
          'Opaque pagination cursor for the next page; omitted when no further pages remain.',
        ),
    })
    .describe('Pagination metadata: total match count and optional nextCursor.'),
});

function formatSearchHit(hit: GovInfoSearchHit, index: number): string {
  const heading = escapeMarkdownInline(hit.title ?? hit.packageId);
  const lines = [`### ${index + 1}. ${heading}`];

  const metaParts = [
    `**Collection:** ${escapeMarkdownInline(hit.collectionCode)}`,
    `**Package:** ${escapeMarkdownInline(hit.packageId)}`,
  ];
  if (hit.granuleId !== undefined) {
    metaParts.push(`**Granule:** ${escapeMarkdownInline(hit.granuleId)}`);
  }
  if (hit.dateIssued !== undefined) {
    metaParts.push(`**Issued:** ${escapeMarkdownInline(hit.dateIssued)}`);
  }
  if (hit.congress !== undefined) {
    metaParts.push(`**Congress:** ${hit.congress}`);
  }
  lines.push(metaParts.join(' | '));

  const billParts: string[] = [];
  if (hit.billType !== undefined) billParts.push(`billType=${escapeMarkdownInline(hit.billType)}`);
  if (hit.billNumber !== undefined) billParts.push(`billNumber=${hit.billNumber}`);
  if (hit.textVersionCode !== undefined) {
    billParts.push(`textVersionCode=${escapeMarkdownInline(hit.textVersionCode)}`);
  }
  if (billParts.length > 0) {
    lines.push(`**Bill:** ${billParts.join(', ')} (congressgov_bill_lookup operation=content)`);
  }

  if (hit.date !== undefined) {
    const recordParts = [`date=${escapeMarkdownInline(hit.date)}`];
    if (hit.granuleId !== undefined) {
      recordParts.push(`granuleId=${escapeMarkdownInline(hit.granuleId)}`);
    }
    lines.push(
      `**Record:** ${recordParts.join(', ')} (congressgov_daily_record operation=content)`,
    );
  }

  const reportParts: string[] = [];
  if (hit.reportType !== undefined) {
    reportParts.push(`reportType=${escapeMarkdownInline(hit.reportType)}`);
  }
  if (hit.reportNumber !== undefined) reportParts.push(`reportNumber=${hit.reportNumber}`);
  if (hit.part !== undefined) reportParts.push(`part=${hit.part}`);
  if (reportParts.length > 0) {
    lines.push(
      `**Committee Report:** ${reportParts.join(', ')} (congressgov_committee_reports operation=content)`,
    );
  }

  const hearingParts: string[] = [];
  if (hit.chamber !== undefined) hearingParts.push(`chamber=${escapeMarkdownInline(hit.chamber)}`);
  if (hit.jacketNumber !== undefined) hearingParts.push(`jacketNumber=${hit.jacketNumber}`);
  if (hearingParts.length > 0) {
    lines.push(`**Hearing:** ${hearingParts.join(', ')} (congressgov_hearings operation=content)`);
  }

  return lines.join('\n');
}

/**
 * Render `congressgov_search_documents` results as complete Markdown carrying
 * every field from `structuredContent` (including `pagination.nextCursor` and
 * all parsed chaining identifiers) with inline Markdown escaping.
 */
export function formatSearchDocuments(
  result: GovInfoSearchResult,
): Array<{ type: 'text'; text: string }> {
  const { count, nextCursor } = result.pagination;
  const header = `**${count} result${count !== 1 ? 's' : ''}**${
    nextCursor !== undefined ? ` | next cursor: \`${nextCursor}\`` : ''
  }`;

  if (result.data.length === 0) {
    const emptyHint =
      count > 0
        ? `_Page is empty — cursor is past the end of ${count} total item${count !== 1 ? 's' : ''}._`
        : '_No matching documents._';
    return [{ type: 'text', text: `${header}\n\n${emptyHint}` }];
  }

  const rendered = result.data.map((hit, i) => formatSearchHit(hit, i));
  return [{ type: 'text', text: [header, ...rendered].join('\n\n') }];
}

export const searchDocumentsTool = tool('congressgov_search_documents', {
  title: 'Congress.gov Document Search',
  description: `Full-text search across U.S. legislative documents on GovInfo — bill texts (BILLS), daily Congressional Record floor debates and speeches (CREC), committee reports (CRPT), and printed congressional hearings (CHRG). Always available with no local mirror required. Use words, "exact phrases", single-word word* prefixes, hyphenated terms (COVID-19, right-to-repair), uppercase AND/OR/NOT, -word exclusions, and balanced ( ) parentheses; filter by collections, congress, publication issue date (fromDate/toDate), and linked member bioguideId (works across all four collections). Results do not include text excerpts — each hit returns collectionCode, packageId, optional granuleId, title, dateIssued, and parsed identifiers that chain directly into full-text reads: congress + billType + billNumber + textVersionCode into congressgov_bill_lookup ('content'), date + granuleId into congressgov_daily_record ('content'), congress + reportType + reportNumber + part into congressgov_committee_reports ('content'), and congress + chamber + jacketNumber into congressgov_hearings ('content'). Page forward by passing pagination.nextCursor as cursor with identical filters and sort. CRS reports and bill summaries are not indexed on GovInfo.`,
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
  errors: [
    {
      code: JsonRpcErrorCode.ValidationError,
      reason: 'invalid_query',
      thrownBy: 'service',
      retryable: false,
      severity: 'notice',
      when: `The query is empty or bare punctuation, contains only exclusions (-word or NOT word), has a malformed boolean operator, has unbalanced quotes or parentheses, nests parentheses past ${MAX_GOVINFO_GROUP_DEPTH} levels, exceeds ${MAX_GOVINFO_QUERY_WORDS} words, uses an unquoted field: qualifier, or contains any case-insensitive collection: directive.`,
      recovery:
        'Provide at least one positive search term with balanced quotes and parentheses, remove any field: or collection: qualifiers from query, and use the collections, congress, fromDate, toDate, and bioguideId parameters for filtering.',
    },
    {
      code: JsonRpcErrorCode.ValidationError,
      reason: 'invalid_cursor',
      thrownBy: 'service',
      retryable: false,
      severity: 'notice',
      when: 'The pagination cursor is malformed, tampered, or was issued for a different query, filter set, or sort order.',
      recovery:
        'Pass pagination.nextCursor verbatim with identical query, collections, congress, fromDate, toDate, bioguideId, and sort, or omit cursor to start from page 1.',
    },
    {
      code: JsonRpcErrorCode.ValidationError,
      reason: 'invalid_date_range',
      thrownBy: 'service',
      retryable: false,
      severity: 'notice',
      when: 'fromDate or toDate is malformed or not a real calendar date (YYYY-MM-DD), or fromDate is later than toDate.',
      recovery:
        'Pass valid calendar dates formatted as YYYY-MM-DD (for example, 2025-01-01) and ensure fromDate is not later than toDate.',
    },
    {
      code: JsonRpcErrorCode.RateLimited,
      reason: 'rate_limited',
      thrownBy: 'service',
      retryable: true,
      when: 'GovInfo returned HTTP 429 because the shared GovInfo API quota for this key or demo IP was reached (DEMO_KEY allows 10 requests/hour; response headers govern registered keys).',
      recovery:
        'Follow Retry-After when supplied; otherwise wait and reduce request frequency. GovInfo enforces a separate quota from Congress.gov.',
    },
    {
      code: JsonRpcErrorCode.ConfigurationError,
      reason: 'api_key_rejected',
      thrownBy: 'service',
      retryable: false,
      when: "GovInfo's api.data.gov gateway rejected the server's configured CONGRESS_API_KEY (missing, invalid, disabled, unauthorized, or unverified); the gateway code is in data.upstreamCode.",
      recovery:
        'This is a server configuration problem, not a request problem: the operator must replace CONGRESS_API_KEY with a valid api.data.gov key (https://api.data.gov/signup/) or unset it to fall back to DEMO_KEY, then restart the server.',
    },
    {
      code: JsonRpcErrorCode.Timeout,
      reason: 'upstream_timeout',
      thrownBy: 'service',
      retryable: true,
      when: "A GovInfo search request timed out, returned an HTTP timeout response, or could not finish inside this call's 50-second budget.",
      recovery:
        'Retry after a short delay, narrow the query or collection filter, or browse Congress.gov directly with the domain lookup tools.',
    },
    {
      code: JsonRpcErrorCode.ServiceUnavailable,
      reason: 'upstream_error',
      thrownBy: 'service',
      retryable: true,
      when: 'GovInfo returned an unexpected HTTP error, redirect, or malformed response body, or could not be reached.',
      recovery:
        'Retry after a short delay; GovInfo search may be temporarily degraded. Narrow the query or collection filter, or browse Congress.gov directly.',
    },
  ],
  input: z.object({
    query: z
      .string()
      .describe(
        `Full-text search query (words AND together; "exact phrases" including typographic quotes; single-word word* prefixes; hyphenated words like COVID-19 and right-to-repair; uppercase AND, OR, NOT; -word exclusions including Unicode dashes; balanced ( ) nested up to ${MAX_GOVINFO_GROUP_DEPTH} levels; up to ${MAX_GOVINFO_QUERY_WORDS} words). Unquoted field: qualifiers and any case-insensitive collection: directive (even inside quotes) are rejected — use the filter parameters instead.`,
      ),
    collections: z
      .array(anyLetterCase(z.enum(GOVINFO_SEARCH_COLLECTIONS), 'upper'))
      .optional()
      .describe(
        "GovInfo collections to search (case-insensitive): 'BILLS' (bill texts), 'CREC' (Congressional Record), 'CRPT' (committee reports), 'CHRG' (printed hearings). Omit or pass empty to search all four.",
      ),
    congress: z
      .number()
      .int()
      .positive()
      .optional()
      .describe(
        'Restrict results to a single Congress number (e.g., 118, 119). Applies across all four collections.',
      ),
    fromDate: z
      .string()
      .optional()
      .describe(
        'Start of publication issue-date range (YYYY-MM-DD, inclusive). Omit for an open start bound.',
      ),
    toDate: z
      .string()
      .optional()
      .describe(
        'End of publication issue-date range (YYYY-MM-DD, inclusive). Omit for an open end bound. Must not be earlier than fromDate.',
      ),
    bioguideId: z
      .string()
      .regex(/^[A-Za-z]\d{6}$/)
      .optional()
      .describe(
        "Filter to documents linked to a member's Bioguide ID (e.g., 'C000127', case-insensitive). Works across all four collections.",
      ),
    sort: z
      .enum(GOVINFO_SEARCH_SORTS)
      .default('relevance')
      .describe(
        "Sort order: 'relevance' (default, score descending) or 'newest' (publication issue date descending).",
      ),
    limit: pageLimitInput(20, SEARCH_DOCUMENTS_PAGE_CAP),
    cursor: z
      .string()
      .optional()
      .describe(
        'Opaque pagination cursor from pagination.nextCursor of the previous page. Keep query, collections, congress, fromDate, toDate, bioguideId, and sort unchanged when paging; omit or leave blank to start at page 1.',
      ),
  }),
  output: searchDocumentsOutput,
  enrichment: listEnrichment,
  format: formatSearchDocuments,

  async handler(input, ctx) {
    const fromDate = normalizeOptionalString(input.fromDate);
    const toDate = normalizeOptionalString(input.toDate);
    const cursor = normalizeOptionalString(input.cursor);
    const bioguideId = input.bioguideId?.toUpperCase();
    const collections =
      input.collections && input.collections.length > 0
        ? [...new Set(input.collections)]
        : undefined;
    const limit = clampPageLimit(ctx, input.limit, SEARCH_DOCUMENTS_PAGE_CAP);

    const result = await getGovInfo().searchDocuments(
      {
        query: input.query,
        collections,
        congress: input.congress,
        fromDate,
        toDate,
        bioguideId,
        sort: input.sort,
        limit,
        cursor,
      },
      ctx,
    );

    ctx.log.info('GovInfo document search completed', {
      collections: collections ?? GOVINFO_SEARCH_COLLECTIONS,
      congress: input.congress,
      sort: input.sort,
      returned: result.data.length,
      total: result.pagination.count,
    });
    ctx.enrich.echo(
      buildEffectiveQuery('document search', {
        query: input.query.trim(),
        collections: (collections ?? GOVINFO_SEARCH_COLLECTIONS).join(','),
        congress: input.congress,
        fromDate,
        toDate,
        bioguideId,
        sort: input.sort,
      }),
    );
    ctx.enrich.total(result.pagination.count);
    notifyIfNoMatches(
      ctx,
      result,
      `No documents matched "${escapeMarkdownInline(input.query.trim())}". Try broader terms, fewer phrase constraints, or widen the collections, congress, date, or bioguideId filters.`,
    );
    return result;
  },
});
