/**
 * @fileoverview Tool for retrieving House and Senate roll call vote data and member
 * voting positions. House votes come from the Congress.gov API; Senate votes from the
 * Senate's official LIS XML feed (the API exposes no Senate vote namespace), or from
 * Voteview's published files when that feed can't be read.
 * @module mcp-server/tools/definitions/roll-votes
 */

import type { Context } from '@cyanheads/mcp-ts-core';
import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode, McpError, validationError } from '@cyanheads/mcp-ts-core/errors';

import { formatVotes } from '@/mcp-server/tools/format-helpers.js';
import {
  HOUSE_VOTE_COVERAGE,
  HOUSE_VOTE_FIRST_CONGRESS,
} from '@/mcp-server/tools/roll-vote-pointer.js';
import {
  addNotice,
  anyLetterCase,
  buildEffectiveQuery,
  clampPageLimit,
  congressErrorContracts,
  identityErrorContracts,
  listEnrichment,
  listOrDetail,
  missingIdentityErrorContract,
  missingScopeErrorContract,
  normalizeOptionalString,
  noticeIgnoredInputs,
  notifyIfNoMatches,
  pageLimitInput,
} from '@/mcp-server/tools/tool-helpers.js';
import { getCongressApi } from '@/services/congress-api/congress-api-service.js';
import { SENATE_VOTE_COVERAGE } from '@/services/senate-lis/parse.js';
import {
  getSenateVoteService,
  type SenateMemberListSummary,
} from '@/services/senate-lis/senate-vote-service.js';
import type {
  SenateScoreSource,
  SenateVoteSource,
  VoteviewEnrichmentSource,
} from '@/services/senate-lis/types.js';
import {
  isAfterLatestVote,
  isAgainstParty,
  latestVoteviewRollCall,
  type VoteviewRollcalls,
  voteviewMemberSessionLookup,
  voteviewRollCallLookup,
} from '@/services/senate-lis/voteview-parse.js';
import {
  ENRICHMENT_TIMEOUT_MS,
  getVoteviewSource,
  VOTEVIEW_CITATION,
  VOTEVIEW_URL,
  voteviewAttribution,
} from '@/services/senate-lis/voteview-source.js';
import { currentCongressNumber, ordinal } from '@/utils/congress-calendar.js';

const ChamberEnum = anyLetterCase(z.enum(['house', 'senate']));

const MEMBER_FILTER_FIELDS = ['bioguideId', 'stateCode', 'party'] as const;
type MemberFilterField = (typeof MEMBER_FILTER_FIELDS)[number];

/** The `members` filters a call supplied, uppercased — roster codes are uppercase. */
type MemberFilter = Partial<Record<MemberFilterField, string>>;

/** The roster field each filter reads, per chamber. */
const ROSTER_FIELDS = {
  house: { bioguideId: 'bioguideId', stateCode: 'voteState', party: 'voteParty' },
  senate: { bioguideId: 'bioguideId', stateCode: 'state', party: 'party' },
} as const satisfies Record<'house' | 'senate', Required<MemberFilter>>;

/**
 * Both services fetch a vote's whole roster in one request and page it client-side,
 * so a filtered call asks them for one page holding all of it and pages the matches.
 */
const WHOLE_ROSTER = { limit: Number.MAX_SAFE_INTEGER, offset: 0 };

const HOUSE_NO_VOTES_NOTICE = `No votes found. Verify the congress and session numbers — ${HOUSE_VOTE_COVERAGE}.`;

const HOUSE_CLERK_VOTE_HINT =
  "Find a bill action that records the vote with congressgov_bill_lookup 'actions': its recordedVotes entry carries the House Clerk's vote XML URL (clerk.house.gov/evs/{year}/roll{number}.xml), which holds the question, result, and each member's position.";

const SENATE_ENRICHMENT_UNAVAILABLE_NOTICE =
  "Voteview's members file could not be read, so Senate positions were returned without bioguideId or DW-NOMINATE scores.";

const SENATE_SCORE_SOURCE: SenateScoreSource = {
  name: 'Voteview',
  url: VOTEVIEW_URL,
  citation: VOTEVIEW_CITATION,
};

/**
 * Where a Senate response came from when Voteview answered for the LIS feed —
 * an enrichment field, so it reaches `structuredContent` and `content[]` alike.
 */
const senateSourceSchema = z
  .object({
    name: z.literal('Voteview').describe('The source that answered: Voteview (UCLA).'),
    url: z.string().describe("Voteview's home page."),
    congress: z.number().int().positive().describe('Congress the latest vote belongs to.'),
    latestVote: z
      .object({
        session: z.number().int().describe('Session of the latest vote.'),
        voteNumber: z.number().int().describe('Roll call number of the latest vote.'),
        date: z.string().describe('Date of the latest vote, YYYY-MM-DD.'),
      })
      .describe(
        "Voteview's newest Senate roll call for this congress. Voteview adds votes after the Senate takes them, so a later vote is not found until it does.",
      ),
    citation: z.string().describe('The citation Voteview asks its users to give.'),
  })
  .optional()
  .describe(
    "Present only on Senate calls the Senate's LIS feed could not answer (senate.gov refusing automated requests, or the feed unavailable), which Voteview's published vote files answered instead. Absent when the LIS feed answered.",
  );

/** Only a congress still sitting can gain votes, so only its line says later ones are missing. */
function renderSenateSource(source: SenateVoteSource | undefined): string {
  if (!source) return '';
  const { latestVote } = source;
  const later = source.congress >= currentCongressNumber() ? '; later votes are not in it yet' : '';
  return `**Source:** Voteview (${source.url}) answered for the Senate's LIS feed, which could not be read. Its latest Senate vote for the ${ordinal(source.congress)} Congress is session ${latestVote.session} vote ${latestVote.voteNumber} (${latestVote.date})${later}. Cite as: ${source.citation}`;
}

