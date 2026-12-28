/**
 * @fileoverview Tests for Senate vote rendering in formatVotes — list, detail, and
 * members views, plus the chamber dispatch that keeps House payloads on the House
 * renderers.
 * @module tests/mcp-server/tools/senate-votes.format.test
 */

import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { formatVotes } from '@/mcp-server/tools/format-helpers.js';
import {
  computePartyTotals,
  parseRollCallVote,
  parseVoteMenu,
} from '@/services/senate-lis/parse.js';

const render = (result: Record<string, unknown>) => formatVotes(result)[0]!.text;
const fixture = (name: string) =>
  readFileSync(new URL(`../../services/senate-lis/fixtures/${name}`, import.meta.url), 'utf8');

describe('formatVotes — Senate list', () => {
  const text = render({
    chamber: 'senate',
    data: [
      {
        chamber: 'senate',
        voteNumber: 339,
        issue: 'H.R. 10545',
        result: 'Passed',
        question: 'On Passage of the Bill',
        voteDate: '21-Dec',
        yeas: 85,
        nays: 11,
        title: 'H.R. 10545; A bill making further continuing appropriations.',
      },
      {
        chamber: 'senate',
        voteNumber: 336,
        issue: 'H.R. 82',
        result: 'Rejected',
        question: 'On the Amendment',
        measure: 'S.Amdt. 3331',
        voteDate: '20-Dec',
        yeas: 34,
        nays: 62,
        title: 'Crapo Amdt. No. 3331.',
      },
    ],
    pagination: { count: 339, nextOffset: 20 },
  });

  it('renders the pagination header and per-vote headings', () => {
    expect(text).toContain('**339 results** | next offset: 20');
    expect(text).toContain('### 1. Vote 339: H.R. 10545 — Passed');
    expect(text).toContain('**Date:** 21-Dec | **Yeas:** 85 | **Nays:** 11');
  });

  it('appends the amendment measure to the question', () => {
    expect(text).toContain('### 2. Vote 336: H.R. 82 — Rejected');
    expect(text).toContain('**Question:** On the Amendment (S.Amdt. 3331)');
  });
});

describe('formatVotes — Senate list dates', () => {
  const listRow = (row: Record<string, unknown>) =>
    render({
      chamber: 'senate',
      data: [{ chamber: 'senate', voteNumber: 292, yeas: 85, nays: 11, ...row }],
      pagination: { count: 1, nextOffset: null },
    });

  it('leads with the resolved date and keeps the menu form beside it', () => {
    expect(listRow({ voteDate: '01-Jan', voteDateIso: '2021-01-01' })).toContain(
      '**Date:** 2021-01-01 (01-Jan) | **Yeas:** 85 | **Nays:** 11',
    );
  });

  it('renders the menu date alone when no date could be resolved', () => {
    expect(listRow({ voteDate: '01-Jan' })).toContain(
      '**Date:** 01-Jan | **Yeas:** 85 | **Nays:** 11',
    );
  });

  it('renders the resolved date alone when the menu published none', () => {
    expect(listRow({ voteDateIso: '2021-01-01' })).toContain(
      '**Date:** 2021-01-01 | **Yeas:** 85 | **Nays:** 11',
    );
  });

  it('omits the date entirely when the row carries neither', () => {
    const text = listRow({});
    expect(text).toContain('**Yeas:** 85 | **Nays:** 11');
    expect(text).not.toContain('**Date:**');
  });
});

describe('formatVotes — Senate detail', () => {
  const text = render({
    chamber: 'senate',
    vote: {
      chamber: 'senate',
      congress: 118,
      session: 2,
      voteNumber: 1,
      voteDate: 'January 8, 2024, 05:27 PM',
      question: 'On the Cloture Motion',
      voteQuestionText: 'On the Cloture Motion PN1020',
      voteTitle: 'Motion to Invoke Cloture: John A. Kazen',
      voteResultText: 'Cloture Motion Agreed to (73-15)',
      majorityRequirement: '1/2',
      count: { yeas: 73, nays: 15, present: 0, absent: 12 },
      document: {
        congress: 118,
        type: 'PN',
        number: '1020',
        name: 'PN1020',
        title: 'John A. Kazen, of Texas',
      },
      voteDocumentText: 'John A. Kazen, of Texas',
      partyTotals: [
        { party: 'R', yea: 25, nay: 15, present: 0, notVoting: 9 },
        { party: 'D', yea: 45, nay: 0, present: 0, notVoting: 3 },
        { party: 'I', yea: 3, nay: 0, present: 0, notVoting: 0 },
      ],
    },
  });

  it('renders heading, question, tally, and party totals', () => {
    expect(text).toContain('# Senate Vote 1 — Cloture Motion Agreed to (73-15)');
    expect(text).toContain('**Question:** On the Cloture Motion PN1020');
    expect(text).toContain('**Tally:** Yea 73 · Nay 15 · Present 0 · Not Voting 12');
    expect(text).toContain('- **R:** Yea 25, Nay 15, Present 0, Not Voting 9');
  });

  it('renders the document reference, its name standing for the type and number it composes', () => {
    expect(text).toContain('**Document:** PN1020 — John A. Kazen, of Texas');
  });

  it('suppresses the matter narrative when it just repeats the document title', () => {
    /** "John A. Kazen, of Texas" appears once (in the Document line), not again as a
     * trailing paragraph. */
    expect(text.match(/John A\. Kazen, of Texas/g)).toHaveLength(1);
  });

  it('renders the amendment block for amendment votes', () => {
    const amdText = render({
      chamber: 'senate',
      vote: {
        chamber: 'senate',
        voteNumber: 336,
        voteResultText: 'Amendment Rejected (34-62, 3/5 majority required)',
        count: { yeas: 34, nays: 62, present: 0, absent: 4 },
        amendment: {
          number: 'S.Amdt. 3331',
          toDocumentNumber: 'H.R. 82',
          purpose: 'To delay the repeal of the Government pension offset.',
        },
      },
    });
    expect(amdText).toContain('**Amendment:** S.Amdt. 3331 to H.R. 82');
    expect(amdText).toContain('**Purpose:** To delay the repeal of the Government pension offset.');
  });
});

