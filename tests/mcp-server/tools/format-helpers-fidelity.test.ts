/**
 * @fileoverview Output-fidelity coverage for `format-helpers`: the public/private
 * law citation on enacted-law list rows, complete detail rendering with no silent
 * field omission or value truncation, and inline-emphasis boundary whitespace in
 * the HTML→Markdown converter.
 *
 * Resolves cyanheads/congressgov-mcp-server#45, #50, #51.
 *
 * @module tests/mcp-server/tools/format-helpers-fidelity.test
 */

import { describe, expect, it } from 'vitest';

import {
  formatBills,
  formatCommittees,
  formatCrsReports,
  formatHearings,
  formatLaws,
  formatMembers,
  formatNominations,
  formatSummaries,
  formatVotes,
} from '@/mcp-server/tools/format-helpers.js';
import { windowSummaryPage } from '@/mcp-server/tools/summary-window.js';

/** Extract the single text block from a formatter result. */
function textOf(blocks: Array<{ type: 'text'; text: string }>): string {
  expect(blocks).toHaveLength(1);
  expect(blocks[0]?.type).toBe('text');
  return blocks[0]!.text;
}

// ── Fixtures ────────────────────────────────────────────────────────

/** `count` consecutive two-year House terms starting in 1987. */
function houseTerms(count: number): Record<string, unknown>[] {
  return Array.from({ length: count }, (_, i) => ({
    chamber: 'House of Representatives',
    congress: 100 + i,
    startYear: String(1987 + i * 2),
    endYear: String(1989 + i * 2),
    memberType: 'Representative',
    stateName: 'California',
    partyName: 'Democratic',
  }));
}

/** Member `get` payload with the sub-objects the detail renderer historically dropped. */
const memberDetailFixture: Record<string, unknown> = {
  bioguideId: 'P000197',
  directOrderName: 'Nancy Pelosi',
  invertedOrderName: 'Pelosi, Nancy',
  honorificName: 'Ms.',
  partyName: 'Democratic',
  state: 'California',
  district: 11,
  currentMember: true,
  birthYear: '1940',
  updateDate: '2026-05-01T00:00:00Z',
  addressInformation: {
    officeAddress: '1236 Longworth House Office Building',
    city: 'Washington',
    district: 'DC',
    zipCode: 20515,
    phoneNumber: '(202) 225-4965',
  },
  previousNames: [
    {
      directOrderName: 'Nancy P. Pelosi',
      invertedOrderName: 'Pelosi, Nancy P.',
      startDate: '1987-06-02T00:00:00Z',
      endDate: '1991-01-03T00:00:00Z',
    },
    {
      directOrderName: 'Nancy Patricia Pelosi',
      invertedOrderName: 'Pelosi, Nancy Patricia',
      startDate: '1991-01-03T00:00:00Z',
      endDate: '2003-01-07T00:00:00Z',
    },
    {
      directOrderName: 'Nancy D. Pelosi',
      invertedOrderName: 'Pelosi, Nancy D.',
      startDate: '2003-01-07T00:00:00Z',
      endDate: '2013-01-03T00:00:00Z',
    },
  ],
  officialWebsiteUrl: 'https://pelosi.house.gov',
  terms: houseTerms(20),
  partyHistory: [{ partyName: 'Democratic', partyAbbreviation: 'D', startYear: 1987 }],
  leadership: Array.from({ length: 12 }, (_, i) => ({
    type: i % 2 === 0 ? 'Speaker of the House' : 'Minority Leader',
    congress: 110 + i,
  })),
  sponsoredLegislation: { count: 132, url: 'https://api.congress.gov/v3/member/P000197/sponsored' },
  cosponsoredLegislation: {
    count: 2410,
    url: 'https://api.congress.gov/v3/member/P000197/cosponsored',
  },
  url: 'https://api.congress.gov/v3/member/P000197?format=json',
};

/** A real Congress.gov related-material title, long enough to trip the old inline cap. */
const LONG_RELATED_TITLE =
  'An original bill to authorize appropriations for fiscal year 2027 for military activities of the Department of Defense, for military construction, and for defense activities of the Department of Energy, to prescribe military personnel strengths for such fiscal year, and for other purposes.';

// ── Characterization: behavior held across the fidelity fixes ────────

describe('characterization — member detail structure', () => {
  const text = textOf(formatMembers({ member: memberDetailFixture }));

  it('keeps the name heading and identity metadata', () => {
    expect(text.startsWith('# Nancy Pelosi')).toBe(true);
    expect(text).toContain('**ID:** P000197');
    expect(text).toContain('**Party:** Democratic');
    expect(text).toContain('**State:** California');
    expect(text).toContain('**District:** 11');
    expect(text).toContain('**Currently Serving:** true');
    expect(text).toContain('**Birth Year:** 1940');
    expect(text).toContain('**Honorific:** Ms.');
  });

  it('keeps the curated terms, party-history, leadership, and legislation blocks', () => {
    expect(text).toContain('**Terms (20):**');
    expect(text).toContain('**Party History:**');
    expect(text).toContain('- Democratic (1987)');
    expect(text).toContain('**Leadership Roles (12):**');
    expect(text).toContain('- Speaker of the House — Congress 110');
    expect(text).toContain('**Legislation:** 132 sponsored, 2410 cosponsored');
    expect(text).toContain('**URL:** https://api.congress.gov/v3/member/P000197?format=json');
  });
});

describe('characterization — htmlToMarkdown structure', () => {
  const text = textOf(
    formatSummaries({
      data: [
        {
          actionDate: '2026-08-04',
          actionDesc: 'Introduced in House',
          text: '<p>First paragraph with <strong>bold</strong> and a <a href="https://www.congress.gov/">link</a>.</p><p>Second paragraph &amp; an entity.</p>',
          bill: { congress: 119, type: 'HR', number: '322', title: 'Sample Act' },
        },
      ],
      pagination: { count: 1, nextOffset: null },
    }),
  );

  it('preserves paragraph breaks, emphasis markers, links, and decoded entities', () => {
    expect(text).toContain('**bold**');
    expect(text).toContain('[link](https://www.congress.gov/)');
    expect(text).toContain('Second paragraph & an entity.');
    expect(text).toContain('First paragraph');
    expect(text).not.toContain('<p>');
    expect(text).not.toContain('&amp;');
  });
});