const senateScoreSourceSchema = z
  .object({
    name: z.literal('Voteview').describe('The source of the DW-NOMINATE scores: Voteview (UCLA).'),
    url: z.string().describe("Voteview's home page."),
    citation: z.string().describe('The citation Voteview asks its users to give.'),
  })
  .optional()
  .describe(
    'Present on Senate `members` calls whenever at least one returned row carries `nominateDim1` or `nominateDim2`, whether the LIS feed or Voteview answered the vote. Absent on House calls, `list`/`get`, empty or past-end pages, unscored-only rows, and when Voteview could not be read. `nominateDim1` runs liberal (negative) to conservative (positive); both dimensions are career-wide estimates per party tenure (not single-Congress scores) and shift as votes are added.',
  );

function renderSenateScoreSource(scoreSource: SenateScoreSource | undefined): string {
  if (!scoreSource) return '';
  return `**Score source:** DW-NOMINATE scores from Voteview (${scoreSource.url}). Cite as: ${scoreSource.citation}`;
}

const voteviewEnrichmentSourceSchema = z
  .object({
    name: z.literal('Voteview').describe('The enrichment source: Voteview (UCLA).'),
    url: z.string().describe("Voteview's home page."),
    congress: z.number().int().positive().describe('Congress the latest vote belongs to.'),
    latestVote: z
      .object({
        session: z.number().int().describe('Session of the latest vote.'),
        voteNumber: z.number().int().describe('Roll call number of the latest vote.'),
        date: z.string().describe('Date of the latest vote, YYYY-MM-DD.'),
      })
      .describe(
        "Voteview's newest roll call for this chamber and congress. Votes taken after it are not in Voteview yet.",
      ),
    citation: z.string().describe('The citation Voteview asks its users to give.'),
  })
  .optional()
  .describe(
    "Present on 'list' whenever at least one returned row carries Voteview-enriched fields (House question/title or either chamber's voteCast/partyYeas/partyNays) and 'source' is absent. Absent on Senate Voteview-fallback calls (where 'source' already attributes Voteview), empty or un-enriched pages, and when Voteview could not be read.",
  );

function renderEnrichmentSource(source: VoteviewEnrichmentSource | undefined): string {
  if (!source) return '';
  const { latestVote } = source;
  const later = source.congress >= currentCongressNumber() ? '; later votes are not in it yet' : '';
  return `**Enrichment source:** Voteview (${source.url}) provided vote questions, titles, or member positions. Its latest vote for the ${ordinal(source.congress)} Congress is session ${latestVote.session} vote ${latestVote.voteNumber} (${latestVote.date})${later}. Cite as: ${source.citation}`;
}

const VOTE_RECORD_DESCRIPTION =
  'Vote record for `get` and `members` (question, result, party totals, member positions); absent for `list`.';

const rollVotesOutput = listOrDetail({ vote: 'record' }, VOTE_RECORD_DESCRIPTION, {
  memberFilter: z
    .object({
      bioguideId: z.string().optional().describe('The bioguideId filter, uppercased.'),
      stateCode: z.string().optional().describe('The stateCode filter, uppercased.'),
      party: z.string().optional().describe('The party filter, uppercased.'),
      rosterCount: z
        .number()
        .int()
        .nonnegative()
        .describe(
          'Member positions the vote records before filtering. pagination.count counts the ones the filters match.',
        ),
    })
    .optional()
    .describe(
      "The filters a 'members' call applied to the vote's roster — a position is returned only when it matches every one. Absent when the call supplied none.",
    ),
});