describe('formatVotes — every field of a single-matter Senate document and amendment', () => {
  const detail = (fields: Record<string, unknown>) =>
    render({
      chamber: 'senate',
      vote: {
        chamber: 'senate',
        congress: 116,
        session: 2,
        voteNumber: 292,
        count: { yeas: 81, nays: 13, present: 0, absent: 6 },
        ...fields,
      },
    });
  const lineOf = (text: string, label: string) =>
    text.split('\n').find((line) => line.startsWith(`**${label}:**`));
  /** 116/2 vote 292's document, as the LIS record publishes it. */
  const ndaa = {
    congress: 116,
    type: 'H.R.',
    number: '6395',
    name: 'H.R. 6395',
    title:
      'To authorize appropriations for fiscal year 2021 for military activities of the Department of Defense, and for other purposes.',
    shortTitle: 'National Defense Authorization Act for Fiscal Year 2021',
  };

  it('keeps the short title beside the title, and states a congress equal to the vote’s once', () => {
    const text = detail({ document: ndaa });
    expect(lineOf(text, 'Document')).toBe(
      `**Document:** H.R. 6395 — ${ndaa.title} — shortTitle: National Defense Authorization Act for Fiscal Year 2021`,
    );
    expect(text).toContain('**Congress:** 116 | **Session:** 2');
    expect(text.match(/116/g)).toHaveLength(1);
    expect(text.match(/H\.R\. 6395/g)).toHaveLength(1);
  });

  it('names a document congress that differs from the vote’s, and a short title alone', () => {
    expect(
      lineOf(detail({ document: { congress: 115, name: 'PN7', title: 'A nominee' } }), 'Document'),
    ).toBe('**Document:** PN7 — A nominee — congress: 115');
    expect(lineOf(detail({ document: { name: 'H.R. 1', shortTitle: 'Short' } }), 'Document')).toBe(
      '**Document:** H.R. 1 — shortTitle: Short',
    );
  });

  it('states a short title equal to the title once', () => {
    const text = detail({ document: { name: 'S.J.Res. 1', title: 'Same', shortTitle: 'Same' } });
    expect(lineOf(text, 'Document')).toBe('**Document:** S.J.Res. 1 — Same');
    expect(text.match(/Same/g)).toHaveLength(1);
  });

  it('keeps the type and number beside a name they do not compose, and a field no curation names', () => {
    expect(
      lineOf(
        detail({ document: { type: 'S.', number: '5', name: 'S. 6', docSentinel: 'D-SENTINEL' } }),
        'Document',
      ),
    ).toBe('**Document:** S. 6 — type: S., number: 5, docSentinel: D-SENTINEL');
  });

  it('leaves out the matter narrative when it repeats the short title', () => {
    const text = detail({ document: ndaa, voteDocumentText: ndaa.shortTitle });
    expect(lineOf(text, 'Document')).toContain(`shortTitle: ${ndaa.shortTitle}`);
    expect(text.match(/National Defense Authorization Act for Fiscal Year 2021/g)).toHaveLength(1);
  });

  it('names each amendment in the chain an amendment amends, then the measure it ends at', () => {
    /** 111/2 vote 246, as the LIS record publishes it. */
    const text = detail({
      amendment: {
        number: 'S.Amdt. 4677',
        toAmendmentNumber: 'S.Amdt. 4674',
        toDocumentNumber: 'H.R. 3081',
        toDocumentShortTitle:
          'Department of State, Foreign Operations, and Related Programs Appropriations Act, 2010',
        purpose: 'To extend funding at the level provided until February 4, 2011.',
      },
      voteDocumentText: 'To extend funding at the level provided until February 4, 2011.',
    });
    expect(text).toContain(
      '\n**Amendment:** S.Amdt. 4677 to S.Amdt. 4674 to H.R. 3081 — Department of State, Foreign Operations, and Related Programs Appropriations Act, 2010\n**Purpose:** To extend funding at the level provided until February 4, 2011.',
    );
    expect(text.match(/To extend funding/g)).toHaveLength(1);
    expect(text).not.toContain('toAmendmentNumber');

    expect(
      lineOf(
        detail({
          amendment: {
            number: 'S.Amdt. 2358',
            toAmendmentNumber: 'S.Amdt. 2355',
            toAmendmentToAmendmentNumber: 'S.Amdt. 2327',
            toDocumentNumber: 'H.R. 2669',
            amdSentinel: 'A-SENTINEL',
          },
        }),
        'Amendment',
      ),
    ).toBe(
      '**Amendment:** S.Amdt. 2358 to S.Amdt. 2355 to S.Amdt. 2327 to H.R. 2669 — amdSentinel: A-SENTINEL',
    );
  });
});

