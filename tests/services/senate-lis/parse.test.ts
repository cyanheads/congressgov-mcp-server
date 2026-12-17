/**
 * @fileoverview Tests for the Senate LIS XML parsers.
 *
 * Fixtures under `fixtures/` are authentic slices of the real Senate feed (trimmed
 * member rosters, internally consistent tallies) so parsing is pinned against the
 * shapes the host actually emits — mixed-content questions, empty self-closing
 * elements, partial document blocks. Single-element / edge cases that the fixtures
 * can't cover are exercised with inline XML.
 *
 * @module tests/services/senate-lis/parse.test
 */

import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  computePartyTotals,
  parseBillIdentifier,
  parseRollCallVote,
  parseVoteMenu,
  senateSessionForDate,
} from '@/services/senate-lis/parse.js';

const fixture = (name: string) =>
  readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8');
const MENU = fixture('menu.xml');
const CLOTURE = fixture('vote-cloture.xml');
const AMENDMENT = fixture('vote-amendment.xml');
/**
 * Session menus trimmed to the first vote of each month plus the session tail,
 * so the year walk runs across a whole session. Two sessions ran past December 31
 * (116/2 and 112/2); the 118/1 slice is the ordinary case that must not roll over.
 */
const ROLLOVER_116 = fixture('menu-116-2-rollover.xml');
const ROLLOVER_112 = fixture('menu-112-2-rollover.xml');
const DECEMBER_118 = fixture('menu-118-1-december.xml');
/**
 * Votes on several matters at once, trimmed from live senate.gov captures (2026-12-17):
 * en bloc rows (`<en_bloc><matter>`) beside an ordinary neighbour, motions whose
 * `<question>` nests several `<measure>`s, and the vote records of two of them, each
 * repeating `<document>`/`<amendment>` once per matter (rosters cut to four members).
 */
const EN_BLOC_MENU_119 = fixture('menu-119-1-en-bloc.xml');
const EN_BLOC_MENU_116 = fixture('menu-116-1-en-bloc.xml');
const EN_BLOC_VOTE_116 = fixture('vote-116-1-en-bloc.xml');
const MEASURES_MENU_106 = fixture('menu-106-2-measures.xml');
const MEASURES_VOTE_106 = fixture('vote-106-2-measures.xml');
const MEASURES_MENU_110 = fixture('menu-110-1-measures.xml');
const MEASURES_VOTE_110 = fixture('vote-110-1-measures.xml');
/**
 * Three rows of the 105th Congress's first-session menu, the one LIS menu (of the 38
 * published, captured 2026-12-17) that wraps its citations in an HTML anchor: 274 has
 * an anchored `<issue>` and an anchored measure in its `<question>`, 273 an anchored
 * `<issue>` alone, and 279 neither.
 */
const ANCHORS_MENU_105 = fixture('menu-105-1-anchors.xml');
/**
 * 115/2 vote 274 (captured 2026-12-17), a 47-47 tie the Vice President broke: roster cut
 * to four members and the tally to 2-2, `<tie_breaker>` as published.
 */
const TIE_BREAKER_VOTE_115 = fixture('vote-115-2-tie-breaker.xml');
/** 116/1 vote 179 decided these twenty joint resolutions, in menu order. */
const SJRES_179 = [27, 28, 29, 30, 31, 32, 33, 34, 35, 37, 39, 40, 41, 42, 43, 44, 45, 46, 47, 48];

/** `voteNumber` → `voteDateIso` for a whole menu. */
const resolvedDates = (xml: string) =>
  new Map(parseVoteMenu(xml).map((vote) => [vote.voteNumber, vote.voteDateIso]));

describe('parseVoteMenu', () => {
  const votes = parseVoteMenu(MENU);

  it('parses every vote row in feed order', () => {
    expect(votes.map((v) => v.voteNumber)).toEqual([339, 337, 336, 1]);
  });

  it('unpads the roll number and tags the chamber', () => {
    expect(votes[3]).toMatchObject({ chamber: 'senate', voteNumber: 1 });
  });

  it('normalizes a plain question (trailing whitespace stripped)', () => {
    expect(votes[0]).toMatchObject({
      voteNumber: 339,
      voteDate: '21-Dec',
      issue: 'H.R. 10545',
      question: 'On Passage of the Bill',
      result: 'Passed',
      yeas: 85,
      nays: 11,
    });
    expect(votes[0]!.measure).toBeUndefined();
  });

  it('extracts the nested <measure> from an amendment question (mixed content)', () => {
    expect(votes[2]).toMatchObject({
      voteNumber: 336,
      question: 'On the Amendment',
      measure: 'S.Amdt. 3331',
      result: 'Rejected',
      yeas: 34,
      nays: 62,
    });
  });

  it('carries the full title', () => {
    expect(votes[0]!.title).toContain('further continuing appropriations');
  });

  it('coerces a single <vote> into a one-element array', () => {
    const single = parseVoteMenu(
      `<?xml version="1.0"?><vote_summary><congress>119</congress><session>1</session><votes><vote><vote_number>00042</vote_number><question>On the Nomination</question><result>Confirmed</result><vote_tally><yeas>52</yeas><nays>48</nays></vote_tally></vote></votes></vote_summary>`,
    );
    expect(single).toHaveLength(1);
    expect(single[0]).toMatchObject({ voteNumber: 42, result: 'Confirmed', yeas: 52, nays: 48 });
  });

  it('returns an empty array for a session with no votes', () => {
    expect(
      parseVoteMenu(
        `<?xml version="1.0"?><vote_summary><congress>119</congress><votes/></vote_summary>`,
      ),
    ).toEqual([]);
  });

  it('throws when the root element is missing', () => {
    expect(() => parseVoteMenu('<not_a_vote_menu/>')).toThrow(/vote_summary/);
  });
});

describe('parseVoteMenu — citations the 105th Congress menu wraps in an anchor', () => {
  const rows = parseVoteMenu(ANCHORS_MENU_105);
  const row = (voteNumber: number) => rows.find((r) => r.voteNumber === voteNumber);
  /** A one-row 105/1 menu of this row body, serialized with its key order. */
  const parsedRow = (body: string) => JSON.stringify(parseVoteMenu(menuXml(body, 105, 1)));

  it('reads the issue and the question’s measure from their anchors on 105/1 vote 274', () => {
    expect(row(274)).toEqual({
      chamber: 'senate',
      voteNumber: 274,
      yeas: 51,
      nays: 48,
      voteDate: '09-Oct',
      voteDateIso: '1997-10-09',
      issue: 'S. 25',
      question: 'On the Cloture Motion',
      measure: 'S.Amdt. 1258',
      result: 'Rejected',
      title:
        'cloture motion re: amdt no. 1258 to s.25; To guarantee that contributions to Federal political campaigns are voluntary.',
      billType: 's',
      billNumber: 25,
      amendmentType: 'samdt',
      amendmentNumber: 1258,
    });
  });

  it('reads an anchored issue beside a plain question on 105/1 vote 273', () => {
    expect(row(273)).toMatchObject({
      issue: 'S. 25',
      question: 'On the Cloture Motion',
      billType: 's',
      billNumber: 25,
    });
    expect(row(273)).not.toHaveProperty('measure');
    expect(row(273)).not.toHaveProperty('amendmentType');
  });

  it('parses an unanchored row of the same menu as before (105/1 vote 279)', () => {
    expect(row(279)).toMatchObject({ issue: 'PN511', nominationNumber: 'PN511' });
    expect(row(279)).not.toHaveProperty('measure');
  });

  it('parses an anchored row exactly as the same row written with <issue> text and <measure>', () => {
    const tail = '<result>Rejected</result>';
    expect(
      parsedRow(
        `<issue><A HREF="http://thomas.loc.gov/cgi-bin/bdquery/z?d105:SN00025:">S. 25</A></issue><question>On the Cloture Motion <A HREF="http://thomas.loc.gov/cgi-bin/bdquery/z?d105:SP01258:">S.Amdt. 1258</A></question>${tail}`,
      ),
    ).toBe(
      parsedRow(
        `<issue>S. 25</issue><question>On the Cloture Motion <measure>S.Amdt. 1258</measure></question>${tail}`,
      ),
    );
  });

  it('reads anchors inside an en bloc matter, and lists several anchored measures as matters', () => {
    const [enBloc] = parseVoteMenu(
      menuXml(
        '<en_bloc><matter><issue><A HREF="x">S. 1</A></issue><question>On the Amendment <A HREF="y">S.Amdt. 7</A></question><result>Agreed to</result></matter></en_bloc>',
      ),
    );
    expect(enBloc!.matters).toEqual([
      {
        issue: 'S. 1',
        question: 'On the Amendment',
        measure: 'S.Amdt. 7',
        result: 'Agreed to',
        billType: 's',
        billNumber: 1,
        amendmentType: 'samdt',
        amendmentNumber: 7,
      },
    ]);

    const [several] = parseVoteMenu(
      menuXml(
        '<issue><A HREF="x">H.R. 4810</A></issue><question>On the Motion <A HREF="y">S.Amdt. 3864</A><A HREF="z">S.Amdt. 3865</A></question>',
      ),
    );
    expect(several!.matters!.map((m) => m.measure)).toEqual(['S.Amdt. 3864', 'S.Amdt. 3865']);
    expect(several).toMatchObject({ issue: 'H.R. 4810', question: 'On the Motion' });
    expectNoIdentifiers(several);
  });
});

