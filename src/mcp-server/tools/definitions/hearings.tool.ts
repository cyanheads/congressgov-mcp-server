/**
 * @fileoverview Browse printed hearings and read their GPO transcripts by jacket number.
 * @module mcp-server/tools/definitions/hearings
 */
import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode, McpError, notFound } from '@cyanheads/mcp-ts-core/errors';
import { formatHearings } from '@/mcp-server/tools/format-helpers.js';
import {
  addNotice,
  anyLetterCase,
  clampCharacterLimit,
  clampPageLimit,
  congressErrorContracts,
  documentErrorContracts,
  documentWindowInput,
  documentWindowQuery,
  identityErrorContracts,
  invalidFilterErrorContract,
  listEnrichment,
  listOrDetail,
  missingIdentityErrorContract,
  normalizeOptionalString,
  noticeIgnoredInputs,
  noticeOmittedWords,
  notifyIfNoMatches,
  numericIdentifier,
  pageLimitInput,
  toIdentifierNumber,
} from '@/mcp-server/tools/tool-helpers.js';
import { getCongressApi } from '@/services/congress-api/congress-api-service.js';
import { fetchAllHearings, rowJacketNumber } from '@/services/congress-api/hearing-roster.js';
import { HEARING_CHAMBERS } from '@/services/congress-api/types.js';
import { getCongressDocuments } from '@/services/congress-documents/congress-documents-service.js';
import { selectDocumentUrl } from '@/services/congress-documents/document-formats.js';
import {
  GOVINFO_ENRICHMENT_WAIT_MS,
  type GovInfoHearingMeta,
  getGovInfo,
} from '@/services/govinfo/govinfo-service.js';
import { boundWords, tokenizeWords } from '@/utils/text-normalization.js';

type ApiRecord = Record<string, unknown>;

/**
 * The most distinct words of a title `filter` that take part in matching — about
 * three times the distinct words of the longest printed hearing title, so a whole
 * pasted title always matches. Bounds the work one filter costs.
 */
const HEARING_FILTER_MAX_WORDS = 512;

