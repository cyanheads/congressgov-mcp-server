/**
 * @fileoverview Tests for format-helpers — regression coverage for the
 * field-test audit in GitHub issue #2. Every fixture mirrors a real
 * Congress.gov API v3 response shape captured during validation.
 * @module tests/mcp-server/tools/format-helpers.test
 */

import { describe, expect, it } from 'vitest';

import {
  formatBills,
  formatCommitteeReports,
  formatCommittees,
  formatCrsReports,
  formatDailyRecord,
  formatLaws,
  formatMembers,
  formatNominations,
  formatSummaries,
  formatVotes,
} from '@/mcp-server/tools/format-helpers.js';

/** Extract the single text block from a formatter result. */
function textOf(blocks: Array<{ type: 'text'; text: string }>): string {
  expect(blocks).toHaveLength(1);
  expect(blocks[0]?.type).toBe('text');
  return blocks[0]!.text;
}

describe('formatCrsReports (issue #1)', () => {
  it('uses the `id` field for the heading when reportNumber is missing', () => {
    // Real payload: Congress.gov returns CRS report IDs only under `id`.
    const text = textOf(
      formatCrsReports({
        data: [
          {
            id: 'R46991',
            title: 'Economic Development Administration: An Overview of Programs',
            updateDate: '2026-04-10',
            publishDate: '2026-04-09',
            contentType: 'text/html',
            status: 'Active',
            url: 'https://api.congress.gov/v3/crsreport/R46991?format=json',
            version: 44,
          },
        ],
        pagination: { count: 1, nextOffset: null },
      }),
    );
    expect(text).toContain('R46991');
    expect(text).toContain('Economic Development Administration: An Overview of Programs');
    expect(text).toContain('**Updated:** 2026-04-10');
    expect(text).toContain('**Type:** text/html');
    expect(text).toContain('**Status:** Active');
    expect(text).toContain('**Version:** 44');
    expect(text).not.toContain('Report number not available');
  });

  it('falls back to publishDate when updateDate is absent', () => {
    const text = textOf(
      formatCrsReports({
        data: [
          {
            id: 'IF12345',
            title: 'Short Form',
            publishDate: '2025-12-01',
          },
        ],
        pagination: { count: 1, nextOffset: null },
      }),
    );
    expect(text).toContain('**Updated:** 2025-12-01');
  });

  it('still prefers reportNumber when present for backward compatibility', () => {
    const text = textOf(
      formatCrsReports({
        data: [
          {
            reportNumber: 'RL33612',
            id: 'should-be-ignored',
            title: 'Legacy Report',
          },
        ],
        pagination: { count: 1, nextOffset: null },
      }),
    );
    expect(text).toContain('RL33612');
    expect(text).not.toContain('should-be-ignored');
  });

  it('reports missing identifier/title honestly without inventing summary text', () => {
    const text = textOf(
      formatCrsReports({
        data: [{}],
        pagination: { count: 1, nextOffset: null },
      }),
    );
    expect(text).toContain('Report number not available');
    expect(text).toContain('Title not available');
    expect(text).not.toContain('Summary not available');
  });
});

describe('formatSummaries (issue #2)', () => {
  it('surfaces both actionDate and lastSummaryUpdateDate in the heading metadata', () => {
    // Real payload: /summaries filter applies to lastSummaryUpdateDate, not actionDate.
    const text = textOf(
      formatSummaries({
        data: [
          {
            actionDate: '2025-07-25',
            actionDesc: 'Introduced in House',
            updateDate: '2026-04-17T21:35:13Z',
            lastSummaryUpdateDate: '2026-04-17T21:34:30Z',
            text: '<p>This bill would authorize&amp;grant new funds.</p>',
            bill: {
              congress: 119,
              type: 'HR',
              number: '4765',
              title: 'Sample Act of 2025',
              url: 'https://api.congress.gov/v3/bill/119/hr/4765?format=json',
            },
          },
        ],
        pagination: { count: 1, nextOffset: null },
      }),
    );
    expect(text).toContain('HR 4765');
    expect(text).toContain('**Action Date:** 2025-07-25');
    expect(text).toContain('**Summary Updated:** 2026-04-17T21:34:30Z');
    expect(text).toContain('**Version:** Introduced in House');
    expect(text).toContain('Sample Act of 2025');
    // stripHtml should strip tags and decode standard entities
    expect(text).toContain('This bill would authorize&grant new funds.');
    expect(text).not.toContain('<p>');
    expect(text).not.toContain('&amp;');
  });

  it('falls back to updateDate when lastSummaryUpdateDate is missing', () => {
    const text = textOf(
      formatSummaries({
        data: [
          {
            actionDate: '2024-05-01',
            updateDate: '2026-04-17T20:00:00Z',
            bill: { congress: 118, type: 'S', number: '1' },
          },
        ],
        pagination: { count: 1, nextOffset: null },
      }),
    );
    expect(text).toContain('**Summary Updated:** 2026-04-17T20:00:00Z');
  });
});