describe('characterization — law list rows keep bill identity', () => {
  const text = textOf(
    formatLaws({
      data: [
        {
          congress: 118,
          type: 'S',
          number: '3764',
          originChamber: 'Senate',
          title: 'United States Commission on International Religious Freedom Reauthorization Act',
          latestAction: { actionDate: '2024-09-30', text: 'Became Public Law No: 118-90.' },
          updateDate: '2024-10-01T00:00:00Z',
          url: 'https://api.congress.gov/v3/law/118/pub/90?format=json',
          laws: [{ number: '118-90', type: 'Public Law' }],
        },
      ],
      pagination: { count: 1, nextOffset: null },
    }),
  );

  it('renders the bill heading, chamber, latest action, and URL', () => {
    expect(text).toContain(
      '### 1. S 3764: United States Commission on International Religious Freedom Reauthorization Act',
    );
    expect(text).toContain('**Congress:** 118 | **Chamber:** Senate');
    expect(text).toContain('**Latest Action:** 2024-09-30 — Became Public Law No: 118-90.');
    expect(text).toContain('**URL:** https://api.congress.gov/v3/law/118/pub/90?format=json');
  });
});

// ── #45 — law citation on list rows ─────────────────────────────────

describe('#45 — enacted-laws list renders the public/private law citation', () => {
  it('renders the public law citation on a list row', () => {
    const text = textOf(
      formatLaws({
        data: [
          {
            congress: 118,
            type: 'S',
            number: '3764',
            title: 'Reauthorization Act of 2024',
            laws: [{ number: '118-90', type: 'Public Law' }],
          },
        ],
        pagination: { count: 1, nextOffset: null },
      }),
    );
    expect(text).toContain('**Law:** Public Law 118-90');
  });

  it('renders the private law citation on a list row', () => {
    const text = textOf(
      formatLaws({
        data: [
          {
            congress: 118,
            type: 'HR',
            number: '1234',
            title: 'For the relief of a named individual',
            laws: [{ number: '118-3', type: 'Private Law' }],
          },
        ],
        pagination: { count: 1, nextOffset: null },
      }),
    );
    expect(text).toContain('**Law:** Private Law 118-3');
  });

  it('joins multiple citations and tolerates a missing type', () => {
    const text = textOf(
      formatLaws({
        data: [
          {
            congress: 118,
            type: 'HR',
            number: '9',
            title: 'Two-Law Act',
            laws: [{ number: '118-1', type: 'Public Law' }, { number: '118-2' }],
          },
        ],
        pagination: { count: 1, nextOffset: null },
      }),
    );
    expect(text).toContain('**Law:** Public Law 118-1, 118-2');
  });

  it('omits the citation line when the row carries no laws', () => {
    const text = textOf(
      formatLaws({
        data: [{ congress: 118, type: 'HR', number: '5', title: 'Not Yet Enacted Act' }],
        pagination: { count: 1, nextOffset: null },
      }),
    );
    expect(text).not.toContain('**Law:**');
  });

  it('renders the citation on bill list rows that carry laws too', () => {
    const text = textOf(
      formatBills({
        data: [
          {
            congress: 118,
            type: 'HR',
            number: '1',
            title: 'Enacted Bill Act',
            laws: [{ number: '118-42', type: 'Public Law' }],
          },
        ],
        pagination: { count: 1, nextOffset: null },
      }),
    );
    expect(text).toContain('**Law:** Public Law 118-42');
  });

  it('still renders the citation on the law detail view', () => {
    const text = textOf(
      formatLaws({
        law: {
          congress: 118,
          type: 'S',
          number: '3764',
          title: 'Reauthorization Act of 2024',
          laws: [{ number: '118-90', type: 'Public Law' }],
        },
      }),
    );
    expect(text).toContain('**Law:** Public Law 118-90');
  });
});

// ── #50 — no silent omission or truncation in detail output ─────────

describe('#50 — member detail carries every upstream field', () => {
  const text = textOf(formatMembers({ member: memberDetailFixture }));

  it('renders addressInformation', () => {
    expect(text).toContain('1236 Longworth House Office Building');
    expect(text).toContain('(202) 225-4965');
    expect(text).toContain('20515');
  });

  it('renders every previous name', () => {
    expect(text).toContain('Nancy P. Pelosi');
    expect(text).toContain('Nancy Patricia Pelosi');
    expect(text).toContain('Nancy D. Pelosi');
  });

  it('renders fields the curated header never named', () => {
    expect(text).toContain('https://pelosi.house.gov');
  });

  it('renders all 20 terms rather than the last five', () => {
    for (const term of houseTerms(20)) {
      expect(text).toContain(`${term.startYear as string}–${term.endYear as string}`);
    }
    expect(text).not.toContain('earlier_');
  });

  it('renders all 12 leadership roles', () => {
    expect(text).toContain('Congress 110');
    expect(text).toContain('Congress 121');
    expect(text).not.toContain('more_');
  });
});

describe('#50 — curated sub-collection rows keep the fields the curation never names', () => {
  /** Live shape: a term row carries congress, district, memberType, and stateCode
   * alongside the four fields the curated line spells out. Redistricting moves
   * `district` between terms, so it is not recoverable from the header's value. */
  const termFixture = {
    chamber: 'House of Representatives',
    congress: 100,
    district: 5,
    endYear: 1989,
    memberType: 'Representative',
    startYear: 1987,
    stateCode: 'CA',
    stateName: 'California',
  };

  it('renders the term fields the curated line never names', () => {
    const text = textOf(
      formatMembers({
        member: { bioguideId: 'P000197', district: 11, terms: [termFixture] },
      }),
    );
    expect(text).toContain('House of Representatives, 1987–1989, California');
    expect(text).toContain('congress: 100');
    expect(text).toContain('district: 5');
    expect(text).toContain('memberType: Representative');
    expect(text).toContain('stateCode: CA');
  });

  it('renders the party-history fields the curated line never names', () => {
    const text = textOf(
      formatMembers({
        member: {
          bioguideId: 'M000355',
          partyHistory: [{ partyAbbreviation: 'R', partyName: 'Republican', startYear: 1985 }],
        },
      }),
    );
    expect(text).toContain('- Republican (1985)');
    expect(text).toContain('partyAbbreviation: R');
  });

  it('renders the nominee sub-resource URL the curated line never names', () => {
    const text = textOf(
      formatNominations({
        nomination: {
          citation: 'PN730-2',
          nominees: [
            {
              nomineeCount: 1,
              ordinal: 1,
              organization: 'Federal Labor Relations Authority',
              positionTitle: 'General Counsel of the Federal Labor Relations Authority',
              url: 'https://api.congress.gov/v3/nomination/119/730-2/1?format=json',
            },
          ],
        },
      }),
    );
    expect(text).toContain('Ord 1 — 1 nominee(s) — Federal Labor Relations Authority');
    expect(text).toContain('https://api.congress.gov/v3/nomination/119/730-2/1?format=json');
  });

  it('adds no suffix when the curated line already names every field', () => {
    const text = textOf(
      formatMembers({
        member: { bioguideId: 'M000355', leadership: [{ congress: 114, type: 'Majority Leader' }] },
      }),
    );
    expect(text).toContain('- Majority Leader — Congress 114');
    expect(text).not.toContain('type: Majority Leader');
    expect(text).not.toContain('congress: 114');
  });
});

