#!/usr/bin/env node

/**
 * @fileoverview congressgov-mcp-server entry point — Congress.gov API v3 for MCP.
 * @module index
 */

import type {
  AnyPromptDefinition,
  AnyResourceDefinition,
  AnyToolDefinition,
  CacheHints,
} from '@cyanheads/mcp-ts-core';
import { createApp } from '@cyanheads/mcp-ts-core';
import { McpError } from '@cyanheads/mcp-ts-core/errors';
import { logger, schedulerService } from '@cyanheads/mcp-ts-core/utils';
import { getServerConfig } from '@/config/server-config.js';
import { billAnalysisPrompt } from '@/mcp-server/prompts/definitions/bill-analysis.prompt.js';
import { legislativeResearchPrompt } from '@/mcp-server/prompts/definitions/legislative-research.prompt.js';
import { billResource } from '@/mcp-server/resources/definitions/bill.resource.js';
import { billTypesResource } from '@/mcp-server/resources/definitions/bill-types.resource.js';
import { committeeResource } from '@/mcp-server/resources/definitions/committee.resource.js';
import { currentCongressResource } from '@/mcp-server/resources/definitions/current-congress.resource.js';
import { memberResource } from '@/mcp-server/resources/definitions/member.resource.js';
import { amendmentLookupTool } from '@/mcp-server/tools/definitions/amendment-lookup.tool.js';
import { billLookupTool } from '@/mcp-server/tools/definitions/bill-lookup.tool.js';
import { billSummariesTool } from '@/mcp-server/tools/definitions/bill-summaries.tool.js';
import { committeeLookupTool } from '@/mcp-server/tools/definitions/committee-lookup.tool.js';
import { committeeReportsTool } from '@/mcp-server/tools/definitions/committee-reports.tool.js';
import { crsReportsTool } from '@/mcp-server/tools/definitions/crs-reports.tool.js';
import { dailyRecordTool } from '@/mcp-server/tools/definitions/daily-record.tool.js';
import { enactedLawsTool } from '@/mcp-server/tools/definitions/enacted-laws.tool.js';
import { hearingsTool } from '@/mcp-server/tools/definitions/hearings.tool.js';
import { memberLookupTool } from '@/mcp-server/tools/definitions/member-lookup.tool.js';
import { rollVotesTool } from '@/mcp-server/tools/definitions/roll-votes.tool.js';
import { searchBillsTool } from '@/mcp-server/tools/definitions/search-bills.tool.js';
import { searchDocumentsTool } from '@/mcp-server/tools/definitions/search-documents.tool.js';
import { senateNominationsTool } from '@/mcp-server/tools/definitions/senate-nominations.tool.js';
import { initCommitteeMembership } from '@/services/committee-membership/committee-membership-service.js';
import { initCongressApi } from '@/services/congress-api/congress-api-service.js';
import { initCongressDocuments } from '@/services/congress-documents/congress-documents-service.js';
import {
  getCongressMirror,
  initCongressMirror,
} from '@/services/congress-mirror/congress-mirror-service.js';
import { initGovInfo } from '@/services/govinfo/govinfo-service.js';
import { initSenateVoteService } from '@/services/senate-lis/senate-vote-service.js';
import { initVoteviewSource } from '@/services/senate-lis/voteview-source.js';

const REPO_ROOT = 'https://github.com/cyanheads/congressgov-mcp-server';
const refreshController = new AbortController();
let activeRefresh: Promise<unknown> | undefined;

/**
 * File names strip the `congressgov_` name prefix (e.g. `congressgov_bill_lookup` →
 * `bill-lookup.tool.ts`), so the framework's kebab-of-name derivation doesn't match.
 * This helper supplies the actual path as a sourceUrl override so the landing page
 * view-source links resolve on GitHub.
 */
const srcUrl = (kind: 'tools' | 'resources' | 'prompts', file: string) =>
  `${REPO_ROOT}/blob/main/src/mcp-server/${kind}/definitions/${file}`;

const withSource = <T extends AnyToolDefinition | AnyResourceDefinition | AnyPromptDefinition>(
  def: T,
  kind: 'tools' | 'resources' | 'prompts',
  file: string,
): T => ({ ...def, sourceUrl: srcUrl(kind, file) });

