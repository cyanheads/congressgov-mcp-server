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