describe('#50 — nested string values are not cut mid-value', () => {
  it('renders a long CRS related-material title in full', () => {
    const text = textOf(
      formatCrsReports({
        report: {
          id: 'IF12610',
          title: 'Defense Primer',
          relatedMaterials: [
            { title: LONG_RELATED_TITLE, url: 'https://www.congress.gov/bill/119/s/2296' },
          ],
        },
      }),
    );
    expect(text).toContain(LONG_RELATED_TITLE);
    expect(text).not.toContain('Department of Defens...');
  });

  it('renders every item of a nested array longer than twenty entries', () => {
    const materials = Array.from({ length: 25 }, (_, i) => ({
      title: `Related material number ${i + 1}`,
      url: `https://www.congress.gov/related/${i + 1}`,
    }));
    const text = textOf(
      formatCrsReports({
        report: { id: 'R40000', title: 'Long List', relatedMaterials: materials },
      }),
    );
    for (const m of materials) expect(text).toContain(m.title as string);
    expect(text).not.toContain('5 more_');
  });

  it('renders nested objects past the first level', () => {
    const text = textOf(
      formatCrsReports({
        report: {
          id: 'R40001',
          title: 'Nested',
          topics: [
            {
              name: 'Defense',
              parent: { name: 'National Security', code: 'NS', description: LONG_RELATED_TITLE },
            },
          ],
        },
      }),
    );
    expect(text).toContain('Defense');
    expect(text).toContain('National Security');
    expect(text).toContain(LONG_RELATED_TITLE);
  });
});

describe('#50 — generic list rows keep every nested sub-item', () => {
  it('renders more than five nested sub-items', () => {
    const sub = Array.from({ length: 8 }, (_, i) => ({
      name: `Sub-item ${i + 1}`,
      code: `SC${i + 1}`,
    }));
    const text = textOf(
      formatCommittees({
        data: [{ recordId: 'X1', relatedEntries: sub }],
        pagination: { count: 1, nextOffset: null },
      }),
    );
    for (const s of sub) expect(text).toContain(s.name);
    expect(text).not.toContain('3 more_');
  });
});

describe('#50 — roll call vote detail carries every upstream field', () => {
  const text = textOf(
    formatVotes({
      vote: {
        rollCallNumber: 240,
        identifier: 240,
        congress: 119,
        sessionNumber: 1,
        result: 'Passed',
        voteQuestion: 'On Motion to Suspend the Rules and Pass',
        voteType: '2/3 Yea-And-Nay',
        startDate: '2025-09-08T18:56:00-04:00',
        updateDate: '2025-09-09T01:00:00Z',
        legislationType: 'HR',
        legislationNumber: '3424',
        legislationUrl: 'https://www.congress.gov/bill/119/house-bill/3424',
        url: 'https://api.congress.gov/v3/house-vote/119/1/240?format=json',
        sourceDataURL: 'https://clerk.house.gov/Votes/2025240.xml',
        votePartyTotal: [
          {
            party: { name: 'Republican' },
            yeaTotal: 200,
            nayTotal: 10,
            presentTotal: 0,
            notVotingTotal: 5,
          },
        ],
      },
    }),
  );

  it('keeps the curated header and party totals', () => {
    expect(text).toContain('# Roll 240 — Passed');
    expect(text).toContain('**Question:** On Motion to Suspend the Rules and Pass');
    expect(text).toContain('- **Republican:** Yea 200, Nay 10, Present 0, Not Voting 5');
    expect(text).toContain('**Source Data URL:** https://clerk.house.gov/Votes/2025240.xml');
  });

  it('renders the associated legislation and record URL the header never named', () => {
    expect(text).toContain('3424');
    expect(text).toContain('https://www.congress.gov/bill/119/house-bill/3424');
    expect(text).toContain('https://api.congress.gov/v3/house-vote/119/1/240?format=json');
  });
});

describe('#50 — Senate vote detail carries every upstream field', () => {
  const text = textOf(
    formatVotes({
      chamber: 'senate',
      vote: {
        chamber: 'senate',
        congress: 118,
        session: 2,
        voteNumber: 1,
        voteDate: 'January 8, 2024, 05:27 PM',
        modifyDate: 'January 9, 2024, 09:00 AM',
        question: 'On the Cloture Motion',
        voteQuestionText: 'On the Cloture Motion PN1020',
        voteTitle: 'Motion to Invoke Cloture: John A. Kazen',
        voteResult: 'Cloture Motion Agreed to',
        voteResultText: 'Cloture Motion Agreed to (73-15)',
        majorityRequirement: '1/2',
        count: { yeas: 73, nays: 15, present: 0, absent: 12 },
        partyTotals: [{ party: 'R', yea: 25, nay: 15, present: 0, notVoting: 9 }],
        document: {
          congress: 118,
          type: 'PN',
          number: '1020',
          name: 'PN1020',
          title: 'John A. Kazen, of Texas',
        },
        voteDocumentText: 'John A. Kazen, of Texas',
      },
    }),
  );

  it('keeps the curated header, tally, and document line', () => {
    expect(text).toContain('# Senate Vote 1 — Cloture Motion Agreed to (73-15)');
    expect(text).toContain('**Tally:** Yea 73 · Nay 15 · Present 0 · Not Voting 12');
    expect(text).toContain('**Document:** PN — PN1020 — John A. Kazen, of Texas');
  });

  it('renders modifyDate, which the curated header never named', () => {
    expect(text).toContain('January 9, 2024, 09:00 AM');
  });

  it('does not repeat the matter narrative already shown as the document title', () => {
    expect(text.match(/John A\. Kazen, of Texas/g)).toHaveLength(1);
  });

  it('renders the amendment short title alongside the amendment reference', () => {
    const amdText = textOf(
      formatVotes({
        chamber: 'senate',
        vote: {
          chamber: 'senate',
          voteNumber: 336,
          voteResultText: 'Amendment Rejected (34-62)',
          count: { yeas: 34, nays: 62, present: 0, absent: 4 },
          amendment: {
            number: 'S.Amdt. 3331',
            toDocumentNumber: 'H.R. 82',
            toDocumentShortTitle: 'Social Security Fairness Act',
            purpose: 'To delay the repeal of the Government pension offset.',
          },
        },
      }),
    );
    expect(amdText).toContain('**Amendment:** S.Amdt. 3331 to H.R. 82');
    expect(amdText).toContain('Social Security Fairness Act');
    expect(amdText).toContain('**Purpose:** To delay the repeal of the Government pension offset.');
  });
});

