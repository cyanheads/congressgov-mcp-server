/**
 * @fileoverview Pure parsers for Voteview's per-congress House and Senate vote files
 * (`{H,S}{congress}_rollcalls.csv`, `{H,S}{congress}_votes.csv`, `{H,S}{congress}_members.csv`)
 * and their mapping onto Senate vote shapes, House list metadata, and per-member
 * session position / formal-party tally lookups.
 *
 * Voteview numbers a congress's roll calls with its own `rollnumber`; the
 * `session` and `clerk_rollnumber` columns carry the chamber's own numbering, which
 * is what callers address a vote by. Its files also record the President's position
 * on each roll call (a members row with chamber `President`); that is no member's
 * vote and is dropped, leaving every roll call's roster and party tallies on
 * chamber members only.
 *
 * A parsed congress discards the raw `votes.csv` string immediately after parsing,
 * keeping each roll call's metadata, each member once, the positions as one byte
 * per member per roll call, and compact per-roll/per-party Yea/Nay tally arrays,
 * stating what it keeps alive in `retainedBytes` so `BoundedCache` can bound itself.
 *
 * @module services/senate-lis/voteview-parse
 */

import { tokenizeWords } from '@/utils/text-normalization.js';
import { readCsv } from './csv.js';
import { defined, parseBillIdentifier } from './parse.js';
import type {
  ParsedRollCallVote,
  SenateMemberVote,
  SenateVoteDetail,
  SenateVoteSummary,
  VoteviewChamber,
} from './types.js';

/** The three files of one congress, as text. */
export type VoteviewFiles = { rollcalls: string; votes: string; members: string };

/** One House or Senate roll call as Voteview publishes it. */
export type VoteviewRollCall = {
  session: number;
  /** The chamber's own roll call number within the session (`clerk_rollnumber`). */
  voteNumber: number;
  /** `YYYY-MM-DD`. */
  date: string;
  yeas: number;
  nays: number;
  question?: string;
  result?: string;
  description?: string;
  /** The measure as Voteview writes it, e.g. "PN1129", "HR82". */
  billNumber?: string;
  majorityRequirement?: string;
};

/** Parsed `{H,S}{congress}_rollcalls.csv` chamber rows, frozen to protect cached instances. */
export type VoteviewRollcalls = {
  readonly chamber: VoteviewChamber;
  readonly congress: number;
  /** Ascending by `(session, voteNumber)`. */
  readonly rollCalls: readonly Readonly<VoteviewRollCall>[];
  /**
   * Upper bound on the heap this record keeps alive: the rollcalls CSV text at
   * two bytes a character plus a fixed allowance per roll call.
   */
  readonly retainedBytes: number;
};

/** One member row as Voteview publishes it in `{H,S}{congress}_members.csv`. */
export type VoteviewSenator = {
  name?: string;
  bioguideId?: string;
  party?: string;
  state?: string;
  nominateDim1?: number;
  nominateDim2?: number;
};

/** Parsed `{H,S}{congress}_members.csv` chamber rows, frozen to protect cached instances. */
export type VoteviewMembers = {
  readonly chamber?: VoteviewChamber;
  /** Ordered by name, then ICPSR. */
  readonly senators: readonly Readonly<VoteviewSenator>[];
  /**
   * Upper bound on the heap this record keeps alive: the members CSV text at two
   * bytes a character plus a fixed allowance per member.
   */
  readonly retainedBytes: number;
};

/** A unique `bioguideId` match from Voteview's members file plus its cloned candidate row(s). */
export type VoteviewSenatorMatch = {
  readonly bioguideId: string;
  /** One row normally; multiple rows when the senator switched parties during the congress. */
  readonly candidates: readonly VoteviewSenator[];
};

/** One member's cast and their active Voteview `party_code` tally on one roll call. */
export type VoteviewMemberPosition = {
  readonly voteCast: 'Yea' | 'Nay' | 'Present' | 'Not Voting';
  readonly partyYeas?: number;
  readonly partyNays?: number;
};

/** Lookup surface over one congress of Voteview data for a single `bioguideId`. */
export type VoteviewMemberLookupResult = {
  /** False when `bioguideId` does not appear on any chamber row in `{H,S}{congress}_members.csv`. */
  readonly memberFound: boolean;
  /**
   * Member position on `(session, voteNumber)`, or `undefined` when the roll is
   * absent from Voteview, is an `Election of the Speaker` ballot, or the member
   * had no recorded cast on that roll.
   */
  readonly positionFor: (session: number, voteNumber: number) => VoteviewMemberPosition | undefined;
  /** Roll call metadata for `(session, voteNumber)` from the same congress record. */
  readonly rollCallFor: (session: number, voteNumber: number) => VoteviewRollCall | undefined;
};

