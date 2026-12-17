/**
 * @fileoverview Pure parsers for Voteview's per-congress Senate vote files
 * (`S{congress}_rollcalls.csv`, `S{congress}_votes.csv`, `S{congress}_members.csv`)
 * and their mapping onto the Senate vote shapes the LIS feed produces.
 *
 * Voteview numbers a congress's roll calls with its own `rollnumber`; the
 * `session` and `clerk_rollnumber` columns carry the Senate's own numbering, which
 * is what callers address a vote by. Its votes file also records the President's
 * position on each roll call (a members row with chamber `President`); that is no
 * senator's vote and is dropped, which leaves every roll call's roster agreeing with
 * its published `yea_count` and `nay_count`.
 *
 * A parsed congress keeps each roll call's metadata, each senator once, and the
 * positions as one byte per senator per roll call, and states what it keeps
 * alive in `retainedBytes` so a cache can bound itself in bytes.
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
} from './types.js';

/** The three files of one congress, as text. */
export type VoteviewFiles = { rollcalls: string; votes: string; members: string };

/** One Senate roll call as Voteview publishes it. */
type VoteviewRollCall = {
  session: number;
  /** The Senate's own roll call number within the session (`clerk_rollnumber`). */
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

/** One senator row as Voteview publishes it in `S{congress}_members.csv`. */
export type VoteviewSenator = {
  name?: string;
  bioguideId?: string;
  party?: string;
  state?: string;
  nominateDim1?: number;
  nominateDim2?: number;
};

/** Parsed `S{congress}_members.csv` Senate rows, frozen to protect cached instances. */
export type VoteviewMembers = {
  /** Ordered by name, then ICPSR. */
  readonly senators: readonly Readonly<VoteviewSenator>[];
  /**
   * Upper bound on the heap this record keeps alive: the members CSV text at two
   * bytes a character plus a fixed allowance per senator.
   */
  readonly retainedBytes: number;
};

/** A unique `bioguideId` match from Voteview's members file plus its cloned candidate row(s). */
export type VoteviewSenatorMatch = {
  readonly bioguideId: string;
  /** One row normally; multiple rows when the senator switched parties during the congress. */
  readonly candidates: readonly VoteviewSenator[];
};

type ParsedMembersIndex = {
  readonly byStateSurname: ReadonlyMap<
    string,
    ReadonlyMap<string, readonly Readonly<VoteviewSenator>[]>
  >;
  readonly icpsrIndex: ReadonlyMap<number, number>;
};

const membersIndexes = new WeakMap<VoteviewMembers, ParsedMembersIndex>();

/** One congress of Voteview Senate data, parsed. */
export type VoteviewCongress = {
  congress: number;
  /** Ascending by session, then vote number; only roll calls whose roster is published. */
  rollCalls: readonly VoteviewRollCall[];
  /** Ordered by name, as the Senate's own rosters run alphabetically. */
  senators: readonly VoteviewSenator[];
  /**
   * The Voteview cast code of senator `s` on roll call `r` at `r * senators.length + s`;
   * 0 where the senator was not a member for that vote.
   */
  casts: Uint8Array;
  /**
   * Upper bound on the heap this record keeps alive: both text files whose
   * strings it slices, counted at two bytes a character, the cast matrix, and a
   * fixed allowance per roll call and per senator.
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

/** A whole-number column that every Senate row must carry. */
function required(fields: string[], index: number, file: string, name: string): number {
  const value = wholeNumber(fields[index]);
  if (value === undefined) {
    throw new Error(
      `Voteview's ${file} file has a Senate row whose ${name} is not a whole number (${JSON.stringify(fields[index] ?? '')}).`,
    );
  }
  return value;
}

/**
 * Parse one congress's `S{congress}_members.csv` file into sorted, frozen Senate
 * rows indexed by ICPSR and by `(state, surnameKey)` for LIS enrichment.
 *
 * Rows with blank `bioguide_id` remain in the surname bucket so they still flag ties.
 *
 * @throws {Error} When the file is empty, lacks a required column, or carries a
 * Senate row whose `icpsr` is not a whole number.
 */
export function parseVoteviewMembers(text: string): VoteviewMembers {
  const memberRows: Array<{ icpsr: number; senator: Readonly<VoteviewSenator> }> = [];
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
      if (fields[c.chamber] !== 'Senate') return;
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
        icpsr: required(fields, c.icpsr, 'members', 'icpsr'),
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
  const byStateSurname = new Map<string, Map<string, Readonly<VoteviewSenator>[]>>();
  const senators: Readonly<VoteviewSenator>[] = [];
  for (let i = 0; i < memberRows.length; i++) {
    const row = memberRows[i] as { icpsr: number; senator: Readonly<VoteviewSenator> };
    icpsrIndex.set(row.icpsr, i);
    senators.push(row.senator);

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

  const parsed: VoteviewMembers = Object.freeze({
    senators: Object.freeze(senators),
    retainedBytes: 2 * text.length + senators.length * SENATOR_BYTES,
  });
  membersIndexes.set(parsed, { byStateSurname, icpsrIndex });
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
 * Senate row whose numbers don't parse — the files are not the ones expected.
 */
export function parseVoteviewCongress(congress: number, files: VoteviewFiles): VoteviewCongress {
  return parseVoteviewCongressWithMembers(
    congress,
    files.rollcalls,
    files.votes,
    parseVoteviewMembers(files.members),
  );
}

/**
 * Parse a congress's rollcalls and votes CSVs against an already-parsed
 * `VoteviewMembers` record, reusing its retained-bytes accounting and ICPSR index.
 *
 * @throws {Error} When either file is empty, lacks a required column, or carries
 * a Senate row whose numbers don't parse.
 */
export function parseVoteviewCongressWithMembers(
  congress: number,
  rollcallsText: string,
  votesText: string,
  parsedMembers: VoteviewMembers,
): VoteviewCongress {
  const { icpsrIndex: senatorIndex } = indexOf(parsedMembers);
  const senators = parsedMembers.senators;

  const rollRows: Array<VoteviewRollCall & { rollnumber: number }> = [];
  eachRow(
    rollcallsText,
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
      if (fields[c.chamber] !== 'Senate') return;
      rollRows.push({
        rollnumber: required(fields, c.rollnumber, 'rollcalls', 'rollnumber'),
        session: required(fields, c.session, 'rollcalls', 'session'),
        voteNumber: required(fields, c.clerk_rollnumber, 'rollcalls', 'clerk_rollnumber'),
        date: fields[c.date] ?? '',
        yeas: required(fields, c.yea_count, 'rollcalls', 'yea_count'),
        nays: required(fields, c.nay_count, 'rollcalls', 'nay_count'),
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
  rollRows.sort((a, b) => a.session - b.session || a.voteNumber - b.voteNumber);
  const rollIndex = new Map(rollRows.map((row, index) => [row.rollnumber, index]));

  const width = senators.length;
  const casts = new Uint8Array(rollRows.length * width);
  const rosterSizes = new Uint16Array(rollRows.length);
  eachRow(votesText, 'votes', ['rollnumber', 'icpsr', 'cast_code'], (fields, c) => {
    const rollnumber = wholeNumber(fields[c.rollnumber]);
    const icpsr = wholeNumber(fields[c.icpsr]);
    const roll = rollnumber === undefined ? undefined : rollIndex.get(rollnumber);
    const senator = icpsr === undefined ? undefined : senatorIndex.get(icpsr);
    /** The President's position, or a roll call the rollcalls file doesn't list. */
    if (roll === undefined || senator === undefined) return;
    const cast = required(fields, c.cast_code, 'votes', 'cast_code');
    if (cast >= CAST_LABELS.length) {
      throw new Error(`Voteview's votes file has an unknown cast_code ${cast}.`);
    }
    if (cast === 0) return;
    casts[roll * width + senator] = cast;
    rosterSizes[roll] = (rosterSizes[roll] as number) + 1;
  });

  /**
   * Voteview writes the three files one after another, so a fetch can catch the
   * rollcalls file a vote ahead of the votes file. A roll call with no roster
   * yet is past what Voteview has published, as are the ones after it.
   */
  let published = rollRows.length;
  while (published > 0 && rosterSizes[published - 1] === 0) published--;
  const rollCalls = rollRows
    .slice(0, published)
    .map(({ rollnumber: _rollnumber, ...rollCall }): VoteviewRollCall => rollCall);
  const kept = published === rollRows.length ? casts : casts.slice(0, published * width);

  return {
    congress,
    rollCalls,
    senators,
    casts: kept,
    retainedBytes:
      2 * rollcallsText.length +
      kept.byteLength +
      rollCalls.length * ROLL_CALL_BYTES +
      parsedMembers.retainedBytes,
  };
}

/** The newest published roll call, or `undefined` when the congress has none yet. */
export function latestVoteviewRollCall(data: VoteviewCongress): VoteviewRollCall | undefined {
  return data.rollCalls.at(-1);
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