export const rollVotesTool = tool('congressgov_roll_votes', {
  title: 'Congress.gov Roll Votes',
  description: `Retrieve U.S. congressional roll call votes and individual member voting positions for either chamber. Set 'chamber' to 'house' (default, from the Congress.gov API — ${HOUSE_VOTE_COVERAGE}) or 'senate' (from the Senate's official LIS feed — ${SENATE_VOTE_COVERAGE}). When the LIS feed can't be read (senate.gov refuses automated requests), Senate calls are answered from Voteview's published vote files instead, and 'source' names Voteview and its latest vote; a later vote is not found until Voteview adds it. Use 'list' to find votes by congress and session (newest first by default), 'get' for vote details (question, result, tallies, party breakdown, associated bill/nomination/amendment), or 'members' for how each member voted. House 'list' rows also carry optional 'question' and 'title' from Voteview's per-congress roll calls file (omitting blank strings and quorum calls; degrading with a notice if Voteview is unavailable). In both chambers, 'list' accepts optional 'bioguideId' to attach each roll's 'voteCast', 'partyYeas', and 'partyNays' from Voteview (party tallies count chamber members sharing the member's active Voteview party_code on each roll — formal party such as Independent rather than caucus; Election of the Speaker ballots and votes newer than Voteview's latest omit position fields) and optional 'againstParty: true' (requiring bioguideId) to return only votes where the member voted Yea against a Nay party majority or Nay against a Yea party majority (excluding Present, Not Voting, exact ties, quorum calls, Election of the Speaker ballots, and lag rows). 'enrichmentSource' attributes Voteview on 'list' whenever at least one returned row carries Voteview-enriched fields and 'source' is absent. 'members' narrows the roster by bioguideId, stateCode, and party in either chamber before paging, so one member's or one delegation's position takes one call. A bill action that records a roll call carries rollVote in congressgov_bill_lookup 'actions' — pass its chamber, congress, session, and voteNumber here. A House vote on an amendment carries amendmentType and amendmentNumber; pass them, with congress, to congressgov_amendment_lookup for the amendment's sponsor, actions, cosponsors, and text. Senate votes also carry parsed lowercase billType and positive integer billNumber on bill, resolution, and amendment votes (ready for congressgov_bill_lookup), plus amendmentType and amendmentNumber (for congressgov_amendment_lookup) or nominationNumber (e.g. 'PN12-24', for congressgov_senate_nominations) when served by the Senate LIS feed; Voteview fallback emits only billType and billNumber, and treaties and votes that name no measure (such as a motion to adjourn) omit all five. Served by the LIS feed, a Senate vote on several matters at once (an en bloc vote, or a motion on several amendments) names none of them at the top level and lists each in 'matters' with that matter's own identifiers (on 'list', an en bloc row with no question or result of its own takes the one all its matters share). Voteview publishes one measure per roll call and marks no en bloc vote, so a Voteview-served vote never carries 'matters' (its absence there does not mean the vote decided one matter), and on a vote that decided several, its issue, billType, and billNumber name only one. Senate 'members' rows also carry bioguideId and optional DW-NOMINATE scores (nominateDim1 and nominateDim2) from Voteview's members file (with 'scoreSource' attributed whenever at least one returned row carries a score); nominateDim1 runs liberal (negative) to conservative (positive), and both dimensions are career-wide estimates per party tenure (not single-Congress scores) that shift as votes are added.`,
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
  errors: [
    ...congressErrorContracts,
    ...identityErrorContracts,
    missingIdentityErrorContract,
    missingScopeErrorContract,
  ],
  inputAliases: {
    rollCallNumber: 'voteNumber',
    rollNumber: 'voteNumber',
  },
  input: z.object({
    operation: z.enum(['list', 'get', 'members']).describe('Which data to retrieve.'),
    /** `prefault`, not `default`: the advertised input schema drops a `default` over a preprocess. */
    chamber: ChamberEnum.prefault('house').describe(
      "Chamber whose votes to query, in any letter case. 'house' (default) draws from the Congress.gov API; 'senate' draws from the Senate's official LIS roll-call feed, or from Voteview's published vote files when that feed can't be read. Roll call numbers reset each session and are specific to one chamber.",
    ),
    congress: z.number().int().positive().describe('Congress number.'),
    session: z
      .number()
      .int()
      .min(1)
      .max(2)
      .describe(
        "Session number (1 or 2). A congress's first year is session 1 and its second year session 2; a second session can run into January 1–3 of the following year (the 116th Congress's second session voted on 2021-01-01).",
      ),
    voteNumber: z
      .number()
      .int()
      .positive()
      .optional()
      .describe("Roll call vote number. Required for 'get' and 'members'."),
    bioguideId: z
      .string()
      .regex(/^[A-Za-z]\d{6}$/)
      .optional()
      .describe(
        "Member bioguide ID (e.g. 'J000298' or 'T000476', as congressgov_member_lookup returns it), in any letter case. On 'list' (both chambers), attaches each roll's voteCast, partyYeas, and partyNays from Voteview (party tallies count chamber members sharing the member's active Voteview party_code on each roll — formal party such as Independent rather than caucus; omitted on Election of the Speaker ballots and votes newer than Voteview's latest) and enables againstParty. On 'members' (both chambers), returns only this member's position (Senate positions match against Voteview's members file; if Voteview is unavailable, filter by stateCode instead). Ignored by 'get'.",
      ),
    againstParty: z
      .boolean()
      .optional()
      .describe(
        "For 'list' with bioguideId: when true, return only roll calls where the member voted Yea against a Nay formal-party majority or Nay against a Yea formal-party majority (excludes Present, Not Voting, exact party ties, quorum calls, Election of the Speaker ballots, and votes newer than Voteview's latest). Requires bioguideId; ignored by 'get' and 'members'.",
      ),
    stateCode: z
      .string()
      .regex(/^[A-Za-z]{2}$/)
      .optional()
      .describe(
        "For 'members': return only the positions of one state's or territory's members, by two-letter code (e.g. 'WA'), in any letter case. Ignored by 'list' and 'get'.",
      ),
    party: z
      .string()
      .regex(/^[A-Za-z]{1,2}$/)
      .optional()
      .describe(
        "For 'members': return only the positions of one party, by the code the roster carries (e.g. 'D', 'R', 'I'), in any letter case. Combined filters must all match; they apply before limit and offset, and pagination.count counts the matching positions. Ignored by 'list' and 'get'.",
      ),
    order: z
      .enum(['recent', 'oldest'])
      .default('recent')
      .describe(
        "Sort order for 'list', by roll call number in both chambers — the order votes were taken within a session. 'recent' (default) returns the session's latest vote first; 'oldest' starts at roll call 1. Ignored by 'get' and 'members'.",
      ),
    limit: pageLimitInput(),
    offset: z.number().int().min(0).default(0).describe('Pagination offset.'),
  }),
  output: rollVotesOutput,
  enrichment: {
    ...listEnrichment,
    source: senateSourceSchema,
    scoreSource: senateScoreSourceSchema,
    enrichmentSource: voteviewEnrichmentSourceSchema,
  },
  enrichmentTrailer: {
    source: { render: renderSenateSource },
    scoreSource: { render: renderSenateScoreSource },
    enrichmentSource: { render: renderEnrichmentSource },
  },
  format: formatVotes,

  async handler(input, ctx) {
    const bioguideId = normalizeOptionalString(input.bioguideId)?.toUpperCase();
    const againstParty = input.againstParty === true;

    if (input.operation === 'list') {
      if (input.voteNumber !== undefined) {
        throw ctx.fail(
          'incompatible_identity',
          "'list' does not use voteNumber. Remove voteNumber to browse, or use 'get' or 'members' with congress, session, and voteNumber.",
          { field: 'voteNumber', operation: input.operation },
        );
      }
      if (againstParty && !bioguideId) {
        throw ctx.fail(
          'missing_scope',
          "'againstParty: true' requires bioguideId so the server knows which member's party breaks to find. Pass a bioguideId (from congressgov_member_lookup), or omit againstParty.",
          { field: 'againstParty', requiredField: 'bioguideId', operation: input.operation },
        );
      }
      noticeIgnoredInputs(ctx, input.operation, {
        stateCode: input.stateCode,
        party: input.party,
      });
    } else if (input.operation === 'get') {
      noticeIgnoredInputs(ctx, input.operation, {
        bioguideId: input.bioguideId,
        stateCode: input.stateCode,
        party: input.party,
        againstParty: input.againstParty,
      });
    } else {
      noticeIgnoredInputs(ctx, input.operation, {
        againstParty: input.againstParty,
      });
    }

    const memberFilter = memberFilterOf(input);
    if (input.chamber === 'senate') {
      return handleSenateVotes({ ...input, bioguideId, againstParty }, memberFilter, ctx);
    }

    if (input.operation === 'list') {
      const limit = clampPageLimit(ctx, input.limit);
      const {
        enrichmentSource,
        degradedNotice,
        lagCount,
        latestVote,
        memberListSummary,
        unfilteredCount,
        ...result
      } = await listHouseVotesInRollOrder(
        {
          congress: input.congress,
          session: input.session,
          order: input.order,
          limit,
          offset: input.offset,
          bioguideId,
          againstParty,
        },
        ctx,
      );
      if (enrichmentSource) ctx.enrich({ enrichmentSource });
      ctx.enrich.echo(
        buildEffectiveQuery('roll call votes', {
          congress: input.congress,
          session: input.session,
          ...(bioguideId ? { bioguideId } : {}),
          ...(againstParty ? { againstParty: true } : {}),
        }),
      );
      ctx.enrich.total(result.pagination.count);
      if (degradedNotice) addNotice(ctx, degradedNotice);
      if (memberListSummary && bioguideId) {
        notifyMemberListNotices(ctx, {
          chamber: 'house',
          congress: input.congress,
          session: input.session,
          bioguideId,
          againstParty,
          matchedCount: result.pagination.count,
          ...memberListSummary,
        });
      } else if (lagCount > 0) {
        addNotice(
          ctx,
          formatLagNotice({
            chamber: 'house',
            congress: input.congress,
            lagCount,
            latestVote,
            againstParty: false,
            withPositions: false,
          }),
        );
      }
      if (unfilteredCount === 0) notifyIfNoMatches(ctx, result, HOUSE_NO_VOTES_NOTICE);
      return result;
    }

    const api = getCongressApi();

    if (!input.voteNumber) {
      throw ctx.fail(
        'missing_identity',
        `The '${input.operation}' operation requires voteNumber. Use 'list' to browse available votes.`,
        { field: 'voteNumber', operation: input.operation },
      );
    }

    const voteParams = {
      congress: input.congress,
      session: input.session,
      voteNumber: input.voteNumber,
    };

    const failBeforeCoverage = (cause: McpError): never => {
      throw ctx.fail(
        'not_found',
        `House roll call vote ${input.voteNumber} of the ${ordinal(input.congress)} Congress, session ${input.session} is not on Congress.gov: ${HOUSE_VOTE_COVERAGE}. A bill action that records the vote carries the House Clerk's vote XML in its recordedVotes entry.`,
        { ...voteParams, recovery: { hint: HOUSE_CLERK_VOTE_HINT } },
        { cause },
      );
    };

    if (input.operation === 'members') {
      const limit = clampPageLimit(ctx, input.limit);
      const rawMembers = await withHouseCoverageNotFound(
        input.congress,
        ctx.signal,
        () =>
          api.getVoteMembers(
            memberFilter
              ? { ...voteParams, ...WHOLE_ROSTER }
              : { ...voteParams, limit, offset: input.offset },
            ctx,
          ),
        failBeforeCoverage,
      );
      const membersResult = memberFilter
        ? applyMemberFilter(rawMembers, memberFilter, ROSTER_FIELDS.house, {
            limit,
            offset: input.offset,
          })
        : rawMembers;
      ctx.log.info('Vote retrieved', { ...voteParams, operation: input.operation });
      ctx.enrich.echo(
        buildEffectiveQuery(
          `member votes for roll ${input.voteNumber} in the ${ordinal(input.congress)} Congress, session ${input.session}`,
          memberFilter,
        ),
      );
      ctx.enrich.total(membersResult.pagination.count);
      notifyNoPositions(ctx, membersResult, `roll ${input.voteNumber}`);
      return membersResult;
    }

    const result = await withHouseCoverageNotFound(
      input.congress,
      ctx.signal,
      () => api.getVote(voteParams, ctx),
      failBeforeCoverage,
    );
    ctx.log.info('Vote retrieved', { ...voteParams, operation: input.operation });
    ctx.enrich.echo(
      `roll call ${input.voteNumber} in the ${ordinal(input.congress)} Congress, session ${input.session}`,
    );
    ctx.enrich.total(1);
    return result;
  },
});