describe('parseVoteMenu — resolved calendar dates', () => {
  it('resolves a session that stays inside its congress year', () => {
    const dates = resolvedDates(DECEMBER_118);
    expect(dates.get(352)).toBe('2023-12-19');
    expect(dates.get(326)).toBe('2023-12-04');
    expect(dates.get(1)).toBe('2023-01-23');
    for (const iso of dates.values()) expect(iso).toMatch(/^2023-/);
  });

  it('advances the year at the December → January rollover', () => {
    const dates = resolvedDates(ROLLOVER_116);
    expect(dates.get(292)).toBe('2021-01-01');
    expect(dates.get(291)).toBe('2021-01-01');
    expect(dates.get(290)).toBe('2020-12-30');
    expect(dates.get(289)).toBe('2020-12-21');
    /** The session's own January votes stay in the congress year. */
    expect(dates.get(1)).toBe('2020-01-06');
    expect(dates.get(33)).toBe('2020-02-05');
  });

  it('resolves a second lame-duck rollover in a different congress', () => {
    const dates = resolvedDates(ROLLOVER_112);
    expect(dates.get(251)).toBe('2013-01-01');
    expect(dates.get(250)).toBe('2012-12-30');
    expect(dates.get(249)).toBe('2012-12-30');
    expect(dates.get(1)).toBe('2012-01-23');
  });

  it('leaves the menu-published voteDate exactly as it arrived', () => {
    const rolled = parseVoteMenu(ROLLOVER_116);
    expect(rolled[0]).toMatchObject({ voteNumber: 292, voteDate: '01-Jan' });
    expect(parseVoteMenu(MENU)[0]).toMatchObject({ voteNumber: 339, voteDate: '21-Dec' });
  });

  it('derives the same dates whether the feed lists newest or oldest first', () => {
    const newestFirst = `<?xml version="1.0"?><vote_summary><congress>116</congress><session>2</session><congress_year>2020</congress_year><votes><vote><vote_number>00003</vote_number><vote_date>01-Jan</vote_date></vote><vote><vote_number>00002</vote_number><vote_date>30-Dec</vote_date></vote><vote><vote_number>00001</vote_number><vote_date>06-Jan</vote_date></vote></votes></vote_summary>`;
    const oldestFirst = `<?xml version="1.0"?><vote_summary><congress>116</congress><session>2</session><congress_year>2020</congress_year><votes><vote><vote_number>00001</vote_number><vote_date>06-Jan</vote_date></vote><vote><vote_number>00002</vote_number><vote_date>30-Dec</vote_date></vote><vote><vote_number>00003</vote_number><vote_date>01-Jan</vote_date></vote></votes></vote_summary>`;
    const expected = new Map([
      [1, '2020-01-06'],
      [2, '2020-12-30'],
      [3, '2021-01-01'],
    ]);
    expect(resolvedDates(newestFirst)).toEqual(expected);
    expect(resolvedDates(oldestFirst)).toEqual(expected);
  });

  it('falls back to the session nominal year when the menu names no congress year', () => {
    const session = (number: number) =>
      resolvedDates(
        `<?xml version="1.0"?><vote_summary><congress>119</congress><session>${number}</session><votes><vote><vote_number>00001</vote_number><vote_date>09-Jan</vote_date></vote></votes></vote_summary>`,
      ).get(1);
    expect(session(1)).toBe('2025-01-09');
    expect(session(2)).toBe('2026-01-09');
  });

  it('omits the resolved date when the menu names no year at all', () => {
    const votes = parseVoteMenu(
      `<?xml version="1.0"?><vote_summary><votes><vote><vote_number>00001</vote_number><vote_date>09-Jan</vote_date></vote></votes></vote_summary>`,
    );
    expect(votes[0]).toMatchObject({ voteNumber: 1, voteDate: '09-Jan' });
    expect(votes[0]?.voteDateIso).toBeUndefined();
  });

  it('omits a date it cannot parse and keeps resolving the rows around it', () => {
    const dates = resolvedDates(
      `<?xml version="1.0"?><vote_summary><congress>118</congress><session>1</session><congress_year>2023</congress_year><votes>` +
        `<vote><vote_number>00005</vote_number><vote_date>02-Feb</vote_date></vote>` +
        `<vote><vote_number>00004</vote_number><vote_date>31-Feb</vote_date></vote>` +
        `<vote><vote_number>00003</vote_number><vote_date>07-Foo</vote_date></vote>` +
        `<vote><vote_number>00002</vote_number><vote_date/></vote>` +
        `<vote><vote_number>00001</vote_number><vote_date>23-Jan</vote_date></vote>` +
        `</votes></vote_summary>`,
    );
    expect(dates.get(1)).toBe('2023-01-23');
    expect(dates.get(2)).toBeUndefined();
    expect(dates.get(3)).toBeUndefined();
    expect(dates.get(4)).toBeUndefined();
    expect(dates.get(5)).toBe('2023-02-02');
  });

  it('resolves February 29 only in a leap year', () => {
    const leapDay = (congressYear: number) =>
      resolvedDates(
        `<?xml version="1.0"?><vote_summary><congress>118</congress><session>2</session><congress_year>${congressYear}</congress_year><votes><vote><vote_number>00001</vote_number><vote_date>29-Feb</vote_date></vote></votes></vote_summary>`,
      ).get(1);
    expect(leapDay(2024)).toBe('2024-02-29');
    expect(leapDay(2023)).toBeUndefined();
  });
});