type ParsedRollcallsIndex = {
  readonly rollIndex: ReadonlyMap<number, number>;
  readonly sourceBytes: number;
};

type ParsedMembersIndex = {
  readonly chamber: VoteviewChamber;
  readonly byStateSurname: ReadonlyMap<
    string,
    ReadonlyMap<string, readonly Readonly<VoteviewSenator>[]>
  >;
  readonly byBioguide: ReadonlyMap<string, readonly number[]>;
  readonly icpsrIndex: ReadonlyMap<number, number>;
  readonly distinctPartyCodes: readonly number[];
  /** Dense slot into `distinctPartyCodes` for each member, or `-1` when `party_code` is blank. */
  readonly memberPartySlot: Int16Array;
};

type ParsedCongressIndex = {
  readonly byBioguide: ReadonlyMap<string, readonly number[]>;
  readonly memberPartySlot: Int16Array;
  readonly partyCount: number;
  readonly partyYeas: Uint16Array;
  readonly partyNays: Uint16Array;
};

const rollcallsIndexes = new WeakMap<VoteviewRollcalls, ParsedRollcallsIndex>();
const membersIndexes = new WeakMap<VoteviewMembers, ParsedMembersIndex>();
const congressIndexes = new WeakMap<VoteviewCongress, ParsedCongressIndex>();

/** One congress of Voteview House or Senate data, parsed. */
export type VoteviewCongress = {
  chamber: VoteviewChamber;
  congress: number;
  /** Ascending by session, then vote number; only roll calls whose roster is published. */
  rollCalls: readonly VoteviewRollCall[];
  /** Ordered by name, as the Senate's own rosters run alphabetically. */
  senators: readonly VoteviewSenator[];
  /**
   * The Voteview cast code of member `s` on roll call `r` at `r * senators.length + s`;
   * 0 where the member was not seated for that vote.
   */
  casts: Uint8Array;
  /**
   * Upper bound on the heap this record keeps alive: the rollcalls and members
   * CSV texts whose strings it slices (never `votes.csv`, which is discarded on
   * parse), the cast matrix, per-roll party tally arrays, and per-row overhead.
   */
  retainedBytes: number;
};

/** Per-object allowance in `retainedBytes`, above the strings each holds. */
const ROLL_CALL_BYTES = 512;
const SENATOR_BYTES = 192;

/**
 * Voteview's party codes for the parties seated in the Senate since the 101st
 * Congress (`HSall_parties.csv`). Another code leaves `party` unset.
 */
const PARTY_CODES = new Map([
  [100, 'D'],
  [200, 'R'],
  [328, 'I'],
]);

/**
 * The Senate's term for each Voteview cast code. Paired and announced positions
 * (2–5) are not votes: Voteview counts none of them in `yea_count` or
 * `nay_count`, and the Senate records those senators as not voting. 0 marks a
 * senator who was not a member when the vote was taken.
 */
const CAST_LABELS = [
  undefined,
  'Yea',
  'Not Voting',
  'Not Voting',
  'Not Voting',
  'Not Voting',
  'Nay',
  'Present',
  'Present',
  'Not Voting',
] as const;

/** Integers as Voteview writes them: `12`, or `12.0` in its older files. */
const WHOLE_NUMBER_RE = /^\d+(?:\.0*)?$/;
/** Decimal score with disjoint alternatives so non-matching digit runs stay linear. */
const NOMINATE_SCORE_RE = /^-?(?:\d+(?:\.\d*)?|\.\d+)$/;
const COMBINING_MARKS_RE = /\p{M}+/gu;
const WHITESPACE_RUN_RE = /\s+/g;
const GIVEN_NAME_SEP_RE = /[\s,().]+/;

function wholeNumber(value: string | undefined): number | undefined {
  if (value === undefined || !WHOLE_NUMBER_RE.test(value)) return;
  const parsed = Number.parseInt(value, 10);
  return Number.isSafeInteger(parsed) ? parsed : undefined;
}

function nominateScore(value: string | undefined): number | undefined {
  const trimmed = value?.trim();
  if (!trimmed || !NOMINATE_SCORE_RE.test(trimmed)) return;
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed)) return;
  return parsed === 0 ? 0 : parsed;
}

/** Fold a name via NFKD, stripping combining marks before and after so long runs stay linear. */
function foldName(value: string): string {
  return value
    .replace(COMBINING_MARKS_RE, '')
    .normalize('NFKD')
    .replace(COMBINING_MARKS_RE, '')
    .toLowerCase()
    .trim()
    .replace(WHITESPACE_RUN_RE, ' ');
}