/**
 * Ask Congress.gov for a House vote regardless of congress so future backfills work
 * without a release; only rewrite a `NotFound` below `HOUSE_VOTE_FIRST_CONGRESS` into
 * the coverage message and Clerk XML hint, leaving 200s, non-404 errors, caller aborts,
 * and misses at or above the floor untouched.
 */
async function withHouseCoverageNotFound<T>(
  congress: number,
  signal: AbortSignal | undefined,
  load: () => Promise<T>,
  onNotFound: (cause: McpError) => never,
): Promise<T> {
  try {
    return await load();
  } catch (error) {
    if (
      congress < HOUSE_VOTE_FIRST_CONGRESS &&
      !signal?.aborted &&
      error instanceof McpError &&
      error.code === JsonRpcErrorCode.NotFound
    ) {
      onNotFound(error);
    }
    throw error;
  }
}

type SenateVoteInput = {
  operation: 'list' | 'get' | 'members';
  congress: number;
  session: number;
  voteNumber?: number | undefined;
  bioguideId?: string | undefined;
  againstParty: boolean;
  order: 'recent' | 'oldest';
  limit: number;
  offset: number;
};

/**
 * Move the `source` a Senate result carries when Voteview answered into the
 * call's enrichment, which renders it on both surfaces. An LIS result has none
 * and passes through unchanged.
 */