describe('senateSessionForDate', () => {
  it.each([
    /** The first year of a congress is session 1, the second year session 2. */
    [105, '1997-01-29', 1],
    [119, '2025-01-03', 1],
    [119, '2026-08-07', 2],
    [116, '2020-12-30', 2],
    /** A second session sitting into January 1–3 of the year after. */
    [115, '2018-01-03', 2],
    [116, '2021-01-01', 2],
    [112, '2013-01-01', 2],
    [116, '2021-01-03', 2],
  ] as const)('%i / %s → session %i', (congress, date, session) => {
    expect(senateSessionForDate(congress, date)).toBe(session);
  });

  it.each([
    [116, '2021-01-04'],
    [116, '2021-02-01'],
    [116, '2018-12-31'],
    [119, '2027-01-04'],
    [105, '2001-06-01'],
  ] as const)('%i / %s is outside the congress → undefined', (congress, date) => {
    expect(senateSessionForDate(congress, date)).toBeUndefined();
  });

  it.each(['', '2026-8-7', '08/07/2026', '2026-08-07T00:00:00Z', ' 2026-08-07'])(
    'rejects the non-YYYY-MM-DD date %j',
    (date) => {
      expect(senateSessionForDate(119, date)).toBeUndefined();
    },
  );

  it('rejects a congress number that is not a positive integer', () => {
    expect(senateSessionForDate(0, '1788-06-01')).toBeUndefined();
    expect(senateSessionForDate(118.5, '2024-03-21')).toBeUndefined();
  });

  it('agrees with the session of every dated vote in the committed LIS menus', () => {
    /** Each fixture is one LIS session menu; its votes' resolved dates must map back to it. */
    for (const [xml, congress, session] of [
      [ROLLOVER_116, 116, 2],
      [ROLLOVER_112, 112, 2],
      [DECEMBER_118, 118, 1],
    ] as const) {
      const dated = parseVoteMenu(xml).filter((vote) => vote.voteDateIso !== undefined);
      expect(dated.length).toBeGreaterThan(0);
      for (const vote of dated) {
        expect(senateSessionForDate(congress, vote.voteDateIso as string), vote.voteDateIso).toBe(
          session,
        );
      }
    }
  });
});

describe('parseRollCallVote — cloture vote (populated document, no amendment)', () => {
  const { vote, members } = parseRollCallVote(CLOTURE);

  it('parses the core metadata and collapses whitespace in dates', () => {
    expect(vote).toMatchObject({
      chamber: 'senate',
      congress: 118,
      session: 2,
      voteNumber: 1,
      voteDate: 'January 8, 2024, 05:27 PM',
      modifyDate: 'January 30, 2024, 06:53 PM',
      question: 'On the Cloture Motion',
      voteQuestionText: 'On the Cloture Motion PN1020',
      voteResult: 'Cloture Motion Agreed to',
      voteResultText: 'Cloture Motion Agreed to (73-15)',
      majorityRequirement: '1/2',
    });
  });

  it('coerces the empty <present/> tally to 0', () => {
    expect(vote.count).toEqual({ yeas: 5, nays: 2, present: 0, absent: 1 });
  });

  it('surfaces the populated document block', () => {
    expect(vote.document).toEqual({
      congress: 118,
      type: 'PN',
      number: '1020',
      name: 'PN1020',
      title:
        'John A. Kazen, of Texas, to be United States District Judge for the Southern District of Texas',
    });
  });

  it('omits an amendment block that has no amendment number', () => {
    expect(vote.amendment).toBeUndefined();
  });

  it('parses every member with a chamber tag', () => {
    expect(members).toHaveLength(8);
    expect(members[0]).toEqual({
      chamber: 'senate',
      memberFull: 'Baldwin (D-WI)',
      firstName: 'Tammy',
      lastName: 'Baldwin',
      party: 'D',
      state: 'WI',
      voteCast: 'Yea',
      lisMemberId: 'S354',
    });
  });
});

describe('parseRollCallVote — amendment vote (populated amendment, partial document)', () => {
  const { vote } = parseRollCallVote(AMENDMENT);

  it('keeps the question clean (the menu carries the measure, not the vote record)', () => {
    expect(vote.question).toBe('On the Amendment');
    expect(vote.voteResultText).toBe('Amendment Rejected (34-62, 3/5 majority required)');
  });

  it('surfaces the populated amendment block', () => {
    expect(vote.amendment).toEqual({
      number: 'S.Amdt. 3331',
      toDocumentNumber: 'H.R. 82',
      toDocumentShortTitle: 'No short title on file',
      purpose: expect.stringContaining('delay the repeal'),
    });
  });

  it('keeps a partial document block (type present, identifiers empty)', () => {
    expect(vote.document).toEqual({ congress: 118, type: 'S.Amdt.' });
  });
});

describe('parseRollCallVote — the amendment an amendment amends', () => {
  /** Trimmed from live senate.gov vote_111_2_00246.xml (2026-12-17). */
  const AMDT_4677 =
    '<document><document_congress>111</document_congress><document_type/><document_number/><document_name/><document_title/><document_short_title/></document><amendment><amendment_number>S.Amdt. 4677</amendment_number><amendment_to_amendment_number>S.Amdt. 4674</amendment_to_amendment_number><amendment_to_document_number>H.R. 3081</amendment_to_document_number><amendment_to_document_short_title>Department of State, Foreign Operations, and Related Programs Appropriations Act, 2010</amendment_to_document_short_title><amendment_purpose>To extend funding at the level provided until February 4, 2011.</amendment_purpose></amendment>';

  it('names the amendment S.Amdt. 4677 amends on 111/2 vote 246, in the feed’s order', () => {
    const { vote } = parseRollCallVote(detailXml(AMDT_4677, 111, 2, 246));
    expect(vote.amendment).toEqual({
      number: 'S.Amdt. 4677',
      toAmendmentNumber: 'S.Amdt. 4674',
      toDocumentNumber: 'H.R. 3081',
      toDocumentShortTitle:
        'Department of State, Foreign Operations, and Related Programs Appropriations Act, 2010',
      purpose: 'To extend funding at the level provided until February 4, 2011.',
    });
    expect(Object.keys(vote.amendment!)).toEqual([
      'number',
      'toAmendmentNumber',
      'toDocumentNumber',
      'toDocumentShortTitle',
      'purpose',
    ]);
    /** The parsed identifiers stay the voted amendment's (issue #133). */
    expect(vote).toMatchObject({
      amendmentType: 'samdt',
      amendmentNumber: 4677,
      billType: 'hr',
      billNumber: 3081,
    });
  });

  it('names a third-degree chain, and leaves an empty link out', () => {
    const { vote } = parseRollCallVote(
      detailXml(
        '<amendment><amendment_number>S.Amdt. 2358</amendment_number><amendment_to_amendment_number>S.Amdt. 2355</amendment_to_amendment_number><amendment_to_amendment_to_amendment_number>S.Amdt. 2327</amendment_to_amendment_to_amendment_number><amendment_to_document_number>H.R. 2669</amendment_to_document_number></amendment>',
      ),
    );
    expect(vote.amendment).toEqual({
      number: 'S.Amdt. 2358',
      toAmendmentNumber: 'S.Amdt. 2355',
      toAmendmentToAmendmentNumber: 'S.Amdt. 2327',
      toDocumentNumber: 'H.R. 2669',
    });
    expect(vote.amendmentNumber).toBe(2358);
    /** Vote 336's record publishes both links empty. */
    expect(parseRollCallVote(AMENDMENT).vote.amendment).not.toHaveProperty('toAmendmentNumber');
    expect(parseRollCallVote(AMENDMENT).vote.amendment).not.toHaveProperty(
      'toAmendmentToAmendmentNumber',
    );
  });
});

describe('parseRollCallVote — the vote that broke a tie', () => {
  it('names who broke the 115/2 vote 274 tie and how they voted', () => {
    const { vote, members } = parseRollCallVote(TIE_BREAKER_VOTE_115);
    expect(vote.tieBreaker).toEqual({ byWhom: 'Vice President', vote: 'Yea' });
    expect(vote.count).toEqual({ yeas: 2, nays: 2, present: 0, absent: 0 });
    /** The tie-breaking vote is no senator's: the roster stays the four members. */
    expect(members).toHaveLength(4);
  });

  it('leaves it out when the record publishes the block empty', () => {
    for (const xml of [
      CLOTURE,
      AMENDMENT,
      MEASURES_VOTE_106,
      MEASURES_VOTE_110,
      EN_BLOC_VOTE_116,
    ]) {
      expect(parseRollCallVote(xml).vote).not.toHaveProperty('tieBreaker');
    }
  });

  it('keeps whichever half the record publishes', () => {
    const { vote } = parseRollCallVote(
      detailXml('<tie_breaker><by_whom>Vice President</by_whom><tie_breaker_vote/></tie_breaker>'),
    );
    expect(vote.tieBreaker).toEqual({ byWhom: 'Vice President' });
  });
});

