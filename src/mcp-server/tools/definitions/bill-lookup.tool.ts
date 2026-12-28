/**
 * @fileoverview Tool for browsing and retrieving U.S. legislative bill data from Congress.gov.
 * @module mcp-server/tools/definitions/bill-lookup
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';

import { formatBills } from '@/mcp-server/tools/format-helpers.js';
import { recordedRollVote, recordedRollVoteSchema } from '@/mcp-server/tools/roll-vote-pointer.js';
import {
  summaryContinuationCall,
  summaryWindowNotice,
  windowSummaryPage,
} from '@/mcp-server/tools/summary-window.js';
import { textVersionIndexSchema, textVersionPage } from '@/mcp-server/tools/text-version-index.js';
import {
  addNotice,
  anyLetterCase,
  buildEffectiveQuery,
  CONGRESS_PAGE_CAP,
  clampCharacterLimit,
  clampPageLimit,
  congressErrorContracts,
  DEFAULT_BILL_SUMMARIES_TEXT_CHARACTERS,
  DEFAULT_CONTENT_CHARACTERS,
  DEFAULT_SUMMARY_TEXT_CHARACTERS,
  documentErrorContracts,
  documentFormatInput,
  documentWindowInput,
  documentWindowQuery,
  identityErrorContracts,
  invalidDateRangeErrorContract,
  listEnrichment,
  listOrDetail,
  MAX_CONTENT_CHARACTERS,
  missingIdentityErrorContract,
  normalizeOptionalString,
  noticeIgnoredInputs,
  notifyIfNoMatches,
  numericIdentifier,
  pageLimitInput,
  toIdentifierNumber,
  validateDateTimeRange,
  validateIsoDateTime,
} from '@/mcp-server/tools/tool-helpers.js';
import { getCongressApi } from '@/services/congress-api/congress-api-service.js';
import { BILL_TYPE_CODES, type BillSubResource } from '@/services/congress-api/types.js';
import { getCongressDocuments } from '@/services/congress-documents/congress-documents-service.js';
import {
  describeFormat,
  selectDocumentUrl,
} from '@/services/congress-documents/document-formats.js';
import { ordinal } from '@/utils/congress-calendar.js';

const BillTypeEnum = anyLetterCase(z.enum(BILL_TYPE_CODES));

const OperationEnum = z.preprocess(
  (value) =>
    typeof value === 'string' && value.toLowerCase() === 'relatedbills' ? 'related' : value,
  z.enum([
    'list',
    'get',
    'actions',
    'amendments',
    'cosponsors',
    'committees',
    'subjects',
    'summaries',
    'text',
    'titles',
    'related',
    'content',
  ]),
);

const SUB_RESOURCE_MAP: Record<string, string> = {
  related: 'relatedbills',
};

const BILL_VERSION_CODE_RE = /^[a-z][a-z0-9]*$/;

/**
 * Extract the GPO bill text version code (`ih`, `rh`, `enr`, `eas2`, …) from a
 * bill `/text` format URL basename (`BILLS-{congress}{billType}{billNumber}{code}[_uslm].{ext}`),
 * or `undefined` when the URL does not carry one (such as a Public Law `PLAW-*` link).
 */