function discloseSource<R extends { source?: SenateVoteSource }>(
  ctx: Context,
  { source, ...result }: R,
): Omit<R, 'source'> {
  if (source) ctx.enrich({ source });
  return result;
}

/**
 * Senate branch of `congressgov_roll_votes`. Mirrors the House operation surface
 * (`list` / `get` / `members`) but sources data from the Senate LIS XML feed via
 * `SenateVoteService` — or from Voteview, when the feed can't be read. The feed
 * serves a whole session's menu in one file and each vote's roster inline, so
 * pagination is client-side (handled in the service).
 */
async function handleSenateVotes(
  input: SenateVoteInput,
  memberFilter: MemberFilter | undefined,
  ctx: Context,
) {
  const senate = getSenateVoteService();

  if (input.operation === 'list') {
    const { enrichmentSource, memberListSummary, ...withSource } = await senate.listVotes(
      {
        congress: input.congress,
        session: input.session,
        order: input.order,
        limit: clampPageLimit(ctx, input.limit),
        offset: input.offset,
        ...(input.bioguideId ? { bioguideId: input.bioguideId } : {}),
        ...(input.againstParty ? { againstParty: true } : {}),
      },
      ctx,
    );
    const result = discloseSource(ctx, withSource);
    if (enrichmentSource) ctx.enrich({ enrichmentSource });
    ctx.log.info('Senate votes listed', { congress: input.congress, session: input.session });
    ctx.enrich.echo(
      buildEffectiveQuery('Senate roll call votes', {
        congress: input.congress,
        session: input.session,
        ...(input.bioguideId ? { bioguideId: input.bioguideId } : {}),
        ...(input.againstParty ? { againstParty: true } : {}),
      }),
    );
    ctx.enrich.total(result.pagination.count);
    if (memberListSummary && input.bioguideId) {
      notifyMemberListNotices(ctx, {
        chamber: 'senate',
        congress: input.congress,
        session: input.session,
        bioguideId: input.bioguideId,
        againstParty: input.againstParty,
        matchedCount: result.pagination.count,
        ...memberListSummary,
      });
    }
    if (!memberListSummary || memberListSummary.unfilteredCount === 0) {
      notifyIfNoMatches(
        ctx,
        result,
        `No Senate votes found. Verify the congress and session — ${SENATE_VOTE_COVERAGE}.`,
      );
    }
    return result;
  }

  if (!input.voteNumber) {
    throw validationError(
      `The '${input.operation}' operation requires voteNumber. Use 'list' to browse available votes.`,
      {
        reason: 'missing_identity',
        retryable: false,
        field: 'voteNumber',
        operation: input.operation,
      },
    );
  }

  const voteParams = {
    congress: input.congress,
    session: input.session,
    voteNumber: input.voteNumber,
  };

  if (input.operation === 'members') {
    const limit = clampPageLimit(ctx, input.limit);
    const { memberEnrichmentUnavailable, ...withSource } = await senate.getVoteMembers(
      memberFilter
        ? {
            ...voteParams,
            ...WHOLE_ROSTER,
            ...(memberFilter.bioguideId ? { requireBioguideId: true } : {}),
          }
        : { ...voteParams, limit, offset: input.offset },
      ctx,
    );
    const roster = discloseSource(ctx, withSource);
    const unmatchedBioguideCount = memberFilter?.bioguideId
      ? roster.data.filter((row) => !row.bioguideId).length
      : 0;
    const result = memberFilter
      ? applyMemberFilter(roster, memberFilter, ROSTER_FIELDS.senate, {
          limit,
          offset: input.offset,
        })
      : roster;
    if (hasNominateScore(result.data)) ctx.enrich({ scoreSource: SENATE_SCORE_SOURCE });
    ctx.log.info('Senate vote retrieved', { ...voteParams, operation: input.operation });
    ctx.enrich.echo(
      buildEffectiveQuery(
        `member votes for Senate roll ${input.voteNumber} in the ${ordinal(input.congress)} Congress, session ${input.session}`,
        memberFilter,
      ),
    );
    ctx.enrich.total(result.pagination.count);
    if (memberEnrichmentUnavailable) addNotice(ctx, SENATE_ENRICHMENT_UNAVAILABLE_NOTICE);
    notifyNoPositions(ctx, result, `Senate roll ${input.voteNumber}`, unmatchedBioguideCount);
    return result;
  }

  const result = discloseSource(ctx, await senate.getVote(voteParams, ctx));
  ctx.log.info('Senate vote retrieved', { ...voteParams, operation: input.operation });
  ctx.enrich.echo(
    `Senate roll call ${input.voteNumber} in the ${ordinal(input.congress)} Congress, session ${input.session}`,
  );
  ctx.enrich.total(1);
  return result;
}

/** The `members` filters a call supplied, uppercased, or undefined when it supplied none. */
function memberFilterOf(
  input: Partial<Record<MemberFilterField, string | undefined>>,
): MemberFilter | undefined {
  const supplied = MEMBER_FILTER_FIELDS.flatMap((field) => {
    const value = normalizeOptionalString(input[field]);
    return value ? [[field, value.toUpperCase()] as const] : [];
  });
  return supplied.length > 0 ? Object.fromEntries(supplied) : undefined;
}