describe('parseRollCallVote — edge cases', () => {
  it('coerces a single <member> into a one-element roster', () => {
    const { members } = parseRollCallVote(
      `<?xml version="1.0"?><roll_call_vote><congress>119</congress><session>1</session><vote_number>5</vote_number><count><yeas>1</yeas><nays>0</nays><present/><absent>0</absent></count><members><member><member_full>King (I-ME)</member_full><party>I</party><state>ME</state><vote_cast>Yea</vote_cast><lis_member_id>S363</lis_member_id></member></members></roll_call_vote>`,
    );
    expect(members).toHaveLength(1);
    expect(members[0]).toMatchObject({ memberFull: 'King (I-ME)', voteCast: 'Yea' });
  });

  it('parses Present casts and a non-empty present tally', () => {
    const { vote, members } = parseRollCallVote(
      `<?xml version="1.0"?><roll_call_vote><congress>119</congress><session>1</session><vote_number>9</vote_number><count><yeas>1</yeas><nays>1</nays><present>1</present><absent>0</absent></count><members><member><last_name>A</last_name><party>D</party><vote_cast>Yea</vote_cast></member><member><last_name>B</last_name><party>R</party><vote_cast>Present</vote_cast></member><member><last_name>C</last_name><party>R</party><vote_cast>Nay</vote_cast></member></members></roll_call_vote>`,
    );
    expect(vote.count.present).toBe(1);
    expect(members.find((m) => m.voteCast === 'Present')?.lastName).toBe('B');
  });

  it('throws when the root element is missing', () => {
    expect(() => parseRollCallVote('<vote_summary/>')).toThrow(/roll_call_vote/);
  });
});

describe('computePartyTotals', () => {
  it('aggregates the cloture roster by party and cast, ordered by participation', () => {
    const { members } = parseRollCallVote(CLOTURE);
    expect(computePartyTotals(members)).toEqual([
      { party: 'D', yea: 3, nay: 0, present: 0, notVoting: 0 },
      { party: 'R', yea: 0, nay: 2, present: 0, notVoting: 1 },
      { party: 'I', yea: 2, nay: 0, present: 0, notVoting: 0 },
    ]);
  });

  it('reconciles with the official count block (yea/nay/not-voting sum)', () => {
    const { vote, members } = parseRollCallVote(CLOTURE);
    const totals = computePartyTotals(members);
    const sum = (key: 'yea' | 'nay' | 'notVoting') => totals.reduce((n, t) => n + t[key], 0);
    expect(sum('yea')).toBe(vote.count.yeas);
    expect(sum('nay')).toBe(vote.count.nays);
    expect(sum('notVoting')).toBe(vote.count.absent);
  });

  it('aggregates the amendment roster', () => {
    const { members } = parseRollCallVote(AMENDMENT);
    expect(computePartyTotals(members)).toEqual([
      { party: 'D', yea: 0, nay: 4, present: 0, notVoting: 0 },
      { party: 'R', yea: 2, nay: 0, present: 0, notVoting: 0 },
    ]);
  });

  it('returns an empty array for an empty roster', () => {
    expect(computePartyTotals([])).toEqual([]);
  });
});

const IDENTIFIER_KEYS = [
  'billType',
  'billNumber',
  'amendmentType',
  'amendmentNumber',
  'nominationNumber',
] as const;

function menuXml(voteBody: string, congress = 119, session = 1): string {
  return `<?xml version="1.0" encoding="UTF-8"?><vote_summary><congress>${congress}</congress><session>${session}</session><votes><vote><vote_number>00001</vote_number><vote_tally><yeas>50</yeas><nays>50</nays></vote_tally>${voteBody}</vote></votes></vote_summary>`;
}

function detailXml(body: string, congress = 119, session = 1, voteNumber = 1): string {
  return `<?xml version="1.0" encoding="UTF-8"?><roll_call_vote><congress>${congress}</congress><session>${session}</session><vote_number>${voteNumber}</vote_number><count><yeas>50</yeas><nays>50</nays><present/><absent/></count>${body}</roll_call_vote>`;
}

function expectNoIdentifiers(record: Record<string, unknown> | undefined): void {
  expect(record).toBeDefined();
  for (const key of IDENTIFIER_KEYS) {
    expect(record).not.toHaveProperty(key);
  }
}

