/**
 * @fileoverview Tests for the Voteview fallback's two halves: the parser, held
 * to captured files and to the LIS feed's record of the same votes, and
 * `VoteviewSource` — its cache window, byte bound, shared loads, cancellation,
 * broken bodies, rate limits, and not-found answers — run through its fetch
 * seam, so the retry ladder, status mapping, and parsing it wraps all run.
 * @module tests/services/senate-lis/voteview.test
 */

import { readFileSync } from 'node:fs';
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parseRollCallVote } from '@/services/senate-lis/parse.js';
import type { SenateMemberVote } from '@/services/senate-lis/types.js';
import {
  enrichSenateMembers,
  isAfterLatestVote,
  isAgainstParty,
  isSpeakerElectionRollCall,
  latestVoteviewRollCall,
  matchVoteviewSenator,
  parseVoteviewCongress,
  parseVoteviewMembers,
  parseVoteviewRollcalls,
  type VoteviewCongress,
  type VoteviewFiles,
  type VoteviewMembers,
  voteviewMemberSessionLookup,
  voteviewRollCallLookup,
  voteviewRollCallVote,
  voteviewSessionVotes,
} from '@/services/senate-lis/voteview-parse.js';
import {
  getVoteviewSource,
  initVoteviewSource,
  peekVoteviewSource,
  VOTEVIEW_CITATION,
  VOTEVIEW_URL,
  VoteviewSource,
} from '@/services/senate-lis/voteview-source.js';
import {
  CALL_BUDGET_MS,
  retryAfterResponse,
  track,
  useFakeClock,
} from '../../helpers/budget-fixtures.js';
import {
  CAPTURED_SOURCE_119,
  type CapturedCongress,
  captured2026File,
  capturedCongress,
  capturedFile,
  cutOffResponse,
  heldUntilReleased,
  neverAnswers,
  type Responder,
  routeFetch,
  SENATE_FIREWALL_PAGE,
  stalledMidBody,
  textResponse,
  VOTEVIEW_HOST,
  voteviewFileUrls,
  voteviewServing,
} from './voteview-fixtures.js';

const lisFixture = (name: string) =>
  readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8');

const parsed = (congress: CapturedCongress) =>
  parseVoteviewCongress(congress, capturedCongress(congress));

/** Each roll call as `[session, voteNumber]`. */
const pointers = (data: VoteviewCongress) => data.rollCalls.map((r) => [r.session, r.voteNumber]);

/** A roster as `bioguideId → voteCast`. */
const positions = (members: SenateMemberVote[]) =>
  new Map(members.map((member) => [member.bioguideId, member.voteCast]));

/** The votes file without the rows of the listed Voteview `rollnumber`s. */
function withoutRolls(votes: string, ...rollnumbers: number[]): string {
  return votes
    .split('\n')
    .filter((line) => !rollnumbers.some((roll) => line.startsWith(`119,Senate,${roll},`)))
    .join('\n');
}

describe('parseVoteviewCongress — captured files', () => {
  it("orders roll calls by session and vote number in the Senate's own numbering", () => {
    const data = parsed(119);
    expect(pointers(data)).toEqual([
      [1, 1],
      [1, 13],
      [2, 254],
      [2, 255],
      [2, 256],
    ]);
    expect(latestVoteviewRollCall(data)).toEqual({
      session: 2,
      voteNumber: 256,
      date: '2026-09-30',
      yeas: 47,
      nays: 41,
      question: 'On the Nomination',
      result: 'Nomination Confirmed',
      description: 'Keith Sonderling, of Florida, to be Secretary of Labor',
      billNumber: 'PN1129',
      majorityRequirement: '1/2',
    });
  });

  it('reads 119/2/256 with every position keyed by bioguide ID', () => {
    const found = voteviewRollCallVote(parsed(119), 2, 256);
    expect(found?.vote).toEqual({
      chamber: 'senate',
      congress: 119,
      session: 2,
      voteNumber: 256,
      count: { yeas: 47, nays: 41, present: 0, absent: 12 },
      voteDateIso: '2026-09-30',
      question: 'On the Nomination',
      voteResult: 'Nomination Confirmed',
      voteDocumentText: 'Keith Sonderling, of Florida, to be Secretary of Labor',
      majorityRequirement: '1/2',
      issue: 'PN1129',
    });
    const members = found?.members ?? [];
    expect(members).toHaveLength(100);
    expect(members.every((m) => /^[A-Z]\d{6}$/.test(m.bioguideId ?? ''))).toBe(true);
    expect(members[0]).toEqual({
      chamber: 'senate',
      name: 'ALSOBROOKS, Angela Deneece',
      party: 'D',
      state: 'MD',
      voteCast: 'Nay',
      bioguideId: 'A000382',
      nominateDim1: -0.455,
      nominateDim2: 0.059,
    });
    const cast = positions(members);
    expect(cast.get('A000383')).toBe('Yea');
    expect(cast.get('S000033')).toBe('Nay');
    expect(cast.get('M000355')).toBe('Not Voting');
    /** Rubio left the Senate before this vote; he is in the members file but not the roster. */
    expect(cast.has('R000595')).toBe(false);
  });

  it("drops the President's position, leaving the roster on the published tally", () => {
    const votes = capturedFile('S119_votes.csv');
    /** The file records 75 yeas on roll 13: 74 senators and the President (ICPSR 99912). */
    const yeaRows = votes.split('\n').filter((line) => /^119,Senate,13,\d+,1,/.test(line));
    expect(yeaRows).toHaveLength(75);
    expect(yeaRows.some((line) => line.startsWith('119,Senate,13,99912,'))).toBe(true);

    const found = voteviewRollCallVote(parsed(119), 1, 13);
    const members = found?.members ?? [];
    expect(found?.vote.count).toEqual({ yeas: 74, nays: 25, present: 0, absent: 1 });
    expect(members).toHaveLength(100);
    expect(members.filter((m) => m.voteCast === 'Yea')).toHaveLength(74);
    expect(members.some((m) => m.name?.startsWith('TRUMP'))).toBe(false);
    expect(positions(members).get('F000479')).toBe('Not Voting');
  });

  it('orders each roster by name', () => {
    const members = voteviewRollCallVote(parsed(119), 1, 1)?.members ?? [];
    const names = members.map((m) => m.name ?? '');
    expect(names).toEqual([...names].sort());
    expect(names.slice(0, 2)).toEqual(['ALSOBROOKS, Angela Deneece', 'BALDWIN, Tammy']);
  });

  it("reads the 101st's whole numbers written as 2.0 and 175.0, and every position it records", () => {
    const data = parsed(101);
    expect(pointers(data)).toEqual([
      [2, 175],
      [2, 317],
    ]);

    /** Paired (2, 3), announced (4, 5): not votes. The President's row (code 9) is dropped. */
    const conference = voteviewRollCallVote(data, 2, 317);
    expect(conference?.vote.count).toEqual({ yeas: 60, nays: 36, present: 0, absent: 4 });
    expect(conference?.members).toHaveLength(100);
    const onConference = positions(conference?.members ?? []);
    for (const bioguideId of ['B000647', 'H000343', 'B000639', 'M000346']) {
      expect(onConference.get(bioguideId), bioguideId).toBe('Not Voting');
    }

    /** Present (8), paired (3), absent (9). */
    const resolution = voteviewRollCallVote(data, 2, 175);
    expect(resolution?.vote.count).toEqual({ yeas: 96, nays: 0, present: 2, absent: 2 });
    const onResolution = positions(resolution?.members ?? []);
    expect(onResolution.get('B000647')).toBe('Present');
    expect(onResolution.get('D000566')).toBe('Present');
    expect(onResolution.get('P000513')).toBe('Not Voting');
    expect(onResolution.get('W000092')).toBe('Not Voting');
  });

  it("maps Voteview's party codes 100, 200, and 328", () => {
    const members = voteviewRollCallVote(parsed(119), 2, 256)?.members ?? [];
    const party = new Map(members.map((m) => [m.bioguideId, m.party]));
    expect(party.get('A000382')).toBe('D');
    expect(party.get('A000383')).toBe('R');
    expect(party.get('S000033')).toBe('I');
    expect(party.get('K000383')).toBe('I');
  });

  it('lists a session as rows, ascending by vote number', () => {
    const data = parsed(119);
    const rows = voteviewSessionVotes(data, 2);
    expect(rows.map((row) => row.voteNumber)).toEqual([254, 255, 256]);
    expect(rows[0]).toEqual({
      chamber: 'senate',
      voteNumber: 254,
      yeas: 57,
      nays: 43,
      voteDateIso: '2026-09-30',
      issue: 'HR9340',
      question: 'On Cloture on the Motion to Proceed',
      result: 'Cloture on the Motion to Proceed Rejected',
      title: expect.stringMatching(/^A bill to amend the Public Utility Regulatory Policies Act/),
      billType: 'hr',
      billNumber: 9340,
    });
    expect(voteviewSessionVotes(data, 3)).toEqual([]);
  });

  it('trims trailing roll calls whose roster Voteview has not published yet', () => {
    const files = capturedCongress(119);
    const data = parseVoteviewCongress(119, { ...files, votes: withoutRolls(files.votes, 915) });
    expect(pointers(data).at(-1)).toEqual([2, 255]);
    /** Four roll calls by the 104 senators of the members file. */
    expect(data.casts.byteLength).toBe(4 * 104);
    expect(voteviewRollCallVote(data, 2, 256)).toBeUndefined();

    const twoBehind = parseVoteviewCongress(119, {
      ...files,
      votes: withoutRolls(files.votes, 914, 915),
    });
    expect(latestVoteviewRollCall(twoBehind)).toMatchObject({ session: 2, voteNumber: 254 });
  });

  /**
   * The LIS fixtures keep a handful of each roster's senators; every one of them
   * must carry the same party and position in Voteview's record of the vote.
   */
  it.each([
    ['vote-cloture.xml', 1],
    ['vote-amendment.xml', 336],
  ])("agrees with the LIS feed's %s (118th Congress, session 2, vote %i)", (file, voteNumber) => {
    const lis = parseRollCallVote(lisFixture(file));
    const found = voteviewRollCallVote(parsed(118), 2, voteNumber);
    expect(found?.vote).toMatchObject({
      question: lis.vote.question,
      voteResult: lis.vote.voteResult,
      majorityRequirement: lis.vote.majorityRequirement,
    });
    if (voteNumber === 336) {
      expect(found?.vote).toMatchObject({ billType: 'hr', billNumber: 82 });
      expect(found?.vote).not.toHaveProperty('amendmentType');
      expect(found?.vote).not.toHaveProperty('amendmentNumber');
      expect(found?.vote).not.toHaveProperty('nominationNumber');
    } else {
      expect(found?.vote).not.toHaveProperty('billType');
      expect(found?.vote).not.toHaveProperty('nominationNumber');
    }
    expect(lis.members.length).toBeGreaterThanOrEqual(6);
    for (const member of lis.members) {
      const surname = member.lastName?.toUpperCase();
      const matches = (found?.members ?? []).filter(
        (m) => m.state === member.state && m.name?.split(',')[0] === surname,
      );
      expect(matches, member.memberFull).toHaveLength(1);
      expect(matches[0], member.memberFull).toMatchObject({
        party: member.party,
        voteCast: member.voteCast,
      });
    }
  });
});