describe('#50 — nomination detail carries every upstream field', () => {
  const nominees = Array.from({ length: 25 }, (_, i) => ({
    ordinal: i + 1,
    nomineeCount: 1,
    organization: `Bureau ${i + 1}`,
    positionTitle: `Position ${i + 1}`,
  }));
  const text = textOf(
    formatNominations({
      nomination: {
        citation: 'PN851-1',
        number: 851,
        partNumber: '01',
        congress: 119,
        nominationType: { isCivilian: true },
        description: 'Nominee description',
        receivedDate: '2026-01-05',
        authorityDate: '2026-01-05',
        updateDate: '2026-05-19T00:00:00Z',
        latestAction: { actionDate: '2026-05-19', text: 'Confirmed by the Senate.' },
        organization: 'Department of Justice',
        executiveCalendarNumber: '412',
        isPrivileged: false,
        nominees,
        url: 'https://api.congress.gov/v3/nomination/119/851-1?format=json',
      },
    }),
  );

  it('keeps the curated heading, description, and metadata', () => {
    expect(text).toContain('# PN851-1');
    expect(text).toContain('Nominee description');
    expect(text).toContain('**Congress:** 119 | **Type:** Civilian');
    expect(text).toContain('**Latest Action:** 2026-05-19 — Confirmed by the Senate.');
  });

  it('renders all 25 nominee entries', () => {
    expect(text).toContain('Position 1');
    expect(text).toContain('Position 25');
    expect(text).not.toContain('5 more_');
  });

  it('renders fields the curated header never named', () => {
    expect(text).toContain('Department of Justice');
    expect(text).toContain('412');
    expect(text).toContain('false');
  });
});

// ── #51 — inline-emphasis boundary whitespace ───────────────────────

const EMPHASIS_HTML =
  '<p>The bill provides <em>de minimis </em>treatment for an<em> de minimis</em> threshold and <strong>major </strong>changes to<strong> other </strong>rules.</p>';

describe('#51 — inline emphasis keeps whitespace outside the markers', () => {
  const text = textOf(
    formatSummaries({
      data: [
        {
          actionDate: '2026-08-04',
          text: EMPHASIS_HTML,
          bill: { congress: 119, type: 'HR', number: '322' },
        },
      ],
      pagination: { count: 1, nextOffset: null },
    }),
  );

  it('moves a trailing space out of an <em> span', () => {
    expect(text).toContain('*de minimis* treatment');
    expect(text).not.toContain('*de minimis *');
  });

  it('moves a leading space out of an <em> span', () => {
    expect(text).toContain('an *de minimis* threshold');
    expect(text).not.toContain('an* de minimis*');
  });

  it('applies the same normalization to <strong> spans', () => {
    expect(text).toContain('**major** changes');
    expect(text).not.toContain('**major **');
    expect(text).toContain('to **other** rules');
    expect(text).not.toContain('to** other **');
  });

  it('normalizes the bill_lookup summaries sub-resource the same way', () => {
    const subText = textOf(
      formatBills({
        data: [
          {
            actionDesc: 'Introduced in House',
            actionDate: '2026-08-04',
            updateDate: '2026-08-05T00:00:00Z',
            text: EMPHASIS_HTML,
          },
        ],
        pagination: { count: 1, nextOffset: null },
      }),
    );
    expect(subText).toContain('### 1. Introduced in House');
    expect(subText).toContain('*de minimis* treatment');
    expect(subText).toContain('**major** changes');
    expect(subText).not.toContain('*de minimis *');
    expect(subText).not.toContain('**major **');
  });

  it('handles <i> and <b> aliases', () => {
    const aliasText = textOf(
      formatSummaries({
        data: [
          {
            text: '<p>an<i> italic </i>word and a<b> bold </b>word</p>',
            bill: { congress: 119, type: 'HR', number: '1' },
          },
        ],
        pagination: { count: 1, nextOffset: null },
      }),
    );
    expect(aliasText).toContain('an *italic* word');
    expect(aliasText).toContain('a **bold** word');
  });

  it('emits no markers for an empty or whitespace-only span', () => {
    const emptyText = textOf(
      formatSummaries({
        data: [
          {
            text: '<p>before<em></em>after and one<strong> </strong>space</p>',
            bill: { congress: 119, type: 'HR', number: '2' },
          },
        ],
        pagination: { count: 1, nextOffset: null },
      }),
    );
    expect(emptyText).toContain('beforeafter and one space');
    expect(emptyText).not.toContain('before*');
    expect(emptyText).not.toContain('one* ');
  });

  it('drops an unclosed emphasis tag without leaving a stray marker', () => {
    const strayText = textOf(
      formatSummaries({
        data: [
          {
            text: '<p>unbalanced <em>markup with no close</p>',
            bill: { congress: 119, type: 'HR', number: '3' },
          },
        ],
        pagination: { count: 1, nextOffset: null },
      }),
    );
    expect(strayText).toContain('unbalanced markup with no close');
    expect(strayText).not.toContain('unbalanced *');
  });

  it('nests emphasis inside strong', () => {
    const nestedText = textOf(
      formatSummaries({
        data: [
          {
            text: '<p>a <strong>bold <em>and italic</em></strong> phrase</p>',
            bill: { congress: 119, type: 'HR', number: '4' },
          },
        ],
        pagination: { count: 1, nextOffset: null },
      }),
    );
    expect(nestedText).toContain('**bold *and italic***');
  });

  it('keeps a link inside an emphasis span', () => {
    const linkText = textOf(
      formatSummaries({
        data: [
          {
            text: '<p>see <em><a href="https://www.congress.gov/">the record </a></em>today</p>',
            bill: { congress: 119, type: 'HR', number: '5' },
          },
        ],
        pagination: { count: 1, nextOffset: null },
      }),
    );
    expect(linkText).toContain('[the record ](https://www.congress.gov/)');
    expect(linkText).toContain('today');
  });
});