describe('parseVoteMenu and parseRollCallVote — parsed identifiers (issue #133)', () => {
  it.each([
    ['H.R. 10545', 'hr', 10545, 'H.R.', '10545'],
    ['S. 1071', 's', 1071, 'S.', '1071'],
    ['H.J.Res. 45', 'hjres', 45, 'H.J.Res.', '45'],
    ['S.J.Res. 82', 'sjres', 82, 'S.J.Res.', '82'],
    ['H.Con.Res. 14', 'hconres', 14, 'H.Con.Res.', '14'],
    ['S.Con.Res. 22', 'sconres', 22, 'S.Con.Res.', '22'],
    ['H.Res. 755', 'hres', 755, 'H.Res.', '755'],
    ['S.Res. 532', 'sres', 532, 'S.Res.', '532'],
    ['h. r. 07', 'hr', 7, 'h.r.', '07'],
  ] as const)(
    'maps %s to { billType: %s, billNumber: %i } across menu and detail XML',
    (label, billType, billNumber, docType, docNumber) => {
      const [row] = parseVoteMenu(
        menuXml(`<issue>${label}</issue><question>On Passage</question>`),
      );
      expect(row).toMatchObject({ issue: label, billType, billNumber });
      expect(row).not.toHaveProperty('amendmentType');
      expect(row).not.toHaveProperty('amendmentNumber');
      expect(row).not.toHaveProperty('nominationNumber');

      const { vote } = parseRollCallVote(
        detailXml(
          `<document><document_type>${docType}</document_type><document_number>${docNumber}</document_number><document_name>${label}</document_name></document>`,
        ),
      );
      expect(vote).toMatchObject({ billType, billNumber });
      expect(vote.document).toMatchObject({ type: docType, number: docNumber, name: label });
      expect(vote).not.toHaveProperty('amendmentType');
      expect(vote).not.toHaveProperty('nominationNumber');
    },
  );

  it('parses H.Res. 755 from the committed 116/2 rollover menu fixture', () => {
    const row = parseVoteMenu(ROLLOVER_116).find((v) => v.issue === 'H.Res. 755');
    expect(row).toMatchObject({ issue: 'H.Res. 755', billType: 'hres', billNumber: 755 });
  });

  it('derives billType/billNumber from document type + number when document_name is absent', () => {
    const { vote } = parseRollCallVote(
      detailXml(
        '<document><document_type>H.R.</document_type><document_number>1836</document_number></document>',
      ),
    );
    expect(vote).toMatchObject({ billType: 'hr', billNumber: 1836 });
  });

  it('emits both the voted amendment and underlying bill on 118/2 vote 336 (menu and detail)', () => {
    const menuRow = parseVoteMenu(MENU).find((v) => v.voteNumber === 336);
    const { vote } = parseRollCallVote(AMENDMENT);
    const expected = {
      amendmentType: 'samdt',
      amendmentNumber: 3331,
      billType: 'hr',
      billNumber: 82,
    };
    expect(menuRow).toMatchObject({ issue: 'H.R. 82', measure: 'S.Amdt. 3331', ...expected });
    expect(vote).toMatchObject(expected);
    expect(vote.amendment).toMatchObject({ number: 'S.Amdt. 3331', toDocumentNumber: 'H.R. 82' });
    expect(menuRow).not.toHaveProperty('nominationNumber');
    expect(vote).not.toHaveProperty('nominationNumber');
  });

  it('emits the voted amendment (never amendment_to_amendment_number) on 119/1 vote 363', () => {
    /** Trimmed from live senate.gov vote_menu_119_1.xml and vote_119_1_00363.xml (2026-12-16). */
    const [menuRow] = parseVoteMenu(
      menuXml(
        '<issue>H.R. 1</issue><question>On the Amendment\n        <measure>S.Amdt. 2814</measure></question><result>Agreed to</result>',
      ),
    );
    const { vote } = parseRollCallVote(
      detailXml(
        '<document><document_congress>119</document_congress><document_type>S.Amdt.</document_type><document_number/><document_name/></document><amendment><amendment_number>S.Amdt. 2814</amendment_number><amendment_to_amendment_number>S.Amdt. 2360</amendment_to_amendment_number><amendment_to_document_number>H.R. 1</amendment_to_document_number></amendment>',
        119,
        1,
        363,
      ),
    );
    const expected = {
      amendmentType: 'samdt',
      amendmentNumber: 2814,
      billType: 'hr',
      billNumber: 1,
    };
    expect(menuRow).toMatchObject(expected);
    expect(vote).toMatchObject(expected);
  });

  it('emits S.Amdt. 2382 and H.R. 1 on 119/1 vote 358', () => {
    const [menuRow] = parseVoteMenu(
      menuXml(
        '<issue>H.R. 1</issue><question>On the Amendment\n        <measure>S.Amdt. 2382</measure></question>',
      ),
    );
    expect(menuRow).toMatchObject({
      amendmentType: 'samdt',
      amendmentNumber: 2382,
      billType: 'hr',
      billNumber: 1,
    });
  });

  it('emits both amendment and bill on 107/1 vote 175 when <document/> is empty', () => {
    /** Trimmed from live senate.gov vote_107_1_00175.xml (2026-12-16). */
    const { vote } = parseRollCallVote(
      detailXml(
        '<document><document_type/><document_number/><document_name/><document_title/><document_short_title/></document><amendment><amendment_number>S.Amdt. 487</amendment_number><amendment_to_amendment_number>S.Amdt. 358</amendment_to_amendment_number><amendment_to_document_number>S. 1</amendment_to_document_number></amendment>',
        107,
        1,
        175,
      ),
    );
    expect(vote.document).toBeUndefined();
    expect(vote).toMatchObject({
      amendmentType: 'samdt',
      amendmentNumber: 487,
      billType: 's',
      billNumber: 1,
    });
  });

  it('supports H.Amdt., issue fallback on list, and single-document fallback on detail', () => {
    const [menuRow] = parseVoteMenu(
      menuXml('<issue>H.Amdt. 97</issue><question>On the Amendment</question>'),
    );
    expect(menuRow).toMatchObject({ amendmentType: 'hamdt', amendmentNumber: 97 });
    expect(menuRow).not.toHaveProperty('billType');

    const { vote } = parseRollCallVote(
      detailXml(
        '<document><document_type>S.Amdt.</document_type><document_number>412</document_number><document_name>S.Amdt. 412</document_name></document>',
      ),
    );
    expect(vote).toMatchObject({ amendmentType: 'samdt', amendmentNumber: 412 });
    expect(vote).not.toHaveProperty('billType');
  });

  it('emits nominationNumber (plain and partitioned) with the other four fields absent', () => {
    const clotureMenu = parseVoteMenu(MENU).find((v) => v.voteNumber === 1);
    const clotureDetail = parseRollCallVote(CLOTURE).vote;
    expect(clotureMenu).toMatchObject({ issue: 'PN1020', nominationNumber: 'PN1020' });
    expect(clotureDetail).toMatchObject({ nominationNumber: 'PN1020' });

    /** Trimmed from live senate.gov vote_menu_119_1.xml and vote_119_1_00379.xml (2026-12-16). */
    const [partMenu] = parseVoteMenu(
      menuXml('<issue>pn12-24</issue><question>On the Nomination</question>'),
    );
    const partDetail = parseRollCallVote(
      detailXml(
        '<document><document_congress>119</document_congress><document_type>PN</document_type><document_number>12-24</document_number><document_name>PN12-24</document_name></document>',
        119,
        1,
        379,
      ),
    ).vote;
    const partNoName = parseRollCallVote(
      detailXml(
        '<document><document_type>PN</document_type><document_number>373</document_number></document>',
      ),
    ).vote;

    expect(partMenu).toMatchObject({ issue: 'pn12-24', nominationNumber: 'PN12-24' });
    expect(partDetail).toMatchObject({ nominationNumber: 'PN12-24' });
    expect(partNoName).toMatchObject({ nominationNumber: 'PN373' });

    for (const record of [clotureMenu, clotureDetail, partMenu, partDetail, partNoName]) {
      expect(record).not.toHaveProperty('billType');
      expect(record).not.toHaveProperty('billNumber');
      expect(record).not.toHaveProperty('amendmentType');
      expect(record).not.toHaveProperty('amendmentNumber');
    }
  });

  it('omits all five fields on treaties, motions, blanks, malformed citations, and en bloc votes', () => {
    const [treatyMenu] = parseVoteMenu(menuXml('<issue>Treaty Doc. 112-8</issue>'));
    const [treatyCompact] = parseVoteMenu(menuXml('<issue>TREATYDOC1128</issue>'));
    const [motionMenu] = parseVoteMenu(
      menuXml('<issue>n/a</issue><question>On the Motion</question>'),
    );
    const [blankMenu] = parseVoteMenu(menuXml('<issue/>'));
    const [zeroMenu] = parseVoteMenu(menuXml('<issue>H.R. 0</issue>'));
    const [unsafeMenu] = parseVoteMenu(menuXml('<issue>H.R. 9007199254740992</issue>'));
    const [dottedDigits] = parseVoteMenu(menuXml('<issue>S. 1.5</issue>'));
    const [spacedDigits] = parseVoteMenu(menuXml('<issue>H.R. 1 2</issue>'));
    const [spacedPn] = parseVoteMenu(menuXml('<issue>PN 12-24</issue>'));
    const [enBlocMenu] = parseVoteMenu(
      menuXml(
        '<en_bloc><matter><issue>PN416-9</issue><question>On the Nomination</question><result>Confirmed</result></matter></en_bloc>',
      ),
    );
    const [enBlocWithIssue] = parseVoteMenu(
      menuXml('<issue>H.R. 1</issue><en_bloc><matter><issue>PN416-9</issue></matter></en_bloc>'),
    );
    const [multiMeasure] = parseVoteMenu(
      menuXml(
        '<issue>H.R. 1</issue><question>On the Amendment <measure>S.Amdt. 1</measure><measure>S.Amdt. 2</measure></question>',
      ),
    );

    /** Trimmed from live senate.gov vote_118_1_00172.xml, vote_118_2_00129.xml, and vote_119_1_00655.xml. */
    const treatyDetail = parseRollCallVote(
      detailXml(
        '<document><document_type>Treaty Doc.</document_type><document_number>112-8</document_number><document_name>Treaty Doc. 112-8</document_name></document>',
        118,
        1,
        172,
      ),
    ).vote;
    const motionDetail = parseRollCallVote(
      detailXml('<question>On the Motion</question>', 118, 2, 129),
    ).vote;
    const enBlocDetail = parseRollCallVote(
      detailXml(
        '<document><document_type>PN</document_type><document_number>25-29</document_number><document_name>PN25-29</document_name></document><amendment><amendment_number/></amendment><document><document_type>PN</document_type><document_number>26-37</document_number><document_name>PN26-37</document_name></document><amendment><amendment_number/></amendment>',
        119,
        1,
        655,
      ),
    ).vote;
    const multiAmdtDetail = parseRollCallVote(
      detailXml(
        '<document><document_type>S.</document_type><document_number>1</document_number><document_name>S. 1</document_name></document><amendment><amendment_number>S.Amdt. 1</amendment_number></amendment><amendment><amendment_number>S.Amdt. 2</amendment_number></amendment>',
      ),
    ).vote;

    expect(enBlocDetail.document).toBeUndefined();
    expect(enBlocDetail.amendment).toBeUndefined();
    for (const record of [
      treatyMenu,
      treatyCompact,
      motionMenu,
      blankMenu,
      zeroMenu,
      unsafeMenu,
      dottedDigits,
      spacedDigits,
      spacedPn,
      enBlocMenu,
      enBlocWithIssue,
      multiMeasure,
      treatyDetail,
      motionDetail,
      enBlocDetail,
      multiAmdtDetail,
    ]) {
      expectNoIdentifiers(record);
    }
  });

  it('omits billType/billNumber when an amendment targets a treaty, and never pairs amendment with nomination', () => {
    const treatyAmdt = parseRollCallVote(
      detailXml(
        '<amendment><amendment_number>S.Amdt. 100</amendment_number><amendment_to_document_number>Treaty Doc. 112-8</amendment_to_document_number></amendment>',
      ),
    ).vote;
    expect(treatyAmdt).toMatchObject({ amendmentType: 'samdt', amendmentNumber: 100 });
    expect(treatyAmdt).not.toHaveProperty('billType');
    expect(treatyAmdt).not.toHaveProperty('billNumber');

    const malformedAmdtOnPn = parseRollCallVote(
      detailXml(
        '<document><document_type>PN</document_type><document_number>12-24</document_number><document_name>PN12-24</document_name></document><amendment><amendment_number>unrecognized</amendment_number></amendment>',
      ),
    ).vote;
    expectNoIdentifiers(malformedAmdtOnPn);
  });

  it('parses direct bill citations via parseBillIdentifier and rejects non-bills', () => {
    expect(parseBillIdentifier('  H.R. 1  ')).toEqual({ billType: 'hr', billNumber: 1 });
    expect(parseBillIdentifier('SCONRES22')).toEqual({ billType: 'sconres', billNumber: 22 });
    expect(parseBillIdentifier(undefined)).toBeUndefined();
    expect(parseBillIdentifier('')).toBeUndefined();
    expect(parseBillIdentifier('S.Amdt. 1')).toBeUndefined();
    expect(parseBillIdentifier('PN117')).toBeUndefined();
    expect(parseBillIdentifier('S. 1.5')).toBeUndefined();
  });
});