describe('parseVoteviewCongress — file shapes', () => {
  const MEMBERS_HEADER =
    'congress,chamber,icpsr,state_abbrev,party_code,bioname,bioguide_id,nominate_dim1,nominate_dim2';
  const ROLLCALLS_HEADER =
    'congress,chamber,rollnumber,date,session,clerk_rollnumber,majority_requirement,yea_count,nay_count,bill_number,vote_result,vote_desc,vote_question';
  const VOTES_HEADER = 'congress,chamber,rollnumber,icpsr,cast_code';
  const ROLL = '120,Senate,1,2027-01-06,1,1,1/2,1,1,S1,Passed,A bill,On Passage';

  /** One roll call; senator `i` casts code `i` and carries `parties[i]`. */
  function oneRollCall(parties: readonly string[]): VoteviewFiles {
    const members = parties.map(
      (party, i) => `120,Senate,${i + 1},ST,${party},SENATOR ${i},X00000${i},,`,
    );
    const votes = parties.map((_party, i) => `120,Senate,1,${i + 1},${i}`);
    return {
      members: [MEMBERS_HEADER, '120,President,99999,USA,200,PRESIDENT,,,', ...members].join('\n'),
      rollcalls: [ROLLCALLS_HEADER, ROLL, '120,House,2,2027-01-06,1,1,1/2,1,1,,,,'].join('\n'),
      votes: [VOTES_HEADER, ...votes, '120,Senate,1,99999,1'].join('\n'),
    };
  }

  it('labels each cast code as the Senate does, and leaves out code 0', () => {
    const parties = ['100', '100', '200', '328', '100', '200', '100', '200', '100', '200'];
    const found = voteviewRollCallVote(parseVoteviewCongress(120, oneRollCall(parties)), 1, 1);
    expect(found?.members.map((m) => [m.name, m.voteCast])).toEqual([
      ['SENATOR 1', 'Yea'],
      ['SENATOR 2', 'Not Voting'],
      ['SENATOR 3', 'Not Voting'],
      ['SENATOR 4', 'Not Voting'],
      ['SENATOR 5', 'Not Voting'],
      ['SENATOR 6', 'Nay'],
      ['SENATOR 7', 'Present'],
      ['SENATOR 8', 'Present'],
      ['SENATOR 9', 'Not Voting'],
    ]);
    expect(found?.vote.count).toEqual({ yeas: 1, nays: 1, present: 2, absent: 5 });
  });

  it('leaves party unset for a code outside 100, 200, and 328', () => {
    const parties = ['100', '200', '328', '329', '', '100.0'];
    const found = voteviewRollCallVote(parseVoteviewCongress(120, oneRollCall(parties)), 1, 1);
    expect(found?.members.map((m) => [m.name, m.party])).toEqual([
      ['SENATOR 1', 'R'],
      ['SENATOR 2', 'I'],
      ['SENATOR 3', undefined],
      ['SENATOR 4', undefined],
      ['SENATOR 5', 'D'],
    ]);
  });

  it('reads a congress with no roll calls yet as empty', () => {
    const data = parseVoteviewCongress(120, {
      members: MEMBERS_HEADER,
      rollcalls: ROLLCALLS_HEADER,
      votes: VOTES_HEADER,
    });
    expect(data.rollCalls).toEqual([]);
    expect(latestVoteviewRollCall(data)).toBeUndefined();
  });

  it.each([
    ['a file with no header', { members: '' }, "Voteview's members file is empty."],
    [
      'a header missing a column it reads',
      { votes: 'congress,chamber,rollnumber,icpsr,vote' },
      "Voteview's votes file has no cast_code column.",
    ],
    [
      'a members header missing nominate_dim1',
      {
        members: 'congress,chamber,icpsr,state_abbrev,party_code,bioname,bioguide_id,nominate_dim2',
      },
      "Voteview's members file has no nominate_dim1 column.",
    ],
    [
      'a members header missing nominate_dim2',
      {
        members: 'congress,chamber,icpsr,state_abbrev,party_code,bioname,bioguide_id,nominate_dim1',
      },
      "Voteview's members file has no nominate_dim2 column.",
    ],
    [
      'a Senate number that is not whole',
      {
        rollcalls: [ROLLCALLS_HEADER, '120,Senate,1,2027-01-06,1.5,1,1/2,1,1,S1,P,D,Q'].join('\n'),
      },
      `Voteview's rollcalls file has a Senate row whose session is not a whole number ("1.5").`,
    ],
    [
      'a cast code past 9',
      { votes: [VOTES_HEADER, '120,Senate,1,1,10'].join('\n') },
      "Voteview's votes file has an unknown cast_code 10.",
    ],
  ])('rejects %s', (_label, override, message) => {
    const files = { ...oneRollCall(['100']), ...override };
    expect(() => parseVoteviewCongress(120, files)).toThrow(message);
  });
});

describe('Voteview parsed identifiers — bills only (issue #133)', () => {
  const MEMBERS =
    'congress,chamber,icpsr,state_abbrev,party_code,bioname,bioguide_id,nominate_dim1,nominate_dim2\n119,Senate,1,WA,100,DOE,D000001,,';
  const ROLLCALLS_HEADER =
    'congress,chamber,rollnumber,date,session,clerk_rollnumber,majority_requirement,yea_count,nay_count,bill_number,vote_result,vote_desc,vote_question';
  const VOTES = 'congress,chamber,rollnumber,icpsr,cast_code\n119,Senate,1,1,1';

  function parseSingleBill(raw: string) {
    const data = parseVoteviewCongress(119, {
      members: MEMBERS,
      rollcalls: `${ROLLCALLS_HEADER}\n119,Senate,1,2025-07-01,1,1,1/2,1,0,${raw},Passed,Desc,On Passage`,
      votes: VOTES,
    });
    return {
      row: voteviewSessionVotes(data, 1)[0]!,
      detail: voteviewRollCallVote(data, 1, 1)!.vote,
    };
  }

  it.each([
    ['HR1', 'hr', 1],
    ['S5', 's', 5],
    ['HJRES45', 'hjres', 45],
    ['SJRES82', 'sjres', 82],
    ['HCONRES14', 'hconres', 14],
    ['SCONRES22', 'sconres', 22],
    ['HRES755', 'hres', 755],
    ['SRES311', 'sres', 311],
  ] as const)(
    'maps %s to { billType: %s, billNumber: %i } on list and detail',
    (raw, billType, billNumber) => {
      const { row, detail } = parseSingleBill(raw);
      expect(row).toMatchObject({ issue: raw, billType, billNumber });
      expect(detail).toMatchObject({ issue: raw, billType, billNumber });
      for (const record of [row, detail]) {
        expect(record).not.toHaveProperty('amendmentType');
        expect(record).not.toHaveProperty('amendmentNumber');
        expect(record).not.toHaveProperty('nominationNumber');
      }
    },
  );

  it.each(['PN117', 'PN1224', 'PN373', 'PN252', 'TREATYDOC1128', 'SAMDT2814', ''])(
    'omits all five parsed identifiers for %j while retaining raw issue',
    (raw) => {
      const { row, detail } = parseSingleBill(raw);
      for (const record of [row, detail]) {
        if (raw) expect(record.issue).toBe(raw);
        else expect(record).not.toHaveProperty('issue');
        expect(record).not.toHaveProperty('billType');
        expect(record).not.toHaveProperty('billNumber');
        expect(record).not.toHaveProperty('amendmentType');
        expect(record).not.toHaveProperty('amendmentNumber');
        expect(record).not.toHaveProperty('nominationNumber');
      }
    },
  );
});