// ── #58 — HTML list boundaries remain visible ────────────────────────

const LIST_HTML =
  '<p>Exceptions include:</p><ul><li>First item;</li><li>Second item; </li><li>Third item;&nbsp;</li></ul><p>Afterward.</p>';

describe('#58 — HTML list boundaries remain visible', () => {
  it('separates list items and the following paragraph in bill_summaries', () => {
    const text = textOf(
      formatSummaries({
        data: [{ text: LIST_HTML, bill: { congress: 119, type: 'HR', number: '58' } }],
        pagination: { count: 1, nextOffset: null },
      }),
    );

    expect(text).toContain(
      'Exceptions include:\n\nFirst item;\nSecond item;\nThird item;\n\nAfterward.',
    );
    expect(text).not.toContain('First item;Second item;');
    expect(text).not.toContain('Third item; \n');
  });

  it('applies the same boundaries to bill_lookup summary rows', () => {
    const text = textOf(
      formatBills({
        data: [{ actionDesc: 'Introduced in House', text: LIST_HTML }],
        pagination: { count: 1, nextOffset: null },
      }),
    );

    expect(text).toContain(
      'Exceptions include:\n\nFirst item;\nSecond item;\nThird item;\n\nAfterward.',
    );
  });

  it('keeps stripHtml inline contexts on one line with one separator', () => {
    const text = textOf(
      formatCommittees({
        committee: {
          name: 'Boundary Committee',
          note: '<ul><li>First</li><li>Second</li></ul><p>After</p>',
        },
      }),
    );

    expect(text).toContain('**note:** First Second After');
    expect(text).not.toContain('FirstSecond');
  });

  it('keeps stripHtml block contexts separated without doubled whitespace', () => {
    const prefix = 'Long narrative. '.repeat(24);
    const text = textOf(
      formatCommittees({
        committee: {
          name: 'Boundary Committee',
          note: `${prefix}<ul><li>First</li><li>Second&nbsp;</li></ul><p>After</p>`,
        },
      }),
    );

    expect(text).toContain('First\nSecond\n\nAfter');
    expect(text).not.toContain('Second \n');
  });

  it('normalizes pretty-printed list transitions to one item newline', () => {
    const prettyList =
      '<p>Items:</p><ul><li>One</li>\r\n    <li>Two</li>\n\t<li>Three</li></ul>\r\n<p>After.</p>';
    const summary = textOf(
      formatSummaries({
        data: [{ text: prettyList, bill: { congress: 119, type: 'HR', number: '58' } }],
        pagination: { count: 1, nextOffset: null },
      }),
    );
    expect(summary).toContain('Items:\n\nOne\nTwo\nThree\n\nAfter.');
    expect(summary).not.toContain('One\n\nTwo');

    const prefix = 'Long narrative. '.repeat(24);
    const detail = textOf(
      formatCommittees({ committee: { name: 'Boundary Committee', note: prefix + prettyList } }),
    );
    expect(detail).toContain('Items:\n\nOne\nTwo\nThree\n\nAfter.');

    const inline = textOf(
      formatCommittees({ committee: { name: 'Boundary Committee', note: prettyList } }),
    );
    expect(inline).toContain('**note:** Items: One Two Three After.');
  });
});

// ── Boundaries shared by the fidelity fixes ─────────────────────────

describe('boundaries — empty and past-the-end pages still read correctly', () => {
  it('reports zero matches on an empty law list', () => {
    const text = textOf(formatLaws({ data: [], pagination: { count: 0, nextOffset: null } }));
    expect(text).toContain('**0 results**');
    expect(text).toContain('No matching results');
    expect(text).not.toContain('**Law:**');
  });

  it('distinguishes a page past the end from zero matches', () => {
    const text = textOf(formatLaws({ data: [], pagination: { count: 12, nextOffset: null } }));
    expect(text).toContain('Page is empty');
    expect(text).toContain('past the end of 12 total items');
  });

  it('renders a summary row with no text without inventing one', () => {
    const text = textOf(
      formatSummaries({
        data: [{ actionDate: '2026-08-04', bill: { congress: 119, type: 'HR', number: '6' } }],
        pagination: { count: 1, nextOffset: null },
      }),
    );
    expect(text).toContain('_Summary text not available._');
  });

  it('renders a member detail with no terms, leadership, or address', () => {
    const text = textOf(formatMembers({ member: { bioguideId: 'X000001' } }));
    expect(text).toContain('# X000001');
    expect(text).not.toContain('**Terms');
    expect(text).not.toContain('**Leadership Roles');
  });
});

// ── #73 — character references decode exactly once ──────────────────

/**
 * A CRS summary in the shape Congress.gov serves — bold title paragraph, `&nbsp;`
 * padding inside paragraphs and list items — plus every entity the summaries
 * corpus uses and an anchor whose `href` carries an escaped `&`.
 */
const ENTITY_SUMMARY_HTML =
  '<p><strong>Further Continuing Appropriations and Disaster Relief Supplemental Appropriations Act, 2025</strong></p><p>This bill provides continuing FY2025 appropriations.&nbsp;&nbsp;</p><p>In addition, the bill extends provisions related to&nbsp;</p><ul><li>agriculture;</li><li>public health, Medicare, and Medicaid;&nbsp;</li><li>older Americans;&nbsp;and</li><li>workforce development.&nbsp;</li></ul><p>It honors Texas A&amp;M University&#039;s <em>de minimis </em>&quot;role&quot; &lt;per the record&gt;, see <a href="https://www.congress.gov/?a=1&amp;b=2">the <strong>record</strong></a>.</p>';