/**
 * Narrow a whole roster to the positions matching every filter, then page the
 * matches: `pagination.count` counts them, and `memberFilter` carries the filters
 * with the whole roster's size beside them.
 */
function applyMemberFilter<R extends { data: Array<Record<string, unknown>> }>(
  roster: R,
  filter: MemberFilter,
  fields: MemberFilter,
  page: { limit: number; offset: number },
) {
  const terms = Object.entries(filter) as Array<[MemberFilterField, string]>;
  const matched = roster.data.filter((row) =>
    terms.every(([name, value]) => {
      const field = fields[name];
      const cell = field === undefined ? undefined : row[field];
      return typeof cell === 'string' && cell.toUpperCase() === value;
    }),
  );
  const data = matched.slice(page.offset, page.offset + page.limit);
  const end = page.offset + data.length;
  return {
    ...roster,
    data,
    pagination: { count: matched.length, nextOffset: end < matched.length ? end : null },
    memberFilter: { ...filter, rosterCount: roster.data.length },
  };
}

function hasNominateScore(
  rows: readonly { nominateDim1?: unknown; nominateDim2?: unknown }[],
): boolean {
  return rows.some(
    (row) => typeof row.nominateDim1 === 'number' || typeof row.nominateDim2 === 'number',
  );
}

/**
 * The notice for a `members` call with no position to show. A filter matching none
 * of a vote's recorded positions is not a vote with none recorded, so it says which;
 * a page past the end of the positions draws none (`notifyIfNoMatches`).
 */
function notifyNoPositions(
  ctx: Context,
  result: {
    data: readonly unknown[];
    pagination: { count: number };
    memberFilter?: MemberFilter & { rosterCount: number };
  },
  rollLabel: string,
  unmatchedBioguideCount = 0,
): void {
  const { memberFilter } = result;
  if (!memberFilter || memberFilter.rosterCount === 0) {
    notifyIfNoMatches(ctx, result, `No member vote records found for ${rollLabel}.`);
    return;
  }
  if (result.pagination.count > 0) return;
  const terms = MEMBER_FILTER_FIELDS.flatMap((field) =>
    memberFilter[field] ? [`${field}=${memberFilter[field]}`] : [],
  );
  const unmatchedHint =
    memberFilter.bioguideId && unmatchedBioguideCount > 0
      ? ` ${unmatchedBioguideCount} ${unmatchedBioguideCount === 1 ? 'position' : 'positions'} on this roll call could not be matched to a bioguideId; try filtering by stateCode instead.`
      : '';
  addNotice(
    ctx,
    `No member position among the ${memberFilter.rosterCount} recorded for ${rollLabel} matches ${terms.join(', ')}. Check the filter values, or drop a filter to widen the match.${unmatchedHint}`,
  );
}

/** The most rows /house-vote/{congress}/{session} returns per request. */
const HOUSE_VOTE_PAGE_SIZE = 250;

function isQuorumRow(row: Record<string, unknown>): boolean {
  return typeof row.voteType === 'string' && row.voteType.trim().toLowerCase() === 'quorum';
}

function degradedHouseRollcallsNotice(error: McpError): string {
  switch (error.data?.reason) {
    case 'rate_limited':
      return 'House vote questions and titles from Voteview were unavailable because Voteview rate-limited the request; returning Congress.gov rows without question or title.';
    case 'upstream_timeout':
      return 'House vote questions and titles from Voteview did not arrive in time; returning Congress.gov rows without question or title.';
    default:
      return 'House vote questions and titles from Voteview were unavailable; returning Congress.gov rows without question or title.';
  }
}

function formatLagNotice(opts: {
  chamber: 'house' | 'senate';
  congress: number;
  lagCount: number;
  latestVote?: { session: number; voteNumber: number; date: string } | undefined;
  againstParty: boolean;
  withPositions: boolean;
}): string {
  const chamberName = opts.chamber === 'house' ? 'House' : 'Senate';
  const scope = opts.againstParty ? 'session' : 'returned';
  const noun = opts.lagCount === 1 ? 'roll' : 'rolls';
  const verb = opts.lagCount === 1 ? 'is' : 'are';
  const detail = opts.againstParty
    ? 'could not be checked against party majority'
    : opts.withPositions
      ? opts.chamber === 'house'
        ? `${verb} returned without question, title, or member position`
        : `${verb} returned without member position`
      : `${verb} returned without question or title`;
  if (!opts.latestVote) {
    return `Voteview has no ${chamberName} votes for the ${ordinal(opts.congress)} Congress yet, so ${opts.lagCount} ${scope} ${noun} ${detail}.`;
  }
  const { session, voteNumber, date } = opts.latestVote;
  const postdate = opts.lagCount === 1 ? 'postdates' : 'postdate';
  return `${opts.lagCount} ${scope} ${noun} ${postdate} Voteview's latest ${chamberName} vote for the ${ordinal(opts.congress)} Congress (session ${session} vote ${voteNumber}, ${date}) and ${detail}.`;
}