describe('VoteviewSource', () => {
  const UNAVAILABLE_HINT =
    "Retry after a short delay; House votes (chamber 'house') are unaffected.";
  const LIST_HINT =
    "Use operation 'list' with chamber 'senate' to see the Senate votes Voteview has for the congress and session, then retry.";

  function serve(voteview: Responder) {
    const router = routeFetch({ [VOTEVIEW_HOST]: voteview });
    vi.stubGlobal('fetch', router.fetch);
    return router;
  }
  const requested = (router: { requests: URL[] }) => router.requests.map(String).sort();
  /** Run pending macrotasks, so every request a call makes has been sent. */
  const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('answers from the three files, naming Voteview, its latest vote, and its citation', async () => {
    const router = serve(voteviewServing());
    const source = new VoteviewSource();
    const result = await source.sessionVotes(119, 2, createMockContext(), undefined);
    expect(result.votes.map((v) => v.voteNumber)).toEqual([254, 255, 256]);
    expect(result.source).toEqual(CAPTURED_SOURCE_119);
    expect(requested(router)).toEqual(voteviewFileUrls(119).sort());

    const vote = await source.rollCallVote(
      { congress: 119, session: 2, voteNumber: 256 },
      createMockContext(),
      undefined,
    );
    expect(vote.vote.count).toEqual({ yeas: 47, nays: 41, present: 0, absent: 12 });
    expect(vote.members).toHaveLength(100);
    expect(vote.source).toEqual(CAPTURED_SOURCE_119);
  });

  it('requests the three files at once', async () => {
    const held = heldUntilReleased(voteviewServing());
    const router = serve(held.responder);
    const call = new VoteviewSource().sessionVotes(119, 2, createMockContext(), undefined);
    await flush();
    expect(requested(router)).toEqual(voteviewFileUrls(119).sort());
    held.release();
    await expect(call).resolves.toMatchObject({ source: CAPTURED_SOURCE_119 });
  });

  it('fetches each file once per cache window, then again once the hour is up', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const start = Date.now();
    const router = serve(voteviewServing());
    const source = new VoteviewSource();
    await source.sessionVotes(119, 2, createMockContext(), undefined);
    await source.sessionVotes(119, 1, createMockContext(), undefined);
    await source.rollCallVote(
      { congress: 119, session: 2, voteNumber: 255 },
      createMockContext(),
      undefined,
    );
    expect(router.requests).toHaveLength(3);

    vi.setSystemTime(start + 60 * 60 * 1000 - 1);
    await source.sessionVotes(119, 2, createMockContext(), undefined);
    expect(router.requests).toHaveLength(3);

    vi.setSystemTime(start + 60 * 60 * 1000);
    await source.sessionVotes(119, 2, createMockContext(), undefined);
    expect(router.requests).toHaveLength(6);
    expect(requested(router)).toEqual([...voteviewFileUrls(119), ...voteviewFileUrls(119)].sort());
  });

  it('evicts the least recently used congress once its byte bound is passed', async () => {
    const size = (congress: CapturedCongress) => parsed(congress).retainedBytes;
    /** `BoundedCache` charges `200 + 2 * key.length` bookkeeping bytes per entry (`c:senate:119`). */
    const entryOverhead = 200 + 2 * 'c:senate:119'.length;
    /** Room for the 118th and 119th; the 101st takes no more than the 119th it displaces. */
    expect(size(101)).toBeLessThanOrEqual(size(119));
    const router = serve(voteviewServing());
    const source = new VoteviewSource(size(118) + size(119) + 2 * entryOverhead);
    const read = (congress: CapturedCongress) =>
      source.sessionVotes(congress, 2, createMockContext(), undefined);
    const filesOf = (congress: number) =>
      router.requests.filter((url) => url.pathname.endsWith(`/S${congress}_votes.csv`)).length;

    await read(118);
    await read(119);
    /** A hit makes the 118th the most recently used. */
    await read(118);
    await read(101);
    expect([filesOf(118), filesOf(119), filesOf(101)]).toEqual([1, 1, 1]);

    await read(118);
    expect(filesOf(118)).toBe(1);
    await read(119);
    expect(filesOf(119)).toBe(2);
  });

  it('never caches a congress larger than its byte bound', async () => {
    const router = serve(voteviewServing());
    const source = new VoteviewSource(parsed(119).retainedBytes - 1);
    await source.sessionVotes(119, 2, createMockContext(), undefined);
    await source.sessionVotes(119, 2, createMockContext(), undefined);
    expect(router.requests).toHaveLength(6);
  });

  it('shares one load among concurrent calls', async () => {
    const held = heldUntilReleased(voteviewServing());
    const router = serve(held.responder);
    const source = new VoteviewSource();
    const list = source.sessionVotes(119, 2, createMockContext(), undefined);
    const get = source.rollCallVote(
      { congress: 119, session: 1, voteNumber: 13 },
      createMockContext(),
      undefined,
    );
    await flush();
    held.release();
    await expect(list).resolves.toMatchObject({ source: CAPTURED_SOURCE_119 });
    await expect(get).resolves.toMatchObject({ vote: { voteNumber: 13 } });
    expect(router.requests).toHaveLength(3);
  });

  it("lets one caller's cancellation leave the other's wait untouched", async () => {
    const held = heldUntilReleased(voteviewServing());
    const router = serve(held.responder);
    const source = new VoteviewSource();
    const leaving = new AbortController();
    const staying = new AbortController();
    const gone = source
      .sessionVotes(119, 2, createMockContext(), leaving.signal)
      .catch((error: unknown) => error);
    const kept = source.sessionVotes(119, 2, createMockContext(), staying.signal);
    await flush();

    leaving.abort();
    const error = (await gone) as McpError;
    expect(error).toMatchObject({ code: JsonRpcErrorCode.RequestCancelled });
    expect(error.message).toBe("The wait for Voteview's Senate vote files was cancelled.");
    expect(held.signals.some((signal) => signal.aborted)).toBe(false);

    held.release();
    await expect(kept).resolves.toMatchObject({ source: CAPTURED_SOURCE_119 });
    expect(router.requests).toHaveLength(3);
  });

  it('aborts the load once every caller has left, and caches nothing from it', async () => {
    const held = heldUntilReleased(voteviewServing());
    const router = serve(held.responder);
    const source = new VoteviewSource();
    const first = new AbortController();
    const second = new AbortController();
    const calls = [first, second].map((controller) =>
      source.sessionVotes(119, 2, createMockContext(), controller.signal).catch((e: unknown) => e),
    );
    await flush();
    first.abort();
    await flush();
    expect(held.signals.some((signal) => signal.aborted)).toBe(false);
    second.abort();
    for (const outcome of await Promise.all(calls)) {
      expect(outcome).toMatchObject({ code: JsonRpcErrorCode.RequestCancelled });
    }
    expect(held.signals).toHaveLength(3);
    expect(held.signals.every((signal) => signal.aborted)).toBe(true);

    held.release();
    await expect(
      source.sessionVotes(119, 2, createMockContext(), undefined),
    ).resolves.toMatchObject({ source: CAPTURED_SOURCE_119 });
    expect(router.requests).toHaveLength(6);
  });

  it('caches no failure: the next call fetches again', async () => {
    useFakeClock();
    let votesFailures = 2;
    const serving = voteviewServing();
    const router = serve(async (url, init) => {
      if (url.pathname.endsWith('/S119_votes.csv') && votesFailures-- > 0) {
        return textResponse('Service Unavailable', 503);
      }
      return serving(url, init);
    });
    const source = new VoteviewSource();
    const failing = source
      .sessionVotes(119, 2, createMockContext(), undefined)
      .catch((error: unknown) => error as McpError);
    await vi.runAllTimersAsync();
    expect(await failing).toMatchObject({
      code: JsonRpcErrorCode.ServiceUnavailable,
      data: { reason: 'upstream_error', recovery: { hint: UNAVAILABLE_HINT } },
    });

    await expect(
      source.sessionVotes(119, 2, createMockContext(), undefined),
    ).resolves.toMatchObject({ source: CAPTURED_SOURCE_119 });
    const votesRequests = router.requests.filter((url) => url.pathname.endsWith('_votes.csv'));
    /** Two attempts for the failed load, one for the next. */
    expect(votesRequests).toHaveLength(3);
  });

  it('answers a congress Voteview has no files for as not found, without retrying', async () => {
    const router = serve(voteviewServing());
    const error = (await new VoteviewSource()
      .sessionVotes(120, 1, createMockContext(), undefined)
      .catch((e: unknown) => e)) as McpError;
    expect(error.code).toBe(JsonRpcErrorCode.NotFound);
    expect(error.message).toBe(
      "Voteview has no Senate roll call votes for the 120th Congress, and the Senate LIS feed can't be read.",
    );
    expect(error.data).toMatchObject({
      congress: 120,
      reason: 'not_found',
      recovery: {
        hint: 'Check the congress number. Voteview adds a congress once the Senate has voted in it; retry later for a congress that has just begun.',
      },
    });
    expect(requested(router)).toEqual(voteviewFileUrls(120).sort());
  });

  it('reports files in another format as a non-retryable upstream error', async () => {
    const router = serve(voteviewServing({ 'S119_rollcalls.csv': SENATE_FIREWALL_PAGE }));
    const error = (await new VoteviewSource()
      .sessionVotes(119, 2, createMockContext(), undefined)
      .catch((e: unknown) => e)) as McpError;
    expect(error.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
    expect(error.message).toBe(
      "Voteview's Senate vote files for the 119th Congress are not in the format this server reads.",
    );
    expect(error.data).toMatchObject({
      reason: 'upstream_error',
      retryable: false,
      recovery: { hint: UNAVAILABLE_HINT },
    });
    expect(router.requests).toHaveLength(3);
  });

  it('cancels the requests for the other files when one fails', async () => {
    const held = heldUntilReleased(voteviewServing());
    serve(async (url, init) =>
      url.pathname.endsWith('/S119_votes.csv')
        ? textResponse('Not Found', 404)
        : held.responder(url, init),
    );
    await expect(
      new VoteviewSource().sessionVotes(119, 2, createMockContext(), undefined),
    ).rejects.toMatchObject({ code: JsonRpcErrorCode.NotFound });
    expect(held.signals).toHaveLength(2);
    expect(held.signals.every((signal) => signal.aborted)).toBe(true);
  });

  describe('a file whose body breaks off', () => {
    const VOTES_FILE = '/S119_votes.csv';
    /** Voteview as captured, except that the votes file's first `cuts` responses break off halfway. */
    function cutting(cuts: number): Responder {
      const serving = voteviewServing();
      return async (url, init) =>
        url.pathname.endsWith(VOTES_FILE) && cuts-- > 0
          ? cutOffResponse(capturedFile('S119_votes.csv'))
          : serving(url, init);
    }
    const votesRequests = (router: { requests: URL[] }) =>
      router.requests.filter((url) => url.pathname.endsWith(VOTES_FILE)).length;
    /** The error at the end of `error`'s cause chain. */
    function rootCause(error: unknown): unknown {
      let current = error;
      while (current instanceof Error && current.cause !== undefined) current = current.cause;
      return current;
    }

    it('retries it, then fails as Voteview being unavailable, the broken read as its cause', async () => {
      useFakeClock();
      const router = serve(cutting(2));
      const failing = new VoteviewSource()
        .sessionVotes(119, 2, createMockContext(), undefined)
        .catch((error: unknown) => error);
      await vi.runAllTimersAsync();
      const error = await failing;

      expect(error).toBeInstanceOf(McpError);
      expect(error).toMatchObject({
        code: JsonRpcErrorCode.ServiceUnavailable,
        message: 'Voteview is temporarily unavailable. (failed after 2 attempts)',
        data: { reason: 'upstream_error', recovery: { hint: UNAVAILABLE_HINT } },
      });
      expect((error as McpError).data?.retryable).toBeUndefined();
      const cause = rootCause(error);
      expect(cause).toBeInstanceOf(TypeError);
      expect((cause as TypeError).message).toBe('terminated');
      expect(votesRequests(router)).toBe(2);
    });

    it('answers from the retry when only the first read breaks off', async () => {
      useFakeClock();
      const router = serve(cutting(1));
      const call = new VoteviewSource().sessionVotes(119, 2, createMockContext(), undefined);
      await vi.runAllTimersAsync();
      await expect(call).resolves.toMatchObject({ source: CAPTURED_SOURCE_119 });
      expect(votesRequests(router)).toBe(2);
      expect(router.requests).toHaveLength(4);
    });

    it("keeps a caller's cancellation during the read as cancelled, without a retry", async () => {
      const stalled = stalledMidBody(capturedFile('S119_votes.csv'));
      const serving = voteviewServing();
      const router = serve((url, init) =>
        url.pathname.endsWith(VOTES_FILE) ? stalled.responder(url, init) : serving(url, init),
      );
      const caller = new AbortController();
      const call = new VoteviewSource()
        .sessionVotes(119, 2, createMockContext(), caller.signal)
        .catch((error: unknown) => error);
      await flush();
      expect(stalled.state.stalls, 'the votes file is mid-body when the caller leaves').toBe(1);

      caller.abort();
      expect(await call).toMatchObject({ code: JsonRpcErrorCode.RequestCancelled });
      await flush();
      expect(stalled.state.signals).toHaveLength(1);
      expect(stalled.state.signals[0]?.aborted).toBe(true);
      expect(votesRequests(router)).toBe(1);
    });
  });

  describe('a rate limit from Voteview', () => {
    const RATE_LIMITED_HINT =
      "Follow Retry-After when supplied, otherwise wait before retrying; House votes (chamber 'house') are unaffected.";
    const RATE_LIMITED_PREFIX =
      "Voteview, which serves Senate votes while the Senate LIS feed can't be read, is rate-limiting this server";

    it.each([
      [
        'naming its Retry-After',
        async () => retryAfterResponse(429, 30),
        `${RATE_LIMITED_PREFIX} (HTTP 429, Retry-After 30 s).`,
        { retryAfter: 30 },
      ],
      [
        'naming Retry-After 0 s',
        async () => retryAfterResponse(429, 0),
        `${RATE_LIMITED_PREFIX} (HTTP 429, Retry-After 0 s).`,
        { retryAfter: 0 },
      ],
      [
        'with no Retry-After to name',
        async () => textResponse('Too Many Requests', 429),
        `${RATE_LIMITED_PREFIX} (HTTP 429).`,
        {},
      ],
    ] as const)(
      'fails at once as rate-limited, %s',
      async (_label, respond, message, retryAfter) => {
        useFakeClock();
        const router = serve(respond);
        const start = Date.now();
        const call = track(
          new VoteviewSource().sessionVotes(119, 2, createMockContext(), undefined),
        );
        await vi.runAllTimersAsync();

        const error = call.state.error as McpError;
        expect(error).toBeInstanceOf(McpError);
        expect(error.code).toBe(JsonRpcErrorCode.RateLimited);
        expect(error.message).toBe(message);
        expect(error.data).toEqual({
          reason: 'rate_limited',
          ...retryAfter,
          recovery: { hint: RATE_LIMITED_HINT },
        });
        /** One request per file and no backoff: a 429 is never retried. */
        expect(requested(router)).toEqual(voteviewFileUrls(119).sort());
        expect(call.state.settledAt).toBe(start);
      },
    );
  });

  describe("not found within Voteview's coverage", () => {
    const LATEST_119 =
      'Its latest Senate vote for the 119th Congress is session 2 vote 256 (2026-09-30); it adds votes after the Senate takes them.';

    /** Whether a congress has ended is read from the clock: hold it at the capture date. */
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date('2026-11-04T12:00:00Z'));
    });

    async function notFound(call: (source: VoteviewSource) => Promise<unknown>) {
      return (await call(new VoteviewSource()).catch((e: unknown) => e)) as McpError;
    }

    it("names Voteview's latest vote for a vote after it", async () => {
      serve(voteviewServing());
      const error = await notFound((source) =>
        source.rollCallVote(
          { congress: 119, session: 2, voteNumber: 257 },
          createMockContext(),
          undefined,
        ),
      );
      expect(error.code).toBe(JsonRpcErrorCode.NotFound);
      expect(error.message).toBe(
        `Senate roll call vote 257 of the 119th Congress, session 2 is not in Voteview, which serves Senate votes while the Senate LIS feed can't be read. ${LATEST_119}`,
      );
      expect(error.data).toMatchObject({
        congress: 119,
        session: 2,
        voteNumber: 257,
        latestVote: { session: 2, voteNumber: 256, date: '2026-09-30' },
        reason: 'not_found',
        recovery: { hint: LIST_HINT },
      });
    });

    it("names where the session ends for a vote past an earlier session's last", async () => {
      serve(voteviewServing());
      const error = await notFound((source) =>
        source.rollCallVote(
          { congress: 119, session: 1, voteNumber: 14 },
          createMockContext(),
          undefined,
        ),
      );
      expect(error.code).toBe(JsonRpcErrorCode.NotFound);
      expect(error.message).toBe(
        "Senate roll call vote 14 of the 119th Congress, session 1 was not found; in Voteview, which serves Senate votes while the Senate LIS feed can't be read, session 1 runs through vote 13.",
      );
      expect(error.data).toMatchObject({ latestVote: { session: 2, voteNumber: 256 } });
    });

    it("names Voteview's latest vote for a session it has no votes in", async () => {
      serve(voteviewServing());
      const error = await notFound((source) =>
        source.sessionVotes(119, 3, createMockContext(), undefined),
      );
      expect(error.message).toBe(
        `No Senate roll call votes for the 119th Congress, session 3 are in Voteview, which serves Senate votes while the Senate LIS feed can't be read. ${LATEST_119}`,
      );
      expect(error.data).toMatchObject({ congress: 119, session: 3, reason: 'not_found' });
    });

    it('says Voteview has no vote yet for a congress whose files hold none', async () => {
      const header = (kind: 'rollcalls' | 'votes' | 'members') =>
        capturedFile(`S119_${kind}.csv`).split('\n')[0] as string;
      serve(
        voteviewServing({
          'S120_rollcalls.csv': header('rollcalls'),
          'S120_votes.csv': header('votes'),
          'S120_members.csv': header('members'),
        }),
      );
      const clause =
        'Voteview has no Senate vote for the 120th Congress yet; it adds votes after the Senate takes them.';
      const list = await notFound((source) =>
        source.sessionVotes(120, 1, createMockContext(), undefined),
      );
      expect(list.message).toBe(
        `No Senate roll call votes for the 120th Congress, session 1 are in Voteview, which serves Senate votes while the Senate LIS feed can't be read. ${clause}`,
      );
      expect(list.data).not.toHaveProperty('latestVote');
      const get = await notFound((source) =>
        source.rollCallVote(
          { congress: 120, session: 1, voteNumber: 1 },
          createMockContext(),
          undefined,
        ),
      );
      expect(get.message).toBe(
        `Senate roll call vote 1 of the 120th Congress, session 1 is not in Voteview, which serves Senate votes while the Senate LIS feed can't be read. ${clause}`,
      );
    });

    it('names the last vote of a congress that has ended without saying more will come', async () => {
      serve(voteviewServing());
      const clause =
        'Its latest Senate vote for the 118th Congress is session 2 vote 336 (2024-12-20).';
      const get = await notFound((source) =>
        source.rollCallVote(
          { congress: 118, session: 2, voteNumber: 337 },
          createMockContext(),
          undefined,
        ),
      );
      expect(get.message).toBe(
        `Senate roll call vote 337 of the 118th Congress, session 2 is not in Voteview, which serves Senate votes while the Senate LIS feed can't be read. ${clause}`,
      );
      const list = await notFound((source) =>
        source.sessionVotes(118, 1, createMockContext(), undefined),
      );
      expect(list.message).toBe(
        `No Senate roll call votes for the 118th Congress, session 1 are in Voteview, which serves Senate votes while the Senate LIS feed can't be read. ${clause}`,
      );
    });

    it('treats the 119th Congress as ended once the 120th has begun', async () => {
      vi.setSystemTime(new Date('2027-02-01T12:00:00Z'));
      serve(voteviewServing());
      const error = await notFound((source) =>
        source.rollCallVote(
          { congress: 119, session: 2, voteNumber: 257 },
          createMockContext(),
          undefined,
        ),
      );
      expect(error.message).toBe(
        "Senate roll call vote 257 of the 119th Congress, session 2 is not in Voteview, which serves Senate votes while the Senate LIS feed can't be read. Its latest Senate vote for the 119th Congress is session 2 vote 256 (2026-09-30).",
      );
    });
  });

  describe('time', () => {
    it('gives each file two 20-second attempts when no call budget stands behind it', async () => {
      useFakeClock();
      const router = serve(neverAnswers);
      const start = Date.now();
      const call = track(new VoteviewSource().sessionVotes(119, 2, undefined, undefined));
      await vi.advanceTimersByTimeAsync(60_000);

      expect(call.state.error).toMatchObject({
        code: JsonRpcErrorCode.ServiceUnavailable,
        data: { reason: 'upstream_error', recovery: { hint: UNAVAILABLE_HINT } },
      });
      expect((call.state.error as McpError).message).toBe(
        'Voteview is temporarily unavailable. (failed after 2 attempts)',
      );
      /** 2 × 20 s plus one 1 s backoff, ±25% jitter; the first file to fail ends the load. */
      const elapsed = (call.state.settledAt as number) - start;
      expect(elapsed).toBeGreaterThanOrEqual(40_750);
      expect(elapsed).toBeLessThanOrEqual(41_250);
      expect(requested(router)).toEqual(
        [...voteviewFileUrls(119), ...voteviewFileUrls(119)].sort(),
      );
    });

    it("reports Voteview's own timeouts inside the call budget as Voteview's failure, not the budget's", async () => {
      useFakeClock();
      serve(neverAnswers);
      const ctx = createMockContext();
      const start = Date.now();
      /** The LIS feed's refusal took half a second of this call. */
      await vi.advanceTimersByTimeAsync(500);
      const call = track(new VoteviewSource().sessionVotes(119, 2, ctx, undefined));
      await vi.advanceTimersByTimeAsync(CALL_BUDGET_MS);

      const elapsed = (call.state.settledAt as number) - start;
      expect(elapsed).toBeLessThan(CALL_BUDGET_MS);
      expect(call.state.error).toMatchObject({
        code: JsonRpcErrorCode.ServiceUnavailable,
        data: { reason: 'upstream_error' },
      });
      expect((call.state.error as McpError).message).toBe(
        'Voteview is temporarily unavailable. (failed after 2 attempts)',
      );
    });

    it("ends a caller's wait at its call budget, and the last caller leaving aborts the load", async () => {
      useFakeClock();
      const held = heldUntilReleased(voteviewServing());
      serve(held.responder);
      const ctx = createMockContext();
      const start = Date.now();
      /** Earlier requests in the same call spent 45 s. */
      await vi.advanceTimersByTimeAsync(45_000);
      const call = track(new VoteviewSource().sessionVotes(119, 2, ctx, undefined));
      await vi.advanceTimersByTimeAsync(10_000);

      expect(call.state.settledAt).toBe(start + CALL_BUDGET_MS);
      expect(call.state.error).toMatchObject({
        code: JsonRpcErrorCode.Timeout,
        data: {
          reason: 'upstream_timeout',
          budgetMs: CALL_BUDGET_MS,
          retryAttempts: 1,
          recovery: { hint: UNAVAILABLE_HINT },
        },
      });
      expect((call.state.error as McpError).message).toBe(
        "Voteview did not deliver the Senate vote files for the 119th Congress within this call's 50-second budget for upstream requests (1 attempt).",
      );
      expect(held.signals).toHaveLength(3);
      expect(held.signals.every((signal) => signal.aborted)).toBe(true);
    });
  });

  describe('standalone members file and bidirectional sharing (issues #134, #145)', () => {
    const MEMBERS_URL_119 = 'https://voteview.com/static/data/out/members/S119_members.csv';

    it('exports VOTEVIEW_URL beside VOTEVIEW_CITATION', () => {
      expect(VOTEVIEW_URL).toBe('https://voteview.com/');
      expect(VOTEVIEW_CITATION).toContain('Voteview');
    });

    it('fetches only S{congress}_members.csv and caches it for one hour', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      const start = Date.now();
      const router = serve(voteviewServing());
      const source = new VoteviewSource();

      const first = await source.members(119, createMockContext(), undefined);
      expect(requested(router)).toEqual([MEMBERS_URL_119]);
      expect(first.senators).toHaveLength(104);

      vi.setSystemTime(start + 60 * 60 * 1000 - 1);
      await source.members(119, createMockContext(), undefined);
      expect(router.requests).toHaveLength(1);

      vi.setSystemTime(start + 60 * 60 * 1000);
      await source.members(119, createMockContext(), undefined);
      expect(router.requests).toHaveLength(2);
    });

    it('reuses cached members so a later fetchCongress fetches only rollcalls and votes (2 requests)', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      const start = Date.now();
      const router = serve(voteviewServing());
      const source = new VoteviewSource();

      await source.members(119, createMockContext(), undefined);
      expect(router.requests).toHaveLength(1);

      vi.setSystemTime(start + 50 * 60 * 1000);
      const result = await source.sessionVotes(119, 2, createMockContext(), undefined);
      expect(result.source).toEqual(CAPTURED_SOURCE_119);
      expect(router.requests).toHaveLength(3);
      expect(requested(router)).toEqual(voteviewFileUrls(119).sort());

      /** Full-congress TTL preserves the earlier members load time so members never outlives 1 h. */
      vi.setSystemTime(start + 60 * 60 * 1000);
      await source.members(119, createMockContext(), undefined);
      expect(router.requests).toHaveLength(4);
    });

    it('serves members from the cache warmed by a completed fetchCongress (0 extra requests)', async () => {
      const router = serve(voteviewServing());
      const source = new VoteviewSource();

      await source.sessionVotes(119, 2, createMockContext(), undefined);
      expect(router.requests).toHaveLength(3);

      const loaded = await source.members(119, createMockContext(), undefined);
      expect(loaded.senators).toHaveLength(104);
      expect(router.requests).toHaveLength(3);
    });

    it('shares an in-flight members load started by members() with a concurrent fetchCongress', async () => {
      useFakeClock();
      const serving = voteviewServing();
      const heldMembers = heldUntilReleased(serving);
      const router = serve((url, init) =>
        url.pathname.endsWith('/S119_members.csv')
          ? heldMembers.responder(url, init)
          : serving(url, init),
      );
      const source = new VoteviewSource();

      const waiter = source
        .members(119, createMockContext(), undefined, { maxWaitMs: 5_000 })
        .catch((error: unknown) => error);
      const fallback = source.sessionVotes(119, 2, createMockContext(), undefined);
      await vi.advanceTimersByTimeAsync(5_000);

      expect(await waiter).toMatchObject({
        code: JsonRpcErrorCode.Timeout,
        data: { reason: 'upstream_timeout' },
      });
      /** Waiter's sub-budget expiry does not abort the shared load still needed by fetchCongress. */
      expect(heldMembers.signals[0]?.aborted).toBe(false);

      heldMembers.release();
      await expect(fallback).resolves.toMatchObject({ source: CAPTURED_SOURCE_119 });
      expect(requested(router)).toEqual(voteviewFileUrls(119).sort());
    });

    it('shares an in-flight members load started by fetchCongress and keeps it alive if votes 404s', async () => {
      const serving = voteviewServing();
      const heldMembers = heldUntilReleased(serving);
      const heldRollcalls = heldUntilReleased(serving);
      const heldVotes = heldUntilReleased(() => Promise.resolve(textResponse('Not Found', 404)));
      const router = serve((url, init) => {
        if (url.pathname.endsWith('/S119_members.csv')) return heldMembers.responder(url, init);
        if (url.pathname.endsWith('/S119_rollcalls.csv')) return heldRollcalls.responder(url, init);
        return heldVotes.responder(url, init);
      });
      const source = new VoteviewSource();

      const fallback = source
        .sessionVotes(119, 2, createMockContext(), undefined)
        .catch((error: unknown) => error);
      const standalone = source.members(119, createMockContext(), undefined);
      await flush();

      heldVotes.release();
      expect(await fallback).toMatchObject({ code: JsonRpcErrorCode.NotFound });
      expect(heldRollcalls.signals[0]?.aborted).toBe(true);
      expect(heldMembers.signals[0]?.aborted).toBe(false);

      heldMembers.release();
      const loaded = await standalone;
      expect(loaded.senators).toHaveLength(104);
      expect(requested(router)).toEqual(voteviewFileUrls(119).sort());

      /** Standalone waiter persisted m:119 even though fetchCongress failed. */
      await source.members(119, createMockContext(), undefined);
      expect(router.requests).toHaveLength(3);
    });

    it('reuses members already resolved inside an in-flight fetchCongress before votes finishes', async () => {
      const serving = voteviewServing();
      const heldVotes = heldUntilReleased(serving);
      const router = serve((url, init) =>
        url.pathname.endsWith('/S119_votes.csv')
          ? heldVotes.responder(url, init)
          : serving(url, init),
      );
      const source = new VoteviewSource();

      const fallback = source.sessionVotes(119, 2, createMockContext(), undefined);
      await flush();
      const standalone = await source.members(119, createMockContext(), undefined);
      expect(standalone.senators).toHaveLength(104);
      heldVotes.release();
      await expect(fallback).resolves.toMatchObject({ source: CAPTURED_SOURCE_119 });
      expect(requested(router)).toEqual(voteviewFileUrls(119).sort());
    });

    it('lets an unfiltered 5 s waiter leave without aborting a concurrent filtered caller', async () => {
      useFakeClock();
      const held = heldUntilReleased(voteviewServing());
      const router = serve(held.responder);
      const source = new VoteviewSource();

      const unfiltered = source
        .members(119, createMockContext(), undefined, { maxWaitMs: 5_000 })
        .catch((error: unknown) => error);
      const filtered = source.members(119, createMockContext(), undefined);
      await vi.advanceTimersByTimeAsync(5_000);

      expect(await unfiltered).toMatchObject({
        code: JsonRpcErrorCode.Timeout,
        data: { reason: 'upstream_timeout' },
      });
      expect(held.signals[0]?.aborted).toBe(false);

      await vi.advanceTimersByTimeAsync(5_000);
      held.release();
      expect((await filtered).senators).toHaveLength(104);
      expect(requested(router)).toEqual([MEMBERS_URL_119]);
    });

    it('aborts the load when the sole maxWaitMs waiter expires and clamps to remaining budget', async () => {
      useFakeClock();
      const held = heldUntilReleased(voteviewServing());
      const router = serve(held.responder);
      const source = new VoteviewSource();
      const ctx = createMockContext();
      const start = Date.now();
      await vi.advanceTimersByTimeAsync(CALL_BUDGET_MS - 2_000);

      const call = track(source.members(119, ctx, undefined, { maxWaitMs: 5_000 }));
      await vi.advanceTimersByTimeAsync(5_000);
      expect(call.state.settledAt).toBe(start + CALL_BUDGET_MS);
      expect(call.state.error).toMatchObject({ code: JsonRpcErrorCode.Timeout });
      expect(held.signals[0]?.aborted).toBe(true);
      expect(router.requests).toHaveLength(1);
    });

    it('skips fetching when 0 ms remain or the caller signal is already aborted', async () => {
      useFakeClock();
      const router = serve(voteviewServing());
      const source = new VoteviewSource();
      const spentCtx = createMockContext();
      await vi.advanceTimersByTimeAsync(CALL_BUDGET_MS);

      await expect(
        source.members(119, spentCtx, undefined, { maxWaitMs: 5_000 }),
      ).rejects.toMatchObject({
        code: JsonRpcErrorCode.Timeout,
        data: { reason: 'upstream_timeout' },
      });
      await expect(source.members(119, spentCtx, undefined)).rejects.toMatchObject({
        code: JsonRpcErrorCode.Timeout,
        data: { reason: 'upstream_timeout', retryAttempts: 0 },
      });

      const aborted = new AbortController();
      aborted.abort();
      await expect(
        source.members(119, createMockContext(), aborted.signal, { maxWaitMs: 5_000 }),
      ).rejects.toMatchObject({ code: JsonRpcErrorCode.RequestCancelled });
      expect(router.requests).toHaveLength(0);
    });

    it('maps caller cancellation during maxWaitMs wait to RequestCancelled', async () => {
      useFakeClock();
      const held = heldUntilReleased(voteviewServing());
      serve(held.responder);
      const caller = new AbortController();
      const pending = new VoteviewSource()
        .members(119, createMockContext(), caller.signal, { maxWaitMs: 5_000 })
        .catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(1_000);
      caller.abort();
      expect(await pending).toMatchObject({ code: JsonRpcErrorCode.RequestCancelled });
      expect(held.signals[0]?.aborted).toBe(true);
    });

    it('never caches a standalone members file larger than maxBytes', async () => {
      const router = serve(voteviewServing());
      const size = parseVoteviewMembers(capturedFile('S119_members.csv')).retainedBytes;
      const source = new VoteviewSource(size - 1);
      await source.members(119, createMockContext(), undefined);
      await source.members(119, createMockContext(), undefined);
      expect(router.requests).toHaveLength(2);
    });

    it.each([
      [
        '429 with Retry-After',
        async () => retryAfterResponse(429, 45),
        JsonRpcErrorCode.RateLimited,
        { reason: 'rate_limited', retryAfter: 45 },
        1,
        'Retry-After',
      ],
      [
        '429 without Retry-After',
        async () => textResponse('Too Many Requests', 429),
        JsonRpcErrorCode.RateLimited,
        { reason: 'rate_limited' },
        1,
        'stateCode',
      ],
      [
        '404 (unpublished congress)',
        voteviewServing({}),
        JsonRpcErrorCode.ServiceUnavailable,
        { reason: 'upstream_error', retryable: false },
        1,
        'stateCode',
      ],
      [
        'malformed CSV',
        voteviewServing({ 'S120_members.csv': SENATE_FIREWALL_PAGE }),
        JsonRpcErrorCode.ServiceUnavailable,
        { reason: 'upstream_error', retryable: false },
        1,
        'stateCode',
      ],
      [
        '503 after retries',
        async () => textResponse('Service Unavailable', 503),
        JsonRpcErrorCode.ServiceUnavailable,
        { reason: 'upstream_error' },
        2,
        'stateCode',
      ],
    ] as const)(
      'maps %s to crosswalk error wording',
      async (_label, responder, code, data, expectedHits, hintToken) => {
        useFakeClock();
        const router = serve(responder);
        const pending = new VoteviewSource()
          .members(120, createMockContext(), undefined)
          .catch((error: unknown) => error as McpError);
        await vi.runAllTimersAsync();
        const error = (await pending) as McpError;
        expect(error).toBeInstanceOf(McpError);
        expect(error.code).toBe(code);
        expect(error.message).toContain('members file');
        expect(error.message).not.toContain('static/data/out');
        if ('retryAfter' in data) {
          expect(error.message).toContain(`, Retry-After ${String(data.retryAfter)} s`);
        }
        expect(error.data).toMatchObject(data);
        expect((error.data?.recovery as { hint: string } | undefined)?.hint).toContain(hintToken);
        expect(router.requests).toHaveLength(expectedHits);
      },
    );

    it('names the members file and hints stateCode when filtered wait hits the call budget', async () => {
      useFakeClock();
      serve(neverAnswers);
      const ctx = createMockContext();
      await vi.advanceTimersByTimeAsync(CALL_BUDGET_MS - 3_000);
      const pending = new VoteviewSource()
        .members(119, ctx, undefined)
        .catch((error: unknown) => error as McpError);
      await vi.advanceTimersByTimeAsync(10_000);
      const error = (await pending) as McpError;
      expect(error.code).toBe(JsonRpcErrorCode.Timeout);
      expect(error.message).toContain('Senate members file');
      expect(error.data).toMatchObject({ reason: 'upstream_timeout', budgetMs: CALL_BUDGET_MS });
      expect((error.data?.recovery as { hint: string } | undefined)?.hint).toContain('stateCode');
    });

    it('honors Retry-After on transient 503 during congress and members loads and preserves retryAfter on fast-fail', async () => {
      useFakeClock();
      const base = voteviewServing();
      let memberHits = 0;
      serve((url, init) => {
        if (url.pathname.endsWith('S119_members.csv') && memberHits++ === 0) {
          return Promise.resolve(retryAfterResponse(503, 10));
        }
        return base(url, init);
      });
      const memberStart = Date.now();
      const memberCall = track(new VoteviewSource().members(119, createMockContext(), undefined));
      await vi.runAllTimersAsync();
      expect(memberCall.state.error).toBeUndefined();
      expect(memberHits).toBe(2);
      expect((memberCall.state.settledAt as number) - memberStart).toBe(10_000);

      // Full congress load honors 503 Retry-After on rollcalls as well.
      let rollcallHits = 0;
      serve((url, init) => {
        if (url.pathname.endsWith('S119_rollcalls.csv') && rollcallHits++ === 0) {
          return Promise.resolve(retryAfterResponse(503, 12));
        }
        return base(url, init);
      });
      const congressStart = Date.now();
      const congressCall = track(
        new VoteviewSource().sessionVotes(119, 2, createMockContext(), undefined),
      );
      await vi.runAllTimersAsync();
      expect(congressCall.state.error).toBeUndefined();
      expect(rollcallHits).toBe(2);
      expect((congressCall.state.settledAt as number) - congressStart).toBe(12_000);

      // 503 with Retry-After > 30 s maxDelayMs fails fast after 1 attempt with retryAfter preserved through toCrosswalkError.
      const fastFailRouter = serve(async () => retryAfterResponse(503, 45));
      const fastFailStart = Date.now();
      const fastFail = track(new VoteviewSource().members(119, createMockContext(), undefined));
      await vi.runAllTimersAsync();
      expect(fastFailRouter.requests).toHaveLength(1);
      expect(fastFail.state.settledAt).toBe(fastFailStart);
      expect(fastFail.state.error).toMatchObject({
        code: JsonRpcErrorCode.ServiceUnavailable,
        data: { reason: 'upstream_error', retryAfter: 45 },
      });
    });
  });
});