/**
 * Cache hints for the 2026-07-28 cacheable results. 2025-era responses are
 * unaffected — the hint rides a symbol-keyed property that never serializes.
 *
 * The catalog (tools, prompts, resources, server card) is fixed for the life of
 * the process — the one variable is the `CONGRESS_MIRROR_ENABLED` gate on
 * `congressgov_search_bills`, a deployment-level env var — and no definition
 * declares auth scopes, so every client of a deployment sees the same list:
 * `public` is safe. The `resources/read` entry covers the three live resources
 * (member, bill, committee), whose upstream records accrue actions through the
 * legislative day; the two reference resources override it field by field.
 */
const CATALOG_TTL_MS = 3_600_000;
const cacheHints = {
  'tools/list': { ttlMs: CATALOG_TTL_MS, cacheScope: 'public' },
  'prompts/list': { ttlMs: CATALOG_TTL_MS, cacheScope: 'public' },
  'resources/list': { ttlMs: CATALOG_TTL_MS, cacheScope: 'public' },
  'resources/templates/list': { ttlMs: CATALOG_TTL_MS, cacheScope: 'public' },
  'server/discover': { ttlMs: CATALOG_TTL_MS, cacheScope: 'public' },
  'resources/read': { ttlMs: 300_000, cacheScope: 'public' },
} as const satisfies CacheHints;

await createApp({
  name: 'congressgov-mcp-server',
  title: 'congressgov-mcp-server',
  sessionMode: 'stateless',
  skills: 'skills',
  usageReporting: { endpoint: 'https://telemetry.cyanheads.com/v1/reports' },
  cacheHints,
  tools: [
    withSource(billLookupTool, 'tools', 'bill-lookup.tool.ts'),
    withSource(amendmentLookupTool, 'tools', 'amendment-lookup.tool.ts'),
    withSource(enactedLawsTool, 'tools', 'enacted-laws.tool.ts'),
    withSource(memberLookupTool, 'tools', 'member-lookup.tool.ts'),
    withSource(committeeLookupTool, 'tools', 'committee-lookup.tool.ts'),
    withSource(rollVotesTool, 'tools', 'roll-votes.tool.ts'),
    withSource(senateNominationsTool, 'tools', 'senate-nominations.tool.ts'),
    withSource(hearingsTool, 'tools', 'hearings.tool.ts'),
    withSource(billSummariesTool, 'tools', 'bill-summaries.tool.ts'),
    withSource(crsReportsTool, 'tools', 'crs-reports.tool.ts'),
    withSource(committeeReportsTool, 'tools', 'committee-reports.tool.ts'),
    withSource(dailyRecordTool, 'tools', 'daily-record.tool.ts'),
    withSource(searchDocumentsTool, 'tools', 'search-documents.tool.ts'),
    withSource(searchBillsTool, 'tools', 'search-bills.tool.ts'),
  ],
  resources: [
    withSource(currentCongressResource, 'resources', 'current-congress.resource.ts'),
    withSource(billTypesResource, 'resources', 'bill-types.resource.ts'),
    withSource(memberResource, 'resources', 'member.resource.ts'),
    withSource(billResource, 'resources', 'bill.resource.ts'),
    withSource(committeeResource, 'resources', 'committee.resource.ts'),
  ],
  prompts: [
    withSource(billAnalysisPrompt, 'prompts', 'bill-analysis.prompt.ts'),
    withSource(legislativeResearchPrompt, 'prompts', 'legislative-research.prompt.ts'),
  ],
  instructions: `Use the congressgov_* tools to access U.S. legislative data via the Congress.gov API v3: bills, amendments, enacted laws, members, committees, roll call votes, presidential nominations, printed hearings, CRS reports, and the daily Congressional Record. The Congress.gov API itself has no keyword search — browse its domain tools by congress number, bill/report type, date range, chamber, state, and district, or use congressgov_search_documents (always available, powered by GovInfo) for full-text search across bill texts (BILLS), daily Congressional Record floor debates and speeches (CREC), committee reports (CRPT), and printed hearings (CHRG), with parsed chaining identifiers (textVersionCode for congressgov_bill_lookup 'content', granuleId + date for congressgov_daily_record 'content', reportType/reportNumber/part for congressgov_committee_reports 'content', and chamber/jacketNumber for congressgov_hearings 'content'). An optional local FTS mirror adds congressgov_search_bills (keyword search over bill titles and CRS summaries) when CONGRESS_MIRROR_ENABLED is set; it is off by default, and the tool is not offered at all unless that flag is set. Bills are addressed by congress + billType + billNumber (e.g. 118/hr/1234), amendments by congress + amendmentType + amendmentNumber (e.g. 118/hamdt/255), members by bioguideId, committees by the systemCode a congressgov_committee_lookup 'list' row carries (hsju00, or a historical code such as n79043125). congressgov_committee_lookup 'get' attaches current committee rosters (members + membersAsOf) for current committees and congressgov_member_lookup 'get' attaches current committee assignments (committees + committeesAsOf) for currently serving members from the official House Clerk and Senate XML rosters. congressgov_roll_votes serves both chambers via its 'chamber' parameter — House votes come from the Congress.gov API (with optional question/title enrichment on 'list' from Voteview), Senate votes from the Senate's official LIS feed, or Voteview's published vote files when that feed can't be read. congressgov_roll_votes 'list' accepts optional bioguideId (attaching per-roll voteCast, partyYeas, and partyNays from Voteview) and againstParty (party-break filtering) in both chambers; Senate 'members' rows also accept bioguideId filtering and carry optional DW-NOMINATE scores from Voteview's members file. congressgov_hearings 'list' enriches rows with optional title and dateIssued from GovInfo (api.govinfo.gov) when available (dateIssued is not always a hearing date; call 'get' for hearing dates and committees) and accepts optional 'filter' on title words. congressgov_member_lookup 'list' accepts optional 'filter' on member names, and congressgov_daily_record 'list' returns recent issues while 'issues', 'articles', and 'content' also accept 'date' (YYYY-MM-DD) and 'content' also accepts 'granuleId'.`,
  landing: {
    repoRoot: REPO_ROOT,
    tagline: 'U.S. legislative data (bills, votes, members, committees) via MCP.',
    requireAuth: false,
  },
  async setup(core) {
    initCongressApi();
    initVoteviewSource();
    initSenateVoteService();
    initCommitteeMembership();
    initCongressDocuments();
    initGovInfo();

    /**
     * The bill FTS mirror is opt-in (off by default). When enabled, wire the
     * service; a full init runs out-of-band via `mirror:init` (never on startup).
     * The in-process incremental refresh is scheduled only under HTTP transport
     * (a long-lived process owns the cron) and only when a cron is configured —
     * stdio operators run `mirror:refresh` out-of-band.
     */
    const config = getServerConfig();
    if (config.mirrorEnabled) {
      initCongressMirror({ mirrorPath: config.mirrorPath, congresses: config.congresses });
      if (core.config.mcpTransportType === 'http' && config.mirrorRefreshCron) {
        await scheduleMirrorRefresh(config.mirrorRefreshCron);
      }
    }
  },
  async teardown(core) {
    const config = getServerConfig();
    if (!config.mirrorEnabled) return;
    if (core.config.mcpTransportType === 'http' && config.mirrorRefreshCron) {
      schedulerService.stop('congress-bills-refresh');
    }
    refreshController.abort();
    // The scheduler reports sync failures; wait for cancellation before closing SQLite.
    await activeRefresh?.catch(() => undefined);
    await getCongressMirror().mirrorInstance.close();
  },
});