describe('formatVotes — Senate members', () => {
  const text = render({
    chamber: 'senate',
    data: [
      { chamber: 'senate', memberFull: 'Baldwin (D-WI)', voteCast: 'Yea' },
      { chamber: 'senate', memberFull: 'Barrasso (R-WY)', voteCast: 'Not Voting' },
      /** Fallback path: no pre-formatted memberFull. */
      {
        chamber: 'senate',
        firstName: 'Jane',
        lastName: 'Smith',
        party: 'D',
        state: 'CA',
        voteCast: 'Nay',
      },
    ],
    vote: {
      chamber: 'senate',
      voteNumber: 1,
      congress: 118,
      session: 2,
      voteQuestionText: 'On the Cloture Motion PN1020',
      voteResultText: 'Cloture Motion Agreed to (73-15)',
    },
    pagination: { count: 100, nextOffset: 3 },
  });

  it('renders the vote-context header and member range', () => {
    expect(text).toContain('# Senate Vote 1 — 118th Congress, session 2');
    expect(text).toContain('**On the Cloture Motion PN1020** — Cloture Motion Agreed to (73-15)');
    expect(text).toContain('**Members 1–3 of 100** · next offset: 3');
  });

  it('renders each position, using the pre-formatted label or the name fallback', () => {
    expect(text).toContain('- Baldwin (D-WI) → Yea');
    expect(text).toContain('- Barrasso (R-WY) → Not Voting');
    expect(text).toContain('- Jane Smith (D-CA) → Nay');
  });

  it('writes the congress as an English ordinal in the header (issue #94)', () => {
    const header = render({
      chamber: 'senate',
      data: [{ chamber: 'senate', memberFull: 'Baldwin (D-WI)', voteCast: 'Yea' }],
      vote: { chamber: 'senate', voteNumber: 7, congress: 102, session: 2 },
      pagination: { count: 100, nextOffset: 1 },
    });
    expect(header).toContain('# Senate Vote 7 — 102nd Congress, session 2');
    expect(header).not.toContain('102th');
  });

  it('renders no filter line on an unfiltered roster', () => {
    expect(text).not.toContain('Filter');
  });
});

describe('formatVotes — filtered Senate rosters (issue #102)', () => {
  const vote = {
    chamber: 'senate',
    voteNumber: 1,
    congress: 118,
    session: 2,
    voteQuestionText: 'On the Cloture Motion PN1020',
    voteResultText: 'Cloture Motion Agreed to (73-15)',
  };
  const king = {
    chamber: 'senate',
    memberFull: 'King (I-ME)',
    firstName: 'Angus',
    lastName: 'King',
    party: 'I',
    state: 'ME',
    voteCast: 'Yea',
    lisMemberId: 'S363',
  };

  it('names the filter and how many of the roster’s positions it matched', () => {
    const text = render({
      chamber: 'senate',
      data: [king],
      vote,
      pagination: { count: 2, nextOffset: 1 },
      memberFilter: { party: 'I', rosterCount: 100 },
    });
    expect(text).toContain('**Filter:** party=I — matches 2 of 100 member positions');
    expect(text).toContain('**Members 1–1 of 2** · next offset: 1');
    expect(text).toContain('- King (I-ME) → Yea');
  });

  it('says no position matched — not that none was recorded — when the filter matches nothing', () => {
    const text = render({
      chamber: 'senate',
      data: [],
      vote,
      pagination: { count: 0, nextOffset: null },
      memberFilter: { stateCode: 'ZZ', rosterCount: 100 },
    });
    expect(text).toContain('**Filter:** stateCode=ZZ — matches 0 of 100 member positions');
    expect(text).toContain('_No member position on this roll call matches the filter._');
    expect(text).not.toContain('No member positions recorded');
  });

  it('counts the matching positions when a filtered page runs past its end', () => {
    const text = render({
      chamber: 'senate',
      data: [],
      vote,
      pagination: { count: 2, nextOffset: null },
      memberFilter: { stateCode: 'ME', rosterCount: 100 },
    });
    expect(text).toContain(
      '_Page is empty — offset is past the end of 2 matching member positions._',
    );
  });
});

describe('formatVotes — Senate votes served from Voteview (issue #90)', () => {
  /** 119th Congress, session 2, vote 256 as Voteview publishes it: a date, no timestamp or document. */
  const voteviewVote = {
    chamber: 'senate',
    congress: 119,
    session: 2,
    voteNumber: 256,
    voteDateIso: '2026-09-30',
    question: 'On the Nomination',
    voteResult: 'Nomination Confirmed',
    voteDocumentText: 'Keith Sonderling, of Florida, to be Secretary of Labor',
    majorityRequirement: '1/2',
    issue: 'PN1129',
    count: { yeas: 47, nays: 41, present: 0, absent: 12 },
  };

  it('dates the detail from voteDateIso and adds the Issue line, each rendered once', () => {
    const text = render({
      chamber: 'senate',
      vote: {
        ...voteviewVote,
        partyTotals: [{ party: 'R', yea: 47, nay: 0, present: 0, notVoting: 6 }],
      },
    });
    expect(text).toContain('# Senate Vote 256 — Nomination Confirmed');
    expect(text).toContain('**Question:** On the Nomination');
    expect(text).toContain(
      '**Congress:** 119 | **Session:** 2 | **Date:** 2026-09-30 | **Majority Required:** 1/2 | **Issue:** PN1129',
    );
    expect(text).toContain('**Tally:** Yea 47 · Nay 41 · Present 0 · Not Voting 12');
    expect(text).toContain('\n\nKeith Sonderling, of Florida, to be Secretary of Labor');
    expect(text.match(/2026-09-30/g)).toHaveLength(1);
    expect(text.match(/PN1129/g)).toHaveLength(1);
    expect(text).not.toContain('**voteDateIso:**');
    expect(text).not.toContain('**issue:**');
  });

  it('leaves the Issue line out when Voteview names no measure', () => {
    const { issue: _issue, majorityRequirement: _majority, ...sparse } = voteviewVote;
    const text = render({ chamber: 'senate', vote: sparse });
    expect(text).toContain('**Congress:** 119 | **Session:** 2 | **Date:** 2026-09-30\n');
    expect(text).not.toContain('Issue');
  });

  it('names each senator from Voteview with party-state, position, and bioguide ID', () => {
    const text = render({
      chamber: 'senate',
      data: [
        {
          chamber: 'senate',
          name: 'CANTWELL, Maria E.',
          party: 'D',
          state: 'WA',
          voteCast: 'Nay',
          bioguideId: 'C000127',
        },
        {
          chamber: 'senate',
          name: 'KING, Angus Stanley, Jr.',
          party: 'I',
          state: 'ME',
          voteCast: 'Nay',
          bioguideId: 'K000383',
        },
        /** A row with no party: Voteview's party code is outside the ones this server maps. */
        { chamber: 'senate', name: 'SMITH, Jane', state: 'CA', voteCast: 'Yea' },
      ],
      vote: voteviewVote,
      pagination: { count: 100, nextOffset: 3 },
    });
    expect(text).toContain('# Senate Vote 256 — 119th Congress, session 2');
    expect(text).toContain('**On the Nomination** — Nomination Confirmed');
    expect(text).toContain('- CANTWELL, Maria E. (D-WA) → Nay — bioguideId: C000127');
    expect(text).toContain('- KING, Angus Stanley, Jr. (I-ME) → Nay — bioguideId: K000383');
    expect(text).toMatch(/^- SMITH, Jane \(CA\) → Yea$/m);
    /** The vote's Voteview-only fields reach the members view too. */
    expect(text).toContain('2026-09-30');
    expect(text).toContain('PN1129');
  });

  it('keeps a Voteview row without a name identifiable by its bioguide ID', () => {
    const text = render({
      chamber: 'senate',
      data: [
        { chamber: 'senate', party: 'D', state: 'WA', voteCast: 'Nay', bioguideId: 'C000127' },
      ],
      vote: voteviewVote,
      pagination: { count: 1, nextOffset: null },
    });
    expect(text).toContain('- ? (D-WA) → Nay — bioguideId: C000127');
  });
});