describe('parseVoteviewMembers, matchVoteviewSenator, and enrichSenateMembers (issues #134, #145)', () => {
  const HEADER =
    'congress,chamber,icpsr,state_abbrev,party_code,bioname,bioguide_id,nominate_dim1,nominate_dim2';

  /** Live-captured 103rd rows (`S103_members.csv`, 2026-12-17) trimmed to the columns read by `parseVoteviewMembers`. */
  const CAPTURED_103 = [
    HEADER,
    '103,Senate,14502,AZ,100,"DeCONCINI, Dennis Webster",D000185,-0.216,0.564',
    '103,Senate,15039,AZ,200,"McCAIN, John Sidney, III",M000303,0.381,-0.626',
    '103,Senate,14275,IL,100,"SIMON, Paul Martin",S000423,-0.397,-0.224',
    '103,Senate,49303,IL,100,"MOSELEY BRAUN, Carol",M001025,-0.335,-0.504',
    `103,Senate,14900,NY,200,"D'AMATO, Alfonse Marcello",D000018,0.182,-0.337`,
  ].join('\n');

  /** Live-captured 107th/111th/118th rows trimmed to the columns read by `parseVoteviewMembers`. */
  const CAPTURED_107 = [
    HEADER,
    '107,Senate,49703,ME,200,"COLLINS, Susan Margaret",C001035,0.124,-0.508',
    '107,Senate,40106,MN,328,"BARKLEY, Dean",B001237,,',
    '107,Senate,14240,VT,200,"JEFFORDS, James Merrill",J000072,0.014,-0.687',
    '107,Senate,94240,VT,328,"JEFFORDS, James Merrill",J000072,-0.277,-0.603',
  ].join('\n');
  const CAPTURED_111 = [
    HEADER,
    '111,Senate,14910,PA,200,"SPECTER, Arlen",S000709,0.068,-0.627',
    '111,Senate,94910,PA,100,"SPECTER, Arlen",S000709,-0.321,0.036',
  ].join('\n');

  it('parses NOMINATE dimensions independently, normalizes -0 to 0, and omits blanks or non-numeric values', () => {
    const csv = [
      HEADER,
      '120,President,99999,USA,200,"TRUMP, Donald John",P000001,0.403,0.162',
      '120,Senate,1,AL,200,"ALPHA, A",A000001,0,-0',
      '120,Senate,2,AL,200,"BETA, B",B000002,0.0,-0.0',
      '120,Senate,3,AL,200,"GAMMA, G",G000003,0.,.5',
      '120,Senate,4,AL,200,"DELTA, D",D000004,-.25, 0.125 ',
      '120,Senate,5,AL,200,"EPSILON, E",E000005,NA,-0.5',
      '120,Senate,6,AL,200,"ZETA, Z",Z000006,0,',
      `120,Senate,7,AL,200,"ETA, E",E000007,NaN,${'9'.repeat(400)}`,
      '120,Senate,8,AL,200,"THETA, T",T000008,Infinity,-Infinity',
      '120,Senate,9,AL,200,"IOTA, I",I000009,1e2,+0.5',
      '120,Senate,10,AL,200,"KAPPA, K",K000010,.,-.',
    ].join('\n');
    const parsedMembers = parseVoteviewMembers(csv);
    expect(parsedMembers.senators).toHaveLength(10);
    const byId = new Map(parsedMembers.senators.map((s) => [s.bioguideId, s]));

    expect(Object.is(byId.get('A000001')?.nominateDim1, 0)).toBe(true);
    expect(Object.is(byId.get('A000001')?.nominateDim2, 0)).toBe(true);
    expect(Object.is(byId.get('B000002')?.nominateDim1, 0)).toBe(true);
    expect(Object.is(byId.get('B000002')?.nominateDim2, 0)).toBe(true);
    expect(byId.get('G000003')).toMatchObject({ nominateDim1: 0, nominateDim2: 0.5 });
    expect(byId.get('D000004')).toMatchObject({ nominateDim1: -0.25, nominateDim2: 0.125 });

    expect(byId.get('E000005')).not.toHaveProperty('nominateDim1');
    expect(byId.get('E000005')?.nominateDim2).toBe(-0.5);
    expect(byId.get('Z000006')?.nominateDim1).toBe(0);
    expect(byId.get('Z000006')).not.toHaveProperty('nominateDim2');

    for (const id of ['E000007', 'T000008', 'I000009', 'K000010']) {
      expect(byId.get(id), id).not.toHaveProperty('nominateDim1');
      expect(byId.get(id), id).not.toHaveProperty('nominateDim2');
    }
  });

  it('resolves all tricky 119th, 118th, 111th, and 107th senators including accents, suffixes, and ties', () => {
    const members119 = parseVoteviewMembers(capturedFile('S119_members.csv'));
    const members118 = parseVoteviewMembers(capturedFile('S118_members.csv'));
    const members107 = parseVoteviewMembers(CAPTURED_107);
    const members111 = parseVoteviewMembers(CAPTURED_111);

    const cases: Array<[VoteviewMembers, string, string, string, string]> = [
      [members119, 'Ben', 'Lujan', 'NM', 'L000570'],
      [members119, 'Ben', `Luja${String.fromCodePoint(0x0301)}n`, 'NM', 'L000570'],
      [members119, 'Lindsey', 'Graham', 'SC', 'G000359'],
      [members119, 'Darline', 'Graham', 'SC', 'G000608'],
      [members119, 'Catherine', 'Cortez Masto', 'NV', 'C001113'],
      [members119, 'Cindy', 'Hyde-Smith', 'MS', 'H001079'],
      [members119, 'Chris', 'Van Hollen', 'MD', 'V000128'],
      [members119, 'Shelley', 'Capito', 'WV', 'C001047'],
      [members119, 'Angus', 'King', 'ME', 'K000383'],
      [members119, 'James', 'Justice', 'WV', 'J000312'],
      [members119, 'Tommy', 'Tuberville', 'AL', 'T000278'],
      [members119, 'Susan', 'Collins', 'ME', 'C001035'],
      /** 118th LIS `Joseph` Manchin vs two `MANCHIN, Joe, III` rows sharing M001183. */
      [members118, 'Joseph', 'Manchin', 'WV', 'M001183'],
      [members107, 'James', 'Jeffords', 'VT', 'J000072'],
      [members111, 'Arlen', 'Specter', 'PA', 'S000709'],
    ];
    for (const [index, firstName, lastName, state, expectedId] of cases) {
      expect(matchVoteviewSenator({ firstName, lastName, state }, index)?.bioguideId).toBe(
        expectedId,
      );
    }

    /** Tuberville and Collins scores from S119; Barkley blank scores omitted. */
    const [tuberville, collins] = enrichSenateMembers(
      [
        { chamber: 'senate', firstName: 'Tommy', lastName: 'Tuberville', state: 'AL', party: 'R' },
        { chamber: 'senate', firstName: 'Susan', lastName: 'Collins', state: 'ME', party: 'R' },
      ],
      members119,
    );
    expect(tuberville).toMatchObject({
      bioguideId: 'T000278',
      nominateDim1: 0.936,
      nominateDim2: -0.352,
    });
    expect(collins).toMatchObject({
      bioguideId: 'C001035',
      nominateDim1: 0.124,
      nominateDim2: -0.508,
    });

    const [barkley] = enrichSenateMembers(
      [{ chamber: 'senate', firstName: 'Dean', lastName: 'Barkley', state: 'MN', party: 'I' }],
      members107,
    );
    expect(barkley?.bioguideId).toBe('B001237');
    expect(barkley).not.toHaveProperty('nominateDim1');
    expect(barkley).not.toHaveProperty('nominateDim2');
  });

  it('keeps the surname joins that already held, and never matches on part of a surname (#156)', () => {
    const members103 = parseVoteviewMembers(CAPTURED_103);
    const members119 = parseVoteviewMembers(capturedFile('S119_members.csv'));
    const matched: Array<[VoteviewMembers, string, string, string, string]> = [
      [members103, 'Paul', 'Simon', 'IL', 'S000423'],
      [members103, 'John', 'McCain', 'AZ', 'M000303'],
      [members103, 'Dennis', 'DeConcini', 'AZ', 'D000185'],
      [members103, 'Alfonse', "D'Amato", 'NY', 'D000018'],
      /** Fullwidth apostrophe: NFKD already folded it to `'`. */
      [members103, 'Alfonse', `D${String.fromCodePoint(0xff07)}Amato`, 'NY', 'D000018'],
      [members103, 'Carol', 'Moseley Braun', 'IL', 'M001025'],
      [members103, 'Carol', ` MOSELEY${String.fromCodePoint(0x00a0)}braun `, 'IL', 'M001025'],
      [members119, 'Cindy', 'Hyde-Smith', 'MS', 'H001079'],
    ];
    for (const [index, firstName, lastName, state, expectedId] of matched) {
      expect(
        matchVoteviewSenator({ firstName, lastName, state }, index)?.bioguideId,
        lastName,
      ).toBe(expectedId);
    }

    /** One word of a two-word surname, the words run together, or the wrong state. */
    const unmatched: Array<[string, string]> = [
      ['Moseley', 'IL'],
      ['Braun', 'IL'],
      ['MoseleyBraun', 'IL'],
      ['Moseley-Braun', 'NY'],
    ];
    for (const [lastName, state] of unmatched) {
      expect(
        matchVoteviewSenator({ firstName: 'Carol', lastName, state }, members103),
        `${lastName} ${state}`,
      ).toBeUndefined();
    }
    expect(
      matchVoteviewSenator({ firstName: 'Cindy', lastName: 'Smith', state: 'MS' }, members119),
    ).toBeUndefined();

    /** Punctuation-only surnames that differ share no bucket. */
    const punctuationOnly = parseVoteviewMembers(
      [HEADER, '120,Senate,1,GA,200,"--, Pat",X000001,0.1,0.1'].join('\n'),
    );
    for (const lastName of ["'", '-']) {
      expect(
        matchVoteviewSenator({ firstName: 'Pat', lastName, state: 'GA' }, punctuationOnly),
        lastName,
      ).toBeUndefined();
    }
  });

  it('joins surnames whose words any dash, space, or apostrophe form separates on either side (#156)', () => {
    const members103 = parseVoteviewMembers(CAPTURED_103);
    const members119 = parseVoteviewMembers(capturedFile('S119_members.csv'));

    /** The LIS row for 103/1 vote 20 as `parseRollCallVote` reads it; Voteview publishes `MOSELEY BRAUN`. */
    const lisRow: SenateMemberVote = {
      chamber: 'senate',
      memberFull: 'Moseley-Braun (D-IL)',
      firstName: 'Carol',
      lastName: 'Moseley-Braun',
      party: 'D',
      state: 'IL',
      voteCast: 'Yea',
      lisMemberId: 'S226',
    };
    expect(enrichSenateMembers([lisRow], members103)).toEqual([
      { ...lisRow, bioguideId: 'M001025', nominateDim1: -0.335, nominateDim2: -0.504 },
    ]);

    /** Hyphen-minus, hyphen, non-breaking hyphen, figure/en/em dash, horizontal bar, minus sign, small and fullwidth hyphen-minus, spaced and doubled dashes. */
    const separators = [
      '-',
      '\u2010',
      '\u2011',
      '\u2012',
      '\u2013',
      '\u2014',
      '\u2015',
      '\u2212',
      '\ufe63',
      '\uff0d',
      ' - ',
      '--',
    ];
    for (const separator of separators) {
      const lastName = `Moseley${separator}Braun`;
      expect(
        matchVoteviewSenator({ firstName: 'Carol', lastName, state: 'IL' }, members103)?.bioguideId,
        JSON.stringify(lastName),
      ).toBe('M001025');
    }

    /** Voteview's hyphen against an LIS space or en dash. */
    for (const lastName of ['Hyde Smith', 'Hyde\u2013Smith']) {
      expect(
        matchVoteviewSenator({ firstName: 'Cindy', lastName, state: 'MS' }, members119)?.bioguideId,
        lastName,
      ).toBe('H001079');
    }

    /** Typographic and modifier apostrophes against Voteview's straight one, and the reverse. */
    for (const apostrophe of ['\u2019', '\u2018', '\u02bc']) {
      const lastName = `D${apostrophe}Amato`;
      expect(
        matchVoteviewSenator({ firstName: 'Alfonse', lastName, state: 'NY' }, members103)
          ?.bioguideId,
        lastName,
      ).toBe('D000018');
    }
    const apostrophes = parseVoteviewMembers(
      [
        HEADER,
        `120,Senate,1,MA,100,"O'BRIEN, Pat",O000001,-0.1,0.1`,
        '120,Senate,2,RI,200,"O\u2019NEIL, Sam",O000002,0.1,0.1',
      ].join('\n'),
    );
    expect(
      matchVoteviewSenator({ firstName: 'Pat', lastName: 'O\u2019Brien', state: 'MA' }, apostrophes)
        ?.bioguideId,
    ).toBe('O000001');
    expect(
      matchVoteviewSenator({ firstName: 'Sam', lastName: "O'Neil", state: 'RI' }, apostrophes)
        ?.bioguideId,
    ).toBe('O000002');

    /**
     * Spellings that differ only in separators share one bucket, so the
     * first-name tie-break decides between them, and without a first name the
     * match is refused.
     */
    const shared = parseVoteviewMembers(
      [
        HEADER,
        '120,Senate,1,TX,200,"SMITH-JONES, John",S000001,0.1,0.1',
        '120,Senate,2,TX,100,"SMITH JONES, Jane (Jo)",S000002,-0.2,0.2',
      ].join('\n'),
    );
    const sharedCases: Array<[string, string, string]> = [
      ['John', 'Smith Jones', 'S000001'],
      ['Jane', 'Smith-Jones', 'S000002'],
      ['Jo', 'Smith\u2013Jones', 'S000002'],
    ];
    for (const [firstName, lastName, expectedId] of sharedCases) {
      expect(
        matchVoteviewSenator({ firstName, lastName, state: 'TX' }, shared)?.bioguideId,
        `${firstName} ${lastName}`,
      ).toBe(expectedId);
    }
    expect(matchVoteviewSenator({ lastName: 'Smith-Jones', state: 'TX' }, shared)).toBeUndefined();

    /** A surname with no letter or digit is no name: it matches nothing, not even itself. */
    const punctuationOnly = parseVoteviewMembers(
      [HEADER, '120,Senate,1,GA,200,"--, Pat",X000001,0.1,0.1'].join('\n'),
    );
    expect(
      matchVoteviewSenator({ firstName: 'Pat', lastName: '--', state: 'GA' }, punctuationOnly),
    ).toBeUndefined();
  });

  it('prefers leading token and parenthetical nickname over middle names, and refuses unresolved or blank-ID ties', () => {
    const csv = [
      HEADER,
      '120,Senate,1,TX,200,"SMITH, John Adam",S000001,0.1,0.1',
      '120,Senate,2,TX,100,"SMITH, Robert John",S000002,0.2,0.2',
      '120,Senate,3,TX,200,"SMITH, Thomas (Jack)",S000003,0.3,0.3',
      '120,Senate,4,TX,100,"SMITH, William Mitt",S000004,0.4,0.4',
      '120,Senate,5,OH,100,"JONES, Thomas (Jack)",J000001,0.1,0.1',
      '120,Senate,6,OH,200,"JONES, Jack",J000002,0.2,0.2',
      '120,Senate,7,FL,200,"BROWN, Jane",B000001,0.1,0.1',
      '120,Senate,8,FL,200,"BROWN, Jane",,0.2,0.2',
      '120,Senate,9,FL,200,"BROWN, Alice",B000002,0.3,0.3',
      '120,Senate,10,GA,200,"CLARK, Pat",,0.5,0.5',
      '120,Senate,11,VA,100,"LEE, Joe",L000001,-0.1,0.1',
      '120,Senate,12,VA,328,"LEE, Joe",L000001,-0.2,-0.2',
      '120,Senate,13,VA,200,"LEE, Jane",L000002,0.5,0.5',
    ].join('\n');
    const index = parseVoteviewMembers(csv);

    expect(
      matchVoteviewSenator({ firstName: 'John', lastName: 'Smith', state: 'TX' }, index)
        ?.bioguideId,
    ).toBe('S000001');
    expect(
      matchVoteviewSenator({ firstName: 'Jack', lastName: 'Smith', state: 'TX' }, index)
        ?.bioguideId,
    ).toBe('S000003');
    expect(
      matchVoteviewSenator({ firstName: 'Mitt', lastName: 'Smith', state: 'TX' }, index)
        ?.bioguideId,
    ).toBe('S000004');
    expect(
      matchVoteviewSenator({ firstName: 'Jack', lastName: 'Jones', state: 'OH' }, index),
    ).toBeUndefined();
    expect(
      matchVoteviewSenator({ firstName: 'Jane', lastName: 'Brown', state: 'FL' }, index),
    ).toBeUndefined();
    expect(
      matchVoteviewSenator({ firstName: 'Alice', lastName: 'Brown', state: 'FL' }, index)
        ?.bioguideId,
    ).toBe('B000002');
    expect(
      matchVoteviewSenator({ firstName: 'Pat', lastName: 'Clark', state: 'GA' }, index),
    ).toBeUndefined();
    expect(matchVoteviewSenator({ lastName: 'Smith', state: 'TX' }, index)).toBeUndefined();
    expect(
      matchVoteviewSenator({ firstName: 'Unknown', lastName: 'Smith', state: 'TX' }, index),
    ).toBeUndefined();

    /** Party switcher sharing a surname with a distinct senator narrows to the switcher's tenure rows. */
    const [leeI] = enrichSenateMembers(
      [{ chamber: 'senate', firstName: 'Joe', lastName: 'Lee', state: 'VA', party: 'I' }],
      index,
    );
    expect(leeI).toMatchObject({ bioguideId: 'L000001', nominateDim1: -0.2, nominateDim2: -0.2 });
  });

  it('picks party-switcher tenure scores on LIS and omits scores on unresolved party ties while keeping bioguideId', () => {
    const members107 = parseVoteviewMembers(CAPTURED_107);
    const members111 = parseVoteviewMembers(CAPTURED_111);
    const members118 = parseVoteviewMembers(capturedFile('S118_members.csv'));

    const [jeffordsR, jeffordsI] = enrichSenateMembers(
      [
        { chamber: 'senate', firstName: 'James', lastName: 'Jeffords', state: 'VT', party: 'R' },
        { chamber: 'senate', firstName: 'James', lastName: 'Jeffords', state: 'VT', party: 'I' },
      ],
      members107,
    );
    expect(jeffordsR).toMatchObject({
      bioguideId: 'J000072',
      nominateDim1: 0.014,
      nominateDim2: -0.687,
    });
    expect(jeffordsI).toMatchObject({
      bioguideId: 'J000072',
      nominateDim1: -0.277,
      nominateDim2: -0.603,
    });

    const [specterR, specterD] = enrichSenateMembers(
      [
        { chamber: 'senate', firstName: 'Arlen', lastName: 'Specter', state: 'PA', party: 'R' },
        { chamber: 'senate', firstName: 'Arlen', lastName: 'Specter', state: 'PA', party: 'D' },
      ],
      members111,
    );
    expect(specterR).toMatchObject({
      bioguideId: 'S000709',
      nominateDim1: 0.068,
      nominateDim2: -0.627,
    });
    expect(specterD).toMatchObject({
      bioguideId: 'S000709',
      nominateDim1: -0.321,
      nominateDim2: 0.036,
    });

    const [manchinD, manchinI, manchinR, manchinNone] = enrichSenateMembers(
      [
        { chamber: 'senate', firstName: 'Joseph', lastName: 'Manchin', state: 'WV', party: 'D' },
        { chamber: 'senate', firstName: 'Joseph', lastName: 'Manchin', state: 'WV', party: 'I' },
        { chamber: 'senate', firstName: 'Joseph', lastName: 'Manchin', state: 'WV', party: 'R' },
        { chamber: 'senate', firstName: 'Joseph', lastName: 'Manchin', state: 'WV' },
      ],
      members118,
    );
    expect(manchinD).toMatchObject({
      bioguideId: 'M001183',
      nominateDim1: -0.057,
      nominateDim2: 0.4,
    });
    expect(manchinI).toMatchObject({
      bioguideId: 'M001183',
      nominateDim1: -0.06,
      nominateDim2: -0.805,
    });
    for (const unresolved of [manchinR, manchinNone]) {
      expect(unresolved?.bioguideId).toBe('M001183');
      expect(unresolved).not.toHaveProperty('nominateDim1');
      expect(unresolved).not.toHaveProperty('nominateDim2');
    }

    /** Two rows with the same bioguideId and same mapped party omit both scores. */
    const samePartyDup = parseVoteviewMembers(
      [
        HEADER,
        '120,Senate,1,WV,100,"MANCHIN, Joe, III",M001183,-0.057,0.4',
        '120,Senate,2,WV,100,"MANCHIN, Joe, III",M001183,-0.06,-0.805',
      ].join('\n'),
    );
    const [tied] = enrichSenateMembers(
      [{ chamber: 'senate', firstName: 'Joseph', lastName: 'Manchin', state: 'WV', party: 'D' }],
      samePartyDup,
    );
    expect(tied?.bioguideId).toBe('M001183');
    expect(tied).not.toHaveProperty('nominateDim1');
    expect(tied).not.toHaveProperty('nominateDim2');
  });

  it('uses each Voteview vote row icpsr directly for party switchers', () => {
    const data = parseVoteviewCongress(118, {
      members: capturedFile('S118_members.csv'),
      rollcalls: [
        'congress,chamber,rollnumber,date,session,clerk_rollnumber,majority_requirement,yea_count,nay_count,bill_number,vote_result,vote_desc,vote_question',
        '118,Senate,1,2024-01-08,2,1,1/2,1,0,,Agreed to,Before switch,On Cloture',
        '118,Senate,2,2024-12-20,2,336,1/2,1,0,,Agreed to,After switch,On Passage',
      ].join('\n'),
      votes: [
        'congress,chamber,rollnumber,icpsr,cast_code',
        '118,Senate,1,40915,1',
        '118,Senate,2,90915,6',
      ].join('\n'),
    });
    expect(voteviewRollCallVote(data, 2, 1)?.members[0]).toMatchObject({
      bioguideId: 'M001183',
      party: 'D',
      nominateDim1: -0.057,
      nominateDim2: 0.4,
    });
    expect(voteviewRollCallVote(data, 2, 336)?.members[0]).toMatchObject({
      bioguideId: 'M001183',
      party: 'I',
      nominateDim1: -0.06,
      nominateDim2: -0.805,
    });
  });

  it('protects cached VoteviewMembers from mutation and rejects unindexed instances', () => {
    const index = parseVoteviewMembers(CAPTURED_107);
    expect(Object.isFrozen(index)).toBe(true);
    expect(Object.isFrozen(index.senators)).toBe(true);
    expect(() => {
      (index.senators[0] as { bioguideId?: string }).bioguideId = 'X000000';
    }).toThrow(TypeError);

    const match = matchVoteviewSenator(
      { firstName: 'Susan', lastName: 'Collins', state: 'ME' },
      index,
    )!;
    (match.candidates[0] as { nominateDim1?: number }).nominateDim1 = 999;
    (match.candidates as unknown[]).push({ bioguideId: 'Z999999' });

    const again = matchVoteviewSenator(
      { firstName: 'Susan', lastName: 'Collins', state: 'ME' },
      index,
    )!;
    expect(again.candidates).toHaveLength(1);
    expect(again.candidates[0]?.nominateDim1).toBe(0.124);

    const inputRow: SenateMemberVote = {
      chamber: 'senate',
      firstName: 'Susan',
      lastName: 'Collins',
      state: 'ME',
      party: 'R',
    };
    const [enriched] = enrichSenateMembers([inputRow], index);
    expect(inputRow).not.toHaveProperty('bioguideId');
    expect(enriched?.bioguideId).toBe('C001035');

    expect(() =>
      matchVoteviewSenator(inputRow, { senators: [], retainedBytes: 0 } as VoteviewMembers),
    ).toThrow('parseVoteviewMembers');
  });

  it('scales linearly across input sizes for score parsing and name folding', () => {
    const SIZES = [5_000, 10_000, 20_000, 40_000, 80_000, 160_000, 320_000] as const;
    const BASE = SIZES[0];
    const MAX_PER_SIZE_US = 500_000;
    const MARK = String.fromCodePoint(0x0301);

    function cpuUs(fn: () => void): number {
      const start = process.threadCpuUsage();
      fn();
      const delta = process.threadCpuUsage(start);
      return delta.user + delta.system;
    }

    function minPairRatio(
      baseFn: () => void,
      targetFn: () => void,
    ): { maxUs: number; ratio: number } {
      let bestBase = Number.POSITIVE_INFINITY;
      let bestTarget = Number.POSITIVE_INFINITY;
      for (let i = 0; i < 4; i++) {
        bestBase = Math.min(bestBase, cpuUs(baseFn));
        bestTarget = Math.min(bestTarget, cpuUs(targetFn));
      }
      const denom = Math.max(bestBase, 100);
      return { maxUs: bestTarget, ratio: bestTarget / denom };
    }

    const shapes: ReadonlyArray<readonly [string, (n: number) => () => void]> = [
      [
        'score integer non-match',
        (n) => {
          const csv = `${HEADER}\n120,Senate,1,AL,200,"DOE, A",D000001,${'1'.repeat(n)}!,`;
          return () => parseVoteviewMembers(csv);
        },
      ],
      [
        'score fractional non-match',
        (n) => {
          const csv = `${HEADER}\n120,Senate,1,AL,200,"DOE, A",D000001,0.${'1'.repeat(n)}!,`;
          return () => parseVoteviewMembers(csv);
        },
      ],
      [
        'name combining marks',
        (n) => {
          const csv = `${HEADER}\n120,Senate,1,AL,200,"A${MARK.repeat(n)}, B",D000001,,`;
          return () => parseVoteviewMembers(csv);
        },
      ],
      [
        'surname dash run',
        (n) => {
          const csv = `${HEADER}\n120,Senate,1,AL,200,"A${'-'.repeat(n)}B, C",D000001,,`;
          return () => parseVoteviewMembers(csv);
        },
      ],
      [
        'surname long line ending in break',
        (n) => {
          const csv = `${HEADER}\n120,Senate,1,AL,200,"${'§1 x'.repeat(n / 4)}\ny, C",D000001,,`;
          return () => parseVoteviewMembers(csv);
        },
      ],
      [
        'LIS surname apostrophe run',
        (n) => {
          const index = parseVoteviewMembers(
            `${HEADER}\n120,Senate,1,AL,200,"OBRIEN, Jane",O000001,,`,
          );
          const lastName = `O${'\u2019'.repeat(n)}Brien`;
          return () => matchVoteviewSenator({ firstName: 'Jane', lastName, state: 'AL' }, index);
        },
      ],
      [
        'LIS surname line breaks throughout',
        (n) => {
          const index = parseVoteviewMembers(
            `${HEADER}\n120,Senate,1,AL,200,"SMITH, Jane",S000001,,`,
          );
          const lastName = `Smith${'  \r\n'.repeat(n / 4)}`;
          return () => matchVoteviewSenator({ firstName: 'Jane', lastName, state: 'AL' }, index);
        },
      ],
      [
        'given-name unclosed delimiters',
        (n) => {
          const index = parseVoteviewMembers(
            `${HEADER}\n120,Senate,1,AL,200,"SMITH, (${'a'.repeat(n)}",S000001,,\n120,Senate,2,AL,200,"SMITH, ${'('.repeat(n)}",S000002,,`,
          );
          return () =>
            matchVoteviewSenator({ firstName: 'z', lastName: 'Smith', state: 'AL' }, index);
        },
      ],
      [
        'given-name repeated prefix',
        (n) => {
          const index = parseVoteviewMembers(
            `${HEADER}\n120,Senate,1,AL,200,"SMITH, ${'(a'.repeat(n)}",S000001,,\n120,Senate,2,AL,200,"SMITH, Jane",S000002,,`,
          );
          return () =>
            matchVoteviewSenator({ firstName: 'z', lastName: 'Smith', state: 'AL' }, index);
        },
      ],
      [
        'long line ending in newline',
        (n) => {
          const index = parseVoteviewMembers(
            `${HEADER}\n120,Senate,1,AL,200,"SMITH, ${'a'.repeat(n)}\n",S000001,,\n120,Senate,2,AL,200,"SMITH, Jane",S000002,,`,
          );
          return () =>
            matchVoteviewSenator({ firstName: 'z', lastName: 'Smith', state: 'AL' }, index);
        },
      ],
      [
        'repeated whitespace line breaks',
        (n) => {
          const index = parseVoteviewMembers(
            `${HEADER}\n120,Senate,1,AL,200,"SMITH, ${'  \r\n'.repeat(n)}",S000001,,\n120,Senate,2,AL,200,"SMITH, Jane",S000002,,`,
          );
          return () =>
            matchVoteviewSenator({ firstName: 'z', lastName: 'Smith', state: 'AL' }, index);
        },
      ],
    ];

    for (const [label, build] of shapes) {
      const baseFn = build(BASE);
      baseFn();
      let fullSpanRatio = 0;
      for (const size of SIZES.slice(1)) {
        const targetFn = build(size);
        const { maxUs, ratio } = minPairRatio(baseFn, targetFn);
        expect(maxUs, `${label} @ ${size} cpuUs`).toBeLessThan(MAX_PER_SIZE_US);
        if (size === SIZES.at(-1)) fullSpanRatio = ratio;
      }
      expect(fullSpanRatio, `${label} 64x ratio`).toBeLessThan(256);
    }
  }, 0);
});