/** Congress.gov publishes a bare-host HTTPS link that redirects to its canonical document host. */
function transcriptUrl(formats: unknown, jacketNumber: number): string {
  const text = selectDocumentUrl(formats, 'text');
  if (text) return text.replace(/^https:\/\/congress\.gov\//i, 'https://www.congress.gov/');
  const links = Array.isArray(formats)
    ? formats.flatMap((entry: unknown) => {
        if (
          !entry ||
          typeof entry !== 'object' ||
          !('url' in entry) ||
          typeof entry.url !== 'string' ||
          !entry.url.trim()
        )
          return [];
        return [
          {
            type: 'type' in entry && typeof entry.type === 'string' ? entry.type : 'unlabeled',
            url: entry.url.trim(),
          },
        ];
      })
    : [];
  if (!links.length) {
    throw notFound(
      `Hearing ${jacketNumber} lists no document links. Use 'get' to read its metadata.`,
      { reason: 'document_unavailable', retryable: false },
    );
  }
  throw notFound(
    `Hearing ${jacketNumber} has no Formatted Text transcript. Published formats: ${links.map((link) => `${link.type} at ${link.url}`).join(', ')}.`,
    { reason: 'format_unavailable', formats: links, retryable: false },
  );
}

const hearingRecovery = {
  document_unavailable: "Use 'get' to inspect this hearing's published formats and links.",
  format_unavailable:
    "Read the hearing at a published URL listed in this error or in the 'get' response.",
  document_fetch_failed: "Retry after a short delay or use a published link from 'get'.",
  document_too_large: "Open the Formatted Text or PDF link in the hearing's 'get' response.",
  offset_past_end: 'Restart at characterOffset 0 and follow nextOffset until it is null.',
};

function enrichHearingRow(
  row: ApiRecord,
  titles: ReadonlyMap<number, GovInfoHearingMeta>,
): ApiRecord {
  const jacket = rowJacketNumber(row);
  if (jacket === undefined) return row;
  const meta = titles.get(jacket);
  if (!meta || (meta.title === undefined && meta.dateIssued === undefined)) return row;
  return {
    ...row,
    ...(meta.title !== undefined ? { title: meta.title } : {}),
    ...(meta.dateIssued !== undefined ? { dateIssued: meta.dateIssued } : {}),
  };
}

function matchesAllWords(title: string, queryTokens: readonly string[]): boolean {
  const titleTokens = new Set(tokenizeWords(title));
  return queryTokens.every((token) => titleTokens.has(token));
}

function degradedEnrichmentNotice(error: unknown): string {
  const reason = error instanceof McpError ? error.data?.reason : undefined;
  switch (reason) {
    case 'rate_limited':
      return 'Hearing titles and issue dates from GovInfo were unavailable because GovInfo rate-limited the request; returning Congress.gov rows without titles.';
    case 'api_key_rejected':
      return 'Hearing titles and issue dates from GovInfo were unavailable because GovInfo rejected CONGRESS_API_KEY; returning Congress.gov rows without titles.';
    case 'upstream_timeout':
      return 'Hearing titles and issue dates from GovInfo did not arrive in time; returning Congress.gov rows without titles.';
    default:
      return 'Hearing titles and issue dates from GovInfo were unavailable; returning Congress.gov rows without titles.';
  }
}

const hearingsOutput = listOrDetail(
  { hearing: 'record', content: 'record' },
  "Hearing metadata for 'get', or a GPO transcript window for 'content'.",
  {
    data: z
      .array(
        z
          .object({
            title: z
              .string()
              .optional()
              .describe(
                'Hearing title from GovInfo when matched and non-empty; omitted on unmatched or untitled rows.',
              ),
            dateIssued: z
              .string()
              .optional()
              .describe(
                "GovInfo publication issue date (YYYY-MM-DD) when matched; not always a hearing date — use 'get' for hearing dates and committees.",
              ),
          })
          .passthrough()
          .describe(
            'Printed hearing list row, optionally enriched with GovInfo title and dateIssued.',
          ),
      )
      .optional()
      .describe("Result rows for 'list'."),
  },
);

/** A list row's chamber and jacket identify its detail record and published transcript. */
export const hearingsTool = tool('congressgov_hearings', {
  title: 'Congress.gov Printed Hearings',
  description:
    "Browse printed congressional hearings, including confirmation hearings. Use 'list' by congress and optionally chamber — rows include optional title and dateIssued from GovInfo when available (dateIssued is not always a hearing date; call 'get' for hearing dates and committees), and optional 'filter' matches title words. Use 'get' for the publication's dates, committees, and formats, and 'content' to read witness testimony and member questioning in character windows. A nomination's 'hearings' rows supply the jacketNumber. Printed transcripts can appear long after the hearing date.",
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
  errors: [
    ...congressErrorContracts,
    ...identityErrorContracts,
    missingIdentityErrorContract,
    invalidFilterErrorContract,
    ...documentErrorContracts.map((contract) => ({
      ...contract,
      recovery: hearingRecovery[contract.reason],
    })),
  ],
  input: z.object({
    operation: z
      .enum(['list', 'get', 'content'])
      .describe('Browse hearing records, retrieve one record, or read its transcript.'),
    congress: z.number().int().positive().describe('Congress number, such as 116.'),
    chamber: anyLetterCase(z.enum(HEARING_CHAMBERS))
      .optional()
      .describe(
        "Chamber from a hearing row (House, Senate or NoChamber, any case). Omit on 'list' for all chambers. Required on 'get' and 'content'.",
      ),
    jacketNumber: numericIdentifier(
      "Printed hearing jacket number from a hearing list or nomination's hearings row, such as 53974. Required on 'get' and 'content'.",
    ).optional(),
    filter: z
      .string()
      .optional()
      .describe(
        `Filter 'list' hearings by title words (case- and accent-insensitive whole words, any order, e.g., 'financial stability oversight council'). Repeated words count once, and at most ${HEARING_FILTER_MAX_WORDS} distinct words are matched. Blank is unset; a value with no letter or digit is rejected. Rows without a GovInfo title cannot match and are counted in the notice. Ignored by 'get' and 'content'.`,
      ),
    limit: pageLimitInput(),
    offset: z
      .number()
      .int()
      .nonnegative()
      .default(0)
      .describe("First hearing on a 'list' page, 0-based."),
    ...documentWindowInput,
  }),
  output: hearingsOutput,
  enrichment: listEnrichment,
  format: formatHearings,
  async handler(input, ctx) {
    const api = getCongressApi();
    const filter = normalizeOptionalString(input.filter);
    if (input.operation === 'list') {
      if (input.jacketNumber !== undefined) {
        throw ctx.fail(
          'incompatible_identity',
          "Use 'get' or 'content' for a specific jacketNumber. Omit it to list hearings.",
          { field: 'jacketNumber', operation: 'list' },
        );
      }
      const words =
        filter !== undefined
          ? boundWords(tokenizeWords(filter), HEARING_FILTER_MAX_WORDS)
          : undefined;
      if (filter !== undefined && words?.matched.length === 0) {
        throw ctx.fail(
          'invalid_filter',
          `filter '${filter}' must contain at least one letter or digit.`,
          { field: 'filter', value: filter },
        );
      }
      noticeIgnoredInputs(ctx, input.operation, { find: input.find });
      if (words) noticeOmittedWords(ctx, 'filter', words);
      const limit = clampPageLimit(ctx, input.limit);
      const scopeSuffix = [input.chamber, filter !== undefined ? `filter=${filter}` : undefined]
        .filter(Boolean)
        .join(', ');
      const effectiveQuery = `Printed hearings in Congress ${input.congress}${scopeSuffix ? ` (${scopeSuffix})` : ''}`;

      if (filter !== undefined && words) {
        const { roster, companion: titles } = await fetchAllHearings(
          { congress: input.congress, chamber: input.chamber },
          ctx,
          (signal) => getGovInfo().getHearingTitles(input.congress, ctx, { signal }),
        );
        const enriched =
          titles === undefined
            ? roster.data
            : roster.data.map((row) => enrichHearingRow(row, titles));
        let untitledCount = 0;
        const matched: ApiRecord[] = [];
        for (const row of enriched) {
          if (typeof row.title !== 'string' || row.title.trim().length === 0) {
            untitledCount++;
            continue;
          }
          if (matchesAllWords(row.title, words.matched)) matched.push(row);
        }
        const windowEnd = input.offset + limit;
        const result = {
          data: matched.slice(input.offset, windowEnd),
          pagination: {
            count: matched.length,
            nextOffset: windowEnd < matched.length ? windowEnd : null,
          },
        };
        ctx.enrich.echo(effectiveQuery);
        ctx.enrich.total(matched.length);
        if (untitledCount > 0) {
          addNotice(
            ctx,
            `${untitledCount} of ${enriched.length} ${enriched.length === 1 ? 'hearing' : 'hearings'} in this scope ${untitledCount === 1 ? 'has' : 'have'} no GovInfo title and could not be checked against '${filter}'.`,
          );
        }
        notifyIfNoMatches(
          ctx,
          result,
          roster.pagination.count === 0
            ? 'No printed hearings matched this scope. Try another congress or omit chamber.'
            : `No titled hearings matched '${filter}'. Try fewer words, omit chamber, or omit filter to browse all hearings.`,
        );
        return result;
      }

      const page = await api.listHearings(
        {
          congress: input.congress,
          chamber: input.chamber,
          limit,
          offset: input.offset,
        },
        ctx,
      );
      let data = page.data;
      if (data.length > 0) {
        try {
          const titles = await getGovInfo().getHearingTitles(input.congress, ctx, {
            maxWaitMs: GOVINFO_ENRICHMENT_WAIT_MS,
          });
          data = data.map((row) => enrichHearingRow(row, titles));
        } catch (error) {
          if (
            ctx.signal?.aborted ||
            (error instanceof McpError && error.code === JsonRpcErrorCode.RequestCancelled)
          ) {
            throw error;
          }
          ctx.log.warning('GovInfo hearing title enrichment degraded', {
            congress: input.congress,
            reason: error instanceof McpError ? error.data?.reason : undefined,
          });
          addNotice(ctx, degradedEnrichmentNotice(error));
        }
      }
      const result = data === page.data ? page : { ...page, data };
      ctx.enrich.echo(effectiveQuery);
      ctx.enrich.total(result.pagination.count);
      notifyIfNoMatches(
        ctx,
        result,
        'No printed hearings matched this scope. Try another congress or omit chamber.',
      );
      return result;
    }
    noticeIgnoredInputs(
      ctx,
      input.operation,
      input.operation === 'content' ? { filter } : { find: input.find, filter },
    );
    if (input.chamber === undefined || input.jacketNumber === undefined) {
      throw ctx.fail(
        'missing_identity',
        'Pass congress, chamber and jacketNumber from a hearing list row to retrieve a hearing or its transcript.',
      );
    }
    const jacketNumber = toIdentifierNumber(input.jacketNumber);
    const result = await api.getHearing(
      { congress: input.congress, chamber: input.chamber, jacketNumber },
      ctx,
    );
    const label = `Hearing ${input.congress}/${input.chamber}/${jacketNumber}`;
    if (input.operation === 'get') {
      ctx.enrich.echo(label);
      ctx.enrich.total(1);
      return result;
    }
    const url = transcriptUrl(result.hearing.formats, jacketNumber);
    const document = await getCongressDocuments().fetchDocument(
      {
        url,
        reading: 'gpo',
        characterOffset: input.characterOffset,
        characterLimit: clampCharacterLimit(ctx, input.characterLimit),
        find: input.find,
      },
      ctx,
    );
    ctx.enrich.total(document.totalCharacters);
    ctx.enrich.echo(documentWindowQuery(label, 'transcript', document));
    return {
      content: {
        ...document,
        format: 'text',
        sourceUrl: url,
        documentTitle: typeof result.hearing.title === 'string' ? result.hearing.title : label,
      },
    };
  },
});