describe('formatVotes — LIS-shaped Senate records render as before (issue #90)', () => {
  it('dates an LIS detail from its timestamp, with no Issue line', () => {
    const text = render({
      chamber: 'senate',
      vote: {
        chamber: 'senate',
        congress: 118,
        session: 2,
        voteNumber: 1,
        voteDate: 'January 8, 2024, 05:27 PM',
        voteResultText: 'Cloture Motion Agreed to (73-15)',
        majorityRequirement: '1/2',
        count: { yeas: 73, nays: 15, present: 0, absent: 12 },
      },
    });
    expect(text).toContain(
      '**Congress:** 118 | **Session:** 2 | **Date:** January 8, 2024, 05:27 PM | **Majority Required:** 1/2\n',
    );
    expect(text).not.toContain('Issue');
  });

  it('names an LIS row by its member ID when it carries no name', () => {
    const text = render({
      chamber: 'senate',
      data: [{ chamber: 'senate', lisMemberId: 'S354', party: 'D', state: 'WI', voteCast: 'Yea' }],
      vote: { chamber: 'senate', voteNumber: 1, congress: 118, session: 2 },
      pagination: { count: 1, nextOffset: null },
    });
    expect(text).toMatch(/^- S354 \(D-WI\) → Yea$/m);
  });

  it('keeps the member ID beside an LIS row named by first and last name', () => {
    const text = render({
      chamber: 'senate',
      data: [
        {
          chamber: 'senate',
          firstName: 'Tammy',
          lastName: 'Baldwin',
          party: 'D',
          state: 'WI',
          voteCast: 'Yea',
          lisMemberId: 'S354',
        },
      ],
      vote: { chamber: 'senate', voteNumber: 1, congress: 118, session: 2 },
      pagination: { count: 1, nextOffset: null },
    });
    expect(text).toContain('- Tammy Baldwin (D-WI) → Yea — lisMemberId: S354');
  });
});

describe('formatVotes — chamber dispatch', () => {
  it('keeps a House detail (no chamber marker) on the House renderer', () => {
    const text = render({
      vote: { rollCallNumber: 42, voteQuestion: 'On Passage', result: 'Passed', congress: 119 },
    });
    expect(text).toContain('# Roll 42 — Passed');
    expect(text).not.toContain('Senate Vote');
  });
});

describe('formatVotes — parsed Senate identifiers on content[] (issue #133)', () => {
  it('renders billType, billNumber, amendmentType, and amendmentNumber on list, detail, and members', () => {
    const identifiers = {
      billType: 'hr',
      billNumber: 1,
      amendmentType: 'samdt',
      amendmentNumber: 2814,
    };
    const listText = render({
      chamber: 'senate',
      data: [
        {
          chamber: 'senate',
          voteNumber: 363,
          issue: 'H.R. 1',
          measure: 'S.Amdt. 2814',
          yeas: 99,
          nays: 1,
          ...identifiers,
        },
      ],
      pagination: { count: 1, nextOffset: null },
    });
    const detailText = render({
      chamber: 'senate',
      vote: {
        chamber: 'senate',
        congress: 119,
        session: 1,
        voteNumber: 363,
        count: { yeas: 99, nays: 1, present: 0, absent: 0 },
        ...identifiers,
      },
    });
    const membersText = render({
      chamber: 'senate',
      data: [{ chamber: 'senate', memberFull: 'Baldwin (D-WI)', voteCast: 'Yea' }],
      vote: { chamber: 'senate', congress: 119, session: 1, voteNumber: 363, ...identifiers },
      pagination: { count: 1, nextOffset: null },
    });
    for (const output of [listText, detailText, membersText]) {
      expect(output).toContain('**billType:** hr');
      expect(output).toContain('**billNumber:** 1');
      expect(output).toContain('**amendmentType:** samdt');
      expect(output).toContain('**amendmentNumber:** 2814');
      expect(output).not.toContain('nominationNumber');
    }
  });

  it('renders nominationNumber on list, detail, and members', () => {
    const listText = render({
      chamber: 'senate',
      data: [
        {
          chamber: 'senate',
          voteNumber: 379,
          issue: 'PN12-24',
          yeas: 49,
          nays: 46,
          nominationNumber: 'PN12-24',
        },
      ],
      pagination: { count: 1, nextOffset: null },
    });
    const detailText = render({
      chamber: 'senate',
      vote: {
        chamber: 'senate',
        congress: 119,
        session: 1,
        voteNumber: 379,
        count: { yeas: 49, nays: 46, present: 0, absent: 5 },
        nominationNumber: 'PN12-24',
      },
    });
    const membersText = render({
      chamber: 'senate',
      data: [{ chamber: 'senate', memberFull: 'Baldwin (D-WI)', voteCast: 'Nay' }],
      vote: {
        chamber: 'senate',
        congress: 119,
        session: 1,
        voteNumber: 379,
        nominationNumber: 'PN12-24',
      },
      pagination: { count: 1, nextOffset: null },
    });
    for (const output of [listText, detailText, membersText]) {
      expect(output).toContain('**nominationNumber:** PN12-24');
      expect(output).not.toContain('billType');
    }
  });
});