describe('multi-chamber parsing, party tallies, and member-session lookup (issues #165, #166)', () => {
  const house119Files = (): VoteviewFiles => ({
    rollcalls: captured2026File('H119_rollcalls.csv'),
    members: captured2026File('H119_members.csv'),
    votes: captured2026File('H119_votes.csv'),
  });
  const senate119Files = (): VoteviewFiles => ({
    rollcalls: captured2026File('S119_rollcalls.csv'),
    members: captured2026File('S119_members.csv'),
    votes: captured2026File('S119_votes.csv'),
  });

  it('parses standalone House rollcalls (119th & 109th), omitting blank vote_desc', () => {
    const h119 = parseVoteviewRollcalls(119, captured2026File('H119_rollcalls.csv'), 'house');
    expect(h119.chamber).toBe('house');
    expect(h119.rollCalls).toHaveLength(9);
    expect(latestVoteviewRollCall(h119)).toMatchObject({
      session: 2,
      voteNumber: 383,
      date: '2026-12-21',
    });
    expect(voteviewRollCallLookup(h119, 1, 145)).toMatchObject({
      question: 'On Passage',
      description: 'One Big Beautiful Act',
    });
    expect(voteviewRollCallLookup(h119, 1, 144)).toMatchObject({
      question: 'On Motion to Recommit',
      description: 'One Big Beautiful Act',
    });
    const amend144 = voteviewRollCallLookup(h119, 2, 144);
    expect(amend144?.question).toBe('On Agreeing to the Amendment');
    expect(amend144).not.toHaveProperty('description');

    const h109 = parseVoteviewRollcalls(109, captured2026File('H109_rollcalls.csv'), 'house');
    expect(h109.rollCalls).toHaveLength(4);
    const speaker109 = voteviewRollCallLookup(h109, 1, 2);
    expect(speaker109?.question).toBe('Election of the Speaker');
    expect(isSpeakerElectionRollCall(speaker109!)).toBe(true);
    expect(speaker109).not.toHaveProperty('description');
  });

  it('discards raw votes.csv text from retainedBytes and drops President rows in House data', () => {
    const files = house119Files();
    const data = parseVoteviewCongress(119, files, 'house');
    expect(data.chamber).toBe('house');
    /** President row (`icpsr 99912`, `chamber === 'President'`) is excluded from senators and tallies. */
    expect(data.senators.some((s) => s.name?.startsWith('TRUMP'))).toBe(false);
    /** `votes.csv` is discarded on parse; duplicating President vote rows adds 0 retained bytes. */
    const hugeVotes =
      files.votes +
      '\n' +
      Array.from({ length: 5000 }, () => '119,House,144,99912,1,99.8').join('\n');
    const withHugeVotes = parseVoteviewCongress(119, { ...files, votes: hugeVotes }, 'house');
    expect(withHugeVotes.retainedBytes).toBe(data.retainedBytes);
  });

  it('resolves House party switcher K000401 per roll, omits Election of the Speaker, and handles formal party 328', () => {
    const data = parseVoteviewCongress(119, house119Files(), 'house');
    const lookup = voteviewMemberSessionLookup(data, 'k000401');
    expect(lookup.memberFound).toBe(true);

    /** Election of the Speaker (session 1 roll 2): rollCallFor resolves metadata, positionFor omits position. */
    expect(lookup.rollCallFor(1, 2)?.question).toBe('Election of the Speaker');
    expect(lookup.positionFor(1, 2)).toBeUndefined();
    expect(isAgainstParty(lookup.positionFor(1, 2))).toBe(false);

    /** Before switch (session 2 roll 95): icpsr 22336, Republican (200) -> 210 Yea, 0 Nay. */
    expect(lookup.positionFor(2, 95)).toEqual({ voteCast: 'Yea', partyYeas: 210, partyNays: 0 });
    expect(isAgainstParty(lookup.positionFor(2, 95))).toBe(false);

    /** After switch (session 2 roll 96): icpsr 92336, Independent (328) -> 1 Yea, 0 Nay. */
    expect(lookup.positionFor(2, 96)).toEqual({ voteCast: 'Yea', partyYeas: 1, partyNays: 0 });
    expect(isAgainstParty(lookup.positionFor(2, 96))).toBe(false);

    /** Not Voting as sole Independent (session 2 roll 383): 0 Yea, 0 Nay. */
    expect(lookup.positionFor(2, 383)).toEqual({
      voteCast: 'Not Voting',
      partyYeas: 0,
      partyNays: 0,
    });
    expect(isAgainstParty(lookup.positionFor(2, 383))).toBe(false);

    /** Senate member M001153 is absent from House roster -> memberFound: false. */
    expect(voteviewMemberSessionLookup(data, 'M001153').memberFound).toBe(false);
  });

  it('excludes exact party ties (Senate 119/1 roll 498, 21-21 D) and Present/Not Voting, and tallies formal Independents separately', () => {
    const data = parseVoteviewCongress(119, senate119Files(), 'senate');

    /** Senate 119/1 roll 498: Democrats tied 21-21 -> neither Yea nor Nay Democrat is againstParty. */
    const durbin = voteviewMemberSessionLookup(data, 'D000563');
    const schumer = voteviewMemberSessionLookup(data, 'S000148');
    expect(durbin.positionFor(1, 498)).toEqual({ voteCast: 'Yea', partyYeas: 21, partyNays: 21 });
    expect(schumer.positionFor(1, 498)).toEqual({ voteCast: 'Nay', partyYeas: 21, partyNays: 21 });
    expect(isAgainstParty(durbin.positionFor(1, 498))).toBe(false);
    expect(isAgainstParty(schumer.positionFor(1, 498))).toBe(false);

    /** Murkowski M001153: session 2 roll 5 (Yea vs 5-47 R -> againstParty), roll 1 (Not Voting -> false). */
    const murkowski = voteviewMemberSessionLookup(data, 'M001153');
    expect(murkowski.positionFor(2, 5)).toEqual({ voteCast: 'Yea', partyYeas: 5, partyNays: 47 });
    expect(isAgainstParty(murkowski.positionFor(2, 5))).toBe(true);
    expect(murkowski.positionFor(2, 1)).toEqual({
      voteCast: 'Not Voting',
      partyYeas: 43,
      partyNays: 1,
    });
    expect(isAgainstParty(murkowski.positionFor(2, 1))).toBe(false);

    /** Formal party 328 (Independent): King K000383 is tallied with Independents, not Democrats. */
    const king = voteviewMemberSessionLookup(data, 'K000383');
    const kingRoll498 = king.positionFor(1, 498);
    expect(kingRoll498?.voteCast).toBeDefined();
    expect((kingRoll498?.partyYeas ?? 0) + (kingRoll498?.partyNays ?? 0)).toBeLessThanOrEqual(2);
  });

  it('handles float party_code strings (200.0) and omits party tallies when party_code is blank', () => {
    const data = parseVoteviewCongress(
      120,
      {
        members: [
          'congress,chamber,icpsr,state_abbrev,party_code,bioname,bioguide_id,nominate_dim1,nominate_dim2',
          '120,House,1,AL,200.0,"ALPHA, A",A000001,,',
          '120,House,2,AL,200,"BETA, B",B000002,,',
          '120,House,3,AL,200.0,"GAMMA, G",G000003,,',
          '120,House,4,AL,,"NOPARTY, N",N000004,,',
        ].join('\n'),
        rollcalls: [
          'congress,chamber,rollnumber,date,session,clerk_rollnumber,majority_requirement,yea_count,nay_count,bill_number,vote_result,vote_desc,vote_question',
          '120,House,1,2027-01-10,1,1,1/2,3,1,HR1,Passed,Test bill,On Passage',
        ].join('\n'),
        votes: [
          'congress,chamber,rollnumber,icpsr,cast_code',
          '120,House,1,1,6',
          '120,House,1,2,1',
          '120,House,1,3,1',
          '120,House,1,4,1',
        ].join('\n'),
      },
      'house',
    );
    const alpha = voteviewMemberSessionLookup(data, 'A000001');
    expect(alpha.positionFor(1, 1)).toEqual({ voteCast: 'Nay', partyYeas: 2, partyNays: 1 });
    expect(isAgainstParty(alpha.positionFor(1, 1))).toBe(true);

    const noParty = voteviewMemberSessionLookup(data, 'N000004');
    expect(noParty.positionFor(1, 1)).toEqual({ voteCast: 'Yea' });
    expect(isAgainstParty(noParty.positionFor(1, 1))).toBe(false);
    expect(isAfterLatestVote(1, 2, latestVoteviewRollCall(data))).toBe(true);
    expect(isAfterLatestVote(1, 1, latestVoteviewRollCall(data))).toBe(false);
  });
});