/** The Markdown both summary renderers produce for {@link ENTITY_SUMMARY_HTML}. */
const ENTITY_SUMMARY_MARKDOWN =
  '**Further Continuing Appropriations and Disaster Relief Supplemental Appropriations Act, 2025**\n\nThis bill provides continuing FY2025 appropriations.\n\nIn addition, the bill extends provisions related to\n\nagriculture;\npublic health, Medicare, and Medicaid;\nolder Americans; and\nworkforce development.\n\nIt honors Texas A&M University\'s *de minimis* "role" <per the record>, see [the **record**](https://www.congress.gov/?a=1&b=2).';

describe('#73 — characterization: ordinary summary markup renders byte-identically', () => {
  it('pins the full bill_summaries row', () => {
    const text = textOf(
      formatSummaries({
        data: [{ text: ENTITY_SUMMARY_HTML, bill: { congress: 118, type: 'HR', number: '10445' } }],
        pagination: { count: 1, nextOffset: null },
      }),
    );
    expect(text).toBe(
      `**1 result**\n\n### 1. HR 10445, Congress 118\n**Bill Title:** Not available\n\n${ENTITY_SUMMARY_MARKDOWN}`,
    );
  });

  it('pins the full bill_lookup summaries row', () => {
    const text = textOf(
      formatBills({
        data: [{ actionDesc: 'Public Law', text: ENTITY_SUMMARY_HTML }],
        pagination: { count: 1, nextOffset: null },
      }),
    );
    expect(text).toBe(`**1 result**\n\n### 1. Public Law\n\n${ENTITY_SUMMARY_MARKDOWN}`);
  });

  it('pins a long field rendered through the stripHtml block path', () => {
    const text = textOf(
      formatCommittees({ committee: { name: 'Characterization', note: ENTITY_SUMMARY_HTML } }),
    );
    expect(text).toBe(
      '# Characterization\n\n**name:** Characterization\n**note:**\nFurther Continuing Appropriations and Disaster Relief Supplemental Appropriations Act, 2025\n\nThis bill provides continuing FY2025 appropriations.\n\nIn addition, the bill extends provisions related to\n\nagriculture;\npublic health, Medicare, and Medicaid;\nolder Americans; and\nworkforce development.\n\nIt honors Texas A&M University\'s de minimis "role" <per the record>, see the record.',
    );
  });

  it('pins a short field rendered through the stripHtml inline path', () => {
    const text = textOf(
      formatCommittees({
        committee: {
          name: 'Characterization',
          note: '<p>Texas A&amp;M&nbsp;University&#039;s &quot;role&quot; &lt;per the record&gt;</p><ul><li>One</li><li>Two</li></ul>',
        },
      }),
    );
    expect(text).toBe(
      '# Characterization\n\n**name:** Characterization\n**note:** Texas A&M University\'s "role" <per the record> One Two',
    );
  });
});

/** Text that literally says `&lt;b&gt;` — the escaped form of an escaped tag. */
const ESCAPED_REFERENCE_HTML =
  '<p>Literal &amp;lt;b&amp;gt; and &amp;quot;quoted&amp;quot; stay escaped.</p>';
const ESCAPED_REFERENCE_TEXT = 'Literal &lt;b&gt; and &quot;quoted&quot; stay escaped.';

describe('#73 — character references decode exactly once', () => {
  const summaryText = (text: string) =>
    textOf(
      formatSummaries({
        data: [{ text, bill: { congress: 119, type: 'HR', number: '73' } }],
        pagination: { count: 1, nextOffset: null },
      }),
    );
  const subresourceText = (text: string) =>
    textOf(
      formatBills({
        data: [{ actionDesc: 'Introduced in House', text }],
        pagination: { count: 1, nextOffset: null },
      }),
    );
  const detailText = (note: string) =>
    textOf(formatCommittees({ committee: { name: 'Entities', note } }));

  it('keeps an escaped reference escaped in bill_summaries', () => {
    const text = summaryText(ESCAPED_REFERENCE_HTML);
    expect(text).toContain(ESCAPED_REFERENCE_TEXT);
    expect(text).not.toContain('<b>');
  });

  it('keeps an escaped reference escaped in bill_lookup summaries', () => {
    const text = subresourceText(ESCAPED_REFERENCE_HTML);
    expect(text).toContain(ESCAPED_REFERENCE_TEXT);
    expect(text).not.toContain('<b>');
  });

  it('keeps an escaped reference escaped through the stripHtml inline and block paths', () => {
    expect(detailText(ESCAPED_REFERENCE_HTML)).toContain(`**note:** ${ESCAPED_REFERENCE_TEXT}`);
    const block = detailText(`<p>${'Long narrative. '.repeat(24)}</p>${ESCAPED_REFERENCE_HTML}`);
    expect(block).toContain(`\n\n${ESCAPED_REFERENCE_TEXT}`);
    expect(block).not.toContain('<b>');
  });

  it('decodes decimal and hex numeric references in every summary path', () => {
    const html = '<p>the agency&#39;s plan &#x26; more &#8212; done</p>';
    const decoded = "the agency's plan & more — done";
    expect(summaryText(html)).toContain(decoded);
    expect(subresourceText(html)).toContain(decoded);
    expect(detailText(html)).toContain(`**note:** ${decoded}`);
  });

  it('leaves an unrecognized reference verbatim rather than guessing', () => {
    expect(summaryText('<p>a &notarealentity; b &#1114112; c</p>')).toContain(
      'a &notarealentity; b &#1114112; c',
    );
  });
});

