/**
 * @fileoverview Pure parsers for the Senate LIS roll-call XML feed.
 *
 * Two document shapes are parsed:
 * - The session menu (`vote_menu_{congress}_{session}.xml`) → `SenateVoteSummary[]`.
 * - An individual vote (`vote_{congress}_{session}_{nnnnn}.xml`) → vote record + roster.
 *
 * These functions are deliberately free of I/O so they can be exercised directly
 * against real feed fixtures — the feed has quirks (mixed-content `<question>` with
 * a nested `<measure>`, citations one menu wraps in an HTML anchor, empty self-closing
 * elements, single-element collapse) that are easy to get wrong and worth pinning with tests.
 *
 * The feed's calendar facts live here too: the congress it starts at
 * (`SENATE_VOTE_FIRST_CONGRESS`) and the session a dated vote falls in
 * (`senateSessionForDate`), shared by the service and by tools that point at it.
 *
 * Parser config notes:
 * - `isArray` forces `<vote>`, `<member>`, and `<matter>` to arrays so a session, vote,
 *   or en bloc row with a single entry doesn't collapse to an object.
 * - `parseTagValue: false` keeps every leaf a string; numbers are coerced
 *   explicitly so zero-padded roll numbers and empty `<present/>` tallies behave.
 *
 * @module services/senate-lis/parse
 */

import { XMLParser } from 'fast-xml-parser';
import {
  AMENDMENT_TYPE_CODES,
  type AmendmentType,
  BILL_TYPE_CODES,
  type BillType,
} from '@/services/congress-api/types.js';
import { congressFirstYear, FIRST_CONGRESS_YEAR, ordinal } from '@/utils/congress-calendar.js';
import type {
  ParsedRollCallVote,
  SenateMemberVote,
  SenatePartyTotal,
  SenateVoteAmendment,
  SenateVoteDetail,
  SenateVoteDetailMatter,
  SenateVoteDocument,
  SenateVoteIdentifiers,
  SenateVoteMenuMatter,
  SenateVoteSummary,
  SenateVoteTieBreaker,
} from './types.js';

const parser = new XMLParser({
  ignoreAttributes: true,
  trimValues: true,
  parseTagValue: false,
  processEntities: true,
  isArray: (name) => name === 'vote' || name === 'member' || name === 'matter',
});

type XmlRecord = Record<string, unknown>;

function str(value: unknown): string {
  if (value == null) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return '';
}

/** Collapse internal whitespace and trim — feed text carries stray newlines and double spaces. */
function norm(value: unknown): string {
  return str(value).replace(/\s+/g, ' ').trim();
}

/** Normalized text, or undefined when empty (covers `<tag/>` self-closing elements). */
function opt(value: unknown): string | undefined {
  const normalized = norm(value);
  return normalized === '' ? undefined : normalized;
}

/** Coerce a leaf to a number; empty/`<present/>`/non-numeric become 0. */
function num(value: unknown): number {
  const parsed = Number(str(value).trim());
  return Number.isFinite(parsed) ? parsed : 0;
}

function toArray<T>(value: T | T[] | undefined | null): T[] {
  if (value == null) return [];
  return Array.isArray(value) ? value : [value];
}

/** An element with children, or `undefined` for a leaf, an empty element, or a repeated one. */
function record(value: unknown): XmlRecord | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as XmlRecord)
    : undefined;
}

/**
 * Drop keys whose value is `undefined`, narrowing the value types accordingly.
 * Spread the result alongside the required fields so optional fields are simply
 * absent when empty — clean output, and assignable under `exactOptionalPropertyTypes`.
 */
export function defined<T extends XmlRecord>(
  obj: T,
): Partial<{ [K in keyof T]: Exclude<T[K], undefined> }> {
  const out: XmlRecord = {};
  for (const [key, value] of Object.entries(obj)) if (value !== undefined) out[key] = value;
  return out as Partial<{ [K in keyof T]: Exclude<T[K], undefined> }>;
}

const BILL_TYPE_SET = new Set<string>(BILL_TYPE_CODES);
const AMENDMENT_TYPE_SET = new Set<string>(AMENDMENT_TYPE_CODES);

