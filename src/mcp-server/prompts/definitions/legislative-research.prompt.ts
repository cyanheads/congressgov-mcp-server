/**
 * @fileoverview Prompt providing a research framework for investigating a policy area across Congress.
 *
 * `congressgov_search_documents` is always registered (GovInfo full-text search
 * across `BILLS`, `CREC`, `CRPT`, and `CHRG`), so topical discovery works in
 * every deployment. The plan still branches on `CONGRESS_MIRROR_ENABLED` so
 * `congressgov_search_bills` (local FTS over bill titles and CRS summaries) is
 * named only when registered. Every step names a tool registered in that
 * configuration and an operation that accepts the input the step supplies.
 *
 * @module mcp-server/prompts/definitions/legislative-research
 */

import { prompt, z } from '@cyanheads/mcp-ts-core';
import { getServerConfig } from '@/config/server-config.js';
import { congressOrdinal } from '@/utils/congress-calendar.js';

/** Shared closing framework — the synthesis half is configuration-independent. */
const SYNTHESIS = `Synthesize findings into:
- **Landscape** — What legislation is active on this topic? What stage are key bills at?
- **Key Players** — Which members and committees are driving activity?
- **Substance** — What do the bill summaries and subject terms actually say?
- **Recent Activity** — What has each bill's latest action been in the last 30 days?
- **Outlook** — What is the likely trajectory for this policy area?`;

/** Discovery plan when the local bill-search mirror is on (both search tools registered). */
const MIRROR_PLAN = `Two search entry points are available on this deployment — the Congress.gov API itself has no keyword search, so the other tools browse by congress, date, chamber, or identifier:
- **congressgov_search_documents** (always on, powered by GovInfo) — full-text search across bill texts (BILLS), daily Congressional Record floor debates and speeches (CREC), committee reports (CRPT), and printed hearings (CHRG). Filter by collections, congress, fromDate/toDate, or bioguideId.
- **congressgov_search_bills** (local bill mirror) — keyword search over bill titles and CRS summary text over a bounded congress window. Pass the topic's keywords unquoted unless matching an exact phrase, and narrow with congress, billType, or originChamber when broad.

1. **Find candidate documents and bills** — Call congressgov_search_documents with the topic across BILLS, CREC, CRPT, and CHRG (narrowing with collections, congress, or date range as needed; broaden terms when empty — results carry no snippets, so use the parsed identifiers on each hit to read the matched text directly), and call congressgov_search_bills for CRS summary coverage across bill titles and summaries (use fewer or broader keywords when it is empty).
2. **Read each candidate** — Each bill hit carries congress, billType, and billNumber (plus textVersionCode on congressgov_search_documents hits). Pass them to congressgov_bill_lookup with operation='get', then 'summaries', 'subjects', 'actions', 'cosponsors', 'related', or 'content' (using textVersionCode to read the exact matched version). For CREC, CRPT, and CHRG hits from congressgov_search_documents, chain date + granuleId into congressgov_daily_record ('content'), congress + reportType + reportNumber + part into congressgov_committee_reports ('content'), and congress + chamber + jacketNumber into congressgov_hearings ('content').
3. **Follow the sponsors** — Take a bioguideId from bill sponsors, cosponsors, or search hits and call congressgov_member_lookup with operation='get' (profile + current committee assignments) or 'sponsored' for the rest of that member's portfolio, or filter congressgov_search_documents by bioguideId.
4. **Follow the committees** — Call congressgov_bill_lookup with operation='committees' for the committees a bill was referred to, or congressgov_committee_lookup with operation='list' and a filter matching a committee *name* ("armed services", "energy") — not the topic string — then 'get' (including current roster), 'bills', and 'reports' on the resulting system code.

Report the boundary along with the findings: CRS reports are not indexed by either search tool (congressgov_crs_reports browses by date or reads a known report id via operation='get'), so silence from search is not evidence that no CRS report exists.`;

/** Discovery plan when the mirror is off — always-on congressgov_search_documents provides topical discovery. */
const NO_MIRROR_PLAN = `The Congress.gov API itself has no keyword search, so start with **congressgov_search_documents** (always available, powered by GovInfo) for full-text search across bill texts (BILLS), daily Congressional Record floor debates and speeches (CREC), committee reports (CRPT), and printed hearings (CHRG).

1. **Search across legislative documents** — Call congressgov_search_documents with the topic's keywords (use "exact phrases" only for exact phrasing; narrow with collections, congress, fromDate/toDate, or bioguideId when broad, or broaden terms when empty). Results carry no snippets — use the parsed identifiers on each hit to read the matched text directly.
2. **Read matched bills and documents** —
   - **Bills (BILLS):** Pass congress, billType, and billNumber to congressgov_bill_lookup with operation='get', then 'summaries', 'subjects', 'actions', 'cosponsors', 'committees', 'related', or 'content' with textVersionCode to read the matched text version.
   - **Floor debate (CREC):** Pass date and granuleId to congressgov_daily_record with operation='content'.
   - **Committee reports (CRPT):** Pass congress, reportType, reportNumber, and part to congressgov_committee_reports with operation='get' or 'content'.
   - **Hearings (CHRG):** Pass congress, chamber, and jacketNumber to congressgov_hearings with operation='get' or 'content'.
3. **Follow the sponsors** — Take a bioguideId from bill sponsors or search hits (or resolve a member name via congressgov_member_lookup operation='list' with filter) and call congressgov_member_lookup with operation='get' (profile + current committee assignments) or 'sponsored', or narrow congressgov_search_documents with bioguideId.
4. **Follow the committees** — Call congressgov_bill_lookup with operation='committees', or congressgov_committee_lookup with operation='list' and a filter matching a committee *name* ("armed services", "energy") — not the topic string — then 'get' (including current roster), 'bills', and 'reports' on the resulting system code.

Report the boundary along with the findings: congressgov_search_documents indexes full text in BILLS, CREC, CRPT, and CHRG only — CRS reports and bill summaries are not indexed on GovInfo (congressgov_crs_reports reads a known report id via operation='get', and congressgov_bill_summaries browses by congress/date). Silence from document search is not evidence that no CRS report exists.`;

export const legislativeResearchPrompt = prompt('congressgov_legislative_research', {
  description:
    'Research framework for investigating a policy area across Congress: full-text document search, relevant bills, key members, committee activity, and legislative status. Adds local bill-summary search guidance when the bill mirror is enabled.',
  args: z.object({
    topic: z
      .string()
      .describe('Policy topic or area to research (e.g., "AI regulation", "immigration reform").'),
    congress: z
      .string()
      .optional()
      .describe('Congress number to focus on. Defaults to current congress.'),
  }),
  generate: (args) => {
    const congressNote = args.congress
      ? `Focus on the ${congressOrdinal(args.congress)} Congress.`
      : 'Start with the current congress (use the congress://current resource to find the number).';

    const plan = getServerConfig().mirrorEnabled ? MIRROR_PLAN : NO_MIRROR_PLAN;

    return [
      {
        role: 'user',
        content: {
          type: 'text',
          text: `Research the topic "${args.topic}" across congressional activity. ${congressNote}

${plan}

${SYNTHESIS}`,
        },
      },
    ];
  },
});
