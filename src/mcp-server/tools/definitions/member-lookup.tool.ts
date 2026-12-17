/**
 * @fileoverview Tool for discovering congressional members and their legislative activity.
 * @module mcp-server/tools/definitions/member-lookup
 */

import { tool, z } from '@cyanheads/mcp-ts-core';

import { formatMembers } from '@/mcp-server/tools/format-helpers.js';
import {
  addNotice,
  buildEffectiveQuery,
  clampPageLimit,
  congressErrorContracts,
  identityErrorContracts,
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
} from '@/mcp-server/tools/tool-helpers.js';
import { getCongressApi } from '@/services/congress-api/congress-api-service.js';
import {
  MEMBER_FILTER_MAX_WORDS,
  queryMemberRoster,
} from '@/services/congress-api/member-roster.js';
import { tokenizeWords } from '@/utils/text-normalization.js';

export const memberLookupTool = tool('congressgov_member_lookup', {
  title: 'Congress.gov Member Lookup',
  description: `Discover congressional members and their legislative activity. For 'list', filter by name with 'filter' (whole-word, case- and accent-insensitive, any word order; falls back to surname matches with a notice when no full name matches), by stateCode (optionally with district), by congress, or by currentMember (true for currently serving, false for former, omit for both). Combining district with congress returns members who represented that district in that Congress; combining district with currentMember=true returns the current holder; passing district without either returns everyone who ever held that district number, with a notice. Once you have a bioguideId, use 'get' for full profile or 'sponsored'/'cosponsored' for their legislative portfolio. A 'sponsored'/'cosponsored' row that is an amendment carries amendmentNumber, with its amendment type in the row's url (/amendment/{congress}/{type}/{number}); pass congress, amendmentType, and amendmentNumber to congressgov_amendment_lookup for its sponsor, actions, and text.`,
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
  errors: [
    ...congressErrorContracts,
    ...identityErrorContracts,
    invalidFilterErrorContract,
    missingIdentityErrorContract,
    missingScopeErrorContract,
  ],
  input: z.object({
    operation: z
      .enum(['list', 'get', 'sponsored', 'cosponsored'])
      .describe('Which data to retrieve.'),
    bioguideId: z
      .string()
      .regex(/^[A-Za-z]\d{6}$/)
      .optional()
      .describe(
        "Unique member identifier (e.g., 'P000197'). Required for get/sponsored/cosponsored; 'list' refuses it.",
      ),
    congress: z
      .number()
      .int()
      .positive()
      .optional()
      .describe(
        "Congress number to filter by, for 'list' only — Congress.gov offers no congress filter on a member's sponsored or cosponsored legislation.",
      ),
    stateCode: z
      .string()
      .regex(/^[A-Za-z]{2}$/)
      .optional()
      .describe("Two-letter state code (e.g., 'CA', 'TX'), for 'list' only."),
    district: z
      .number()
      .int()
      .min(0)
      .optional()
      .describe(
        "Congressional district number, for 'list' only. Requires stateCode. Use 0 for at-large. Combine with congress for that Congress's representative(s) or with currentMember=true for the current holder; without either, results cover everyone who ever held that district number, with a notice.",
      ),
    currentMember: z
      .boolean()
      .optional()
      .describe(
        "Filter by current service status, for 'list' only: true for currently serving members, false for former members only. Omit to include both.",
      ),
    filter: z
      .string()
      .optional()
      .describe(
        `Filter member-list results by name (e.g., 'Murkowski', 'ben ray lujan', 'ocasio-cortez'), for 'list' only. Whole-word, case- and accent-insensitive in any order; apostrophes are ignored and dashes or punctuation split words. Repeated words count once, and at most ${MEMBER_FILTER_MAX_WORDS} distinct words are matched. Falls back to surname matches with a notice when no full name matches. Blank values are treated as unset; non-blank values without a letter or digit are rejected on 'list'.`,
      ),
    limit: pageLimitInput(),
    offset: z.number().int().min(0).default(0).describe('Pagination offset.'),
  }),
  output: listOrDetail(
    { member: 'record' },
    'Member profile for `get` (name, state, terms, party history, leadership, legislation counts); absent for `list`, `sponsored`, `cosponsored`.',
  ),
  enrichment: listEnrichment,
  format: formatMembers,

  async handler(input, ctx) {
    const api = getCongressApi();
    const filter = normalizeOptionalString(input.filter);

    if (input.operation === 'list') {
      if (input.bioguideId !== undefined) {
        throw ctx.fail(
          'incompatible_identity',
          "'list' does not use bioguideId. Remove bioguideId to browse, or use 'get', 'sponsored', or 'cosponsored' with bioguideId.",
          { field: 'bioguideId', operation: input.operation },
        );
      }
      if (input.district !== undefined && !input.stateCode) {
        throw ctx.fail(
          'missing_scope',
          "The 'district' parameter requires 'stateCode'. Provide both to look up a specific House representative.",
          { field: 'stateCode', district: input.district },
        );
      }
      if (filter !== undefined && tokenizeWords(filter).length === 0) {
        throw ctx.fail(
          'invalid_filter',
          `Filter '${filter}' contains no letter or digit to match against.`,
          { field: 'filter', value: filter },
        );
      }

      const limit = clampPageLimit(ctx, input.limit);
      const historicalDistrict =
        input.district !== undefined &&
        input.congress === undefined &&
        input.currentMember !== true;
      const needsRoster =
        input.currentMember === false ||
        filter !== undefined ||
        (input.district !== undefined && !historicalDistrict);

      const listParams = {
        congress: input.congress,
        stateCode: input.stateCode,
        district: input.district,
        currentMember: input.currentMember,
        limit,
        offset: input.offset,
      };
      let result: Awaited<ReturnType<typeof api.listMembers>>;
      let surnameFallback = false;

      if (needsRoster) {
        const roster = await queryMemberRoster({ ...listParams, filter }, ctx);
        result = { data: roster.data, pagination: roster.pagination };
        surnameFallback = roster.surnameFallback;
        if (roster.filterWords) noticeOmittedWords(ctx, 'filter', roster.filterWords);
      } else {
        result = await api.listMembers(listParams, ctx);
      }

      if (historicalDistrict) {
        addNotice(
          ctx,
          input.currentMember === false
            ? 'Without congress or currentMember=true, district results cover everyone who ever held that district number, minus currently serving members; pass congress for a single Congress or currentMember=true for the current seat-holder.'
            : 'Without congress or currentMember=true, district results cover everyone who ever held that district number; pass congress for a single Congress or currentMember=true for the current seat-holder.',
        );
      }
      if (surnameFallback && filter !== undefined) {
        addNotice(
          ctx,
          `No members matched every word of '${filter}'; showing surname matches instead.`,
        );
      }

      ctx.log.info('Members listed', {
        count: result.data.length,
        total: result.pagination.count,
        ...(filter === undefined ? {} : { filter }),
      });
      ctx.enrich.echo(
        buildEffectiveQuery('members', {
          congress: input.congress,
          stateCode: input.stateCode,
          district: input.district,
          currentMember: input.currentMember,
          filter,
        }),
      );
      ctx.enrich.total(result.pagination.count);
      notifyIfNoMatches(
        ctx,
        result,
        filter === undefined
          ? 'No members matched the filters. Try removing stateCode or district, or check the congress number.'
          : `No members matched the filters for '${filter}'. Try removing filter, stateCode, district, or currentMember, or check the congress number.`,
      );
      return result;
    }

    if (!input.bioguideId) {
      throw ctx.fail(
        'missing_identity',
        `The '${input.operation}' operation requires bioguideId. Use 'list' with stateCode or congress to discover members.`,
        { field: 'bioguideId', operation: input.operation },
      );
    }

    noticeIgnoredInputs(
      ctx,
      input.operation,
      {
        congress: input.congress,
        stateCode: input.stateCode,
        district: input.district,
        currentMember: input.currentMember,
        filter,
      },
      input.operation !== 'get' && input.congress !== undefined
        ? 'Results span every congress.'
        : undefined,
    );

    if (input.operation === 'get') {
      const result = await api.getMember(input.bioguideId, ctx);
      ctx.log.info('Member retrieved', { bioguideId: input.bioguideId });
      ctx.enrich.echo(`member ${input.bioguideId}`);
      ctx.enrich.total(1);
      return result;
    }

    const type =
      input.operation === 'sponsored' ? 'sponsored-legislation' : 'cosponsored-legislation';
    const result = await api.getMemberLegislation(
      {
        bioguideId: input.bioguideId,
        type,
        limit: clampPageLimit(ctx, input.limit),
        offset: input.offset,
      },
      ctx,
    );
    ctx.log.info('Member legislation retrieved', {
      bioguideId: input.bioguideId,
      type: input.operation,
    });
    ctx.enrich.echo(`${input.operation} legislation for ${input.bioguideId}`);
    ctx.enrich.total(result.pagination.count);
    notifyIfNoMatches(
      ctx,
      result,
      `No ${input.operation} legislation found for member ${input.bioguideId}.`,
    );
    return result;
  },
});