/**
 * Anchored citation prefix + integer suffix (`H.R. 10545`, `HR9340`, `S.Amdt. 2814`).
 * Prefix and digit classes are disjoint, so matching is strictly linear and dots or
 * spaces inside the numeric portion (`S. 1.5`, `H.R. 1 2`) are rejected.
 */
const MEASURE_CITATION_RE = /^([A-Za-z][A-Za-z.\s]*)(\d+)$/;

/**
 * Anchored presidential nomination citation (`PN373`, `PN12-24`), case-insensitive,
 * preserving any `-part` suffix as accepted by `congressgov_senate_nominations`.
 */
const NOMINATION_CITATION_RE = /^pn(\d+(?:-\d+)?)$/i;

function splitMeasureCitation(value: string): { prefix: string; number: number } | undefined {
  const match = MEASURE_CITATION_RE.exec(value.trim());
  if (!match) return;
  const number = Number.parseInt(match[2] as string, 10);
  if (!Number.isSafeInteger(number) || number < 1) return;
  return { prefix: (match[1] as string).replace(/[.\s]+/g, '').toLowerCase(), number };
}

/**
 * Parse a bill or resolution citation from LIS or Voteview into lowercase
 * `billType` and positive safe integer `billNumber`, or `undefined` when unmatched.
 */
export function parseBillIdentifier(
  value: string | undefined,
): { billType: BillType; billNumber: number } | undefined {
  if (!value) return;
  const parts = splitMeasureCitation(value);
  if (!parts || !BILL_TYPE_SET.has(parts.prefix)) return;
  return { billType: parts.prefix as BillType, billNumber: parts.number };
}

function parseAmendmentIdentifier(
  value: string | undefined,
): { amendmentType: AmendmentType; amendmentNumber: number } | undefined {
  if (!value) return;
  const parts = splitMeasureCitation(value);
  if (!parts || !AMENDMENT_TYPE_SET.has(parts.prefix)) return;
  return { amendmentType: parts.prefix as AmendmentType, amendmentNumber: parts.number };
}

function parseNominationIdentifier(value: string | undefined): string | undefined {
  if (!value) return;
  const match = NOMINATION_CITATION_RE.exec(value.trim());
  return match ? `PN${match[1]}` : undefined;
}

/** The identifiers of a menu row, or one of its matters, that names one measure. */
function menuIdentifiers(
  issue: string | undefined,
  measure: string | undefined,
): SenateVoteIdentifiers {
  const amendment = parseAmendmentIdentifier(measure) ?? parseAmendmentIdentifier(issue);
  const bill = parseBillIdentifier(issue);
  if (amendment || bill) return { ...bill, ...amendment };
  const nominationNumber = parseNominationIdentifier(issue);
  return nominationNumber ? { nominationNumber } : {};
}

function detailIdentifiers(
  document: SenateVoteDocument | undefined,
  amendment: SenateVoteAmendment | undefined,
): SenateVoteIdentifiers {
  const documentCitation =
    document?.name ??
    (document?.type && document.number ? `${document.type} ${document.number}` : undefined);
  const amendmentId =
    parseAmendmentIdentifier(amendment?.number) ?? parseAmendmentIdentifier(documentCitation);
  const billId = parseBillIdentifier(amendment?.toDocumentNumber ?? documentCitation);
  if (amendmentId || billId) return { ...billId, ...amendmentId };
  if (amendment) return {};
  const nominationCitation =
    document?.name ??
    (document?.type?.toUpperCase() === 'PN' && document.number
      ? `PN${document.number}`
      : undefined);
  const nominationNumber = parseNominationIdentifier(nominationCitation);
  return nominationNumber ? { nominationNumber } : {};
}

/** Menu rows publish `DD-Mon`; the year lives on the menu root, not the row. */
const MENU_DATE_RE = /^(\d{1,2})-([A-Za-z]{3})$/;
/** Indexed by calendar order — the index is the month the walk compares. */
const MONTH_ABBREVIATIONS = 'jan feb mar apr may jun jul aug sep oct nov dec'.split(' ');