describe('formatVotes — Senate bioguideId and NOMINATE scores on content[] (issues #134, #145)', () => {
  const vote = { chamber: 'senate', congress: 119, session: 1, voteNumber: 363 };

  it('renders bioguideId and NOMINATE scores (including 0 and negatives) on LIS and Voteview rows', () => {
    const text = render({
      chamber: 'senate',
      data: [
        {
          chamber: 'senate',
          memberFull: 'Tuberville (R-AL)',
          firstName: 'Tommy',
          lastName: 'Tuberville',
          party: 'R',
          state: 'AL',
          voteCast: 'Yea',
          lisMemberId: 'S412',
          bioguideId: 'T000278',
          nominateDim1: 0.936,
          nominateDim2: -0.352,
        },
        {
          chamber: 'senate',
          name: 'ZERO, Pat',
          party: 'I',
          state: 'ME',
          voteCast: 'Present',
          bioguideId: 'Z000001',
          nominateDim1: 0,
          nominateDim2: -0.1,
        },
        {
          chamber: 'senate',
          memberFull: 'Barkley (I-MN)',
          firstName: 'Dean',
          lastName: 'Barkley',
          party: 'I',
          state: 'MN',
          voteCast: 'Yea',
          lisMemberId: 'S280',
          bioguideId: 'B001237',
        },
      ],
      vote,
      pagination: { count: 3, nextOffset: null },
      memberFilter: { bioguideId: 'T000278', rosterCount: 100 },
    });

    expect(text).toContain('**Filter:** bioguideId=T000278 — matches 3 of 100 member positions');
    expect(text).toContain(
      '- Tuberville (R-AL) → Yea — firstName: Tommy, lisMemberId: S412, bioguideId: T000278, nominateDim1: 0.936, nominateDim2: -0.352',
    );
    expect(text).toContain(
      '- ZERO, Pat (I-ME) → Present — bioguideId: Z000001, nominateDim1: 0, nominateDim2: -0.1',
    );
    expect(text).toMatch(
      /^- Barkley \(I-MN\) → Yea — firstName: Dean, lisMemberId: S280, bioguideId: B001237$/m,
    );
  });
});

describe('formatVotes — single-matter LIS votes render unchanged (issue #149)', () => {
  const menuRows = parseVoteMenu(fixture('menu.xml'));
  const { vote, members } = parseRollCallVote(fixture('vote-amendment.xml'));

  it('renders the parsed list rows of an amendment vote and a cloture vote exactly', () => {
    expect(
      render({
        chamber: 'senate',
        data: menuRows.slice(2),
        pagination: { count: 4, nextOffset: null },
      }),
    ).toBe(
      [
        '**4 results**',
        '',
        '### 1. Vote 336: H.R. 82 — Rejected',
        '**Question:** On the Amendment (S.Amdt. 3331)',
        '**Date:** 2024-12-20 (20-Dec) | **Yeas:** 34 | **Nays:** 62',
        'Crapo Amdt. No. 3331; To delay the repeal of the Government pension offset and windfall elimination provisions until additional changes are made to offset any negative impacts on the actuarial balance of the Social Security Trust Funds.',
        '',
        '**billType:** hr',
        '**billNumber:** 82',
        '**amendmentType:** samdt',
        '**amendmentNumber:** 3331',
        '',
        '### 2. Vote 1: PN1020 — Agreed to',
        '**Question:** On the Cloture Motion',
        '**Date:** 2024-01-08 (08-Jan) | **Yeas:** 73 | **Nays:** 15',
        'Motion to Invoke Cloture: John A. Kazen to be U.S. District Judge for the Southern District of Texas',
        '',
        '**nominationNumber:** PN1020',
      ].join('\n'),
    );
  });

  it('renders the parsed record of a single-amendment vote exactly', () => {
    expect(
      render({ chamber: 'senate', vote: { ...vote, partyTotals: computePartyTotals(members) } }),
    ).toBe(
      [
        '# Senate Vote 336 — Amendment Rejected (34-62, 3/5 majority required)',
        '**Question:** On the Amendment S.Amdt. 3331 to H.R. 82 (No short title on file)',
        '**Title:** Crapo Amdt. No. 3331',
        '**Congress:** 118 | **Session:** 2 | **Date:** December 20, 2024, 11:39 PM | **Majority Required:** 3/5',
        '',
        '**Tally:** Yea 2 · Nay 4 · Present 0 · Not Voting 0',
        '',
        '**Party Totals** _(derived from the roster)_:',
        '- **D:** Yea 0, Nay 4, Present 0, Not Voting 0',
        '- **R:** Yea 2, Nay 0, Present 0, Not Voting 0',
        '',
        '**Document:** S.Amdt.',
        '',
        '**Amendment:** S.Amdt. 3331 to H.R. 82 — No short title on file',
        '**Purpose:** To delay the repeal of the Government pension offset and windfall elimination provisions until additional changes are made to offset any negative impacts on the actuarial balance of the Social Security Trust Funds.',
        '',
        '**modifyDate:** December 21, 2024, 12:15 AM',
        '**billType:** hr',
        '**billNumber:** 82',
        '**amendmentType:** samdt',
        '**amendmentNumber:** 3331',
      ].join('\n'),
    );
  });
});