describe('formatDailyRecord (issue #3)', () => {
  it('renders volume, issue, and issue date instead of "Item"', () => {
    // Real payload from /daily-congressional-record
    const text = textOf(
      formatDailyRecord({
        data: [
          {
            congress: 119,
            issueDate: '2026-04-17T04:00:00Z',
            issueNumber: '68',
            sessionNumber: 2,
            updateDate: '2026-04-18T08:15:00Z',
            url: 'https://api.congress.gov/v3/daily-congressional-record/172/68?format=json',
            volumeNumber: 172,
          },
        ],
        pagination: { count: 1, nextOffset: null },
      }),
    );
    expect(text).toContain('Volume 172, Issue 68 — 2026-04-17');
    expect(text).toContain('**Congress:** 119');
    expect(text).toContain('**Session:** 2');
    expect(text).toContain('**Updated:** 2026-04-18T08:15:00Z');
    expect(text).not.toMatch(/###\s*1\.\s*Item/);
  });

  it('still renders a useful heading when issueDate is missing', () => {
    const text = textOf(
      formatDailyRecord({
        data: [{ volumeNumber: 171, issueNumber: '3' }],
        pagination: { count: 1, nextOffset: null },
      }),
    );
    expect(text).toContain('Volume 171, Issue 3');
    expect(text).not.toContain('Item');
  });

  it('gracefully handles completely empty items without crashing', () => {
    const text = textOf(
      formatDailyRecord({
        data: [{}],
        pagination: { count: 1, nextOffset: null },
      }),
    );
    expect(text).toMatch(/### 1\. Item/);
  });

  it('renders flattened article items with section, pages, and text links (issue #3)', () => {
    // Real payload after flattenArticleSections: section wrappers removed,
    // each article carries sectionName.
    const text = textOf(
      formatDailyRecord({
        data: [
          {
            sectionName: 'Daily Digest',
            title:
              'Daily Digest/Next Meeting of the SENATE + Next Meeting of the HOUSE OF REPRESENTATIVES; Congressional Record Vol. 172, No. 68',
            startPage: 'D407',
            endPage: 'D408',
            text: [
              {
                type: 'PDF',
                url: 'https://www.congress.gov/119/crec/2026/04/17/172/68/CREC-2026-04-17-pt1-PgD407-2.pdf',
              },
              {
                type: 'Formatted Text',
                url: 'https://www.congress.gov/119/crec/2026/04/17/172/68/modified/CREC-2026-04-17-pt1-PgD407-2.htm',
              },
            ],
          },
        ],
        pagination: { count: 26, nextOffset: 1 },
      }),
    );
    expect(text).toContain('### 1. Daily Digest/Next Meeting');
    expect(text).toContain('**Section:** Daily Digest');
    expect(text).toContain('**Pages:** D407–D408');
    expect(text).toContain('**PDF:** https://www.congress.gov/');
    expect(text).toContain('**Formatted Text:** https://www.congress.gov/');
    expect(text).not.toMatch(/###\s*1\.\s*Item/);
  });

  it('heads stamped article rows with articleIndex without duplicating it in the body (#140)', () => {
    const text = textOf(
      formatDailyRecord({
        data: [
          {
            articleIndex: 0,
            sectionName: 'Daily Digest',
            title: 'First\n\tItem',
            startPage: 'D407',
          },
          {
            articleIndex: 40,
            sectionName: 'Extensions of Remarks Section',
            title: 'CONDEMNING ANTISEMITISM ON UNIVERSITY CAMPUSES',
            startPage: 'E1225',
            endPage: 'E1226',
            extraField: 'kept-value',
          },
          {
            articleIndex: 150,
            sectionName: 'House Section',
            title: 'CONFERENCE REPORT ON H.R. 2670',
            startPage: 'H6947',
            endPage: 'H6961',
          },
        ],
        pagination: { count: 243, nextOffset: 43 },
      }),
    );
    expect(text).toContain('### articleIndex 0: First Item');
    expect(text).toContain('### articleIndex 40: CONDEMNING ANTISEMITISM ON UNIVERSITY CAMPUSES');
    expect(text).toContain('### articleIndex 150: CONFERENCE REPORT ON H.R. 2670');
    expect(text).not.toContain('**articleIndex:**');
    expect(text).toContain('kept-value');
  });

  it('dispatches to the article renderer when only articleIndex is present (#140)', () => {
    const text = textOf(
      formatDailyRecord({
        data: [{ articleIndex: 0, startPage: 'S1' }],
        pagination: { count: 1, nextOffset: null },
      }),
    );
    expect(text).toContain('### articleIndex 0: Untitled article');
    expect(text).not.toContain('**articleIndex:**');
    expect(text).toContain('**Pages:** S1');
  });

  it('falls back to 1-based heading and preserves non-number articleIndex values (#140)', () => {
    const text = textOf(
      formatDailyRecord({
        data: [{ articleIndex: 'raw-tag', sectionName: 'Senate', title: 'Speech' }],
        pagination: { count: 1, nextOffset: null },
      }),
    );
    expect(text).toContain('### 1. Speech');
    expect(text).toContain('raw-tag');
  });
});

describe('formatVotes (issue #4)', () => {
  it('renders roll call number, legislation ref, and result in the heading', () => {
    const text = textOf(
      formatVotes({
        data: [
          {
            congress: 119,
            identifier: 240,
            legislationNumber: '3424',
            legislationType: 'HR',
            legislationUrl: 'https://www.congress.gov/bill/119/hr/3424',
            result: 'Passed',
            rollCallNumber: 240,
            sessionNumber: 1,
            sourceDataURL: 'https://clerk.house.gov/Votes/...',
            startDate: '2025-09-08T18:56:00-04:00',
            updateDate: '2025-09-09T01:00:00Z',
            url: 'https://api.congress.gov/v3/house-vote/119/1/240?format=json',
            voteType: '2/3 Yea-And-Nay',
          },
        ],
        pagination: { count: 1, nextOffset: null },
      }),
    );
    expect(text).toContain('Roll 240: HR 3424 — Passed');
    expect(text).toContain('**Congress:** 119');
    expect(text).toContain('**Type:** 2/3 Yea-And-Nay');
    expect(text).toContain('**Date:** 2025-09-08T18:56:00-04:00');
    expect(text).toContain('**Updated:** 2025-09-09T01:00:00Z');
    expect(text).toContain('**Legislation URL:** https://www.congress.gov/bill/119/hr/3424');
    expect(text).toContain('**Source Data URL:** https://clerk.house.gov/Votes/...');
    expect(text).not.toMatch(/###\s*1\.\s*Item/);
  });

  it('handles procedural votes that are not tied to legislation', () => {
    const text = textOf(
      formatVotes({
        data: [
          {
            rollCallNumber: 12,
            result: 'Agreed to',
            voteType: 'Yea-And-Nay',
            startDate: '2026-02-03T14:00:00Z',
            congress: 119,
          },
        ],
        pagination: { count: 1, nextOffset: null },
      }),
    );
    expect(text).toContain('Roll 12 — Agreed to');
    expect(text).not.toContain(': —');
  });

  it('renders the detail object with a domain renderer (heading + question + meta)', () => {
    const text = textOf(
      formatVotes({
        vote: {
          rollCallNumber: 240,
          result: 'Passed',
          voteQuestion: 'On Motion to Suspend the Rules and Pass',
          congress: 119,
          sessionNumber: 1,
          voteType: 'Yea-And-Nay',
          startDate: '2025-09-08T18:56:00-04:00',
        },
      }),
    );
    expect(text).toContain('# Roll 240 — Passed');
    expect(text).toContain('**Question:** On Motion to Suspend the Rules and Pass');
    expect(text).toContain('**Congress:** 119');
    expect(text).toContain('**Type:** Yea-And-Nay');
  });

  it('renders member positions as a roster in data[] with a vote-context header (issue #36)', () => {
    /** Real /members shape: roster in data[], vote sibling (no votePartyTotal upstream). */
    const text = textOf(
      formatVotes({
        data: [
          {
            bioguideId: 'D000626',
            firstName: 'Warren',
            lastName: 'Davidson',
            voteCast: 'Nay',
            voteParty: 'R',
            voteState: 'OH',
          },
          {
            bioguideId: 'C001069',
            firstName: 'Joe',
            lastName: 'Courtney',
            voteCast: 'Yea',
            voteParty: 'D',
            voteState: 'CT',
          },
        ],
        pagination: { count: 434, nextOffset: 2 },
        vote: {
          rollCallNumber: 99,
          congress: 118,
          sessionNumber: 1,
          voteQuestion: 'On Motion to Recommit',
          result: 'Failed',
          legislationType: 'HR',
          legislationNumber: '382',
        },
      }),
    );
    expect(text).toContain('# Roll 99 — 118th Congress, session 1');
    expect(text).toContain('**On Motion to Recommit** — Failed');
    expect(text).toContain('**Legislation:** HR 382');
    expect(text).toContain('**Members 1–2 of 434** · next offset: 2');
    expect(text).toContain('- Warren Davidson (R-OH) → Nay');
    expect(text).toContain('- Joe Courtney (D-CT) → Yea');
  });

  it('renders the last page of member positions without a next-offset hint (issue #36)', () => {
    const text = textOf(
      formatVotes({
        data: [
          {
            bioguideId: 'B001297',
            lastName: 'Buck',
            voteCast: 'Nay',
            voteParty: 'R',
            voteState: 'CO',
          },
        ],
        pagination: { count: 434, nextOffset: null },
        vote: { rollCallNumber: 99, result: 'Failed' },
      }),
    );
    expect(text).toContain('**Members 434–434 of 434**');
    expect(text).not.toContain('next offset');
    expect(text).toContain('- Buck (R-CO) → Nay');
  });

  it('writes the congress as an English ordinal in the members header (issue #94)', () => {
    const text = textOf(
      formatVotes({
        data: [{ bioguideId: 'B001297', lastName: 'Buck', voteCast: 'Nay' }],
        pagination: { count: 1, nextOffset: null },
        vote: { rollCallNumber: 5, congress: 121, sessionNumber: 1, result: 'Passed' },
      }),
    );
    expect(text).toContain('# Roll 5 — 121st Congress, session 1');
    expect(text).not.toContain('121th');
  });
});

describe('formatVotes — filtered House rosters (issue #102)', () => {
  /** Real /house-vote/117/1/369/members context and Jayapal's row, as the service normalizes it. */
  const vote = {
    rollCallNumber: 369,
    congress: 117,
    sessionNumber: 1,
    voteQuestion: 'On Motion to Concur in the Senate Amendment',
    result: 'Passed',
    legislationType: 'HR',
    legislationNumber: '3684',
  };
  const jayapal = {
    bioguideId: 'J000298',
    firstName: 'Pramila',
    lastName: 'Jayapal',
    voteCast: 'Yea',
    voteParty: 'D',
    voteState: 'WA',
  };

  it('renders an unfiltered roster with no filter line', () => {
    const text = textOf(
      formatVotes({ data: [jayapal], pagination: { count: 434, nextOffset: 1 }, vote }),
    );
    expect(text).toContain('**Members 1–1 of 434** · next offset: 1');
    expect(text).not.toContain('Filter');
  });

  it('names the filter and how many of the roster’s positions it matched', () => {
    const text = textOf(
      formatVotes({
        data: [jayapal],
        pagination: { count: 1, nextOffset: null },
        vote,
        memberFilter: { bioguideId: 'J000298', rosterCount: 434 },
      }),
    );
    expect(text).toContain('**Filter:** bioguideId=J000298 — matches 1 of 434 member positions');
    expect(text).toContain('**Members 1–1 of 1**');
    expect(text).toContain('- Pramila Jayapal (D-WA) → Yea');
  });

  it('lists every filter term in a fixed order', () => {
    const text = textOf(
      formatVotes({
        data: [jayapal],
        pagination: { count: 7, nextOffset: 1 },
        vote,
        memberFilter: { party: 'D', stateCode: 'WA', rosterCount: 434 },
      }),
    );
    expect(text).toContain('**Filter:** stateCode=WA, party=D — matches 7 of 434 member positions');
    expect(text).toContain('**Members 1–1 of 7** · next offset: 1');
  });

  it('says no position matched — not that none was recorded — when the filter matches nothing', () => {
    const text = textOf(
      formatVotes({
        data: [],
        pagination: { count: 0, nextOffset: null },
        vote,
        memberFilter: { stateCode: 'ZZ', rosterCount: 434 },
      }),
    );
    expect(text).toContain('**Filter:** stateCode=ZZ — matches 0 of 434 member positions');
    expect(text).toContain('_No member position on this roll call matches the filter._');
    expect(text).not.toContain('No member positions recorded');
  });

  it('counts the matching positions when a filtered page runs past its end', () => {
    const text = textOf(
      formatVotes({
        data: [],
        pagination: { count: 10, nextOffset: null },
        vote,
        memberFilter: { stateCode: 'WA', rosterCount: 434 },
      }),
    );
    expect(text).toContain(
      '_Page is empty — offset is past the end of 10 matching member positions._',
    );
    expect(text).not.toContain('No member position');
  });
});

describe('formatBills — actions sub-resource (issue #5)', () => {
  it('renders action date + text as the heading', () => {
    // Real payload from /bill/{congress}/{billType}/{billNumber}/actions
    const text = textOf(
      formatBills({
        data: [
          {
            actionCode: 'H11000',
            actionDate: '2023-06-23',
            committees: [
              {
                name: 'Agriculture Committee',
                systemCode: 'hsag00',
                url: 'https://api.congress.gov/v3/committee/house/hsag00?format=json',
              },
            ],
            sourceSystem: { code: 1, name: 'House committee actions' },
            text: 'Referred to the Subcommittee on Conservation, Research, and Biotechnology.',
            type: 'Committee',
          },
        ],
        pagination: { count: 1, nextOffset: null },
      }),
    );
    expect(text).toContain(
      '2023-06-23 — Referred to the Subcommittee on Conservation, Research, and Biotechnology.',
    );
    expect(text).toContain('**Type:** Committee');
    expect(text).toContain('**Action Code:** H11000');
    expect(text).toContain('**Source:** House committee actions (code 1)');
    expect(text).toContain('**Committees:** Agriculture Committee');
    expect(text).not.toMatch(/###\s*1\.\s*Item/);
  });

  it('falls back when actionDate is missing but actionCode is present', () => {
    const text = textOf(
      formatBills({
        data: [{ actionCode: 'H0L', text: 'Action with no date', type: 'Floor' }],
        pagination: { count: 1, nextOffset: null },
      }),
    );
    expect(text).toContain('### 1. Action with no date');
    expect(text).toContain('**Action Code:** H0L');
  });

  it('still uses the bill renderer when list items look like bills', () => {
    const text = textOf(
      formatBills({
        data: [
          {
            congress: 119,
            type: 'hr',
            number: '1',
            title: 'Lower Energy Costs Act',
            updateDate: '2026-04-18',
          },
        ],
        pagination: { count: 1, nextOffset: null },
      }),
    );
    expect(text).toContain('HR 1: Lower Energy Costs Act');
    expect(text).toContain('**Congress:** 119');
  });
});

describe('formatCommitteeReports — text operation (issue #6)', () => {
  it('unwraps the formats array and surfaces document type + URL', () => {
    // Real payload from /committee-report/{congress}/{type}/{number}/text
    const text = textOf(
      formatCommitteeReports({
        text: [
          {
            formats: [
              {
                isErrata: 'N',
                type: 'PDF',
                url: 'https://www.congress.gov/117/crpt/hrpt100/CRPT-117hrpt100.pdf',
              },
            ],
          },
          {
            formats: [
              {
                isErrata: 'N',
                type: 'Formatted Text',
                url: 'https://www.congress.gov/117/crpt/hrpt100/generated/CRPT-117hrpt100.htm',
              },
            ],
          },
        ],
      }),
    );
    expect(text).toContain('### 1. PDF');
    expect(text).toContain('### 2. Formatted Text');
    expect(text).toContain(
      '**PDF:** https://www.congress.gov/117/crpt/hrpt100/CRPT-117hrpt100.pdf',
    );
    expect(text).toContain(
      '**Formatted Text:** https://www.congress.gov/117/crpt/hrpt100/generated/CRPT-117hrpt100.htm',
    );
    expect(text).not.toMatch(/###\s*1\.\s*Item/);
  });

  it('flags errata formats in the heading', () => {
    const text = textOf(
      formatCommitteeReports({
        text: [
          {
            formats: [{ isErrata: 'Y', type: 'PDF', url: 'https://example.gov/errata.pdf' }],
          },
        ],
      }),
    );
    expect(text).toContain('### 1. PDF (Errata)');
    expect(text).toContain('**PDF (Errata):**');
  });

  it('renders list rows with citation-first heading and key metadata', () => {
    const listText = textOf(
      formatCommitteeReports({
        data: [
          {
            chamber: 'House',
            citation: 'H. Rept. 117-100',
            congress: 117,
            number: 100,
            type: 'HRPT',
            updateDate: '2025-05-27T14:15:46Z',
            url: 'https://api.congress.gov/v3/committee-report/117/HRPT/100?format=json',
          },
        ],
        pagination: { count: 1, nextOffset: null },
      }),
    );
    expect(listText).toContain('### 1. H. Rept. 117-100');
    expect(listText).toContain('**Congress:** 117');
    expect(listText).toContain('**Chamber:** House');
    expect(listText).toContain('**Type:** HRPT');
    expect(listText).toContain('**Updated:** 2025-05-27T14:15:46Z');

    const detailText = textOf(
      formatCommitteeReports({
        report: { title: 'Detail Title', congress: 117 },
      }),
    );
    expect(detailText).toContain('**title:** Detail Title');
  });
});

describe('formatCommitteeReports — a multi-part report (#95)', () => {
  const window = {
    text: 'PART TWO BODY',
    totalCharacters: 13,
    offset: 0,
    truncated: false,
    nextOffset: null,
    format: 'text',
    sourceUrl: 'https://www.congress.gov/117/crpt/hrpt70/generated/CRPT-117hrpt70-pt2.htm',
    documentTitle: 'Committee Report HRPT 117-70, Part 2',
  };

  it.each([
    ['get', { report: { citation: 'H. Rept. 117-70,Part 2', part: 2 } }, 'H. Rept. 117-70,Part 2'],
    [
      'text',
      {
        text: [
          {
            formats: [
              {
                isErrata: 'N',
                type: 'Formatted Text',
                url: 'https://www.congress.gov/117/crpt/hrpt70/generated/CRPT-117hrpt70-pt2.htm',
              },
            ],
          },
        ],
      },
      'CRPT-117hrpt70-pt2.htm',
    ],
    ['content', { content: window }, '# Committee Report HRPT 117-70, Part 2'],
  ])("renders parts after the '%s' body", (_operation, result, bodyMarker) => {
    const text = textOf(formatCommitteeReports({ ...result, parts: [1, 2] }));
    expect(text).toContain(bodyMarker);
    expect(text.endsWith('\n\n**Parts:** 1, 2')).toBe(true);
    expect(text.indexOf(bodyMarker)).toBeLessThan(text.indexOf('**Parts:**'));
  });

  it('renders a single-part response exactly as without the field', () => {
    for (const result of [{ report: { citation: 'H. Rept. 118-1' } }, { content: window }]) {
      const text = textOf(formatCommitteeReports(result));
      expect(text).not.toContain('**Parts:**');
      expect(textOf(formatCommitteeReports({ ...result, parts: [] }))).toBe(text);
    }
  });
});

describe('formatCrsReports — content (#101)', () => {
  it('renders the window under the report title with its source and offsets', () => {
    const text = textOf(
      formatCrsReports({
        content: {
          text: 'Voter Registration\n\nContents',
          totalCharacters: 4_663,
          offset: 25,
          truncated: true,
          nextOffset: 53,
          format: 'html',
          sourceUrl: 'https://www.congress.gov/crs_external_products/R/HTML/R46406.html',
          documentTitle: 'CRS Report R46406',
        },
      }),
    );
    expect(text).toContain('# CRS Report R46406');
    expect(text).toContain('**Format:** html');
    expect(text).toContain('**Characters 26–53 of 4,663**');
    expect(text).toContain('next offset: 53');
    expect(text).toContain(
      '**Source:** https://www.congress.gov/crs_external_products/R/HTML/R46406.html',
    );
    expect(text).toContain('```\nVoter Registration\n\nContents\n```');
  });

  it('keeps rendering a report record as the detail view', () => {
    const text = textOf(
      formatCrsReports({ report: { id: 'R46406', title: 'Voter Registration' } }),
    );
    expect(text).toContain('Voter Registration');
    expect(text).not.toContain('**Format:**');
  });
});

describe('formatCommittees — detail heading (issue #7)', () => {
  it('surfaces history[0].officialName as a top-level heading', () => {
    // Real payload for /committee/senate/ssev00 — no top-level `name` field.
    const text = textOf(
      formatCommittees({
        committee: {
          systemCode: 'ssev00',
          type: 'Standing',
          history: [
            {
              officialName: 'Committee on Environment and Public Works',
              libraryOfCongressName: 'Environment and Public Works',
              startDate: '1977-02-04T05:00:00Z',
            },
          ],
          subcommittees: [
            {
              name: 'Clean Air and Nuclear Safety Subcommittee',
              systemCode: 'ssev01',
            },
          ],
        },
      }),
    );
    expect(text.startsWith('# Committee on Environment and Public Works')).toBe(true);
    expect(text).toContain('**systemCode:** ssev00');
    expect(text).toContain('Clean Air and Nuclear Safety');
  });

  it('falls back to libraryOfCongressName when officialName is absent', () => {
    const text = textOf(
      formatCommittees({
        committee: {
          systemCode: 'xxxx00',
          history: [{ libraryOfCongressName: 'Old Committee Name' }],
        },
      }),
    );
    expect(text.startsWith('# Old Committee Name')).toBe(true);
  });

  it('prefers the direct name field when present', () => {
    const text = textOf(
      formatCommittees({
        committee: {
          name: 'Judiciary Committee',
          history: [{ officialName: 'Former Name' }],
        },
      }),
    );
    expect(text.startsWith('# Judiciary Committee')).toBe(true);
    // The detail body still includes all fields — the heading just picks the best label.
    expect(text).toContain('**name:** Judiciary Committee');
  });

  it('omits the heading when no committee name is available anywhere', () => {
    const text = textOf(
      formatCommittees({
        committee: { systemCode: 'xxxx99' },
      }),
    );
    expect(text.startsWith('#')).toBe(false);
    expect(text).toContain('**systemCode:** xxxx99');
  });

  it('keeps the existing list behavior for the list operation', () => {
    const text = textOf(
      formatCommittees({
        data: [
          {
            name: 'Energy and Natural Resources Committee',
            systemCode: 'sseg00',
            chamber: 'Senate',
          },
        ],
        pagination: { count: 1, nextOffset: null },
      }),
    );
    expect(text).toContain('### 1.');
    expect(text).toContain('Energy and Natural Resources Committee');
  });
});

describe('pagination header', () => {
  it('shows the total count and next offset when present', () => {
    const text = textOf(
      formatDailyRecord({
        data: [{ volumeNumber: 172, issueNumber: '68', issueDate: '2026-04-17' }],
        pagination: { count: 42, nextOffset: 20 },
      }),
    );
    expect(text).toContain('**42 results**');
    expect(text).toContain('next offset: 20');
  });

  it('omits the next-offset hint when nextOffset is null', () => {
    const text = textOf(
      formatDailyRecord({
        data: [],
        pagination: { count: 0, nextOffset: null },
      }),
    );
    expect(text).toContain('**0 results**');
    expect(text).not.toContain('next offset');
  });
});

describe('shared renderers preserved (regression)', () => {
  it('renderBillItem still drives enacted laws formatting', () => {
    const text = textOf(
      formatLaws({
        data: [
          {
            congress: 118,
            type: 'HR',
            number: '1',
            title: 'Lower Energy Costs Act',
            latestAction: { actionDate: '2024-01-02', text: 'Became Public Law.' },
          },
        ],
        pagination: { count: 1, nextOffset: null },
      }),
    );
    expect(text).toContain('HR 1: Lower Energy Costs Act');
    expect(text).toContain('**Latest Action:** 2024-01-02 — Became Public Law.');
  });

  it('renderMemberItem still drives member list formatting', () => {
    const text = textOf(
      formatMembers({
        data: [
          {
            bioguideId: 'S000148',
            name: 'Schumer, Charles E.',
            party: 'D',
            state: 'NY',
          },
        ],
        pagination: { count: 1, nextOffset: null },
      }),
    );
    expect(text).toContain('Schumer, Charles E.');
    expect(text).toContain('**ID:** S000148');
    expect(text).toContain('**Party:** D');
  });

  it('formatNominations renders detail with citation heading + description + meta', () => {
    const text = textOf(
      formatNominations({
        nomination: {
          citation: 'PN123',
          description: 'Nominee description',
          congress: 119,
          nominationType: { isCivilian: true },
          partNumber: '01',
        },
      }),
    );
    expect(text).toContain('# PN123');
    expect(text).toContain('Nominee description');
    expect(text).toContain('**Congress:** 119');
    expect(text).toContain('**Type:** Civilian');
  });

  it('formatNominations list renders nominationType as readable label, not nested object', () => {
    const text = textOf(
      formatNominations({
        data: [
          { citation: 'PN851-1', nominationType: { isCivilian: true }, congress: 119 },
          { citation: 'PN907-4', nominationType: { isMilitary: true }, congress: 119 },
        ],
        pagination: { count: 2, nextOffset: null },
      }),
    );
    expect(text).toContain('### 1. PN851-1');
    expect(text).toContain('**Type:** Civilian');
    expect(text).toContain('### 2. PN907-4');
    expect(text).toContain('**Type:** Military');
    expect(text).not.toContain('isCivilian');
    expect(text).not.toContain('isMilitary');
  });

  it('formatNominations renders empty results correctly (partitioned-form hint is now in enrichment notice)', () => {
    const text = textOf(
      formatNominations({
        data: [],
        pagination: { count: 0, nextOffset: null },
      }),
    );
    expect(text).toContain('**0 results**');
    expect(text).toContain('No matching results');
  });
});

describe('formatNominations sub-resources (issue #26)', () => {
  it('renders nomination action rows with date, text, and metadata — not bare "Nomination"', () => {
    /** Real payload from /nomination/119/851-1/actions. */
    const text = textOf(
      formatNominations({
        data: [
          {
            actionCode: 'S05310',
            actionDate: '2026-05-19',
            text: 'Confirmed by the Senate by Yea-Nay Vote. 52 - 38. Record Vote Number: 127.',
            type: 'Floor',
          },
        ],
        pagination: { count: 12, nextOffset: 5 },
      }),
    );
    expect(text).toContain('2026-05-19');
    expect(text).toContain('Confirmed by the Senate');
    expect(text).toContain('**Type:** Floor');
    expect(text).toContain('**Action Code:** S05310');
    expect(text).not.toMatch(/### 1\. Nomination$/m);
  });

  it('renders nomination committee rows with name, activities, and metadata', () => {
    /** Real payload from /nomination/119/851-1/committees. */
    const text = textOf(
      formatNominations({
        data: [
          {
            activities: [
              { date: '2026-04-30T19:28:22Z', name: 'Reported By' },
              { date: '2026-03-25T14:15:00Z', name: 'Hearings By (full committee)' },
            ],
            chamber: 'Senate',
            name: 'Judiciary Committee',
            systemCode: 'ssju00',
            type: 'Standing',
            url: 'https://api.congress.gov/v3/committee/senate/ssju00?format=json',
          },
        ],
        pagination: { count: 1, nextOffset: null },
      }),
    );
    expect(text).toContain('### 1. Judiciary Committee');
    expect(text).toContain('**Code:** ssju00');
    expect(text).toContain('**Chamber:** Senate');
    expect(text).toContain('**Type:** Standing');
    expect(text).toContain('**Activities:**');
    expect(text).toContain('2026-04-30 — Reported By');
    expect(text).not.toMatch(/### 1\. Nomination$/m);
  });

  it('renders nominee rows with full name and ordinal/state', () => {
    /** Real payload from /nomination/119/851-1/nominees/1. */
    const text = textOf(
      formatNominations({
        data: [
          { firstName: 'Sheria', lastName: 'Clarke', middleName: 'Akins', ordinal: 1, state: 'SC' },
        ],
        pagination: { count: 1, nextOffset: null },
      }),
    );
    expect(text).toContain('### 1. Sheria Akins Clarke');
    expect(text).toContain('**Ordinal:** 1');
    expect(text).toContain('**State:** SC');
    expect(text).not.toMatch(/### 1\. Nomination$/m);
  });

  it('renders nomination hearing rows by citation/number with chamber and date', () => {
    /** Documented shape from /nomination/{c}/{n}/hearings (data sparse upstream). */
    const text = textOf(
      formatNominations({
        data: [
          {
            chamber: 'Senate',
            citation: 'S.Hrg. 119-42',
            congress: 119,
            date: '2026-03-25',
            jacketNumber: 12345,
            number: 42,
            partNumber: '1',
          },
        ],
        pagination: { count: 1, nextOffset: null },
      }),
    );
    expect(text).toContain('### 1. S.Hrg. 119-42');
    expect(text).toContain('**Chamber:** Senate');
    expect(text).toContain('**Date:** 2026-03-25');
    expect(text).toContain('**Jacket:** 12345');
  });
});

describe('empty paginated pages (issue #28)', () => {
  it('disambiguates an empty page past the end from "0 total"', () => {
    /** Real shape: bill HR 6047 has 10 actions; offset=10 returns empty. */
    const text = textOf(
      formatBills({
        data: [],
        pagination: { count: 10, nextOffset: null },
      }),
    );
    expect(text).toContain('**10 results**');
    expect(text).toContain('Page is empty');
    expect(text).toContain('past the end of 10 total items');
  });

  it('omits the page-empty hint when total is 0', () => {
    const text = textOf(formatBills({ data: [], pagination: { count: 0, nextOffset: null } }));
    expect(text).toContain('**0 results**');
    expect(text).not.toContain('Page is empty');
  });
});

describe('Senate roll vote pointer rendering (issue #62)', () => {
  /**
   * Real row from /bill/117/hr/3684/actions as Congress.gov serves it — `recordedVotes`
   * only. `congressgov_bill_lookup` adds `rollVote` before rendering; a row without one
   * renders exactly as it did before pointers existed.
   */
  const billSenateAction = {
    actionDate: '2021-08-10',
    recordedVotes: [
      {
        chamber: 'Senate',
        congress: 117,
        date: '2021-08-10T15:51:57Z',
        rollNumber: 314,
        sessionNumber: 1,
        url: 'https://www.senate.gov/legislative/LIS/roll_call_votes/vote1171/vote_117_1_00314.xml',
      },
    ],
    sourceSystem: { name: 'Senate' },
    text: 'Passed Senate with an amendment by Yea-Nay Vote. 69 - 30. Record Vote Number: 314.',
    type: 'Floor',
  };
  const billRow = {
    congress: 117,
    type: 'HR',
    number: '3684',
    title: 'Infrastructure Investment and Jobs Act',
    latestAction: {
      actionDate: '2021-11-15',
      actionTime: '16:42:00',
      text: 'Became Public Law No: 117-58.',
    },
    url: 'https://api.congress.gov/v3/bill/117/hr/3684?format=json',
  };

  it('renders a bill action row byte-identically', () => {
    expect(
      textOf(formatBills({ data: [billSenateAction], pagination: { count: 1, nextOffset: null } })),
    ).toBe(
      '**1 result**\n\n### 1. 2021-08-10 — Passed Senate with an amendment by Yea-Nay Vote. 69 - 30. Record Vote Number: 314.\n**Type:** Floor | **Source:** Senate\n\n\n**recordedVotes** (1):\n- chamber: Senate, congress: 117, date: 2021-08-10T15:51:57Z, rollNumber: 314, sessionNumber: 1, url: https://www.senate.gov/legislative/LIS/roll_call_votes/vote1171/vote_117_1_00314.xml',
    );
  });

  it('renders a bill latest action byte-identically on list rows and detail', () => {
    expect(
      textOf(formatBills({ data: [billRow], pagination: { count: 1, nextOffset: null } })),
    ).toBe(
      '**1 result**\n\n### 1. HR 3684: Infrastructure Investment and Jobs Act\n**Congress:** 117\n**Latest Action:** 2021-11-15 — Became Public Law No: 117-58. — actionTime: 16:42:00\n**URL:** https://api.congress.gov/v3/bill/117/hr/3684?format=json',
    );
    expect(textOf(formatBills({ bill: billRow }))).toBe(
      '# HR 3684: Infrastructure Investment and Jobs Act\n**Congress:** 117\n**Latest Action:** 2021-11-15 — Became Public Law No: 117-58. — actionTime: 16:42:00\n\n**url:** https://api.congress.gov/v3/bill/117/hr/3684?format=json',
    );
  });

  it('renders a multi-part parent nomination with no latest action as before', () => {
    /** Real record from /nomination/119/730 — the parent carries no activity. */
    const parent = {
      authorityDate: '2026-01-13',
      citation: 'PN730',
      congress: 119,
      description:
        'Ademola Adewale-Sadik, of New York, to be United States Director of the African Development Bank for a term of five years, vice Oren E. Whyche-Shaw.',
      nominationType: { isCivilian: true },
      number: 730,
      partNumber: '00',
      receivedDate: '2026-01-13',
      updateDate: '2026-01-14T12:00:38Z',
    };
    const expected =
      '# PN730\nAdemola Adewale-Sadik, of New York, to be United States Director of the African Development Bank for a term of five years, vice Oren E. Whyche-Shaw.\n**Congress:** 119 | **Type:** Civilian | **Part Number:** 00 | **Received:** 2026-01-13 | **Authority Date:** 2026-01-13 | **Updated:** 2026-01-14T12:00:38Z\n\n_This is a parent nomination. Individual nominees and confirmation actions live on partitioned children (e.g. `PN851-1`, `PN851-2`). Use the partitioned form for `actions`, `committees`, `hearings`, or `nominees`._';
    expect(textOf(formatNominations({ nomination: parent }))).toBe(expected);
    expect(textOf(formatNominations({ nomination: { ...parent, latestAction: null } }))).toBe(
      expected,
    );
  });

  const rollVote = { chamber: 'senate', congress: 119, session: 2, voteNumber: 225 };
  const confirmed = {
    actionDate: '2026-08-07',
    text: 'Confirmed by the Senate by Yea-Nay Vote. 51 - 47. Record Vote Number: 225.',
  };
  const pointerLine =
    '**Senate Roll Vote:** congressgov_roll_votes chamber=senate, congress=119, session=2, voteNumber=225';

  it('renders an action row’s pointer as one line, never as a fall-through field', () => {
    const text = textOf(
      formatNominations({
        data: [{ actionCode: 'S05310', ...confirmed, type: 'Floor', rollVote }],
        pagination: { count: 15, nextOffset: 1 },
      }),
    );
    expect(text).toBe(
      `**15 results** | next offset: 1\n\n### 1. 2026-08-07 — ${confirmed.text}\n**Type:** Floor | **Action Code:** S05310\n${pointerLine}`,
    );
  });

  it('renders a latest action’s pointer beneath it on list rows and detail', () => {
    const latestLines = `**Latest Action:** 2026-08-07 — ${confirmed.text}\n${pointerLine}`;
    const list = textOf(
      formatNominations({
        data: [{ citation: 'PN730-2', congress: 119, latestAction: { ...confirmed, rollVote } }],
        pagination: { count: 1, nextOffset: null },
      }),
    );
    expect(list).toBe(`**1 result**\n\n### 1. PN730-2\n**Congress:** 119\n${latestLines}`);
    const detail = textOf(
      formatNominations({
        nomination: {
          citation: 'PN730-2',
          congress: 119,
          latestAction: { ...confirmed, rollVote },
        },
      }),
    );
    expect(detail).toBe(`# PN730-2\n**Congress:** 119\n${latestLines}`);
  });

  it('keeps an unnamed latest-action field on the action line, the pointer beneath', () => {
    const text = textOf(
      formatNominations({
        nomination: {
          citation: 'PN730-2',
          latestAction: { ...confirmed, actionTime: '16:42:00', rollVote },
        },
      }),
    );
    expect(text).toContain(
      `**Latest Action:** 2026-08-07 — ${confirmed.text} — actionTime: 16:42:00\n${pointerLine}`,
    );
    expect(text).not.toContain('rollVote');
  });
});

describe('bill action roll vote pointer rendering (issue #102)', () => {
  /** Real row from /bill/117/hr/3684/actions — House passage, Roll no. 369. */
  const houseAction = {
    actionCode: 'H41610',
    actionDate: '2021-11-05',
    actionTime: '23:27:28',
    recordedVotes: [
      {
        chamber: 'House',
        congress: 117,
        date: '2021-11-06T03:27:28Z',
        rollNumber: 369,
        sessionNumber: 1,
        url: 'https://clerk.house.gov/evs/2021/roll369.xml',
      },
    ],
    sourceSystem: { code: 2, name: 'House floor actions' },
    text: 'On motion that the House agree to the Senate amendment Agreed to by the Yeas and Nays: 228 - 206 (Roll no. 369). (consideration: CR H6230-6231)',
    type: 'ResolvingDifferences',
    rollVote: { chamber: 'house', congress: 117, session: 1, voteNumber: 369 },
  };

  it('labels a House pointer with its chamber and keeps the recorded vote beneath', () => {
    expect(
      textOf(formatBills({ data: [houseAction], pagination: { count: 101, nextOffset: 1 } })),
    ).toBe(
      '**101 results** | next offset: 1\n\n### 1. 2021-11-05 — On motion that the House agree to the Senate amendment Agreed to by the Yeas and Nays: 228 - 206 (Roll no. 369). (consideration: CR H6230-6231)\n**Type:** ResolvingDifferences | **Action Code:** H41610 | **Source:** House floor actions (code 2)\n**House Roll Vote:** congressgov_roll_votes chamber=house, congress=117, session=1, voteNumber=369\n\n**actionTime:** 23:27:28\n\n**recordedVotes** (1):\n- chamber: House, congress: 117, date: 2021-11-06T03:27:28Z, rollNumber: 369, sessionNumber: 1, url: https://clerk.house.gov/evs/2021/roll369.xml',
    );
  });

  it('labels a Senate pointer on a bill action as a Senate roll vote', () => {
    const text = textOf(
      formatBills({
        data: [
          {
            actionDate: '2021-08-10',
            text: 'Passed Senate with an amendment by Yea-Nay Vote. 69 - 30. Record Vote Number: 314.',
            type: 'Floor',
            rollVote: { chamber: 'senate', congress: 117, session: 1, voteNumber: 314 },
          },
        ],
        pagination: { count: 1, nextOffset: null },
      }),
    );
    expect(text).toContain(
      '**Senate Roll Vote:** congressgov_roll_votes chamber=senate, congress=117, session=1, voteNumber=314',
    );
    expect(text).not.toContain('House Roll Vote');
  });
});

describe('formatCommittees and formatMembers detail characterization (#167)', () => {
  it('renders committee detail without a Members section when members is absent', () => {
    const text = textOf(
      formatCommittees({
        committee: {
          systemCode: 'hsju00',
          isCurrent: false,
          type: 'Standing',
          history: [{ officialName: 'Committee on the Judiciary' }],
        },
      }),
    );
    expect(text).toContain('# Committee on the Judiciary');
    expect(text).toContain('**systemCode:** hsju00');
    expect(text).not.toContain('**Members');
  });

  it('renders member detail without a Committees section when committees is absent', () => {
    const text = textOf(
      formatMembers({
        member: {
          bioguideId: 'O000167',
          directOrderName: 'Barack Obama',
          state: 'Illinois',
          currentMember: false,
          terms: [{ chamber: 'Senate', startYear: 2005, endYear: 2008 }],
        },
      }),
    );
    expect(text).toContain('# Barack Obama');
    expect(text).toContain('**ID:** O000167');
    expect(text).toContain('**Currently Serving:** false');
    expect(text).not.toContain('**Committees');
  });
});

describe('formatCommittees — committee.members rendering (#167)', () => {
  it('renders committee members with role, rank, chamber, party, state, bioguideId, escaping, and unnamed fields', () => {
    const text = textOf(
      formatCommittees({
        committee: {
          systemCode: 'jsec00',
          isCurrent: true,
          type: 'Joint',
          history: [{ officialName: 'Joint Economic Committee' }],
          members: [
            {
              bioguideId: 'S001183',
              name: 'David Schweikert',
              party: 'R',
              state: 'AZ',
              chamber: 'house',
              rank: 1,
              role: 'chair',
            },
            {
              bioguideId: 'H001076',
              name: 'Margaret *Wood* [Hassan]',
              party: 'D',
              state: 'NH',
              chamber: 'senate',
              role: 'ranking member',
              note: 'seniority tie',
            },
            {
              bioguideId: 'A000375',
              name: 'Jodey C. Arrington',
              party: 'R',
              state: 'TX',
              chamber: 'house',
              rank: 2,
            },
          ],
        },
      }),
    );
    expect(text).toContain('# Joint Economic Committee');
    expect(text).toContain('**Members (3):**');
    expect(text).toContain('- David Schweikert (R-AZ, house, ID: S001183, rank 1, chair)');
    expect(text).toContain(
      '- Margaret \\*Wood\\* \\[Hassan\\] (D-NH, senate, ID: H001076, ranking member) — note: seniority tie',
    );
    expect(text).toContain('- Jodey C. Arrington (R-TX, house, ID: A000375, rank 2)');
    expect(text).not.toContain('**members** (3):');
  });

  it('renders an explicit empty Members section when members is []', () => {
    const text = textOf(
      formatCommittees({
        committee: {
          systemCode: 'hsju00',
          isCurrent: true,
          history: [{ officialName: 'Committee on the Judiciary' }],
          members: [],
        },
      }),
    );
    expect(text).toContain('**Members (0):** None');
  });
});

describe('formatMembers — member.committees rendering (#167)', () => {
  it('renders committees and House subcommittees with parentSystemCode, rank, role, escaping, and unnamed fields', () => {
    const text = textOf(
      formatMembers({
        member: {
          bioguideId: 'F000466',
          directOrderName: 'Brian K. Fitzpatrick',
          state: 'Pennsylvania',
          currentMember: true,
          committees: [
            {
              systemCode: 'hlig00',
              name: 'Permanent Select Committee on *Intelligence*',
              rank: 2,
            },
            {
              systemCode: 'hlig01',
              name: 'Central Intelligence Agency',
              parentSystemCode: 'hlig00',
              rank: 1,
              role: 'chair',
              extraNote: 'subcommittee lead',
            },
          ],
        },
      }),
    );
    expect(text).toContain('**Committees (2):**');
    expect(text).toContain('- Permanent Select Committee on \\*Intelligence\\* (hlig00, rank 2)');
    expect(text).toContain(
      '- Central Intelligence Agency (hlig01, parent: hlig00, rank 1, chair) — extraNote: subcommittee lead',
    );
    expect(text).not.toContain('**committees** (2):');
  });

  it('renders an explicit empty Committees section when an in-roster member has committees: []', () => {
    const text = textOf(
      formatMembers({
        member: {
          bioguideId: 'P000197',
          directOrderName: 'Nancy Pelosi',
          state: 'California',
          currentMember: true,
          committees: [],
        },
      }),
    );
    expect(text).toContain('**Committees (0):** None');
  });
});