describe('parseVoteMenu and parseRollCallVote — single-matter votes carry no matters (issue #149)', () => {
  it('leaves every row of the single-matter menus without a matters key', () => {
    for (const xml of [MENU, ROLLOVER_116, ROLLOVER_112, DECEMBER_118]) {
      for (const row of parseVoteMenu(xml)) expect(row).not.toHaveProperty('matters');
    }
  });

  it('keeps the menu row and vote record field order of a single-matter amendment vote', () => {
    expect(Object.keys(parseVoteMenu(MENU)[2]!)).toEqual([
      'chamber',
      'voteNumber',
      'yeas',
      'nays',
      'voteDate',
      'voteDateIso',
      'issue',
      'question',
      'measure',
      'result',
      'title',
      'billType',
      'billNumber',
      'amendmentType',
      'amendmentNumber',
    ]);
    expect(Object.keys(parseRollCallVote(AMENDMENT).vote)).toEqual([
      'chamber',
      'congress',
      'session',
      'voteNumber',
      'count',
      'voteDate',
      'modifyDate',
      'question',
      'voteQuestionText',
      'voteTitle',
      'voteResult',
      'voteResultText',
      'voteDocumentText',
      'majorityRequirement',
      'document',
      'amendment',
      'billType',
      'billNumber',
      'amendmentType',
      'amendmentNumber',
    ]);
  });

  it('leaves the cloture vote record (one <document>, one empty <amendment>) without matters', () => {
    const { vote } = parseRollCallVote(CLOTURE);
    expect(vote).not.toHaveProperty('matters');
    expect(vote.document).toMatchObject({ name: 'PN1020' });
  });
});

/** A one-row menu whose row holds an `<en_bloc>` of these `<matter>` bodies. */
const enBlocMenu = (matters: string[], rowBody = '') =>
  menuXml(`${rowBody}<en_bloc>${matters.map((m) => `<matter>${m}</matter>`).join('')}</en_bloc>`);
const pnMatter = (n: number, question = 'On the Nomination', result = 'Confirmed') =>
  `<issue>PN${n}</issue><question>${question}</question><result>${result}</result>`;