describe('formatVotes — matters of Senate votes on several at once (issue #149)', () => {
  const listOf = (rows: Record<string, unknown>[]) =>
    render({ chamber: 'senate', data: rows, pagination: { count: rows.length, nextOffset: null } });
  const matterLines = (text: string, prefix: string) =>
    text.split('\n').filter((line) => line.startsWith(`- ${prefix}`));

  it('lists each en bloc matter of 119/1 vote 522 once, its shared question and result stated once', () => {
    const [row, neighbour] = parseVoteMenu(fixture('menu-119-1-en-bloc.xml'));
    const text = listOf([row!, neighbour!]);
    expect(text).toContain('### 1. Vote 522 — Rejected\n**Question:** On the Cloture Motion\n');
    expect(text).toContain('\n**Matters** (48):\n- PN25-28 — nominationNumber: PN25-28\n');
    expect(matterLines(text, 'PN')).toEqual(
      row!.matters!.map((m) => `- ${m.issue} — nominationNumber: ${m.issue}`),
    );
    const row522 = text.split('\n\n### 2. ')[0]!;
    expect(row522.match(/On the Cloture Motion/g)).toHaveLength(1);
    expect(row522.match(/Rejected/g)).toHaveLength(1);
    expect(text).not.toContain('**matters**');
    expect(text).not.toContain('issue: PN');
    /** The neighbouring single-matter row carries no matters block. */
    expect(text.match(/\*\*Matters\*\*/g)).toHaveLength(1);
  });

  it('lists each nested measure of 106/2 vote 199 with its parsed identifiers', () => {
    const row = parseVoteMenu(fixture('menu-106-2-measures.xml')).find(
      (r) => r.voteNumber === 199,
    )!;
    const text = listOf([row]);
    expect(text).toContain('### 1. Vote 199: H.R. 4810 — Rejected\n**Question:** On the Motion\n');
    expect(text).toContain(
      [
        '**Matters** (2):',
        '- S.Amdt. 3864 — billType: hr, billNumber: 4810, amendmentType: samdt, amendmentNumber: 3864',
        '- S.Amdt. 3865 — billType: hr, billNumber: 4810, amendmentType: samdt, amendmentNumber: 3865',
      ].join('\n'),
    );
    expect(text.match(/S\.Amdt\. 3864/g)).toHaveLength(1);
    expect(text).not.toContain('**matters**');
  });

  it('renders a matter’s own question or result where it differs from the row’s', () => {
    const text = listOf([
      {
        chamber: 'senate',
        voteNumber: 9,
        yeas: 50,
        nays: 49,
        question: 'On the Nomination',
        result: 'Confirmed',
        matters: [
          {
            issue: 'PN1',
            question: 'On the Nomination',
            result: 'Confirmed',
            nominationNumber: 'PN1',
          },
          {
            issue: 'PN2',
            question: 'On the Nomination',
            result: 'Rejected',
            nominationNumber: 'PN2',
          },
        ],
      },
    ]);
    expect(text).toContain(
      '- PN1 — nominationNumber: PN1\n- PN2 — result: Rejected, nominationNumber: PN2',
    );
  });

  it('lists each document of the 116/1 vote 179 record with its title and identifiers', () => {
    const { vote, members } = parseRollCallVote(fixture('vote-116-1-en-bloc.xml'));
    const text = render({
      chamber: 'senate',
      vote: { ...vote, partyTotals: computePartyTotals(members) },
    });
    expect(text).toContain(
      '\n**Matters** (20):\n- S.J.Res. 48 — A joint resolution providing for congressional disapproval of the proposed transfer to the United Arab Emirates certain defense articles and services. — billType: sjres, billNumber: 48\n',
    );
    const lines = matterLines(text, 'S.J.Res.');
    expect(lines).toHaveLength(20);
    vote.matters!.forEach((matter, i) => {
      expect(lines[i]).toBe(
        `- ${matter.document!.name} — ${matter.document!.title} — billType: sjres, billNumber: ${matter.billNumber}`,
      );
    });
    /** Each document's congress is the vote's, stated once in the header. */
    expect(text).toContain('**Congress:** 116 | **Session:** 1');
    expect(text).not.toContain('congress: 116');
    expect(text).not.toContain('**matters**');
    expect(text).not.toContain('**Document:**');
  });

  const record199 = () => parseRollCallVote(fixture('vote-106-2-measures.xml'));
  const toBill =
    'A bill to provide for reconciliation pursuant to section 103(a)(1) of the concurrent resolution on the budget for fiscal year 2001. Marriage Tax Penalty Relief Reconciliation Act of 2000';
  const lines199 = [
    '**Matters** (3):',
    `- S.Amdt. 3864 to H.R. 4810 — ${toBill} — purpose: To amend the Internal Revenue Code of 1986 to provide marriage tax relief by adjusting the standard deduction, 15-percent and 28-percent rate brackets, and earned income credit, and for other purposes. — billType: hr, billNumber: 4810, amendmentType: samdt, amendmentNumber: 3864`,
    `- S.Amdt. 3865 to S.Amdt. 3863 to H.R. 4810 — ${toBill} — purpose: To strike sunset provision. — billType: hr, billNumber: 4810, amendmentType: samdt, amendmentNumber: 3865`,
    `- H.R. 4810 — A bill to provide for reconciliation pursuant to section 103(a)(1) of the concurrent resolution on the budget for fiscal year 2001. — shortTitle: ${toBill} — billType: hr, billNumber: 4810`,
  ].join('\n');

  it('lists the two amendments and the bill of the 106/2 vote 199 record, every field once', () => {
    const { vote, members } = record199();
    const text = render({
      chamber: 'senate',
      vote: { ...vote, partyTotals: computePartyTotals(members) },
    });
    expect(text).toContain(lines199);
    expect(text).not.toContain('**matters**');
    expect(text).not.toContain('**Amendment:**');
  });

  it('lists the same matters beside a members page of 106/2 vote 199', () => {
    const { vote, members } = record199();
    const text = render({
      chamber: 'senate',
      vote,
      data: members.slice(0, 1),
      pagination: { count: members.length, nextOffset: 1 },
    });
    expect(text).toContain(lines199);
    expect(text.match(/\*\*Matters\*\*/g)).toHaveLength(1);
    expect(text).not.toContain('**matters**');
    expect(text).toContain('**Members 1–1 of 4** · next offset: 1');
  });

  it('names each amendment the matters of the 110/1 vote 262 record amend', () => {
    const { vote } = parseRollCallVote(fixture('vote-110-1-measures.xml'));
    expect(matterLines(render({ chamber: 'senate', vote }), 'S.Amdt.')).toEqual([
      '- S.Amdt. 2356 to S.Amdt. 2327 to H.R. 2669 — College Cost Reduction Act of 2007 — purpose: Relative to I. Lewis "Scooter" Libby. — billType: hr, billNumber: 2669, amendmentType: samdt, amendmentNumber: 2356',
      '- S.Amdt. 2358 to S.Amdt. 2355 to S.Amdt. 2327 to H.R. 2669 — purpose: Relative to illegal aliens qualifying for Social Security benefits. — billType: hr, billNumber: 2669, amendmentType: samdt, amendmentNumber: 2358',
    ]);
  });

  it('names a document congress that differs from the vote’s', () => {
    const text = render({
      chamber: 'senate',
      vote: {
        chamber: 'senate',
        congress: 116,
        session: 1,
        voteNumber: 1,
        count: { yeas: 1, nays: 0, present: 0, absent: 0 },
        matters: [
          {
            document: { congress: 115, type: 'PN', number: '7', name: 'PN7' },
            nominationNumber: 'PN7',
          },
          { document: { type: 'PN', number: '8' }, nominationNumber: 'PN8' },
          /** A name the type and number don't compose keeps them beside it. */
          { document: { type: 'S.', number: '5', name: 'S. 6' } },
        ],
      },
    });
    expect(text).toContain(
      '**Matters** (3):\n- PN7 — congress: 115 — nominationNumber: PN7\n- PN 8 — nominationNumber: PN8\n- S. 6 — type: S., number: 5',
    );
  });

  it('keeps a matter field no curation names, at the matter, document, and amendment level', () => {
    const text = render({
      chamber: 'senate',
      vote: {
        chamber: 'senate',
        congress: 119,
        session: 1,
        voteNumber: 1,
        count: { yeas: 1, nays: 0, present: 0, absent: 0 },
        matters: [
          {
            document: { name: 'S. 1', docSentinel: 'D-SENTINEL' },
            amendment: { number: 'S.Amdt. 1', amdSentinel: 'A-SENTINEL' },
            matterSentinel: 'M-SENTINEL',
          },
          { amendment: { number: 'S.Amdt. 2' } },
        ],
      },
    });
    expect(text).toContain(
      '- S. 1 — docSentinel: D-SENTINEL · S.Amdt. 1 — amdSentinel: A-SENTINEL — matterSentinel: M-SENTINEL\n- S.Amdt. 2',
    );
  });

  it('renders every matter of an en bloc row and record past the largest published (107)', () => {
    const numbers = Array.from({ length: 150 }, (_, i) => i + 1);
    const listText = listOf([
      {
        chamber: 'senate',
        voteNumber: 1,
        yeas: 50,
        nays: 49,
        question: 'On the Nomination',
        result: 'Confirmed',
        matters: numbers.map((n) => ({
          issue: `PN${n}`,
          question: 'On the Nomination',
          result: 'Confirmed',
          nominationNumber: `PN${n}`,
        })),
      },
    ]);
    expect(matterLines(listText, 'PN')).toEqual(
      numbers.map((n) => `- PN${n} — nominationNumber: PN${n}`),
    );
    const detailText = render({
      chamber: 'senate',
      vote: {
        chamber: 'senate',
        congress: 119,
        session: 1,
        voteNumber: 1,
        count: { yeas: 50, nays: 49, present: 0, absent: 1 },
        matters: numbers.map((n) => ({
          document: {
            congress: 119,
            type: 'PN',
            number: `${n}`,
            name: `PN${n}`,
            title: `Nominee ${n}`,
          },
          nominationNumber: `PN${n}`,
        })),
      },
    });
    expect(matterLines(detailText, 'PN')).toEqual(
      numbers.map((n) => `- PN${n} — Nominee ${n} — nominationNumber: PN${n}`),
    );
  });
});