/**
 * The first congress whose roll call votes the LIS feed publishes. Nothing points a
 * caller at a Senate vote from an earlier congress.
 */
export const SENATE_VOTE_FIRST_CONGRESS = 101;

/** Day and 0-based month of a `DD-Mon` menu date, or `undefined` when it is neither. */
function parseMenuDate(value: string | undefined): { day: number; month: number } | undefined {
  const match = value === undefined ? null : MENU_DATE_RE.exec(value);
  if (!match) return;
  const month = MONTH_ABBREVIATIONS.indexOf((match[2] as string).toLowerCase());
  return month === -1 ? undefined : { day: Number(match[1]), month };
}

/** `YYYY-MM-DD`, or `undefined` when the day does not exist in that month. */
function isoDate(year: number, month: number, day: number): string | undefined {
  const date = new Date(Date.UTC(year, month, day));
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month || date.getUTCDate() !== day) {
    return;
  }
  return `${year}-${String(month + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

/** The calendar year a congress opens in, or `undefined` when `congress` is not a positive integer. */
function openingYear(congress: number): number | undefined {
  if (!Number.isInteger(congress) || congress < 1) return;
  return congressFirstYear(congress);
}

/** The feed's coverage, as the Senate "no votes" messages state it. */
export const SENATE_VOTE_COVERAGE = `the Senate publishes roll call votes from the ${ordinal(SENATE_VOTE_FIRST_CONGRESS)} Congress (${congressFirstYear(SENATE_VOTE_FIRST_CONGRESS)}) onward`;

/** The calendar year a congress's session opens in — the 118th's first session opened in 2023. */
function nominalSessionYear(congress: number, session: number): number | undefined {
  const firstYear = openingYear(congress);
  if (firstYear === undefined || (session !== 1 && session !== 2)) return;
  return firstYear + (session - 1);
}

/** `YYYY-MM-DD`, the shape of a Congress.gov `actionDate`. */
const ISO_DATE_RE = /^(\d{4})-\d{2}-\d{2}$/;

/**
 * The session of `congress` a vote dated `date` (`YYYY-MM-DD`) was cast in, or
 * `undefined` when the date has another shape or falls outside the congress.
 *
 * The congress's first year is session 1 and its second year session 2. A second
 * session can also sit through January 1–3 of the year after, until the next
 * congress convenes: the 116th's second session voted on 2021-01-01, and the 115th's
 * opened on 2018-01-03 with vote 1. The calendar parity of the year alone misses that
 * tail. No Senate vote from the 101st Congress onward was cast by a first session in
 * those January days, so they always read as session 2.
 */
export function senateSessionForDate(congress: number, date: string): 1 | 2 | undefined {
  const firstYear = openingYear(congress);
  const match = ISO_DATE_RE.exec(date);
  if (firstYear === undefined || !match) return;
  const year = Number(match[1]);
  if (year === firstYear) return 1;
  if (year === firstYear + 1) return 2;
  /** `MM-DD` is fixed-width, so string order is calendar order. */
  const monthDay = date.slice(5);
  if (year === firstYear + 2 && monthDay >= '01-01' && monthDay <= '01-03') return 2;
  return;
}

/** The year the menu's own dates start in: its `<congress_year>`, else the nominal one. */
function menuBaseYear(root: XmlRecord): number | undefined {
  const published = num(root.congress_year);
  if (Number.isInteger(published) && published >= FIRST_CONGRESS_YEAR) return published;
  return nominalSessionYear(num(root.congress), num(root.session));
}

/**
 * Resolve each row's calendar date from the menu's year and the session's vote
 * sequence.
 *
 * The rows publish `DD-Mon` and the root names only the year the session opened,
 * but a session can sit past December 31 — the 116th Congress cast votes 291 and
 * 292 of its second session on January 1, 2021, under a `<congress_year>` of
 * 2020. Roll numbers are chronological within a session, so walking them in
 * ascending order and advancing the year wherever the month decreases resolves
 * that tail without guessing. A row whose date does not parse is left unresolved
 * rather than pinned to a neighbouring year.
 */
function resolveSessionDates(
  voteNumbers: number[],
  voteDates: (string | undefined)[],
  baseYear: number | undefined,
): (string | undefined)[] {
  const resolved = new Array<string | undefined>(voteNumbers.length);
  if (baseYear === undefined) return resolved;

  const ascending = voteNumbers
    .map((_, index) => index)
    .sort((a, b) => (voteNumbers[a] as number) - (voteNumbers[b] as number));

  let year = baseYear;
  let previousMonth: number | undefined;
  for (const index of ascending) {
    const date = parseMenuDate(voteDates[index]);
    if (!date) continue;
    if (previousMonth !== undefined && date.month < previousMonth) year++;
    previousMonth = date.month;
    resolved[index] = isoDate(year, date.month, date.day);
  }
  return resolved;
}

/**
 * The 105th Congress's first-session menu wraps its citations in an HTML anchor: the
 * whole `<issue>` (`<issue><A HREF="…">S. 25</A></issue>`), and in a question the
 * amendment other menus nest as `<measure>` ("On the Cloture Motion <A HREF="…">S.Amdt.
 * 1258</A>"). Attributes are dropped, so the anchor surfaces as an `A` child holding the
 * citation, read exactly where the plain element would be.
 */
function issueText(issue: unknown): string | undefined {
  return opt(record(issue)?.A ?? issue);
}

/** A question's nested `<measure>`, or the anchor standing in for it (see `issueText`). */
function nestedMeasures(question: XmlRecord | undefined): unknown {
  return question?.measure ?? question?.A;
}

/**
 * Menu `<question>` is mixed content: plain text for most votes, but amendment
 * votes nest a `<measure>` ("On the Amendment <measure>S.Amdt. 3331</measure>").
 * fast-xml-parser surfaces the latter as `{ '#text', measure }`.
 */
function questionParts(question: unknown): { question?: string; measure?: string } {
  if (question == null) return {};
  if (typeof question === 'string') return defined({ question: opt(question) });
  if (typeof question === 'object') {
    const obj = question as XmlRecord;
    return defined({ question: opt(obj['#text']), measure: opt(nestedMeasures(obj)) });
  }
  return {};
}

/** Parse the session vote menu into summary rows, in feed order (newest first). */
export function parseVoteMenu(xml: string): SenateVoteSummary[] {
  const root = (parser.parse(xml) as { vote_summary?: XmlRecord }).vote_summary;
  if (!root || typeof root !== 'object') {
    throw new Error('Senate vote menu XML is missing its <vote_summary> root.');
  }

  const votesNode = root.votes as { vote?: unknown } | undefined;
  const votes = toArray(votesNode?.vote) as XmlRecord[];
  const voteDates = votes.map((vote) => opt(vote.vote_date));
  const resolvedDates = resolveSessionDates(
    votes.map((vote) => num(vote.vote_number)),
    voteDates,
    menuBaseYear(root),
  );

  return votes.map((vote, index): SenateVoteSummary => {
    const { question, measure } = questionParts(vote.question);
    const issue = issueText(vote.issue);
    const measures = nestedMeasures(record(vote.question));
    const matters =
      vote.en_bloc !== undefined
        ? enBlocMatters(vote.en_bloc)
        : Array.isArray(measures)
          ? measureMatters(measures, issue)
          : undefined;
    /** A row deciding several matters names no single one (#133); its matters carry them. */
    const singleMatter =
      vote.en_bloc === undefined && !Array.isArray(vote.issue) && !Array.isArray(measures);
    const tally = (vote.vote_tally ?? {}) as XmlRecord;
    return {
      chamber: 'senate',
      voteNumber: num(vote.vote_number),
      yeas: num(tally.yeas),
      nays: num(tally.nays),
      ...defined({
        voteDate: voteDates[index],
        voteDateIso: resolvedDates[index],
        issue,
        question: question ?? sharedValue(matters, 'question'),
        measure,
        result: opt(vote.result) ?? sharedValue(matters, 'result'),
        title: opt(vote.title),
        matters,
      }),
      ...(singleMatter ? menuIdentifiers(issue, measure) : {}),
    };
  });
}

/** One matter per `<measure>` a row's question nests, each read against the row's issue. */
function measureMatters(
  measures: unknown[],
  issue: string | undefined,
): SenateVoteMenuMatter[] | undefined {
  const matters = measures.flatMap((node) => {
    const measure = opt(node);
    return measure ? [{ measure, ...menuIdentifiers(issue, measure) }] : [];
  });
  return matters.length > 0 ? matters : undefined;
}

/** The `<matter>`s of an en bloc row in menu order, each with the identifiers its issue names. */
function enBlocMatters(enBloc: unknown): SenateVoteMenuMatter[] | undefined {
  const matters = toArray(record(enBloc)?.matter).flatMap((node) => {
    const matter = record(node);
    if (!matter) return [];
    const issue = issueText(matter.issue);
    const { question, measure } = questionParts(matter.question);
    return [
      {
        ...defined({ issue, question, measure, result: opt(matter.result) }),
        ...menuIdentifiers(issue, measure),
      },
    ];
  });
  return matters.length > 0 ? matters : undefined;
}

/**
 * The `question` or `result` every matter of a row carries, when they all carry the
 * same one; `undefined` when any matter lacks it or two differ.
 */
function sharedValue(
  matters: SenateVoteMenuMatter[] | undefined,
  key: 'question' | 'result',
): string | undefined {
  const first = matters?.[0]?.[key];
  return first !== undefined && matters?.every((matter) => matter[key] === first)
    ? first
    : undefined;
}

function buildDocument(doc: XmlRecord): SenateVoteDocument | undefined {
  const built: SenateVoteDocument = defined({
    congress: opt(doc.document_congress) ? num(doc.document_congress) : undefined,
    type: opt(doc.document_type),
    number: opt(doc.document_number),
    name: opt(doc.document_name),
    title: opt(doc.document_title),
    shortTitle: opt(doc.document_short_title),
  });
  /** A bare `congress` with no measure reference is not worth surfacing. */
  if (!built.type && !built.number && !built.name && !built.title && !built.shortTitle) {
    return;
  }
  return built;
}

function buildAmendment(amendment: XmlRecord): SenateVoteAmendment | undefined {
  const number = opt(amendment.amendment_number);
  /** `amendment_number` is the signal of a real amendment — the block is otherwise
   * present-but-empty (often just `amendment_purpose: "No Statement of Purpose on File."`). */
  if (!number) return;
  return {
    number,
    ...defined({
      toAmendmentNumber: opt(amendment.amendment_to_amendment_number),
      toAmendmentToAmendmentNumber: opt(amendment.amendment_to_amendment_to_amendment_number),
      toDocumentNumber: opt(amendment.amendment_to_document_number),
      toDocumentShortTitle: opt(amendment.amendment_to_document_short_title),
      purpose: opt(amendment.amendment_purpose),
    }),
  };
}

/** The record's `<tie_breaker>`, or `undefined` when it publishes the block empty. */
function buildTieBreaker(tieBreaker: XmlRecord): SenateVoteTieBreaker | undefined {
  const built: SenateVoteTieBreaker = defined({
    byWhom: opt(tieBreaker.by_whom),
    vote: opt(tieBreaker.tie_breaker_vote),
  });
  return built.byWhom || built.vote ? built : undefined;
}

function buildMember(member: XmlRecord): SenateMemberVote {
  return {
    chamber: 'senate',
    ...defined({
      memberFull: opt(member.member_full),
      firstName: opt(member.first_name),
      lastName: opt(member.last_name),
      party: opt(member.party),
      state: opt(member.state),
      voteCast: opt(member.vote_cast),
      lisMemberId: opt(member.lis_member_id),
    }),
  };
}

/** Parse an individual roll call vote into its record and full member roster. */
export function parseRollCallVote(xml: string): ParsedRollCallVote {
  const root = (parser.parse(xml) as { roll_call_vote?: XmlRecord }).roll_call_vote;
  if (!root || typeof root !== 'object') {
    throw new Error('Senate roll call vote XML is missing its <roll_call_vote> root.');
  }

  const count = (root.count ?? {}) as XmlRecord;
  /** En bloc votes repeat `<document>`/`<amendment>`; never pick a single identifier from them. */
  const hasMultipleMatters =
    Array.isArray(root.document) || Array.isArray(root.amendment) || root.en_bloc !== undefined;
  const documentNode = record(root.document);
  const amendmentNode = record(root.amendment);
  const document = documentNode && buildDocument(documentNode);
  const amendment = amendmentNode && buildAmendment(amendmentNode);
  const tieBreakerNode = record(root.tie_breaker);
  const identifiers = hasMultipleMatters ? {} : detailIdentifiers(document, amendment);
  const membersNode = root.members as { member?: unknown } | undefined;
  const members = (toArray(membersNode?.member) as XmlRecord[]).map(buildMember);

  const vote: SenateVoteDetail = {
    chamber: 'senate',
    congress: num(root.congress),
    session: num(root.session),
    voteNumber: num(root.vote_number),
    count: {
      yeas: num(count.yeas),
      nays: num(count.nays),
      present: num(count.present),
      absent: num(count.absent),
    },
    ...defined({
      voteDate: opt(root.vote_date),
      modifyDate: opt(root.modify_date),
      question: opt(root.question),
      voteQuestionText: opt(root.vote_question_text),
      voteTitle: opt(root.vote_title),
      voteResult: opt(root.vote_result),
      voteResultText: opt(root.vote_result_text),
      voteDocumentText: opt(root.vote_document_text),
      majorityRequirement: opt(root.majority_requirement),
      tieBreaker: tieBreakerNode && buildTieBreaker(tieBreakerNode),
      document,
      amendment,
      matters: detailMatters(root),
    }),
    ...identifiers,
  };

  return { vote, members };
}

/**
 * The matters of a vote record that repeats `<document>`/`<amendment>`: the i-th of each
 * paired, in the record's order, with a pair empty on both sides dropped. Each carries
 * the identifiers a single-matter record built from its pair would. `undefined` when
 * neither element repeats.
 */
function detailMatters(root: XmlRecord): SenateVoteDetailMatter[] | undefined {
  if (!Array.isArray(root.document) && !Array.isArray(root.amendment)) return;
  const documents = toArray(root.document);
  const amendments = toArray(root.amendment);
  const matters: SenateVoteDetailMatter[] = [];
  for (let i = 0; i < Math.max(documents.length, amendments.length); i++) {
    const documentNode = record(documents[i]);
    const amendmentNode = record(amendments[i]);
    const document = documentNode && buildDocument(documentNode);
    const amendment = amendmentNode && buildAmendment(amendmentNode);
    if (!document && !amendment) continue;
    matters.push({
      ...defined({ document, amendment }),
      ...detailIdentifiers(document, amendment),
    });
  }
  return matters.length > 0 ? matters : undefined;
}

/**
 * Derive a per-party tally from the roster. The LIS feed publishes no party
 * breakdown, so this aggregates each member's party + cast — real per-member data,
 * not a fabricated figure. Ordered by participation (desc), then party (asc).
 */
export function computePartyTotals(members: SenateMemberVote[]): SenatePartyTotal[] {
  const totals = new Map<string, SenatePartyTotal>();
  for (const member of members) {
    const party = member.party ?? '?';
    let total = totals.get(party);
    if (!total) {
      total = { party, yea: 0, nay: 0, present: 0, notVoting: 0 };
      totals.set(party, total);
    }
    switch (member.voteCast) {
      case 'Yea':
        total.yea++;
        break;
      case 'Nay':
        total.nay++;
        break;
      case 'Present':
        total.present++;
        break;
      case 'Not Voting':
        total.notVoting++;
        break;
    }
  }
  return [...totals.values()].sort((a, b) => {
    const aTotal = a.yea + a.nay + a.present + a.notVoting;
    const bTotal = b.yea + b.nay + b.present + b.notVoting;
    return bTotal - aTotal || a.party.localeCompare(b.party);
  });
}
