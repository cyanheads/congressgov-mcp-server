/**
 * @fileoverview Browse printed hearings and read their GPO transcripts by jacket number.
 * @module mcp-server/tools/definitions/hearings
 */
import { tool, z } from '@cyanheads/mcp-ts-core';
import { notFound, validationError } from '@cyanheads/mcp-ts-core/errors';
import { formatHearings } from '@/mcp-server/tools/format-helpers.js';
import {
  anyLetterCase,
  clampCharacterLimit,
  clampPageLimit,
  congressErrorContracts,
  documentErrorContracts,
  documentWindowInput,
  documentWindowQuery,
  identityErrorContracts,
  listEnrichment,
  listOrDetail,
  noticeIgnoredInputs,
  notifyIfNoMatches,
  numericIdentifier,
  pageLimitInput,
  toIdentifierNumber,
} from '@/mcp-server/tools/tool-helpers.js';
import { getCongressApi } from '@/services/congress-api/congress-api-service.js';
import { HEARING_CHAMBERS } from '@/services/congress-api/types.js';
import { getCongressDocuments } from '@/services/congress-documents/congress-documents-service.js';
import { selectDocumentUrl } from '@/services/congress-documents/document-formats.js';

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

/** A list row's chamber and jacket identify its detail record and published transcript. */
export const hearingsTool = tool('congressgov_hearings', {
  title: 'Congress.gov Printed Hearings',
  description:
    "Browse printed congressional hearings, including confirmation hearings. Use 'list' by congress and optionally chamber, 'get' for the publication's dates, committees, and formats, and 'content' to read witness testimony and member questioning in character windows. A nomination's 'hearings' rows supply the jacketNumber. Printed transcripts can appear long after the hearing date.",
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
  errors: [
    ...congressErrorContracts,
    ...identityErrorContracts,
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
    limit: pageLimitInput(),
    offset: z
      .number()
      .int()
      .nonnegative()
      .default(0)
      .describe("First hearing on a 'list' page, 0-based."),
    ...documentWindowInput,
  }),
  output: listOrDetail(
    { hearing: 'record', content: 'record' },
    "Hearing metadata for 'get', or a GPO transcript window for 'content'.",
  ),
  enrichment: listEnrichment,
  format: formatHearings,
  async handler(input, ctx) {
    const api = getCongressApi();
    if (input.operation !== 'content')
      noticeIgnoredInputs(ctx, input.operation, { find: input.find });
    if (input.operation === 'list') {
      if (input.jacketNumber !== undefined) {
        throw ctx.fail(
          'incompatible_identity',
          "Use 'get' or 'content' for a specific jacketNumber. Omit it to list hearings.",
          { field: 'jacketNumber', operation: 'list' },
        );
      }
      const page = await api.listHearings(
        {
          congress: input.congress,
          chamber: input.chamber,
          limit: clampPageLimit(ctx, input.limit),
          offset: input.offset,
        },
        ctx,
      );
      ctx.enrich.echo(
        `Printed hearings in Congress ${input.congress}${input.chamber ? ` (${input.chamber})` : ''}`,
      );
      ctx.enrich.total(page.pagination.count);
      notifyIfNoMatches(
        ctx,
        page,
        'No printed hearings matched this scope. Try another congress or omit chamber.',
      );
      return page;
    }
    if (input.chamber === undefined || input.jacketNumber === undefined) {
      throw validationError(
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