describe('parseVoteMenu — matters of en bloc and multi-amendment rows (issue #149)', () => {
  it('lists each en bloc matter of 119/1 vote 522 in menu order and hoists the shared question and result', () => {
    const [row, neighbour] = parseVoteMenu(EN_BLOC_MENU_119);
    expect(row).toMatchObject({
      voteNumber: 522,
      question: 'On the Cloture Motion',
      result: 'Rejected',
      yeas: 51,
      nays: 48,
    });
    expect(row!.matters).toHaveLength(48);
    expect(row!.matters!.slice(0, 2)).toEqual([
      {
        issue: 'PN25-28',
        question: 'On the Cloture Motion',
        result: 'Rejected',
        nominationNumber: 'PN25-28',
      },
      {
        issue: 'PN12-19',
        question: 'On the Cloture Motion',
        result: 'Rejected',
        nominationNumber: 'PN12-19',
      },
    ]);
    expect(row!.matters!.at(-1)).toMatchObject({ issue: 'PN55-25', nominationNumber: 'PN55-25' });
    for (const matter of row!.matters!) {
      expect(matter).toMatchObject({ question: 'On the Cloture Motion', result: 'Rejected' });
      expect(matter.nominationNumber).toBe(matter.issue);
    }
    for (const key of ['issue', 'measure', 'document', 'amendment']) {
      expect(row).not.toHaveProperty(key);
    }
    expectNoIdentifiers(row);
    expect(neighbour).toMatchObject({ voteNumber: 521 });
    expect(neighbour).not.toHaveProperty('matters');
  });

  it('carries billType sjres and each joint resolution number on the twenty matters of 116/1 vote 179', () => {
    const rows = parseVoteMenu(EN_BLOC_MENU_116);
    const row = rows.find((r) => r.voteNumber === 179)!;
    expect(row).toMatchObject({ question: 'On the Joint Resolution', result: 'Passed' });
    expect(row.matters!.map((m) => [m.issue, m.billType, m.billNumber])).toEqual(
      SJRES_179.map((n) => [`S.J.Res. ${n}`, 'sjres', n]),
    );
    expectNoIdentifiers(row);
    for (const neighbour of rows.filter((r) => r.voteNumber !== 179)) {
      expect(neighbour).not.toHaveProperty('matters');
    }
  });

  it('lists each nested <measure> of 106/2 vote 199 with its amendment and the row’s bill', () => {
    const rows = parseVoteMenu(MEASURES_MENU_106);
    const row = rows.find((r) => r.voteNumber === 199)!;
    expect(row).toMatchObject({
      issue: 'H.R. 4810',
      question: 'On the Motion',
      result: 'Rejected',
    });
    expect(row.matters).toEqual([
      {
        measure: 'S.Amdt. 3864',
        billType: 'hr',
        billNumber: 4810,
        amendmentType: 'samdt',
        amendmentNumber: 3864,
      },
      {
        measure: 'S.Amdt. 3865',
        billType: 'hr',
        billNumber: 4810,
        amendmentType: 'samdt',
        amendmentNumber: 3865,
      },
    ]);
    expect(row).not.toHaveProperty('measure');
    expectNoIdentifiers(row);
    for (const neighbour of rows.filter((r) => r.voteNumber !== 199)) {
      expect(neighbour).not.toHaveProperty('matters');
    }
  });

  it('lists two and three measures on 110/1 votes 262 and 335', () => {
    const rows = parseVoteMenu(MEASURES_MENU_110);
    const measuresOf = (voteNumber: number) =>
      rows
        .find((r) => r.voteNumber === voteNumber)!
        .matters!.map((m) => [m.measure, m.amendmentNumber, m.billType, m.billNumber]);
    expect(measuresOf(262)).toEqual([
      ['S.Amdt. 2356', 2356, 'hr', 2669],
      ['S.Amdt. 2358', 2358, 'hr', 2669],
    ]);
    expect(measuresOf(335)).toEqual([
      ['S.Amdt. 2812', 2812, 'hr', 3074],
      ['S.Amdt. 2813', 2813, 'hr', 3074],
      ['S.Amdt. 2814', 2814, 'hr', 3074],
    ]);
    expect(rows.find((r) => r.voteNumber === 263)).not.toHaveProperty('matters');
    for (const voteNumber of [262, 335]) {
      expect(rows.find((r) => r.voteNumber === voteNumber)).toMatchObject({
        issue: voteNumber === 262 ? 'H.R. 2669' : 'H.R. 3074',
      });
    }
  });

  it('keeps a row’s own question and result over the matters’ shared ones', () => {
    const [row] = parseVoteMenu(
      enBlocMenu(
        [pnMatter(1), pnMatter(2)],
        '<question>On the Motion</question><result>Agreed to</result>',
      ),
    );
    expect(row).toMatchObject({ question: 'On the Motion', result: 'Agreed to' });
    expect(row!.matters!.map((m) => m.result)).toEqual(['Confirmed', 'Confirmed']);
  });

  it('hoists only the value every matter shares', () => {
    const [differentResults] = parseVoteMenu(
      enBlocMenu([pnMatter(1), pnMatter(2, 'On the Nomination', 'Rejected')]),
    );
    expect(differentResults).toMatchObject({ question: 'On the Nomination' });
    expect(differentResults).not.toHaveProperty('result');

    const [differentQuestions] = parseVoteMenu(
      enBlocMenu([pnMatter(1), pnMatter(2, 'On the Cloture Motion')]),
    );
    expect(differentQuestions).toMatchObject({ result: 'Confirmed' });
    expect(differentQuestions).not.toHaveProperty('question');

    /** A matter with no question or result of its own leaves the row's values unknown. */
    const [partial] = parseVoteMenu(enBlocMenu([pnMatter(1), '<issue>PN2</issue>']));
    expect(partial).not.toHaveProperty('question');
    expect(partial).not.toHaveProperty('result');
    expect(partial!.matters![1]).toEqual({ issue: 'PN2', nominationNumber: 'PN2' });
  });

  it('lists a lone <matter> as a one-entry matters array', () => {
    const [row] = parseVoteMenu(enBlocMenu([pnMatter(416)]));
    expect(row!.matters).toEqual([
      {
        issue: 'PN416',
        question: 'On the Nomination',
        result: 'Confirmed',
        nominationNumber: 'PN416',
      },
    ]);
    expectNoIdentifiers(row);
  });

  it('keeps a row-level issue beside its en bloc matters without parsing identifiers from it', () => {
    const [row] = parseVoteMenu(
      menuXml('<issue>H.R. 1</issue><en_bloc><matter><issue>PN416-9</issue></matter></en_bloc>'),
    );
    expect(row).toMatchObject({ issue: 'H.R. 1' });
    expect(row!.matters).toEqual([{ issue: 'PN416-9', nominationNumber: 'PN416-9' }]);
    expectNoIdentifiers(row);
  });

  it('lists every matter of an en bloc row past the largest the feed has published (107)', () => {
    const numbers = Array.from({ length: 150 }, (_, i) => i + 1);
    const [row] = parseVoteMenu(enBlocMenu(numbers.map((n) => pnMatter(n))));
    expect(row!.matters!.map((m) => m.nominationNumber)).toEqual(numbers.map((n) => `PN${n}`));
    expect(row).toMatchObject({ question: 'On the Nomination', result: 'Confirmed' });
  });
});