describe('formatVotes — the vote that broke a Senate tie', () => {
  const record274 = () => parseRollCallVote(fixture('vote-115-2-tie-breaker.xml'));

  it('names who broke the 115/2 vote 274 tie under its tally', () => {
    const { vote, members } = record274();
    const text = render({
      chamber: 'senate',
      vote: { ...vote, partyTotals: computePartyTotals(members) },
    });
    expect(text).toContain(
      '\n**Tally:** Yea 2 · Nay 2 · Present 0 · Not Voting 0\n**Tie Breaker:** Vice President → Yea\n',
    );
    expect(text.match(/Vice President → Yea/g)).toHaveLength(1);
    expect(text).not.toContain('tieBreaker');
  });

  it('names it once above a members page of the same vote', () => {
    const { vote, members } = record274();
    const text = render({
      chamber: 'senate',
      vote,
      data: members.slice(0, 1),
      pagination: { count: members.length, nextOffset: 1 },
    });
    expect(text).toContain('**Tie Breaker:** Vice President → Yea');
    expect(text.match(/Vice President → Yea/g)).toHaveLength(1);
    expect(text).not.toContain('tieBreaker');
  });

  it('renders the half a record publishes, and no line for a vote with no tie-breaker', () => {
    const vote = {
      chamber: 'senate',
      congress: 115,
      session: 2,
      voteNumber: 274,
      count: { yeas: 2, nays: 2, present: 0, absent: 0 },
    };
    expect(
      render({ chamber: 'senate', vote: { ...vote, tieBreaker: { byWhom: 'Vice President' } } }),
    ).toMatch(/^\*\*Tie Breaker:\*\* Vice President$/m);
    expect(render({ chamber: 'senate', vote })).not.toContain('Tie Breaker');
  });
});