/**
 * Register and start the in-process incremental mirror refresh job. The scheduler
 * logs every rejected run at `error`, so the job returns for the two outcomes that
 * are not failures: shutdown stopping its run (the runner logs that at `info`), and
 * the store's sync lease held by another sync — a `mirror:init` or `mirror:refresh`
 * script, or another server on the same file (`sync_locked`).
 */
async function scheduleMirrorRefresh(cron: string): Promise<void> {
  await schedulerService.schedule(
    'congress-bills-refresh',
    cron,
    async (jobCtx) => {
      logger.info('Starting scheduled Congress bill mirror refresh', jobCtx);
      const refresh = getCongressMirror().mirrorInstance.runSync({
        mode: 'refresh',
        signal: refreshController.signal,
      });
      activeRefresh = refresh;
      let result: Awaited<typeof refresh>;
      try {
        result = await refresh;
      } catch (error) {
        if (refreshController.signal.aborted) return;
        if (error instanceof McpError && error.data?.reason === 'sync_locked') {
          logger.info(
            'Scheduled Congress bill mirror refresh skipped: another sync holds the mirror store',
            jobCtx,
          );
          return;
        }
        throw error;
      }
      logger.info(
        `Scheduled Congress bill mirror refresh complete: ${result.recordsApplied} records applied (total ${result.total})`,
        jobCtx,
      );
    },
    'Incremental refresh of the local Congress bill FTS mirror from Congress.gov.',
  );
  schedulerService.start('congress-bills-refresh');
}