describe('#70 — a windowed summary row renders its window and its bounds', () => {
  const FULL =
    '<p>Exceptions include:</p><ul><li>First item &amp; more;</li>' +
    '<li>Second item, <em>emphasized</em>;</li></ul><p>Afterward the rule applies.</p>';

  const summaryBlocks = (row: Record<string, unknown>) =>
    textOf(
      formatSummaries({
        data: [{ bill: { congress: 119, type: 'HR', number: '70' }, ...row }],
        pagination: { count: 1, nextOffset: null },
      }),
    );
  const subresourceBlocks = (row: Record<string, unknown>) =>
    textOf(
      formatBills({
        data: [{ actionDesc: 'Introduced in House', versionCode: '00', ...row }],
        pagination: { count: 1, nextOffset: null },
      }),
    );

  /**
   * Real windows from the windower rather than hand-cut slices: a requested end
   * of 63 lands inside the second `<li>`, so the retraction decides where the
   * first window really stops and where the second one opens.
   */
  const windowAt = (characterOffset: number, characterLimit: number) =>
    windowSummaryPage(
      { data: [{ text: FULL }], pagination: { count: 1, nextOffset: null } },
      { characterOffset, characterLimit },
    ).page.data[0] as Record<string, unknown>;

  const firstWindow = windowAt(0, 63);
  /** The rest of the summary, which therefore opens inside the same `<ul>`. */
  const secondWindow = windowAt(firstWindow.textNextOffset as number, 500);

  it('retracts the first window off the tag the requested limit would have split', () => {
    expect(firstWindow.textNextOffset).toBe(61);
    expect(firstWindow.text).toBe(FULL.slice(0, 61));
  });

  it('reassembles from the rendered windows with no gap and no overlap', () => {
    expect(`${firstWindow.text as string}${secondWindow.text as string}`).toBe(FULL);
  });

  it.each([
    ['formatSummaries', summaryBlocks],
    ['formatBills', subresourceBlocks],
  ])('%s states the window bounds on a truncated row', (_name, render) => {
    const text = render(firstWindow);
    expect(text).toContain(`**Summary text:** characters 1–61 of ${FULL.length}`);
    expect(text).toContain('**Truncated:** true');
    expect(text).toContain('next characterOffset: 61');
    expect(text).toContain('Exceptions include:');
    expect(text).toContain('First item & more;');
    expect(text).not.toMatch(/<\/?(?:p|ul|li|em)\b/);
  });

  it.each([
    ['formatSummaries', summaryBlocks],
    ['formatBills', subresourceBlocks],
  ])('%s renders a window that opens mid-list without leaking tag text', (_name, render) => {
    const text = render(secondWindow);
    expect(text).toContain(`**Summary text:** characters 62–${FULL.length} of ${FULL.length}`);
    expect(text).toContain('**Truncated:** false');
    expect(text).toContain('_end of summary_');
    expect(text).toContain('Second item, *emphasized*;');
    expect(text).toContain('Afterward the rule applies.');
    expect(text).not.toMatch(/<\/?(?:p|ul|li|em)\b/);
    expect(text).not.toContain('li>');
  });

  it.each([
    ['formatSummaries', summaryBlocks],
    ['formatBills', subresourceBlocks],
  ])('%s says so when the offset left the row with no text', (_name, render) => {
    const text = render({
      text: '',
      textTotalCharacters: FULL.length,
      textTruncated: false,
      textNextOffset: null,
    });
    expect(text).toContain(
      `**Summary text:** 0 of ${FULL.length} characters — characterOffset is past this summary's end`,
    );
  });

  it.each([
    ['formatSummaries', summaryBlocks],
    ['formatBills', subresourceBlocks],
  ])('%s adds no window line to an unwindowed row', (_name, render) => {
    const text = render({ text: FULL });
    expect(text).not.toContain('**Summary text:**');
    expect(text).not.toContain('textTotalCharacters');
  });
});