describe('VoteviewSource — multi-chamber BoundedCache sharing & singleton (issues #165, #166)', () => {
  const houseFiles = {
    'H119_rollcalls.csv': captured2026File('H119_rollcalls.csv'),
    'H119_members.csv': captured2026File('H119_members.csv'),
    'H119_votes.csv': captured2026File('H119_votes.csv'),
  };

  function serve(voteview: Responder) {
    const router = routeFetch({ [VOTEVIEW_HOST]: voteview });
    vi.stubGlobal('fetch', router.fetch);
    return router;
  }

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('fetches only H{congress}_rollcalls.csv for fetchRollcalls and reuses it in fetchCongressData (0 duplicate fetches)', async () => {
    const router = serve(voteviewServing(houseFiles));
    const source = new VoteviewSource();

    const rc = await source.fetchRollcalls('house', 119, createMockContext(), undefined);
    expect(rc.rollCalls).toHaveLength(9);
    expect(router.requests.map((u) => u.pathname)).toEqual([
      '/static/data/out/rollcalls/H119_rollcalls.csv',
    ]);

    /** Follow-up full congress load fetches ONLY members + votes (2 extra requests, 3 total). */
    const full = await source.fetchCongressData('house', 119, createMockContext(), undefined);
    expect(full.rollCalls).toHaveLength(9);
    expect(router.requests).toHaveLength(3);
    expect(router.requests.map((u) => u.pathname).sort()).toEqual([
      '/static/data/out/members/H119_members.csv',
      '/static/data/out/rollcalls/H119_rollcalls.csv',
      '/static/data/out/votes/H119_votes.csv',
    ]);
  });

  it('serves fetchRollcalls from cached fetchCongressData with 0 extra fetches and keeps House/Senate keys isolated', async () => {
    const router = serve(voteviewServing(houseFiles));
    const source = new VoteviewSource();

    await source.fetchCongressData('house', 119, createMockContext(), undefined);
    expect(router.requests).toHaveLength(3);

    const rc = await source.fetchRollcalls('house', 119, createMockContext(), undefined);
    expect(rc.rollCalls).toHaveLength(9);
    expect(router.requests).toHaveLength(3);

    /** Senate 119 uses its own key and does not collide with House 119. */
    const senate = await source.sessionVotes(119, 2, createMockContext(), undefined);
    expect(senate.votes.map((v) => v.voteNumber)).toEqual([254, 255, 256]);
    expect(router.requests).toHaveLength(6);
  });

  it('shares an in-flight House rollcalls load between maxWaitMs waiter and concurrent fetchCongressData', async () => {
    useFakeClock();
    const serving = voteviewServing(houseFiles);
    const heldRollcalls = heldUntilReleased(serving);
    const router = serve((url, init) =>
      url.pathname.endsWith('/H119_rollcalls.csv')
        ? heldRollcalls.responder(url, init)
        : serving(url, init),
    );
    const source = new VoteviewSource();

    const optional = source
      .fetchRollcalls('house', 119, createMockContext(), undefined, { maxWaitMs: 5_000 })
      .catch((error: unknown) => error);
    const full = source.fetchCongressData('house', 119, createMockContext(), undefined);
    await vi.advanceTimersByTimeAsync(5_000);

    expect(await optional).toMatchObject({
      code: JsonRpcErrorCode.Timeout,
      data: { reason: 'upstream_timeout' },
    });
    expect(heldRollcalls.signals[0]?.aborted).toBe(false);

    heldRollcalls.release();
    expect((await full).rollCalls).toHaveLength(9);
    expect(router.requests).toHaveLength(3);
  });

  it.each([
    [
      '429 with Retry-After',
      async () => retryAfterResponse(429, 30),
      JsonRpcErrorCode.RateLimited,
      { reason: 'rate_limited', retryAfter: 30 },
      'Retry-After 30 s',
    ],
    [
      '404 (unpublished congress)',
      voteviewServing({}),
      JsonRpcErrorCode.ServiceUnavailable,
      { reason: 'upstream_error', retryable: false },
      'HTTP 404',
    ],
    [
      'malformed CSV',
      voteviewServing({
        ...houseFiles,
        'H120_rollcalls.csv': SENATE_FIREWALL_PAGE,
        'H120_members.csv': houseFiles['H119_members.csv'],
        'H120_votes.csv': houseFiles['H119_votes.csv'],
      }),
      JsonRpcErrorCode.ServiceUnavailable,
      { reason: 'upstream_error', retryable: false },
      'not in the format',
    ],
  ] as const)(
    'maps %s on fetchCongressData(house) to fail-closed member-list wording without LIS text',
    async (_label, responder, code, data, messageToken) => {
      useFakeClock();
      serve(responder);
      const pending = new VoteviewSource()
        .fetchCongressData('house', 120, createMockContext(), undefined)
        .catch((error: unknown) => error as McpError);
      await vi.runAllTimersAsync();
      const err = (await pending) as McpError;
      expect(err).toBeInstanceOf(McpError);
      expect(err.code).toBe(code);
      expect(err.data).toMatchObject(data);
      expect(err.message).toContain(messageToken);
      expect(err.message).not.toContain('LIS');
      expect(err.message).not.toContain('static/data/out');
    },
  );

  it('fails fast on non-404/408/425/429 4xx responses (e.g. HTTP 403) with retryable: false and 1 request', async () => {
    const router = serve(async () => textResponse('Forbidden', 403));
    const source = new VoteviewSource();
    await expect(
      source.fetchRollcalls('house', 119, createMockContext(), undefined),
    ).rejects.toMatchObject({
      code: JsonRpcErrorCode.ServiceUnavailable,
      data: { reason: 'upstream_error', retryable: false },
    });
    expect(router.requests).toHaveLength(1);
  });

  it('exposes initVoteviewSource, getVoteviewSource, and peekVoteviewSource singleton lifecycle', () => {
    initVoteviewSource();
    expect(peekVoteviewSource()).toBeInstanceOf(VoteviewSource);
    expect(getVoteviewSource()).toBe(peekVoteviewSource());
  });
});