function notifyMemberListNotices(
  ctx: Context,
  opts: {
    chamber: 'house' | 'senate';
    congress: number;
    session: number;
    bioguideId: string;
    againstParty: boolean;
    matchedCount: number;
    memberFound: boolean;
    sessionPositionCount: number;
    lagCount: number;
    latestVote?: { session: number; voteNumber: number; date: string } | undefined;
  },
): void {
  const chamberName = opts.chamber === 'house' ? 'House' : 'Senate';
  if (!opts.memberFound) {
    addNotice(
      ctx,
      `Member ${opts.bioguideId} does not appear in Voteview's ${chamberName} roster for the ${ordinal(opts.congress)} Congress (check the chamber, congress, and bioguideId), so no member positions could be attached.`,
    );
    if (!opts.againstParty && opts.lagCount > 0) {
      addNotice(
        ctx,
        formatLagNotice({
          chamber: opts.chamber,
          congress: opts.congress,
          lagCount: opts.lagCount,
          latestVote: opts.latestVote,
          againstParty: false,
          withPositions: true,
        }),
      );
    }
    return;
  }
  if (opts.sessionPositionCount === 0) {
    addNotice(
      ctx,
      `Member ${opts.bioguideId} has no recorded ${chamberName} positions in Voteview for the ${ordinal(opts.congress)} Congress, session ${opts.session}.`,
    );
  } else if (opts.againstParty && opts.matchedCount === 0) {
    addNotice(
      ctx,
      `Member ${opts.bioguideId} had 0 ${chamberName} votes against their party majority across ${opts.sessionPositionCount} recorded ${opts.sessionPositionCount === 1 ? 'position' : 'positions'} in the ${ordinal(opts.congress)} Congress, session ${opts.session}.`,
    );
  }
  if (opts.lagCount > 0) {
    addNotice(
      ctx,
      formatLagNotice({
        chamber: opts.chamber,
        congress: opts.congress,
        lagCount: opts.lagCount,
        latestVote: opts.latestVote,
        againstParty: opts.againstParty,
        withPositions: true,
      }),
    );
  }
}

function rollKeyOf(row: Record<string, unknown>, fallbackSession: number) {
  const rollNum = Number(row.rollCallNumber);
  const rowSession = row.sessionNumber !== undefined ? Number(row.sessionNumber) : fallbackSession;
  if (!Number.isSafeInteger(rollNum) || rollNum <= 0 || !Number.isSafeInteger(rowSession)) {
    return;
  }
  return { session: rowSession, voteNumber: rollNum };
}

/**
 * One page of a House session's votes in roll call order — `recent` descending,
 * `oldest` ascending. Roll numbers follow vote time within a session, the order the
 * Senate branch pages too. /house-vote/{congress}/{session} ignores `sort` and
 * serves rows in neither roll, date, nor update order (Congress.gov re-touches old
 * votes in batches), so the whole session is read — the first page, then the rest
 * in parallel, one request per 250 votes — sorted, enriched from Voteview
 * concurrently with the remaining pages, optionally filtered by `againstParty`
 * before slicing, and sliced at the caller's offset.
 */