function extractBillVersionCodeFromUrl(url: string, prefix: string): string | undefined {
  const queryStart = url.search(/[?#]/);
  const path = queryStart === -1 ? url : url.slice(0, queryStart);
  const basename = path.slice(path.lastIndexOf('/') + 1).toLowerCase();
  const dot = basename.indexOf('.');
  let stem = dot === -1 ? basename : basename.slice(0, dot);
  if (stem.endsWith('_uslm')) stem = stem.slice(0, -5);
  if (!stem.startsWith(prefix)) return;
  const code = stem.slice(prefix.length);
  return BILL_VERSION_CODE_RE.test(code) ? code : undefined;
}

/** Extract the bill text version code from a `/text` row's `formats[]` list. */
function extractRowVersionCode(row: Record<string, unknown>, prefix: string): string | undefined {
  if (!Array.isArray(row.formats)) return;
  for (const entry of row.formats) {
    if (!entry || typeof entry !== 'object') continue;
    const url = (entry as { url?: unknown }).url;
    if (typeof url !== 'string' || url.trim() === '') continue;
    const code = extractBillVersionCodeFromUrl(url.trim(), prefix);
    if (code !== undefined) return code;
  }
  return;
}

/** The bill envelope with `rollVote` and `textVersionIndex` declared on its rows. */
const billOutput = listOrDetail(
  { bill: 'record', content: 'record' },
  "Bill record (sponsor, policy area, latest action, CBO estimates, law citation) for `get`; absent for `list` and sub-resources. For `content`, an alternative key 'content' carries {text, format, sourceUrl, documentTitle, totalCharacters, offset, truncated, nextOffset} — one exact character window of the document. A search adds found; a miss omits text and the window bounds.",
  {
    data: z
      .array(
        z
          .object({
            rollVote: recordedRollVoteSchema.optional(),
            textVersionIndex: textVersionIndexSchema.optional(),
          })
          .passthrough()
          .describe(
            "Upstream JSON record: a bill (`list`) or a sub-resource row. An `actions` row carries `rollVote` when it records one roll call vote congressgov_roll_votes serves; a `text` row carries `textVersionIndex`, the index 'content' reads it by.",
          ),
      )
      .optional()
      .describe('Result rows for `list` and the sub-resource operations.'),
  },
);

export const billLookupTool = tool('congressgov_bill_lookup', {
  title: 'Congress.gov Bill Lookup',
  description: `Browse and retrieve U.S. legislative bill data from Congress.gov. Discover bills by filtering on congress, bill type, and date range — there is no keyword search on this endpoint (use congressgov_search_documents for full-text search). Use 'list' to browse (requires congress, defaults to most-recently-updated first), 'get' for full bill detail (sponsor, policy area, CBO estimates, law info), or drill into a specific bill with 'actions', 'amendments', 'cosponsors', 'committees', 'subjects', 'summaries', 'text', 'titles', or 'related' (each requires congress + billType + billNumber). 'text' lists the published versions and their format URLs; 'content' then reads one version's actual text, a bounded character window at a time (default ${DEFAULT_CONTENT_CHARACTERS} characters), selected by textVersionIndex (0-based position from 'text', default 0) or textVersionCode (case-insensitive GPO version code such as 'rh' or 'enr' from congressgov_search_documents). 'summaries' takes an optional versionCode selector and returns each row's text a bounded character window at a time (default ${DEFAULT_BILL_SUMMARIES_TEXT_CHARACTERS} characters per row when versionCode is omitted, ${DEFAULT_SUMMARY_TEXT_CHARACTERS} when versionCode is supplied) — a row past the window carries textTotalCharacters/textTruncated/textNextOffset, and characterOffset reads on from there. An 'actions' row that records a roll call vote carries rollVote — the chamber, congress, session, and voteNumber congressgov_roll_votes takes to return that vote and each member's position. An 'amendments' row's type and number, with congress, are the amendmentType and amendmentNumber congressgov_amendment_lookup takes to return that amendment's sponsor, actions, cosponsors, and text.`,
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
  errors: [
    ...congressErrorContracts,
    ...documentErrorContracts,
    ...identityErrorContracts,
    missingIdentityErrorContract,
    invalidDateRangeErrorContract,
    {
      code: JsonRpcErrorCode.ValidationError,
      reason: 'conflicting_identity',
      retryable: false,
      severity: 'notice',
      when: 'Both textVersionIndex and textVersionCode were supplied for the content operation.',
      recovery:
        "Pass either textVersionIndex or textVersionCode on 'content', or omit both to read text version 0.",
    },
  ],
  inputAliases: { type: 'billType', number: 'billNumber' },
  input: z.object({
    operation: OperationEnum.describe('Which data to retrieve.'),
    congress: z.number().int().positive().describe('Congress number (e.g., 118, 119).'),
    billType: BillTypeEnum.optional().describe(
      'Bill type code. Required for get and sub-resource operations.',
    ),
    billNumber: numericIdentifier(
      'Bill number. Required for get and sub-resource operations. Accepts the digit-string form list rows carry (e.g. "9479") as well as a number.',
    ).optional(),
    fromDateTime: z
      .string()
      .optional()
      .describe(
        "Start of date range filter (ISO 8601 date, e.g. 2026-05-01, or UTC date-time, e.g. 2026-05-01T00:00:00Z; a plain date expands to T00:00:00Z), for 'list' only. Filters by the bill's update date — when Congress.gov last touched the record — not by the bill's latest legislative action. Other operations ignore it and say so in the notice.",
      ),
    toDateTime: z
      .string()
      .optional()
      .describe(
        "End of date range filter (ISO 8601 date, e.g. 2026-05-01, or UTC date-time, e.g. 2026-05-01T23:59:59Z; a plain date expands to T23:59:59Z), for 'list' only. Same field semantics as fromDateTime.",
      ),
    order: z
      .enum(['recent', 'oldest'])
      .default('recent')
      .describe(
        "Sort order for 'list' (sorts by update date). 'recent' (default) is newest first; 'oldest' is ascending. Ignored by other operations.",
      ),
    limit: pageLimitInput(),
    offset: z.number().int().min(0).default(0).describe('Pagination offset.'),
    textVersionIndex: z
      .number()
      .int()
      .min(0)
      .optional()
      .describe(
        "Which text version 'content' reads: the version's 0-based position in the rows 'text' returns, counted across pages. Defaults to 0 when neither textVersionIndex nor textVersionCode is supplied; cannot be combined with textVersionCode. Dated versions run newest first, but an enrolled bill's undated Enrolled Bill version is 0 and an enacted bill's Public Law version is last, so read 'text' first: each row carries the textVersionIndex that reads it. Ignored by other operations.",
      ),
    textVersionCode: z
      .string()
      .optional()
      .describe(
        "Which bill text version 'content' reads by GPO version code (case-insensitive, e.g., 'ih', 'rh', 'eh', 'pcs', 'enr' from congressgov_search_documents). Distinct from summaries's numeric versionCode. Cannot be combined with textVersionIndex; blank values are treated as unset. Ignored by other operations.",
      ),
    versionCode: z
      .string()
      .optional()
      .describe(
        "Which summary version 'summaries' returns — the versionCode a summary row carries ('00' introduced, '49' public law). Selection runs over the bill's whole summary list, which Congress.gov publishes no filter for, and limit/offset then page the matching rows. Omit to return every version. Ignored by other operations.",
      ),
    ...documentFormatInput,
    find: documentWindowInput.find,
    characterOffset: documentWindowInput.characterOffset.describe(
      "First character to return, 0-based — of the document on 'content', and of every returned row's summary text on 'summaries'. Offsets are exact and are never snapped to a section or paragraph break, so feeding back the response's nextOffset (or a summary row's textNextOffset) walks the whole text with every character returned exactly once.",
    ),
    characterLimit: documentWindowInput.characterLimit
      .unwrap()
      .optional()
      .describe(
        `Characters requested for the document on 'content' or for each row's text on 'summaries'. Defaults to ${DEFAULT_CONTENT_CHARACTERS} on 'content', ${DEFAULT_SUMMARY_TEXT_CHARACTERS} on 'summaries' when versionCode is supplied, and ${DEFAULT_BILL_SUMMARIES_TEXT_CHARACTERS} on 'summaries' when versionCode is omitted. The server serves up to ${MAX_CONTENT_CHARACTERS} characters per window and accepts larger requests by capping them.`,
      ),
  }),
  output: billOutput,
  enrichment: listEnrichment,
  format: formatBills,

  async handler(input, ctx) {
    const api = getCongressApi();
    const textVersionCode = normalizeOptionalString(input.textVersionCode)?.toLowerCase();
    noticeIgnoredInputs(ctx, input.operation, {
      find: input.operation === 'content' ? undefined : input.find,
      versionCode:
        input.operation === 'summaries' ? undefined : normalizeOptionalString(input.versionCode),
      textVersionCode: input.operation === 'content' ? undefined : textVersionCode,
    });
    const fromDateTime = validateIsoDateTime(
      normalizeOptionalString(input.fromDateTime),
      'fromDateTime',
    );
    const toDateTime = validateIsoDateTime(normalizeOptionalString(input.toDateTime), 'toDateTime');
    validateDateTimeRange(fromDateTime, toDateTime);

    if (input.operation === 'list') {
      if (input.billNumber !== undefined) {
        throw ctx.fail(
          'incompatible_identity',
          "'list' does not use billNumber. Remove billNumber to browse, or use 'get' with congress, billType, and billNumber.",
          { field: 'billNumber', operation: input.operation },
        );
      }
      const result = await api.listBills(
        {
          congress: input.congress,
          billType: input.billType,
          fromDateTime,
          toDateTime,
          sort: input.order === 'oldest' ? 'updateDate asc' : 'updateDate desc',
          limit: clampPageLimit(ctx, input.limit),
          offset: input.offset,
        },
        ctx,
      );
      ctx.log.info('Bills listed', { congress: input.congress, count: result.data.length });
      ctx.enrich.echo(
        buildEffectiveQuery('bills', {
          congress: input.congress,
          billType: input.billType,
          fromDateTime,
          toDateTime,
        }),
      );
      ctx.enrich.total(result.pagination.count);
      notifyIfNoMatches(
        ctx,
        result,
        'No bills matched the filters. Try broadening the date range or removing billType.',
      );
      return result;
    }

    if (!input.billType || !input.billNumber) {
      throw ctx.fail(
        'missing_identity',
        `The '${input.operation}' operation requires congress, billType, and billNumber. Use 'list' first to find the bill, then request its ${input.operation}.`,
        { operation: input.operation, billType: input.billType, billNumber: input.billNumber },
      );
    }

    /** List rows carry `number` as a string; the service takes a number. */
    const billNumber = toIdentifierNumber(input.billNumber);

    // The date pair filters 'list' only; every other operation is served and names it ignored.
    noticeIgnoredInputs(ctx, input.operation, { fromDateTime, toDateTime });

    if (input.operation === 'get') {
      const result = await api.getBill(
        {
          congress: input.congress,
          billType: input.billType,
          billNumber,
        },
        ctx,
      );
      ctx.log.info('Bill retrieved', {
        congress: input.congress,
        billType: input.billType,
        billNumber,
      });
      ctx.enrich.echo(
        `${input.billType.toUpperCase()} ${billNumber} in the ${ordinal(input.congress)} Congress`,
      );
      ctx.enrich.total(1);
      return result;
    }

    if (input.operation === 'content') {
      if (input.textVersionIndex !== undefined && textVersionCode !== undefined) {
        throw ctx.fail(
          'conflicting_identity',
          "Do not combine 'textVersionIndex' with 'textVersionCode'. Pass either 'textVersionIndex' or 'textVersionCode', or omit both to read text version 0.",
          {
            field: 'textVersionCode',
            operation: input.operation,
            textVersionIndex: input.textVersionIndex,
            textVersionCode,
          },
        );
      }

      const billLabel = `${input.billType.toUpperCase()} ${billNumber}`;
      let version: Record<string, unknown> | undefined;
      let resolvedIndex: number | undefined;

      if (textVersionCode !== undefined) {
        /** One `/text?limit=250` call resolves the version by `formats[].url` basename. */
        const versions = await api.getBillSubResource(
          {
            congress: input.congress,
            billType: input.billType,
            billNumber,
            subResource: 'text',
            limit: CONGRESS_PAGE_CAP,
            offset: 0,
          },
          ctx,
        );
        const prefix = `bills-${input.congress}${input.billType.toLowerCase()}${billNumber}`;
        const availableCodes: string[] = [];
        const seenCodes = new Set<string>();
        for (const row of versions.data) {
          const code = extractRowVersionCode(row, prefix);
          if (code === undefined) continue;
          if (!seenCodes.has(code)) {
            seenCodes.add(code);
            availableCodes.push(code);
          }
          if (version === undefined && code === textVersionCode) {
            version = row;
          }
        }
        if (!version) {
          const codesSummary =
            availableCodes.length > 0
              ? `published version codes: ${availableCodes.join(', ')}.`
              : `Congress.gov publishes ${versions.pagination.count} version(s) with no matching bill version codes.`;
          throw ctx.fail(
            'document_unavailable',
            `No text version with code '${textVersionCode}' for ${billLabel} — ${codesSummary}`,
            {
              ...ctx.recoveryFor('document_unavailable'),
              textVersionCode,
              availableCodes,
              available: versions.pagination.count,
            },
          );
        }
      } else {
        resolvedIndex = input.textVersionIndex ?? 0;
        /** One upstream page of exactly the selected version — not the whole list. */
        const versions = await api.getBillSubResource(
          {
            congress: input.congress,
            billType: input.billType,
            billNumber,
            subResource: 'text',
            limit: 1,
            offset: resolvedIndex,
          },
          ctx,
        );
        /**
         * `pagination.count` decides the range, not the presence of a row: for an
         * enacted bill the endpoint appends the "Public Law" version to every page,
         * so an out-of-range offset comes back holding that row instead of empty.
         * Selecting `data[0]` alone would serve the Public Law text for any index
         * past the end — a different document than the caller asked for.
         */
        version = resolvedIndex < versions.pagination.count ? versions.data[0] : undefined;
        if (!version) {
          throw ctx.fail(
            'document_unavailable',
            `No text version at index ${resolvedIndex} for ${billLabel} — Congress.gov publishes ${versions.pagination.count} version(s) for this bill.`,
            {
              ...ctx.recoveryFor('document_unavailable'),
              textVersionIndex: resolvedIndex,
              available: versions.pagination.count,
            },
          );
        }
      }

      const url = selectDocumentUrl(version.formats, input.format);
      if (!url) {
        throw ctx.fail(
          'format_unavailable',
          `This text version publishes no '${input.format}' document (looked for ${describeFormat(input.format)}).`,
          {
            ...ctx.recoveryFor('format_unavailable'),
            format: input.format,
            ...(textVersionCode !== undefined
              ? { textVersionCode }
              : { textVersionIndex: resolvedIndex }),
          },
        );
      }

      const document = await getCongressDocuments().fetchDocument(
        {
          url,
          characterOffset: input.characterOffset,
          characterLimit: clampCharacterLimit(
            ctx,
            input.characterLimit ?? DEFAULT_CONTENT_CHARACTERS,
          ),
          find: input.find,
          reading: 'gpo',
        },
        ctx,
      );
      const versionType = typeof version.type === 'string' ? version.type : 'Bill Text';
      ctx.log.info('Bill text content retrieved', {
        congress: input.congress,
        billType: input.billType,
        billNumber,
        ...(textVersionCode !== undefined
          ? { textVersionCode }
          : { textVersionIndex: resolvedIndex }),
        format: input.format,
        totalCharacters: document.totalCharacters,
      });
      ctx.enrich.echo(
        documentWindowQuery(
          `${versionType} of ${billLabel} (${ordinal(input.congress)} Congress)`,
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
          documentTitle: `${billLabel} — ${versionType}`,
        },
      };
    }

    if (input.operation === 'summaries') {
      /** Narrowed above; a closure below reads it, where the narrowing is lost. */
      const billType = input.billType;
      const versionCode = normalizeOptionalString(input.versionCode);
      const limit = clampPageLimit(ctx, input.limit);
      /**
       * Congress.gov publishes no version filter on the summaries sub-resource,
       * so a selection reads the bill's whole list — the API's own page ceiling
       * — and matches client-side. Without one the caller's own page is fetched
       * unchanged.
       */
      const result = await api.getBillSubResource(
        {
          congress: input.congress,
          billType: input.billType,
          billNumber,
          subResource: 'summaries',
          limit: versionCode ? CONGRESS_PAGE_CAP : limit,
          offset: versionCode ? 0 : input.offset,
        },
        ctx,
      );

      let page = result;
      if (versionCode) {
        const matched = result.data.filter((row) => row.versionCode === versionCode);
        const selected = matched.slice(input.offset, input.offset + limit);
        page = {
          ...result,
          data: selected,
          pagination: {
            count: matched.length,
            nextOffset:
              input.offset + selected.length < matched.length
                ? input.offset + selected.length
                : null,
          },
        };
      }

      const defaultSummaryLimit = versionCode
        ? DEFAULT_SUMMARY_TEXT_CHARACTERS
        : DEFAULT_BILL_SUMMARIES_TEXT_CHARACTERS;
      const characterLimit = clampCharacterLimit(ctx, input.characterLimit ?? defaultSummaryLimit);
      const bounded = windowSummaryPage(page, {
        characterOffset: input.characterOffset,
        characterLimit,
      });

      if (bounded.offsetPastEnd) {
        throw ctx.fail(
          'offset_past_end',
          `characterOffset ${input.characterOffset} is at or past the end of every summary returned for ${input.billType.toUpperCase()} ${billNumber}.`,
          {
            ...ctx.recoveryFor('offset_past_end'),
            characterOffset: input.characterOffset,
            versionCode,
          },
        );
      }

      ctx.log.info('Bill summaries retrieved', {
        congress: input.congress,
        billType: input.billType,
        billNumber,
        versionCode,
        count: bounded.page.data.length,
        windowedRows: bounded.windowed.length,
      });
      ctx.enrich.echo(
        buildEffectiveQuery(
          `summaries for ${input.billType.toUpperCase()} ${billNumber} in the ${ordinal(input.congress)} Congress`,
          { versionCode },
        ),
      );
      ctx.enrich.total(bounded.page.pagination.count);

      /**
       * `count` is the matched-row total, so gating on it says "no such version"
       * only when there is none — a page whose own offset ran past the matching
       * rows renders as past-the-end, the same split `notifyIfNoMatches` keeps.
       */
      if (versionCode && bounded.page.pagination.count === 0) {
        const available = [
          ...new Set(
            result.data
              .map((row) => row.versionCode)
              .filter((code): code is string => typeof code === 'string'),
          ),
        ];
        addNotice(
          ctx,
          `No summary with versionCode '${versionCode}' for ${input.billType.toUpperCase()} ${billNumber}.${
            available.length > 0
              ? ` Versions published: ${available.join(', ')}.`
              : ' Congress.gov publishes no summaries for this bill.'
          }`,
        );
        return bounded.page;
      }

      notifyIfNoMatches(
        ctx,
        bounded.page,
        `No summaries found for ${input.billType.toUpperCase()} ${billNumber}.`,
      );

      const continuationLimit = input.characterLimit !== undefined ? characterLimit : undefined;
      const notice = summaryWindowNotice(bounded, (row) =>
        summaryContinuationCall({
          congress: input.congress,
          billType,
          billNumber,
          versionCode: typeof row.row.versionCode === 'string' ? row.row.versionCode : versionCode,
          characterOffset: row.nextOffset ?? 0,
          characterLimit: continuationLimit,
        }),
      );
      if (notice) addNotice(ctx, notice);

      return bounded.page;
    }

    const subResource = SUB_RESOURCE_MAP[input.operation] ?? input.operation;
    const result = await api.getBillSubResource(
      {
        congress: input.congress,
        billType: input.billType,
        billNumber,
        subResource: subResource as BillSubResource,
        limit: clampPageLimit(ctx, input.limit),
        offset: input.offset,
      },
      ctx,
    );
    ctx.log.info('Bill sub-resource retrieved', {
      congress: input.congress,
      billType: input.billType,
      billNumber,
      subResource,
    });
    ctx.enrich.echo(
      `${input.operation} for ${input.billType.toUpperCase()} ${billNumber} in the ${ordinal(input.congress)} Congress`,
    );
    ctx.enrich.total(result.pagination.count);
    notifyIfNoMatches(
      ctx,
      result,
      `No ${input.operation} found for ${input.billType.toUpperCase()} ${billNumber}.`,
    );
    if (input.operation === 'text') return textVersionPage(result, input);
    if (input.operation !== 'actions') return result;
    return {
      ...result,
      data: result.data.map((action) => {
        const rollVote = recordedRollVote(action.recordedVotes);
        return rollVote ? { ...action, rollVote } : action;
      }),
    };
  },
});