/**
 * The surname half of the LIS↔Voteview join key, the same on both sides: the
 * surname's lowercase, accent-folded letter/digit words (`tokenizeWords`) joined
 * by one space. LIS writes `Moseley-Braun` where Voteview writes `MOSELEY BRAUN`,
 * so every dash, space, or other punctuation run separates words and apostrophes
 * of any form drop. Empty when the surname has no letter or digit.
 */
function surnameKey(surname: string): string {
  return tokenizeWords(surname).join(' ');
}

function opt(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

/**
 * Call `onRow` for every data row of a CSV file, with the index of each named
 * column. A file without one of `names` in its header is not the file expected.
 */
function eachRow<const K extends string>(
  text: string,
  file: string,
  names: readonly K[],
  onRow: (fields: string[], column: Record<K, number>) => void,
): void {
  let column: Record<K, number> | undefined;
  readCsv(text, (fields) => {
    if (column) {
      onRow(fields, column);
      return;
    }
    const found = {} as Record<K, number>;
    for (const name of names) {
      const index = fields.indexOf(name);
      if (index === -1) throw new Error(`Voteview's ${file} file has no ${name} column.`);
      found[name] = index;
    }
    column = found;
  });
  if (!column) throw new Error(`Voteview's ${file} file is empty.`);
}

function csvChamber(chamber: VoteviewChamber): 'House' | 'Senate' {
  return chamber === 'house' ? 'House' : 'Senate';
}

/** A whole-number column that every chamber row must carry. */
function required(
  fields: string[],
  index: number,
  file: string,
  name: string,
  chamberLabel: 'House' | 'Senate' = 'Senate',
): number {
  const value = wholeNumber(fields[index]);
  if (value === undefined) {
    throw new Error(
      `Voteview's ${file} file has a ${chamberLabel} row whose ${name} is not a whole number (${JSON.stringify(fields[index] ?? '')}).`,
    );
  }
  return value;
}

/**
 * Parse one congress's `{H,S}{congress}_rollcalls.csv` file into sorted, frozen
 * chamber rows indexed by Voteview's internal `rollnumber` for reuse with `votes.csv`.
 *
 * @throws {Error} When the file is empty, lacks a required column, or carries a
 * chamber row whose numeric fields don't parse.
 */
export function parseVoteviewRollcalls(
  congress: number,
  text: string,
  chamber: VoteviewChamber = 'senate',
): VoteviewRollcalls {
  const expectedChamber = csvChamber(chamber);
  const rollRows: Array<VoteviewRollCall & { rollnumber: number }> = [];
  eachRow(
    text,
    'rollcalls',
    [
      'chamber',
      'rollnumber',
      'date',
      'session',
      'clerk_rollnumber',
      'majority_requirement',
      'yea_count',
      'nay_count',
      'bill_number',
      'vote_result',
      'vote_desc',
      'vote_question',
    ],
    (fields, c) => {
      if (fields[c.chamber] !== expectedChamber) return;
      rollRows.push({
        rollnumber: required(fields, c.rollnumber, 'rollcalls', 'rollnumber', expectedChamber),
        session: required(fields, c.session, 'rollcalls', 'session', expectedChamber),
        voteNumber: required(
          fields,
          c.clerk_rollnumber,
          'rollcalls',
          'clerk_rollnumber',
          expectedChamber,
        ),
        date: fields[c.date] ?? '',
        yeas: required(fields, c.yea_count, 'rollcalls', 'yea_count', expectedChamber),
        nays: required(fields, c.nay_count, 'rollcalls', 'nay_count', expectedChamber),
        ...defined({
          question: opt(fields[c.vote_question]),
          result: opt(fields[c.vote_result]),
          description: opt(fields[c.vote_desc]),
          billNumber: opt(fields[c.bill_number]),
          majorityRequirement: opt(fields[c.majority_requirement]),
        }),
      });
    },
  );
  rollRows.sort(
    (a, b) => a.session - b.session || a.voteNumber - b.voteNumber || a.rollnumber - b.rollnumber,
  );
  const rollIndex = new Map<number, number>();
  const rollCalls: Readonly<VoteviewRollCall>[] = [];
  for (let i = 0; i < rollRows.length; i++) {
    const { rollnumber, ...rollCall } = rollRows[i] as VoteviewRollCall & { rollnumber: number };
    rollIndex.set(rollnumber, i);
    rollCalls.push(Object.freeze(rollCall));
  }
  const sourceBytes = 2 * text.length;
  const parsed: VoteviewRollcalls = Object.freeze({
    chamber,
    congress,
    rollCalls: Object.freeze(rollCalls),
    retainedBytes: sourceBytes + rollCalls.length * ROLL_CALL_BYTES,
  });
  rollcallsIndexes.set(parsed, { rollIndex, sourceBytes });
  return parsed;
}

function rollcallsIndexOf(rollcalls: VoteviewRollcalls): ParsedRollcallsIndex {
  const index = rollcallsIndexes.get(rollcalls);
  if (!index) throw new Error('VoteviewRollcalls must be created by parseVoteviewRollcalls.');
  return index;
}

/**
 * Parse one congress's `{H,S}{congress}_members.csv` file into sorted, frozen
 * chamber rows indexed by ICPSR, by `bioguideId`, by `party_code`, and by
 * `(state, surnameKey)` for LIS enrichment. President rows (`chamber === 'President'`)
 * and opposite-chamber rows are dropped.
 *
 * Rows with blank `bioguide_id` remain in the surname bucket so they still flag ties.
 *
 * @throws {Error} When the file is empty, lacks a required column, or carries a
 * chamber row whose `icpsr` is not a whole number.
 */
export function parseVoteviewMembers(
  text: string,
  chamber: VoteviewChamber = 'senate',
): VoteviewMembers {
  const expectedChamber = csvChamber(chamber);
  const memberRows: Array<{
    icpsr: number;
    partyCode: number | undefined;
    senator: Readonly<VoteviewSenator>;
  }> = [];
  eachRow(
    text,
    'members',
    [
      'chamber',
      'icpsr',
      'bioname',
      'bioguide_id',
      'party_code',
      'state_abbrev',
      'nominate_dim1',
      'nominate_dim2',
    ],
    (fields, c) => {
      if (fields[c.chamber] !== expectedChamber) return;
      const partyCode = wholeNumber(fields[c.party_code]);
      const senator: VoteviewSenator = defined({
        name: opt(fields[c.bioname]),
        bioguideId: opt(fields[c.bioguide_id]),
        party: partyCode === undefined ? undefined : PARTY_CODES.get(partyCode),
        state: opt(fields[c.state_abbrev]),
        nominateDim1: nominateScore(fields[c.nominate_dim1]),
        nominateDim2: nominateScore(fields[c.nominate_dim2]),
      });
      memberRows.push({
        icpsr: required(fields, c.icpsr, 'members', 'icpsr', expectedChamber),
        partyCode,
        senator: Object.freeze(senator),
      });
    },
  );
  /** Code-point order, the same on every runtime; surnames lead in upper case. */
  memberRows.sort((a, b) => {
    const left = a.senator.name ?? '';
    const right = b.senator.name ?? '';
    return left < right ? -1 : left > right ? 1 : a.icpsr - b.icpsr;
  });

  const icpsrIndex = new Map<number, number>();
  const byBioguide = new Map<string, number[]>();
  const byStateSurname = new Map<string, Map<string, Readonly<VoteviewSenator>[]>>();
  const partyCodeSlot = new Map<number, number>();
  const distinctPartyCodes: number[] = [];
  const memberPartySlot = new Int16Array(memberRows.length);
  const senators: Readonly<VoteviewSenator>[] = [];
  for (let i = 0; i < memberRows.length; i++) {
    const row = memberRows[i] as {
      icpsr: number;
      partyCode: number | undefined;
      senator: Readonly<VoteviewSenator>;
    };
    icpsrIndex.set(row.icpsr, i);
    senators.push(row.senator);

    if (row.partyCode !== undefined) {
      let slot = partyCodeSlot.get(row.partyCode);
      if (slot === undefined) {
        slot = distinctPartyCodes.length;
        distinctPartyCodes.push(row.partyCode);
        partyCodeSlot.set(row.partyCode, slot);
      }
      memberPartySlot[i] = slot;
    } else {
      memberPartySlot[i] = -1;
    }

    const bioguideId = row.senator.bioguideId?.toUpperCase();
    if (bioguideId) {
      const indices = byBioguide.get(bioguideId);
      if (indices) indices.push(i);
      else byBioguide.set(bioguideId, [i]);
    }

    const state = row.senator.state?.toUpperCase();
    const rawName = row.senator.name;
    if (!state || !rawName) continue;
    const comma = rawName.indexOf(',');
    const surname = surnameKey(comma === -1 ? rawName : rawName.slice(0, comma));
    if (!surname) continue;
    let bySurname = byStateSurname.get(state);
    if (!bySurname) {
      bySurname = new Map();
      byStateSurname.set(state, bySurname);
    }
    const bucket = bySurname.get(surname);
    if (bucket) bucket.push(row.senator);
    else bySurname.set(surname, [row.senator]);
  }
  for (const bySurname of byStateSurname.values()) {
    for (const bucket of bySurname.values()) Object.freeze(bucket);
  }
  for (const indices of byBioguide.values()) Object.freeze(indices);

  const parsed: VoteviewMembers = Object.freeze({
    chamber,
    senators: Object.freeze(senators),
    retainedBytes: 2 * text.length + senators.length * SENATOR_BYTES,
  });
  membersIndexes.set(parsed, {
    chamber,
    byStateSurname,
    byBioguide,
    icpsrIndex,
    distinctPartyCodes: Object.freeze(distinctPartyCodes),
    memberPartySlot,
  });
  return parsed;
}

function indexOf(members: VoteviewMembers): ParsedMembersIndex {
  const index = membersIndexes.get(members);
  if (!index) throw new Error('VoteviewMembers must be created by parseVoteviewMembers.');
  return index;
}

/**
 * Extract folded given-name tokens after the first comma in a single forward pass:
 * `primary` holds the leading token and any parenthetical nickname tokens; `all`
 * holds every token split on `[\s,().]+`.
 */
function givenNameTokens(name: string | undefined): { all: string[]; primary: string[] } {
  if (!name) return { all: [], primary: [] };
  const comma = name.indexOf(',');
  if (comma === -1) return { all: [], primary: [] };
  const folded = foldName(name.slice(comma + 1));
  if (!folded) return { all: [], primary: [] };
  const all = folded.split(GIVEN_NAME_SEP_RE).filter((token) => token.length > 0);
  const primary: string[] = [];
  if (all[0] !== undefined) primary.push(all[0]);
  let pos = 0;
  while (pos < folded.length) {
    const open = folded.indexOf('(', pos);
    if (open === -1) break;
    const close = folded.indexOf(')', open + 1);
    if (close === -1) break;
    for (const part of folded.slice(open + 1, close).split(GIVEN_NAME_SEP_RE)) {
      if (part) primary.push(part);
    }
    pos = close + 1;
  }
  return { all, primary };
}

function uniqueBioguideId(candidates: readonly Readonly<VoteviewSenator>[]): string | undefined {
  if (candidates.length === 0) return;
  let id: string | undefined;
  for (const candidate of candidates) {
    if (!candidate.bioguideId) return;
    if (id === undefined) id = candidate.bioguideId;
    else if (id !== candidate.bioguideId) return;
  }
  return id;
}

/**
 * Match an LIS senator row against a parsed Voteview members file.
 *
 * Keys by `(state, surnameKey)`, deduplicates `bioguideId` before applying
 * the `firstName` tie-breaker (folded with `foldName`, preferring leading
 * given-name token or parenthetical nickname before other tokens), and returns
 * cloned candidate rows only when every narrowed candidate shares one non-empty
 * `bioguideId`.
 */
export function matchVoteviewSenator(
  member: Pick<SenateMemberVote, 'firstName' | 'lastName' | 'state'>,
  members: VoteviewMembers,
): VoteviewSenatorMatch | undefined {
  const state = member.state?.trim().toUpperCase();
  const surname = member.lastName ? surnameKey(member.lastName) : '';
  if (!state || !surname) return;
  const bucket = indexOf(members).byStateSurname.get(state)?.get(surname);
  if (!bucket || bucket.length === 0) return;

  const bucketId = uniqueBioguideId(bucket);
  if (bucketId !== undefined) {
    return { bioguideId: bucketId, candidates: bucket.map((row) => ({ ...row })) };
  }
  if (bucket.length === 1 || !member.firstName) return;

  const foldedFirst = foldName(member.firstName);
  if (!foldedFirst) return;
  const primaryMatches: Readonly<VoteviewSenator>[] = [];
  const allMatches: Readonly<VoteviewSenator>[] = [];
  for (const candidate of bucket) {
    const tokens = givenNameTokens(candidate.name);
    if (tokens.primary.includes(foldedFirst)) primaryMatches.push(candidate);
    if (tokens.all.includes(foldedFirst)) allMatches.push(candidate);
  }
  const narrowed = primaryMatches.length > 0 ? primaryMatches : allMatches;
  const narrowedId = uniqueBioguideId(narrowed);
  if (narrowedId === undefined) return;
  return { bioguideId: narrowedId, candidates: narrowed.map((row) => ({ ...row })) };
}

function selectScoreRow(
  party: string | undefined,
  candidates: readonly VoteviewSenator[],
): VoteviewSenator | undefined {
  if (candidates.length === 1) return candidates[0];
  if (!party) return;
  const normalized = party.trim().toUpperCase();
  const byParty = candidates.filter((candidate) => candidate.party === normalized);
  return byParty.length === 1 ? byParty[0] : undefined;
}

/**
 * Return cloned Senate member rows enriched with `bioguideId` and optional
 * DW-NOMINATE scores from `members`. When multiple rows share the resolved
 * `bioguideId` (a party switcher), scores come from the unique row whose mapped
 * party matches the LIS row's `party`; otherwise `bioguideId` is kept and both
 * scores are omitted.
 */
export function enrichSenateMembers(
  roster: readonly SenateMemberVote[],
  members: VoteviewMembers,
): SenateMemberVote[] {
  return roster.map((member) => {
    const match = matchVoteviewSenator(member, members);
    if (!match) return { ...member };
    const scoreRow = selectScoreRow(member.party, match.candidates);
    return {
      ...member,
      bioguideId: match.bioguideId,
      ...(scoreRow
        ? defined({
            nominateDim1: scoreRow.nominateDim1,
            nominateDim2: scoreRow.nominateDim2,
          })
        : {}),
    };
  });
}

/**
 * Parse one congress's three files.
 *
 * @throws {Error} When a file is empty, lacks a column this reads, or carries a
 * chamber row whose numbers don't parse — the files are not the ones expected.
 */
export function parseVoteviewCongress(
  congress: number,
  files: VoteviewFiles,
  chamber: VoteviewChamber = 'senate',
): VoteviewCongress {
  return parseVoteviewCongressFromParsed(
    congress,
    parseVoteviewRollcalls(congress, files.rollcalls, chamber),
    files.votes,
    parseVoteviewMembers(files.members, chamber),
  );
}

/**
 * Parse a congress's `votes.csv` in a single pass against already-parsed
 * `VoteviewRollcalls` and `VoteviewMembers` records, discarding `votesText`
 * immediately while retaining compact `Uint8Array` casts and `Uint16Array`
 * per-roll/per-party Yea/Nay tallies.
 *
 * @throws {Error} When `votes.csv` is empty, lacks a required column, or carries
 * a chamber row whose cast code doesn't parse.
 */
export function parseVoteviewCongressFromParsed(
  congress: number,
  parsedRollcalls: VoteviewRollcalls,
  votesText: string,
  parsedMembers: VoteviewMembers,
): VoteviewCongress {
  const { rollIndex, sourceBytes: rollcallsSourceBytes } = rollcallsIndexOf(parsedRollcalls);
  const {
    chamber,
    byBioguide,
    icpsrIndex: memberIndex,
    distinctPartyCodes,
    memberPartySlot,
  } = indexOf(parsedMembers);
  if (parsedRollcalls.chamber !== chamber) {
    throw new Error(
      `Voteview chamber mismatch: rollcalls (${parsedRollcalls.chamber}) vs members (${chamber}).`,
    );
  }
  const expectedChamber = csvChamber(chamber);
  const senators = parsedMembers.senators;
  const allRollCalls = parsedRollcalls.rollCalls;

  const width = senators.length;
  const partyCount = distinctPartyCodes.length;
  const casts = new Uint8Array(allRollCalls.length * width);
  const rosterSizes = new Uint16Array(allRollCalls.length);
  const partyYeas = new Uint16Array(allRollCalls.length * partyCount);
  const partyNays = new Uint16Array(allRollCalls.length * partyCount);

  eachRow(votesText, 'votes', ['rollnumber', 'icpsr', 'cast_code'], (fields, c) => {
    const rollnumber = wholeNumber(fields[c.rollnumber]);
    const icpsr = wholeNumber(fields[c.icpsr]);
    const roll = rollnumber === undefined ? undefined : rollIndex.get(rollnumber);
    const member = icpsr === undefined ? undefined : memberIndex.get(icpsr);
    /** President rows (`chamber === 'President'`) and rolls not in `rollcalls` drop here. */
    if (roll === undefined || member === undefined) return;
    const cast = required(fields, c.cast_code, 'votes', 'cast_code', expectedChamber);
    if (cast >= CAST_LABELS.length) {
      throw new Error(`Voteview's votes file has an unknown cast_code ${cast}.`);
    }
    if (cast === 0) return;
    const cell = roll * width + member;
    const prev = casts[cell] as number;
    const partySlot = memberPartySlot[member] as number;
    if (prev !== 0) {
      if (partySlot >= 0) {
        const pCell = roll * partyCount + partySlot;
        if (prev === 1) partyYeas[pCell] = (partyYeas[pCell] as number) - 1;
        else if (prev === 6) partyNays[pCell] = (partyNays[pCell] as number) - 1;
      }
    } else {
      rosterSizes[roll] = (rosterSizes[roll] as number) + 1;
    }
    casts[cell] = cast;
    if (partySlot >= 0) {
      const pCell = roll * partyCount + partySlot;
      if (cast === 1) partyYeas[pCell] = (partyYeas[pCell] as number) + 1;
      else if (cast === 6) partyNays[pCell] = (partyNays[pCell] as number) + 1;
    }
  });

  /**
   * Voteview writes the three files one after another, so a fetch can catch the
   * rollcalls file a vote ahead of the votes file. A roll call with no roster
   * yet is past what Voteview has published, as are the ones after it.
   */
  let published = allRollCalls.length;
  while (published > 0 && rosterSizes[published - 1] === 0) published--;
  const rollCalls =
    published === allRollCalls.length
      ? allRollCalls
      : Object.freeze(allRollCalls.slice(0, published));
  const keptCasts = published === allRollCalls.length ? casts : casts.slice(0, published * width);
  const keptPartyYeas =
    published === allRollCalls.length ? partyYeas : partyYeas.slice(0, published * partyCount);
  const keptPartyNays =
    published === allRollCalls.length ? partyNays : partyNays.slice(0, published * partyCount);

  const parsed: VoteviewCongress = {
    chamber,
    congress,
    rollCalls,
    senators,
    casts: keptCasts,
    retainedBytes:
      rollcallsSourceBytes +
      keptCasts.byteLength +
      keptPartyYeas.byteLength +
      keptPartyNays.byteLength +
      rollCalls.length * ROLL_CALL_BYTES +
      parsedMembers.retainedBytes,
  };
  congressIndexes.set(parsed, {
    byBioguide,
    memberPartySlot,
    partyCount,
    partyYeas: keptPartyYeas,
    partyNays: keptPartyNays,
  });
  return parsed;
}

/** The newest published roll call, or `undefined` when the congress has none yet. */
export function latestVoteviewRollCall(data: {
  readonly rollCalls: readonly VoteviewRollCall[];
}): VoteviewRollCall | undefined {
  return data.rollCalls.at(-1);
}

/** Look up a single roll call by `(session, voteNumber)` in a parsed rollcalls or congress record. */
export function voteviewRollCallLookup(
  data: { readonly rollCalls: readonly VoteviewRollCall[] },
  session: number,
  voteNumber: number,
): VoteviewRollCall | undefined {
  const index = findRollCall(data.rollCalls, session, voteNumber);
  return index === undefined ? undefined : data.rollCalls[index];
}

/**
 * Whether `rollCall` is a House Speaker election ballot. Voteview collapses
 * multi-candidate ballots into Yea/Nay codes (1/6), so per-member `voteCast`,
 * `partyYeas`, and `partyNays` must be omitted and never matched as `againstParty`.
 */
export function isSpeakerElectionRollCall(rollCall: Pick<VoteviewRollCall, 'question'>): boolean {
  return rollCall.question?.trim().toLowerCase() === 'election of the speaker';
}

/** Whether `(session, voteNumber)` sits strictly after Voteview's latest published roll call. */
export function isAfterLatestVote(
  session: number,
  voteNumber: number,
  latest: Pick<VoteviewRollCall, 'session' | 'voteNumber'> | undefined,
): boolean {
  if (!latest) return true;
  return session > latest.session || (session === latest.session && voteNumber > latest.voteNumber);
}

/** Whether a member position is a Yea against a Nay party majority or a Nay against a Yea party majority. */
export function isAgainstParty(position: VoteviewMemberPosition | undefined): boolean {
  if (!position || position.partyYeas === undefined || position.partyNays === undefined) {
    return false;
  }
  return (
    (position.voteCast === 'Yea' && position.partyNays > position.partyYeas) ||
    (position.voteCast === 'Nay' && position.partyYeas > position.partyNays)
  );
}

/**
 * Build a per-roll position and formal-party tally lookup for `bioguideId` over a
 * parsed congress. Party switchers (multiple `icpsr` rows sharing `bioguideId`,
 * e.g. `K000401`) resolve each roll call using the active `icpsr` row's Voteview
 * `party_code` (formal party, not caucus). `Election of the Speaker` rolls return
 * `undefined` from `positionFor`.
 */
export function voteviewMemberSessionLookup(
  data: VoteviewCongress,
  bioguideId: string,
): VoteviewMemberLookupResult {
  const index = congressIndexes.get(data);
  if (!index) {
    throw new Error('VoteviewCongress must be created by parseVoteviewCongress.');
  }
  const memberIndices = index.byBioguide.get(bioguideId.trim().toUpperCase());
  const width = data.senators.length;

  const rollCallFor = (session: number, voteNumber: number): VoteviewRollCall | undefined =>
    voteviewRollCallLookup(data, session, voteNumber);

  if (!memberIndices || memberIndices.length === 0) {
    return {
      memberFound: false,
      positionFor: () => undefined,
      rollCallFor,
    };
  }

  const positionFor = (session: number, voteNumber: number): VoteviewMemberPosition | undefined => {
    const rollIndex = findRollCall(data.rollCalls, session, voteNumber);
    if (rollIndex === undefined) return;
    const rollCall = data.rollCalls[rollIndex] as VoteviewRollCall;
    if (isSpeakerElectionRollCall(rollCall)) return;

    const rowOffset = rollIndex * width;
    let activeMember: number | undefined;
    let activeCast = 0;
    for (const memberIdx of memberIndices) {
      const cast = data.casts[rowOffset + memberIdx] as number;
      if (cast === 0) continue;
      if (activeMember === undefined) {
        activeMember = memberIdx;
        activeCast = cast;
      } else if (
        cast !== activeCast ||
        index.memberPartySlot[memberIdx] !== index.memberPartySlot[activeMember]
      ) {
        return;
      }
    }
    if (activeMember === undefined) return;
    const voteCast = CAST_LABELS[activeCast];
    if (!voteCast) return;

    const partySlot = index.memberPartySlot[activeMember] as number;
    if (partySlot < 0) return { voteCast };
    const tallyOffset = rollIndex * index.partyCount + partySlot;
    return {
      voteCast,
      partyYeas: index.partyYeas[tallyOffset] as number,
      partyNays: index.partyNays[tallyOffset] as number,
    };
  };

  return { memberFound: true, positionFor, rollCallFor };
}

/** A session's roll calls as list rows, ascending by vote number. */
export function voteviewSessionVotes(data: VoteviewCongress, session: number): SenateVoteSummary[] {
  return data.rollCalls
    .filter((rollCall) => rollCall.session === session)
    .map(
      (rollCall): SenateVoteSummary => ({
        chamber: 'senate',
        voteNumber: rollCall.voteNumber,
        yeas: rollCall.yeas,
        nays: rollCall.nays,
        ...defined({
          voteDateIso: rollCall.date || undefined,
          issue: rollCall.billNumber,
          question: rollCall.question,
          result: rollCall.result,
          title: rollCall.description,
        }),
        /** Bills only: Voteview omits amendment numbers, strips hyphens from partitioned PN citations, and collapses en bloc votes. */
        ...parseBillIdentifier(rollCall.billNumber),
      }),
    );
}

/** The roll call `session`/`voteNumber` names, with its roster, or `undefined` when unpublished. */
export function voteviewRollCallVote(
  data: VoteviewCongress,
  session: number,
  voteNumber: number,
): ParsedRollCallVote | undefined {
  const index = findRollCall(data.rollCalls, session, voteNumber);
  if (index === undefined) return;
  const rollCall = data.rollCalls[index] as VoteviewRollCall;

  const width = data.senators.length;
  const members: SenateMemberVote[] = [];
  let present = 0;
  let absent = 0;
  for (let s = 0; s < width; s++) {
    const cast = data.casts[index * width + s] as number;
    const label = CAST_LABELS[cast];
    if (label === undefined) continue;
    if (label === 'Present') present++;
    else if (label === 'Not Voting') absent++;
    const senator = data.senators[s] as VoteviewSenator;
    members.push({
      chamber: 'senate',
      ...defined({
        name: senator.name,
        party: senator.party,
        state: senator.state,
        voteCast: label,
        bioguideId: senator.bioguideId,
        nominateDim1: senator.nominateDim1,
        nominateDim2: senator.nominateDim2,
      }),
    });
  }

  const vote: SenateVoteDetail = {
    chamber: 'senate',
    congress: data.congress,
    session: rollCall.session,
    voteNumber: rollCall.voteNumber,
    count: { yeas: rollCall.yeas, nays: rollCall.nays, present, absent },
    ...defined({
      voteDateIso: rollCall.date || undefined,
      question: rollCall.question,
      voteResult: rollCall.result,
      voteDocumentText: rollCall.description,
      majorityRequirement: rollCall.majorityRequirement,
      issue: rollCall.billNumber,
    }),
    ...parseBillIdentifier(rollCall.billNumber),
  };
  return { vote, members };
}

/** Binary search over roll calls ascending by (session, voteNumber). */
function findRollCall(
  rollCalls: readonly VoteviewRollCall[],
  session: number,
  voteNumber: number,
): number | undefined {
  let low = 0;
  let high = rollCalls.length - 1;
  while (low <= high) {
    const mid = (low + high) >> 1;
    const rollCall = rollCalls[mid] as VoteviewRollCall;
    const order = rollCall.session - session || rollCall.voteNumber - voteNumber;
    if (order === 0) return mid;
    if (order < 0) low = mid + 1;
    else high = mid - 1;
  }
  return;
}
