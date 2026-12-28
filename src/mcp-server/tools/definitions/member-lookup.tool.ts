/**
 * @fileoverview Tool for discovering congressional members and their legislative activity.
 * @module mcp-server/tools/definitions/member-lookup
 */

import type { Context } from '@cyanheads/mcp-ts-core';
import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode, McpError, requestCancelled } from '@cyanheads/mcp-ts-core/errors';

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
import {
  getCommitteeMembership,
  isOperationalRosterError,
} from '@/services/committee-membership/committee-membership-service.js';
import type { RosterChamber } from '@/services/committee-membership/types.js';
import { getCongressApi } from '@/services/congress-api/congress-api-service.js';
import {
  MEMBER_FILTER_MAX_WORDS,
  queryMemberRoster,
} from '@/services/congress-api/member-roster.js';
import { tokenizeWords } from '@/utils/text-normalization.js';

export const memberLookupTool = tool('congressgov_member_lookup', {
  title: 'Congress.gov Member Lookup',
  description: `Discover congressional members and their legislative activity. For 'list', filter by name with 'filter' (whole-word, case- and accent-insensitive, any word order; falls back to surname matches with a notice when no full name matches), by stateCode (optionally with district), by congress, or by currentMember (true for currently serving, false for former, omit for both). Combining district with congress returns members who represented that district in that Congress; combining district with currentMember=true returns the current holder; passing district without either returns everyone who ever held that district number, with a notice. Once you have a bioguideId, use 'get' for full profile — for currently serving members, 'get' also attaches 'member.committees' (systemCode, name, optional parentSystemCode for House subcommittees, optional rank/role) and 'committeesAsOf' from the official House Clerk or Senate XML roster (former members omit committees) — or 'sponsored'/'cosponsored' for their legislative portfolio. A 'sponsored'/'cosponsored' row that is an amendment carries amendmentNumber, with its amendment type in the row's url (/amendment/{congress}/{type}/{number}); pass congress, amendmentType, and amendmentNumber to congressgov_amendment_lookup for its sponsor, actions, and text.`,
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
    'Member profile for `get` (name, state, terms, party history, leadership, legislation counts, and optional current `committees` assignments); absent for `list`, `sponsored`, `cosponsored`.',
  ),
  enrichment: {
    ...listEnrichment,
    committeesAsOf: z
      .string()
      .optional()
      .describe(
        "Publication date (YYYY-MM-DD) of the official chamber XML roster backing member.committees on 'get'. Absent when committees are not returned.",
      ),
  },
  enrichmentTrailer: {
    committeesAsOf: { label: 'Committees as of' },
  },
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
      const detail = await api.getMember(input.bioguideId, ctx);
      const result = await enrichMemberDetail(detail, input.bioguideId, ctx);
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

type MemberDetail = Awaited<ReturnType<ReturnType<typeof getCongressApi>['getMember']>>;
type ApiRecord = Record<string, unknown>;

function extractMemberTerms(member: ApiRecord): ApiRecord[] {
  const raw = member.terms;
  const list = Array.isArray(raw)
    ? raw
    : raw && typeof raw === 'object' && Array.isArray((raw as ApiRecord).item)
      ? ((raw as ApiRecord).item as unknown[])
      : [];
  return list.filter(
    (entry): entry is ApiRecord =>
      typeof entry === 'object' && entry !== null && !Array.isArray(entry),
  );
}

function parseTermChamber(value: unknown): RosterChamber | undefined {
  if (typeof value !== 'string') return;
  const normalized = value.trim().toLowerCase();
  if (normalized === 'house' || normalized === 'house of representatives') return 'house';
  if (normalized === 'senate') return 'senate';
  return;
}

function numericTermField(term: ApiRecord, key: 'congress' | 'startYear'): number {
  const value = term[key];
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && /^\d+$/.test(value.trim())) return Number(value.trim());
  return -1;
}

/**
 * Determine a currently serving member's chamber strictly from their latest
 * open term (a term without `endYear`), handling mid-Congress chamber moves
 * such as a Representative appointed to the Senate. Returns `undefined` without
 * guessing when no open term identifies House or Senate.
 */
function resolveCurrentMemberChamber(member: ApiRecord): RosterChamber | undefined {
  const terms = extractMemberTerms(member);
  let best:
    | { chamber: RosterChamber; congress: number; startYear: number; index: number }
    | undefined;

  for (let index = 0; index < terms.length; index++) {
    const term = terms[index] as ApiRecord;
    const endYear = term.endYear;
    if (endYear !== undefined && endYear !== null && endYear !== '') continue;
    const chamber = parseTermChamber(term.chamber);
    if (!chamber) continue;
    const congress = numericTermField(term, 'congress');
    const startYear = numericTermField(term, 'startYear');
    if (
      !best ||
      congress > best.congress ||
      (congress === best.congress &&
        (startYear > best.startYear || (startYear === best.startYear && index > best.index)))
    ) {
      best = { chamber, congress, startYear, index };
    }
  }
  return best?.chamber;
}

function degradedMemberRosterNotice(chamber: RosterChamber, error: McpError): string {
  const feed =
    chamber === 'house'
      ? 'The House Clerk committee roster XML'
      : 'The Senate committee roster XML';
  if (error.code === JsonRpcErrorCode.Timeout) {
    return `${feed} did not arrive in time, so committee assignments were omitted.`;
  }
  if (chamber === 'senate' && (error.data?.status === 403 || error.data?.refused === true)) {
    return 'senate.gov refused the request for its committee roster XML, so committee assignments were omitted.';
  }
  return `${feed} was unavailable, so committee assignments were omitted.`;
}

/**
 * Optionally enrich a currently serving member detail record with `committees`
 * and `committeesAsOf` from their current chamber's official XML roster.
 * Former members make zero XML requests; in-roster zero-assignment members
 * receive `committees: []`; absent members and operational XML failures omit
 * `committees` with an accurate notice. Only caller abort and programmer errors
 * propagate.
 */
async function enrichMemberDetail(
  detail: MemberDetail,
  fallbackBioguideId: string,
  ctx: Context,
): Promise<MemberDetail> {
  const raw = detail.member;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return detail;
  const member = raw as ApiRecord;
  if (member.currentMember !== true) return detail;

  const chamber = resolveCurrentMemberChamber(member);
  if (!chamber) return detail;

  const bioguideId = (
    typeof member.bioguideId === 'string' && member.bioguideId.trim()
      ? member.bioguideId.trim()
      : fallbackBioguideId
  ).toUpperCase();

  try {
    const { committees, asOf } = await getCommitteeMembership().getMemberCommittees(
      chamber,
      bioguideId,
      ctx,
    );
    if (committees !== undefined) {
      if (asOf !== undefined) ctx.enrich({ committeesAsOf: asOf });
      return { ...detail, member: { ...member, committees } };
    }
    addNotice(
      ctx,
      `Member ${bioguideId} was not found in the current ${chamber === 'house' ? 'House Clerk' : 'Senate'} committee roster, so committee assignments were omitted.`,
    );
    return detail;
  } catch (error) {
    if (!isOperationalRosterError(error, ctx.signal)) {
      if (error instanceof McpError && error.code === JsonRpcErrorCode.RequestCancelled) {
        throw error;
      }
      if (ctx.signal?.aborted) {
        throw requestCancelled('The committee roster lookup was cancelled.', undefined, {
          cause: error,
        });
      }
      throw error;
    }
    ctx.log.warning('Member committee enrichment degraded', {
      chamber,
      bioguideId,
      reason: error.data?.reason,
    });
    addNotice(ctx, degradedMemberRosterNotice(chamber, error));
    return detail;
  }
}