describe('parseRollCallVote — matters of multi-matter vote records (issue #149)', () => {
  it('pairs each <document> of 116/1 vote 179 with its empty <amendment>, in the record’s order', () => {
    const { vote, members } = parseRollCallVote(EN_BLOC_VOTE_116);
    expect(vote.matters).toHaveLength(20);
    /** The record lists the matters in reverse menu order; the parser keeps the feed's order. */
    expect(vote.matters!.map((m) => [m.document?.name, m.billType, m.billNumber])).toEqual(
      SJRES_179.toReversed().map((n) => [`S.J.Res. ${n}`, 'sjres', n]),
    );
    expect(vote.matters![0]).toEqual({
      document: {
        congress: 116,
        type: 'S.J.Res.',
        number: '48',
        name: 'S.J.Res. 48',
        title:
          'A joint resolution providing for congressional disapproval of the proposed transfer to the United Arab Emirates certain defense articles and services.',
      },
      billType: 'sjres',
      billNumber: 48,
    });
    for (const matter of vote.matters!) expect(matter).not.toHaveProperty('amendment');
    expect(vote.document).toBeUndefined();
    expect(vote.amendment).toBeUndefined();
    expectNoIdentifiers(vote);
    expect(members).toHaveLength(4);
  });

  it('names the same matters on the record as on the 116/1 vote 179 menu row', () => {
    const row = parseVoteMenu(EN_BLOC_MENU_116).find((r) => r.voteNumber === 179)!;
    const { vote } = parseRollCallVote(EN_BLOC_VOTE_116);
    expect(new Set(vote.matters!.map((m) => m.document?.name))).toEqual(
      new Set(row.matters!.map((m) => m.issue)),
    );
  });

  it('lists the two amendments and then the bill of 106/2 vote 199', () => {
    const { vote } = parseRollCallVote(MEASURES_VOTE_106);
    const toBill =
      'A bill to provide for reconciliation pursuant to section 103(a)(1) of the concurrent resolution on the budget for fiscal year 2001. Marriage Tax Penalty Relief Reconciliation Act of 2000';
    expect(vote.matters).toEqual([
      {
        amendment: {
          number: 'S.Amdt. 3864',
          toDocumentNumber: 'H.R. 4810',
          toDocumentShortTitle: toBill,
          purpose:
            'To amend the Internal Revenue Code of 1986 to provide marriage tax relief by adjusting the standard deduction, 15-percent and 28-percent rate brackets, and earned income credit, and for other purposes.',
        },
        billType: 'hr',
        billNumber: 4810,
        amendmentType: 'samdt',
        amendmentNumber: 3864,
      },
      {
        amendment: {
          number: 'S.Amdt. 3865',
          toAmendmentNumber: 'S.Amdt. 3863',
          toDocumentNumber: 'H.R. 4810',
          toDocumentShortTitle: toBill,
          purpose: 'To strike sunset provision.',
        },
        billType: 'hr',
        billNumber: 4810,
        amendmentType: 'samdt',
        amendmentNumber: 3865,
      },
      {
        document: {
          type: 'H.R.',
          number: '4810',
          name: 'H.R. 4810',
          title:
            'A bill to provide for reconciliation pursuant to section 103(a)(1) of the concurrent resolution on the budget for fiscal year 2001.',
          shortTitle: toBill,
        },
        billType: 'hr',
        billNumber: 4810,
      },
    ]);
    expect(vote).toMatchObject({ question: 'On the Motion', voteResult: 'Motion Rejected' });
    expectNoIdentifiers(vote);
  });

  it('lists both amendments of 110/1 vote 262', () => {
    const { vote } = parseRollCallVote(MEASURES_VOTE_110);
    expect(
      vote.matters!.map((m) => [m.amendment?.number, m.amendment?.purpose, m.billNumber]),
    ).toEqual([
      ['S.Amdt. 2356', 'Relative to I. Lewis "Scooter" Libby.', 2669],
      ['S.Amdt. 2358', 'Relative to illegal aliens qualifying for Social Security benefits.', 2669],
    ]);
    /** 2358 amends 2355, which amends 2327; 2356 amends 2327 directly. */
    expect(
      vote.matters!.map((m) => [
        m.amendment?.toAmendmentNumber,
        m.amendment?.toAmendmentToAmendmentNumber,
        m.amendmentNumber,
      ]),
    ).toEqual([
      ['S.Amdt. 2327', undefined, 2356],
      ['S.Amdt. 2355', 'S.Amdt. 2327', 2358],
    ]);
    expect(vote.matters![0]!.amendment).not.toHaveProperty('toAmendmentToAmendmentNumber');
  });

  it('pairs one <document> with the first of two <amendment>s, giving two matters', () => {
    const { vote } = parseRollCallVote(
      detailXml(
        '<document><document_type>S.</document_type><document_number>1</document_number><document_name>S. 1</document_name></document><amendment><amendment_number>S.Amdt. 1</amendment_number></amendment><amendment><amendment_number>S.Amdt. 2</amendment_number></amendment>',
      ),
    );
    expect(vote.matters).toEqual([
      {
        document: { type: 'S.', number: '1', name: 'S. 1' },
        amendment: { number: 'S.Amdt. 1' },
        billType: 's',
        billNumber: 1,
        amendmentType: 'samdt',
        amendmentNumber: 1,
      },
      { amendment: { number: 'S.Amdt. 2' }, amendmentType: 'samdt', amendmentNumber: 2 },
    ]);
    expectNoIdentifiers(vote);
  });

  it('reads the nominations of an en bloc record (trimmed from 119/1 vote 655)', () => {
    const { vote } = parseRollCallVote(
      detailXml(
        '<document><document_type>PN</document_type><document_number>25-29</document_number><document_name>PN25-29</document_name></document><amendment><amendment_number/></amendment><document><document_type>PN</document_type><document_number>26-37</document_number><document_name>PN26-37</document_name></document><amendment><amendment_number/></amendment>',
        119,
        1,
        655,
      ),
    );
    expect(vote.matters!.map((m) => m.nominationNumber)).toEqual(['PN25-29', 'PN26-37']);
  });

  it('drops a pair empty on both sides, and omits matters when every pair is empty', () => {
    const emptyPair =
      '<document><document_type/><document_number/><document_name/></document><amendment><amendment_number/><amendment_purpose>No Statement of Purpose on File.</amendment_purpose></amendment>';
    const { vote } = parseRollCallVote(
      detailXml(
        `<document><document_type>PN</document_type><document_number>7</document_number><document_name>PN7</document_name></document><amendment><amendment_number/></amendment>${emptyPair}`,
      ),
    );
    expect(vote.matters).toEqual([
      { document: { type: 'PN', number: '7', name: 'PN7' }, nominationNumber: 'PN7' },
    ]);

    const allEmpty = parseRollCallVote(detailXml(`${emptyPair}${emptyPair}`)).vote;
    expect(allEmpty).not.toHaveProperty('matters');
    expectNoIdentifiers(allEmpty);
  });

  it('pairs every <document>/<amendment> of a record past the largest the feed has published (107)', () => {
    const numbers = Array.from({ length: 150 }, (_, i) => i + 1);
    const { vote } = parseRollCallVote(
      detailXml(
        numbers
          .map(
            (n) =>
              `<document><document_type>PN</document_type><document_number>${n}</document_number><document_name>PN${n}</document_name></document><amendment><amendment_number/></amendment>`,
          )
          .join(''),
      ),
    );
    expect(vote.matters!.map((m) => m.nominationNumber)).toEqual(numbers.map((n) => `PN${n}`));
  });
});

describe('Senate vote identifier parsing timing', () => {
  function leastCpuMicrosPerCall(fn: () => void, batch: number, rounds = 5): number {
    let least = Number.POSITIVE_INFINITY;
    for (let round = 0; round < rounds; round++) {
      const start = process.threadCpuUsage();
      for (let i = 0; i < batch; i++) fn();
      const used = process.threadCpuUsage(start);
      least = Math.min(least, (used.user + used.system) / batch);
    }
    return least;
  }

  function assertLinear(
    build: (chars: number) => string,
    run: (text: string) => void,
    totalCharsPerBatch: number,
    microsPerChar: number,
  ): void {
    const baseChars = 5_000;
    const maxChars = 320_000;
    const baseInput = build(baseChars);
    const baseBatch = Math.max(1, Math.round(totalCharsPerBatch / baseChars));
    run(baseInput);
    let lastRatio = 0;
    for (let chars = baseChars * 2; chars <= maxChars; chars *= 2) {
      const input = build(chars);
      const batch = Math.max(1, Math.round(totalCharsPerBatch / chars));
      const baseMicros = leastCpuMicrosPerCall(() => run(baseInput), baseBatch);
      const curMicros = leastCpuMicrosPerCall(() => run(input), batch);
      expect(curMicros, `${chars} chars`).toBeLessThan(chars * microsPerChar);
      lastRatio = curMicros / Math.max(baseMicros, 0.1);
    }
    expect(lastRatio).toBeLessThan(256);
  }

  it.each([
    ['unmatched alphabetic prefix', (n: number) => `H${'R'.repeat(n)}`],
    ['dotted prefix ending without digits', (n: number) => `H${' .'.repeat(n / 2)}!`],
    ['valid prefix followed by long digits', (n: number) => `HR${'9'.repeat(n)}`],
    ['valid prefix with dotted whitespace and digit', (n: number) => `S${'. '.repeat(n / 2)}1`],
    ['one long line ending in a line break', (n: number) => `${'H.R.'.repeat(n / 4)}\r\n`],
    ['line breaks throughout', (n: number) => '  \r\n'.repeat(n / 4)],
  ] as const)(
    'parseBillIdentifier scales linearly on %s',
    (_label, build) => {
      assertLinear(
        build,
        (text) => {
          parseBillIdentifier(text);
        },
        2_560_000,
        1,
      );
    },
    0,
  );

  it.each([
    [
      'long nomination digits without suffix',
      (n: number) => menuXml(`<issue>PN${'1'.repeat(n)}!</issue>`),
    ],
    [
      'long nomination digits with hyphen suffix',
      (n: number) => menuXml(`<issue>PN${'1'.repeat(n / 2)}-${'2'.repeat(n / 2)}!</issue>`),
    ],
    [
      'long amendment measure text',
      (n: number) =>
        menuXml(
          `<question>On the Amendment<measure>S.Amdt. ${' .'.repeat(n / 2)}!</measure></question>`,
        ),
    ],
    [
      'long single-line issue with trailing line break',
      (n: number) => menuXml(`<issue>${'PN12'.repeat(n / 4)}\ny</issue>`),
    ],
    [
      'issue with repeated line breaks',
      (n: number) => menuXml(`<issue>${'  \r\n'.repeat(n / 4)}</issue>`),
    ],
  ] as const)(
    'parseVoteMenu identifier extraction scales linearly on %s',
    (_label, build) => {
      assertLinear(
        build,
        (xml) => {
          parseVoteMenu(xml);
        },
        640_000,
        5,
      );
    },
    0,
  );
});