describe('#147 — formatHearings renders list and get as labeled Markdown without raw JSON', () => {
  const HEARING_57725 = {
    chamber: 'Senate',
    citation: 'S.Hrg.118-29 Part 17',
    committees: [
      {
        name: 'Senate Judiciary Committee',
        systemCode: 'ssju00',
        url: 'https://api.congress.gov/v3/committee/senate/ssju00?format=json',
      },
    ],
    congress: 118,
    dates: [{ date: '2024-03-06' }],
    formats: [
      {
        type: 'Formatted Text',
        url: 'https://congress.gov/118/chrg/CHRG-118shrg57725/generated/CHRG-118shrg57725.htm',
      },
      {
        type: 'PDF',
        url: 'https://congress.gov/118/chrg/CHRG-118shrg57725/CHRG-118shrg57725.pdf',
      },
    ],
    jacketNumber: 57725,
    libraryOfCongressIdentifier: 'LC76235',
    number: 29,
    part: 17,
    title: 'CONFIRMATION HEARING ON FEDERAL APPOINTMENTS',
    updateDate: '2026-12-16T05:06:18Z',
  };

  const HEARING_53974 = {
    chamber: 'Senate',
    citation: 'S.Hrg.116-637',
    committees: [
      {
        name: 'Senate Judiciary Committee',
        systemCode: 'ssju00',
        url: 'https://api.congress.gov/v3/committee/senate/ssju00?format=json',
      },
    ],
    congress: 116,
    dates: [
      { date: '2020-10-12' },
      { date: '2020-10-13' },
      { date: '2020-10-14' },
      { date: '2020-10-15' },
    ],
    formats: [
      {
        type: 'Formatted Text',
        url: 'https://congress.gov/116/chrg/CHRG-116shrg53974/generated/CHRG-116shrg53974.htm',
      },
      {
        type: 'PDF',
        url: 'https://congress.gov/116/chrg/CHRG-116shrg53974/CHRG-116shrg53974.pdf',
      },
    ],
    jacketNumber: 53974,
    libraryOfCongressIdentifier: 'LC72963',
    number: 637,
    title:
      'CONFIRMATION HEARING ON THE NOMINATION OF HON. AMY CONEY BARRETT TO BE AN ASSOCIATE JUSTICE OF THE SUPREME COURT OF THE UNITED STATES',
    updateDate: '2026-04-30T13:09:23Z',
  };

  it('renders get detail for 118/senate/57725 with exact heading, metadata, single date/committee, verbatim URLs, and trailing fields', () => {
    const text = textOf(formatHearings({ hearing: HEARING_57725 }));
    expect(text).toBe(
      [
        '# CONFIRMATION HEARING ON FEDERAL APPOINTMENTS',
        '**Citation:** S.Hrg.118-29 Part 17 | **Chamber:** Senate | **Congress:** 118 | **Jacket:** 57725 | **Number:** 29 | **Part:** 17 | **Updated:** 2026-12-16T05:06:18Z',
        '**Date:** 2024-03-06',
        '**Committee:** Senate Judiciary Committee (ssju00) — url: https://api.congress.gov/v3/committee/senate/ssju00?format=json',
        '**Formatted Text:** https://congress.gov/118/chrg/CHRG-118shrg57725/generated/CHRG-118shrg57725.htm',
        '**PDF:** https://congress.gov/118/chrg/CHRG-118shrg57725/CHRG-118shrg57725.pdf',
        '',
        '**libraryOfCongressIdentifier:** LC76235',
      ].join('\n'),
    );
    expect(text).not.toContain('www.congress.gov');
    expect(text).not.toContain('"jacketNumber"');
  });

  it('renders multi-date 116/senate/53974, multi-committee bullet lists, URL-less and extra sub-fields, and associatedMeeting', () => {
    const text = textOf(
      formatHearings({
        hearing: {
          ...HEARING_53974,
          dates: [...HEARING_53974.dates, { date: '2020-10-16', note: 'markup' }],
          committees: [
            ...HEARING_53974.committees,
            {
              name: 'Senate Rules Committee',
              systemCode: 'ssra00',
              url: 'https://api.congress.gov/v3/committee/senate/ssra00?format=json',
              role: 'joint',
            },
          ],
          formats: [
            ...HEARING_53974.formats,
            { type: 'XML', url: 'https://congress.gov/a.xml', isErrata: 'N' },
            { type: 'EPUB', status: 'pending' },
          ],
          associatedMeeting: { eventId: '116999', chamber: 'Senate' },
          unmappedDetail: 'detail-sentinel',
        },
      }),
    );
    expect(text).toContain(
      '**Dates:** 2020-10-12, 2020-10-13, 2020-10-14, 2020-10-15, 2020-10-16 — note: markup',
    );
    expect(text).toContain('**Committees:**');
    expect(text).toContain(
      '- Senate Judiciary Committee (ssju00) — url: https://api.congress.gov/v3/committee/senate/ssju00?format=json',
    );
    expect(text).toContain(
      '- Senate Rules Committee (ssra00) — url: https://api.congress.gov/v3/committee/senate/ssra00?format=json, role: joint',
    );
    expect(text).toContain('**XML:** https://congress.gov/a.xml — isErrata: N');
    expect(text).toContain('**Format:** EPUB — status: pending');
    expect(text).toContain('116999');
    expect(text).toContain('detail-sentinel');
    expect(text).not.toContain('**Part:**');
  });

  it('renders list rows with title/dateIssued, collapses embedded newlines, preserves NoChamber, and handles sparse rows', () => {
    const text = textOf(
      formatHearings({
        data: [
          {
            chamber: 'House',
            congress: 118,
            jacketNumber: 52186,
            title:
              'AN OVERVIEW OF THE BUDGET PROPOSAL\n FOR THE NATIONAL INSTITUTE OF STANDARDS\nAND TECHNOLOGY FOR FISCAL YEAR 2024',
            dateIssued: '2023-05-10',
            updateDate: '2026-12-02T00:22:17Z',
            url: 'https://api.congress.gov/v3/hearing/118/house/52186',
          },
          {
            chamber: 'NoChamber',
            congress: 118,
            jacketNumber: 59413,
            number: 583,
            dateIssued: '2024-06-01',
            updateDate: '2026-06-11T02:21:34Z',
          },
          { jacketNumber: 57725 },
          { chamber: 'Senate' },
          { unmapped: 'bare-sentinel' },
        ],
        pagination: { count: 10, nextOffset: 5 },
      }),
    );
    expect(text).toContain('**10 results** | next offset: 5');
    expect(text).toContain(
      '### 1. AN OVERVIEW OF THE BUDGET PROPOSAL FOR THE NATIONAL INSTITUTE OF STANDARDS AND TECHNOLOGY FOR FISCAL YEAR 2024',
    );
    expect(text).toContain('**Issued:** 2023-05-10');
    expect(text).not.toContain('**Date:** 2023-05-10');
    expect(text).toContain('**URL:** https://api.congress.gov/v3/hearing/118/house/52186');
    expect(text).toContain('### 2. NoChamber hearing, jacket 59413');
    expect(text).toContain('**Number:** 583');
    expect(text).toContain('**Issued:** 2024-06-01');
    expect(text).toContain('### 3. Hearing, jacket 57725');
    expect(text).toContain('### 4. Senate hearing');
    expect(text).toContain('### 5. Hearing');
    expect(text).toContain('bare-sentinel');
    expect(text).not.toContain('"jacketNumber"');
    expect(text).not.toContain('undefined');
  });

  it('uses the same sparse untitled fallback heading on get detail with #', () => {
    expect(
      textOf(formatHearings({ hearing: { chamber: 'NoChamber', jacketNumber: 59413 } })),
    ).toMatch(/^# NoChamber hearing, jacket 59413\n/);
    expect(textOf(formatHearings({ hearing: { jacketNumber: 57725 } }))).toMatch(
      /^# Hearing, jacket 57725\n/,
    );
    expect(textOf(formatHearings({ hearing: { chamber: 'Senate' } }))).toMatch(
      /^# Senate hearing\n/,
    );
    expect(textOf(formatHearings({ hearing: { citation: 'S.Hrg.118-1' } }))).toMatch(
      /^# Hearing\n/,
    );
  });

  it('keeps content-only transcript windows intact and renders multi-root payloads and extra top-level metadata without raw JSON', () => {
    const contentWindow = {
      documentTitle: 'Hearing 116/senate/53974',
      format: 'text',
      sourceUrl:
        'https://www.congress.gov/116/chrg/CHRG-116shrg53974/generated/CHRG-116shrg53974.htm',
      text: 'First\nSecond',
      offset: 0,
      nextOffset: null,
      truncated: false,
      totalCharacters: 12,
    };
    const contentOnly = textOf(formatHearings({ content: contentWindow }));
    expect(contentOnly).toContain('# Hearing 116/senate/53974');
    expect(contentOnly).toContain('```\nFirst\nSecond\n```');

    const combined = textOf(
      formatHearings({
        data: [{ chamber: 'Senate', congress: 118, jacketNumber: 59593 }],
        pagination: { count: 1, nextOffset: null },
        hearing: { chamber: 'Senate', jacketNumber: 57725, title: 'Combined Title' },
        content: contentWindow,
        extraTopLevel: 'top-sentinel',
      }),
    );
    expect(combined).toContain('**1 result**');
    expect(combined).toContain('### 1. Senate hearing, jacket 59593');
    expect(combined).toContain('# Combined Title');
    expect(combined).toContain(contentOnly);
    expect(combined).toContain('**extraTopLevel:** top-sentinel');
    expect(combined).not.toContain('"extraTopLevel"');
    expect(combined).not.toContain('"jacketNumber"');
  });
});