describe('formatVotes — House list characterization and Voteview enrichment (issues #165, #166)', () => {
  /** Characterization: pin existing House list row rendering before enrichment changes. */
  it('characterizes pre-change House list row rendering without question, title, or member position', () => {
    const text = render({
      data: [
        {
          congress: 119,
          identifier: 11912025145,
          legislationNumber: '1',
          legislationType: 'HR',
          legislationUrl: 'https://www.congress.gov/bill/119/house-bill/1',
          result: 'Passed',
          rollCallNumber: 145,
          sessionNumber: 1,
          sourceDataURL: 'https://clerk.house.gov/evs/2025/roll145.xml',
          startDate: '2025-05-22T06:54:00-04:00',
          updateDate: '2025-06-24T08:41:05-04:00',
          url: 'https://api.congress.gov/v3/house-vote/119/1/145',
          voteType: 'Yea-and-Nay',
        },
      ],
      pagination: { count: 362, nextOffset: 1 },
    });
    expect(text).toBe(
      [
        '**362 results** | next offset: 1',
        '',
        '### 1. Roll 145: HR 1 — Passed',
        '**Congress:** 119 | **Session:** 1 | **Type:** Yea-and-Nay | **Date:** 2025-05-22T06:54:00-04:00 | **ID:** 11912025145 | **Updated:** 2025-06-24T08:41:05-04:00',
        '**Legislation URL:** https://www.congress.gov/bill/119/house-bill/1',
        '**URL:** https://api.congress.gov/v3/house-vote/119/1/145',
        '**Source Data URL:** https://clerk.house.gov/evs/2025/roll145.xml',
      ].join('\n'),
    );
  });

  it('renders House list question, title, voteCast, and party tallies cleanly without raw fall-through', () => {
    const text = render({
      data: [
        {
          congress: 119,
          rollCallNumber: 145,
          sessionNumber: 1,
          legislationType: 'HR',
          legislationNumber: '1',
          result: 'Passed',
          voteType: 'Yea-and-Nay',
          question: 'On Passage',
          title: 'One Big Beautiful Act',
          voteCast: 'Nay',
          partyYeas: 215,
          partyNays: 2,
        },
        {
          congress: 119,
          rollCallNumber: 383,
          sessionNumber: 2,
          result: 'Failed',
          voteCast: 'Not Voting',
          partyYeas: 0,
          partyNays: 0,
        },
      ],
      pagination: { count: 2, nextOffset: null },
    });
    expect(text).toContain('**Question:** On Passage');
    expect(text).toContain('One Big Beautiful Act');
    expect(text).toContain('**Vote Cast:** Nay | **Party Tally:** 215 Yea, 2 Nay');
    expect(text).toContain('**Vote Cast:** Not Voting | **Party Tally:** 0 Yea, 0 Nay');
    expect(text).not.toContain('**question:**');
    expect(text).not.toContain('**title:**');
    expect(text).not.toContain('**voteCast:**');
    expect(text).not.toContain('**partyYeas:**');
    expect(text).not.toContain('**partyNays:**');
  });

  it('renders Senate list voteCast and party tallies cleanly without raw fall-through', () => {
    const text = render({
      chamber: 'senate',
      data: [
        {
          chamber: 'senate',
          voteNumber: 5,
          issue: 'S.J.Res. 98',
          result: 'Agreed to',
          question: 'On the Motion to Discharge',
          voteDate: '08-Jan',
          voteDateIso: '2026-01-08',
          yeas: 52,
          nays: 47,
          title: 'Venezuela war powers joint resolution',
          voteCast: 'Yea',
          partyYeas: 5,
          partyNays: 47,
        },
      ],
      pagination: { count: 1, nextOffset: null },
    });
    expect(text).toContain('**Vote Cast:** Yea | **Party Tally:** 5 Yea, 47 Nay');
    expect(text).not.toContain('**voteCast:**');
    expect(text).not.toContain('**partyYeas:**');
    expect(text).not.toContain('**partyNays:**');
  });
});