async function listHouseVotesInRollOrder(
  params: {
    congress: number;
    session: number;
    order: 'recent' | 'oldest';
    limit: number;
    offset: number;
    bioguideId?: string | undefined;
    againstParty: boolean;
  },
  ctx: Context,
): Promise<{
  data: Array<Record<string, unknown>>;
  pagination: { count: number; nextOffset: number | null };
  enrichmentSource?: VoteviewEnrichmentSource;
  degradedNotice?: string;
  lagCount: number;
  latestVote?: { session: number; voteNumber: number; date: string };
  memberListSummary?: SenateMemberListSummary;
  unfilteredCount: number;
  [key: string]: unknown;
}> {
  const api = getCongressApi();
  const session = { congress: params.congress, session: params.session };
  const first = await api.listVotes({ ...session, limit: HOUSE_VOTE_PAGE_SIZE, offset: 0 }, ctx);
  const total = first.pagination.count;
  if (total === 0) {
    return {
      data: [],
      pagination: { count: 0, nextOffset: null },
      lagCount: 0,
      unfilteredCount: 0,
    };
  }
  if (!params.againstParty && params.offset >= total) {
    return {
      data: [],
      pagination: { count: total, nextOffset: null },
      lagCount: 0,
      unfilteredCount: total,
    };
  }

  const voteview = getVoteviewSource();
  const remainingPages = Math.ceil(total / HOUSE_VOTE_PAGE_SIZE) - 1;
  const voteviewCancel = new AbortController();
  const voteviewSignal = ctx.signal
    ? AbortSignal.any([ctx.signal, voteviewCancel.signal])
    : voteviewCancel.signal;

  const fetchRemainingPages = () =>
    Promise.all(
      Array.from({ length: remainingPages }, (_, i) =>
        api.listVotes(
          { ...session, limit: HOUSE_VOTE_PAGE_SIZE, offset: (i + 1) * HOUSE_VOTE_PAGE_SIZE },
          ctx,
        ),
      ),
    );

  const direction = params.order === 'recent' ? -1 : 1;

  if (params.bioguideId) {
    const pagesPromise = fetchRemainingPages();
    const congressPromise = voteview.fetchCongressData(
      'house',
      params.congress,
      ctx,
      voteviewSignal,
    );
    /** Keep either side from surfacing an unhandled rejection if its sibling fails first. */
    pagesPromise.catch(() => undefined);
    congressPromise.catch(() => undefined);
    let pages: Awaited<typeof pagesPromise>;
    let congressData: Awaited<typeof congressPromise>;
    try {
      [pages, congressData] = await Promise.all([pagesPromise, congressPromise]);
    } catch (error) {
      voteviewCancel.abort();
      throw error;
    }

    const all = [...first.data, ...pages.flatMap((p) => p.data)].sort(
      (a, b) => direction * (Number(a.rollCallNumber) - Number(b.rollCallNumber)),
    );
    const lookup = voteviewMemberSessionLookup(congressData, params.bioguideId);
    const latest = latestVoteviewRollCall(congressData);

    let sessionPositionCount = 0;
    let sessionLagCount = 0;
    const annotated = all.map((row) => {
      const key = rollKeyOf(row, params.session);
      const rc = key ? lookup.rollCallFor(key.session, key.voteNumber) : undefined;
      const pos = key ? lookup.positionFor(key.session, key.voteNumber) : undefined;
      const isLag =
        key !== undefined &&
        !rc &&
        !isQuorumRow(row) &&
        isAfterLatestVote(key.session, key.voteNumber, latest);
      if (isLag) sessionLagCount++;
      if (pos) sessionPositionCount++;

      const enriched = Boolean(rc?.question || rc?.description || pos);
      const enrichedRow: Record<string, unknown> = enriched
        ? {
            ...row,
            ...(rc?.question ? { question: rc.question } : {}),
            ...(rc?.description ? { title: rc.description } : {}),
            ...(pos ? { voteCast: pos.voteCast } : {}),
            ...(pos?.partyYeas !== undefined ? { partyYeas: pos.partyYeas } : {}),
            ...(pos?.partyNays !== undefined ? { partyNays: pos.partyNays } : {}),
          }
        : row;
      return {
        row: enrichedRow,
        enriched,
        against: isAgainstParty(pos),
        isLag,
      };
    });

    const pool = params.againstParty ? annotated.filter((entry) => entry.against) : annotated;
    const pageEntries = pool.slice(params.offset, params.offset + params.limit);
    const slice = pageEntries.map((entry) => entry.row);
    const nextOffset =
      params.offset + slice.length < pool.length ? params.offset + slice.length : null;
    const lagCount = params.againstParty
      ? sessionLagCount
      : pageEntries.filter((entry) => entry.isLag).length;
    const enrichmentSource =
      latest && pageEntries.some((entry) => entry.enriched)
        ? voteviewAttribution(params.congress, latest)
        : undefined;

    ctx.log.info('Votes listed', {
      ...session,
      order: params.order,
      total: pool.length,
      returned: slice.length,
      offset: params.offset,
      upstreamRequests: 1 + remainingPages,
    });
    return {
      ...first,
      data: slice,
      pagination: { count: pool.length, nextOffset },
      ...(enrichmentSource ? { enrichmentSource } : {}),
      lagCount,
      memberListSummary: {
        memberFound: lookup.memberFound,
        sessionPositionCount,
        lagCount,
        ...(latest
          ? {
              latestVote: {
                session: latest.session,
                voteNumber: latest.voteNumber,
                date: latest.date,
              },
            }
          : {}),
        unfilteredCount: all.length,
      },
      unfilteredCount: all.length,
    };
  }

  /** Optional `#166` rollcalls enrichment runs concurrently with remaining Congress.gov pages. */
  const rollcallsPromise = voteview.fetchRollcalls('house', params.congress, ctx, voteviewSignal, {
    maxWaitMs: ENRICHMENT_TIMEOUT_MS,
  });
  rollcallsPromise.catch(() => undefined);

  let pages: Awaited<ReturnType<typeof fetchRemainingPages>>;
  try {
    pages = await fetchRemainingPages();
  } catch (error) {
    voteviewCancel.abort();
    throw error;
  }

  let rollcalls: VoteviewRollcalls | undefined;
  let degradedNotice: string | undefined;
  try {
    rollcalls = await rollcallsPromise;
  } catch (error) {
    if (
      ctx.signal?.aborted ||
      (error instanceof McpError && error.code === JsonRpcErrorCode.RequestCancelled)
    ) {
      throw error;
    }
    if (!(error instanceof McpError)) throw error;
    ctx.log.warning('Voteview House roll call enrichment degraded', {
      congress: params.congress,
      reason: error.data?.reason,
    });
    degradedNotice = degradedHouseRollcallsNotice(error);
  }

  const all = [...first.data, ...pages.flatMap((p) => p.data)].sort(
    (a, b) => direction * (Number(a.rollCallNumber) - Number(b.rollCallNumber)),
  );
  const rawSlice = all.slice(params.offset, params.offset + params.limit);
  const nextOffset =
    params.offset + rawSlice.length < all.length ? params.offset + rawSlice.length : null;

  let slice = rawSlice;
  let lagCount = 0;
  let latestVote: { session: number; voteNumber: number; date: string } | undefined;
  let enrichmentSource: VoteviewEnrichmentSource | undefined;

  if (rollcalls) {
    const latest = latestVoteviewRollCall(rollcalls);
    if (latest) {
      latestVote = { session: latest.session, voteNumber: latest.voteNumber, date: latest.date };
    }
    let enrichedCount = 0;
    slice = rawSlice.map((row) => {
      const key = rollKeyOf(row, params.session);
      const rc = key ? voteviewRollCallLookup(rollcalls, key.session, key.voteNumber) : undefined;
      if (rc) {
        if (rc.question || rc.description) {
          enrichedCount++;
          return {
            ...row,
            ...(rc.question ? { question: rc.question } : {}),
            ...(rc.description ? { title: rc.description } : {}),
          };
        }
        return row;
      }
      if (
        key !== undefined &&
        !isQuorumRow(row) &&
        isAfterLatestVote(key.session, key.voteNumber, latest)
      ) {
        lagCount++;
      }
      return row;
    });
    if (enrichedCount > 0 && latest) {
      enrichmentSource = voteviewAttribution(params.congress, latest);
    }
  }

  ctx.log.info('Votes listed', {
    ...session,
    order: params.order,
    total: all.length,
    returned: slice.length,
    offset: params.offset,
    upstreamRequests: 1 + remainingPages,
  });
  return {
    ...first,
    data: slice,
    pagination: { count: all.length, nextOffset },
    ...(enrichmentSource ? { enrichmentSource } : {}),
    ...(degradedNotice ? { degradedNotice } : {}),
    lagCount,
    ...(latestVote ? { latestVote } : {}),
    unfilteredCount: all.length,
  };
}
