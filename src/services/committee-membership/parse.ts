/**
 * @fileoverview Pure XML parsers for the official House Clerk (`MemberData.xml`)
 * and Senate (`cvc_member_data.xml`) committee membership feeds.
 *
 * Free of I/O so every real feed quirk — closing-root truncation checks, House
 * standing/select/joint prefix mapping, subcommittee parent-prefix inheritance,
 * vacant House seats, empty `<committee rank="" />` elements, active
 * zero-assignment members, `<caucus>` vs `<party>` minority ranking-member
 * inference, House joint continuous `1..N` ranks, vacant minority rank 1,
 * gendered leadership titles, Senate co-chairs, and stray XML whitespace — is
 * tested directly against real XML slices.
 *
 * @module services/committee-membership/parse
 */

import { XMLParser } from 'fast-xml-parser';
import type {
  ChamberRoster,
  CommitteeMemberRole,
  CommitteeRosterMember,
  MemberCommitteeAssignment,
} from './types.js';

/** Closing root tag required on a complete House Clerk `MemberData.xml` body. */
export const HOUSE_CLOSING_ROOT = '</MemberData>';

/** Closing root tag required on a complete Senate `cvc_member_data.xml` body. */
export const SENATE_CLOSING_ROOT = '</senators>';

/**
 * The firewall/CDN refusal pages `senate.gov` returns to automated clients
 * (sometimes with HTTP 200 instead of 403). Matches `SenateVoteService`.
 */
export const REFUSAL_PAGE_RE =
  /<title>\s*(?:Senate\.gov - Unauthorized|Access Denied)\s*<\/title>/i;

const HTML_RESPONSE_RE = /^\s*<(!DOCTYPE|html[\s>])/i;
const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const HUMAN_DATE_RE =
  /^(?:(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday),?\s+)?([A-Za-z]+)\s+(\d{1,2}),\s+(\d{4})$/i;
const POSITIVE_INT_RE = /^[1-9]\d*$/;

const MONTHS: ReadonlyMap<string, number> = new Map([
  ['january', 1],
  ['february', 2],
  ['march', 3],
  ['april', 4],
  ['may', 5],
  ['june', 6],
  ['july', 7],
  ['august', 8],
  ['september', 9],
  ['october', 10],
  ['november', 11],
  ['december', 12],
]);

/**
 * Official House Clerk joint committee codes mapped to Congress.gov `systemCode`.
 * Unknown future joint codes are skipped cleanly rather than guessed.
 */
const HOUSE_JOINT_CODE_MAP: ReadonlyMap<string, string> = new Map([
  ['EC00', 'jsec00'],
  ['IT00', 'jstx00'],
  ['JL00', 'jslc00'],
  ['JP00', 'jspr00'],
]);

const ROLE_ORDER: ReadonlyMap<CommitteeMemberRole, number> = new Map([
  ['chair', 0],
  ['vice chair', 1],
  ['ranking member', 2],
]);

const parser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
  trimValues: false,
  parseTagValue: false,
  processEntities: true,
  isArray: (name) =>
    name === 'member' || name === 'committee' || name === 'subcommittee' || name === 'senator',
});

type XmlRecord = Record<string, unknown>;

function str(value: unknown): string {
  if (value == null) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return '';
}

/** Collapse XML whitespace runs (including newlines and double spaces) and trim. */
function opt(value: unknown): string | undefined {
  const normalized = str(value).replace(/\s+/g, ' ').trim();
  return normalized === '' ? undefined : normalized;
}

function record(value: unknown): XmlRecord | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as XmlRecord)
    : undefined;
}

function toArray<T>(value: T | T[] | undefined | null): T[] {
  if (value == null) return [];
  return Array.isArray(value) ? value : [value];
}

function parsePositiveInt(value: unknown): number | undefined {
  const trimmed = opt(value);
  if (!trimmed || !POSITIVE_INT_RE.test(trimmed)) return;
  const parsed = Number(trimmed);
  return Number.isSafeInteger(parsed) ? parsed : undefined;
}

function formatValidIsoDate(year: number, month: number, day: number): string | undefined {
  if (!Number.isInteger(year) || year < 1789 || month < 1 || month > 12 || day < 1 || day > 31) {
    return;
  }
  const date = new Date(Date.UTC(year, month - 1, day));
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day
  ) {
    return;
  }
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

/**
 * Parse a feed publication/update date (`"December 3, 2026"`,
 * `"Monday, December 28, 2026"`, or `"2026-12-28"`) into strict ISO
 * `YYYY-MM-DD`, returning `undefined` for absent or impossible calendar dates.
 */
export function parseHumanDateToIso(value: unknown): string | undefined {
  const normalized = opt(value);
  if (!normalized) return;

  const isoMatch = ISO_DATE_RE.exec(normalized);
  if (isoMatch) {
    return formatValidIsoDate(Number(isoMatch[1]), Number(isoMatch[2]), Number(isoMatch[3]));
  }

  const humanMatch = HUMAN_DATE_RE.exec(normalized);
  if (!humanMatch) return;
  const month = MONTHS.get((humanMatch[1] as string).toLowerCase());
  if (month === undefined) return;
  return formatValidIsoDate(Number(humanMatch[3]), month, Number(humanMatch[2]));
}

function normalizeCommitteeRole(value: string | undefined): CommitteeMemberRole | undefined {
  switch (value?.toLowerCase()) {
    case 'chair':
    case 'chairman':
    case 'chairwoman':
      return 'chair';
    case 'vice chair':
    case 'vice chairman':
    case 'vice chairwoman':
      return 'vice chair';
    case 'ranking':
    case 'ranking member':
      return 'ranking member';
    default:
      return;
  }
}

/**
 * Deterministic ordering for committee roster members: leadership roles first
 * (`chair`, `vice chair`, `ranking member`), then chamber (`house` before
 * `senate` on joint committees), then ascending House `rank`, then `name` and
 * `bioguideId`.
 */
export function compareRosterMembers(a: CommitteeRosterMember, b: CommitteeRosterMember): number {
  const roleA = a.role ? (ROLE_ORDER.get(a.role) ?? 3) : 3;
  const roleB = b.role ? (ROLE_ORDER.get(b.role) ?? 3) : 3;
  if (roleA !== roleB) return roleA - roleB;
  if (a.chamber !== b.chamber) return a.chamber === 'house' ? -1 : 1;
  const rankA = a.rank ?? Number.POSITIVE_INFINITY;
  const rankB = b.rank ?? Number.POSITIVE_INFINITY;
  if (rankA !== rankB) return rankA - rankB;
  return a.name.localeCompare(b.name) || a.bioguideId.localeCompare(b.bioguideId);
}

function stripBomAndTrim(xml: string): string {
  return xml.replace(/^\uFEFF/, '').trim();
}

function appendCommitteeMember(
  byCommittee: Map<string, CommitteeRosterMember[]>,
  systemCode: string,
  member: CommitteeRosterMember,
): void {
  let list = byCommittee.get(systemCode);
  if (!list) {
    list = [];
    byCommittee.set(systemCode, list);
  }
  list.push(member);
}

interface HouseCommitteeMeta {
  readonly name: string;
  readonly systemCode: string;
}

interface HouseSubcommitteeMeta extends HouseCommitteeMeta {
  readonly parentSystemCode: string;
}

/**
 * Parse House Clerk `MemberData.xml` into committee-indexed and member-indexed
 * maps. Verifies the closing `</MemberData>` tag before invoking
 * `fast-xml-parser` so truncated compressed responses never parse silently.
 *
 * @throws {Error} When the body is empty, HTML, truncated, or missing required root sections.
 */
export function parseHouseMemberDataXml(xml: string): ChamberRoster {
  const trimmed = stripBomAndTrim(xml);
  if (!trimmed) {
    throw new Error('House Clerk MemberData.xml returned an empty body.');
  }
  if (HTML_RESPONSE_RE.test(trimmed)) {
    throw new Error('House Clerk MemberData.xml returned HTML instead of XML.');
  }
  if (!trimmed.includes('<MemberData') || !trimmed.endsWith(HOUSE_CLOSING_ROOT)) {
    throw new Error(
      `House Clerk MemberData.xml is truncated or missing its closing ${HOUSE_CLOSING_ROOT} tag.`,
    );
  }

  const parsed = parser.parse(trimmed) as { MemberData?: unknown };
  const root = record(parsed.MemberData);
  if (!root) {
    throw new Error('House Clerk MemberData.xml is missing its <MemberData> root element.');
  }

  const asOf = parseHumanDateToIso(root['@_publish-date']);
  const titleInfo = record(root['title-info']);
  const minority = opt(titleInfo?.minority)?.toUpperCase();

  const committeesNode = record(root.committees);
  const rawCommittees = toArray(committeesNode?.committee);
  const committeeCatalog = new Map<string, HouseCommitteeMeta>();
  const subcommitteeCatalog = new Map<string, HouseSubcommitteeMeta>();

  for (const node of rawCommittees) {
    const c = record(node);
    if (!c) continue;
    const rawCode = opt(c['@_comcode'])?.toUpperCase();
    const rawType = opt(c['@_type'])?.toLowerCase();
    const name = opt(c['committee-fullname']);
    if (!rawCode || !rawType || !name) continue;

    let systemCode: string | undefined;
    if (rawType === 'standing') {
      systemCode = `hs${rawCode.toLowerCase()}`;
    } else if (rawType === 'select') {
      systemCode = `hl${rawCode.toLowerCase()}`;
    } else if (rawType === 'joint') {
      systemCode = HOUSE_JOINT_CODE_MAP.get(rawCode);
    }
    if (!systemCode) continue;

    committeeCatalog.set(rawCode, { systemCode, name });
    const parentPrefix = systemCode.slice(0, 2);

    for (const subNode of toArray(c.subcommittee)) {
      const sub = record(subNode);
      if (!sub) continue;
      const rawSubCode = opt(sub['@_subcomcode'])?.toUpperCase();
      const subName = opt(sub['subcommittee-fullname']);
      if (!rawSubCode || !subName) continue;
      subcommitteeCatalog.set(rawSubCode, {
        systemCode: `${parentPrefix}${rawSubCode.toLowerCase()}`,
        parentSystemCode: systemCode,
        name: subName,
      });
    }
  }

  if (committeeCatalog.size === 0) {
    throw new Error('House Clerk MemberData.xml contained no recognizable committees.');
  }

  const membersNode = record(root.members);
  const rawMembers = toArray(membersNode?.member);
  const byCommittee = new Map<string, CommitteeRosterMember[]>();
  const byMember = new Map<string, MemberCommitteeAssignment[]>();

  for (const node of rawMembers) {
    const m = record(node);
    if (!m) continue;
    const info = record(m['member-info']);
    if (!info) continue;

    const bioguideId = opt(info.bioguideID)?.toUpperCase();
    /** Vacant House seats carry `<bioguideID/>`; skip them cleanly. */
    if (!bioguideId) continue;

    const name =
      opt(info['official-name']) ??
      [opt(info.firstname), opt(info.lastname)].filter(Boolean).join(' ');
    const party = opt(info.party) ?? '';
    /** Caucus governs minority ranking-member inference; fall back to party only when caucus is absent. */
    const caucus = opt(info.caucus) ?? party;
    const stateNode = record(info.state);
    const state = opt(stateNode?.['@_postal-code']) ?? '';

    let assignments = byMember.get(bioguideId);
    if (!assignments) {
      assignments = [];
      byMember.set(bioguideId, assignments);
    }

    const ca = record(m['committee-assignments']);
    const recordAssignment = (
      meta: HouseCommitteeMeta,
      rankRaw: unknown,
      leadershipRaw: unknown,
      parentSystemCode?: string,
    ): void => {
      const rank = parsePositiveInt(rankRaw);
      const leadershipText = opt(leadershipRaw);
      const explicitRole = normalizeCommitteeRole(leadershipText);
      const role =
        explicitRole ??
        (leadershipText === undefined &&
        rank === 1 &&
        minority !== undefined &&
        caucus.toUpperCase() === minority
          ? 'ranking member'
          : undefined);

      assignments.push({
        systemCode: meta.systemCode,
        name: meta.name,
        ...(parentSystemCode !== undefined ? { parentSystemCode } : {}),
        ...(rank !== undefined ? { rank } : {}),
        ...(role !== undefined ? { role } : {}),
      });
      appendCommitteeMember(byCommittee, meta.systemCode, {
        bioguideId,
        name,
        party,
        state,
        chamber: 'house',
        ...(rank !== undefined ? { rank } : {}),
        ...(role !== undefined ? { role } : {}),
      });
    };

    for (const cNode of toArray(ca?.committee)) {
      const entry = record(cNode);
      if (!entry) continue;
      /** Zero-assignment active members carry placeholder `<committee rank="" />` without `comcode`. */
      const rawCode = opt(entry['@_comcode'])?.toUpperCase();
      if (!rawCode) continue;
      const meta = committeeCatalog.get(rawCode);
      if (!meta) continue;
      recordAssignment(meta, entry['@_rank'], entry['@_leadership']);
    }

    for (const subNode of toArray(ca?.subcommittee)) {
      const entry = record(subNode);
      if (!entry) continue;
      const rawSubCode = opt(entry['@_subcomcode'])?.toUpperCase();
      if (!rawSubCode) continue;
      const meta = subcommitteeCatalog.get(rawSubCode);
      if (!meta) continue;
      recordAssignment(meta, entry['@_rank'], entry['@_leadership'], meta.parentSystemCode);
    }
  }

  if (byMember.size === 0) {
    throw new Error('House Clerk MemberData.xml contained no active members.');
  }

  for (const list of byCommittee.values()) list.sort(compareRosterMembers);

  return {
    chamber: 'house',
    ...(asOf !== undefined ? { asOf } : {}),
    byCommittee,
    byMember,
  };
}

/**
 * Parse Senate `cvc_member_data.xml` into committee-indexed and member-indexed
 * maps. Verifies the closing `</senators>` tag before invoking
 * `fast-xml-parser` so truncated responses never parse silently.
 *
 * @throws {Error} When the body is empty, HTML/refusal, truncated, or contains no senators.
 */
export function parseSenateCvcXml(xml: string): ChamberRoster {
  const trimmed = stripBomAndTrim(xml);
  if (!trimmed) {
    throw new Error('Senate cvc_member_data.xml returned an empty body.');
  }
  if (REFUSAL_PAGE_RE.test(trimmed)) {
    throw new Error('senate.gov refused the request with a firewall page.');
  }
  if (HTML_RESPONSE_RE.test(trimmed)) {
    throw new Error('Senate cvc_member_data.xml returned HTML instead of XML.');
  }
  if (!trimmed.includes('<senators') || !trimmed.endsWith(SENATE_CLOSING_ROOT)) {
    throw new Error(
      `Senate cvc_member_data.xml is truncated or missing its closing ${SENATE_CLOSING_ROOT} tag.`,
    );
  }

  const parsed = parser.parse(trimmed) as { senators?: unknown };
  const root = record(parsed.senators);
  if (!root) {
    throw new Error('Senate cvc_member_data.xml is missing its <senators> root element.');
  }

  const lastUpdate = record(root.lastUpdate);
  const asOf = parseHumanDateToIso(lastUpdate?.date);

  const byCommittee = new Map<string, CommitteeRosterMember[]>();
  const byMember = new Map<string, MemberCommitteeAssignment[]>();

  for (const node of toArray(root.senator)) {
    const sen = record(node);
    if (!sen) continue;
    const bioguideId = opt(sen.bioguideId)?.toUpperCase();
    if (!bioguideId) continue;

    const nameNode = record(sen.name);
    const name = [opt(nameNode?.first), opt(nameNode?.last), opt(nameNode?.suffix)]
      .filter(Boolean)
      .join(' ');
    const party = opt(sen.party) ?? '';
    const state = opt(sen.state) ?? '';

    let assignments = byMember.get(bioguideId);
    if (!assignments) {
      assignments = [];
      byMember.set(bioguideId, assignments);
    }

    const commsNode = record(sen.committees);
    for (const cNode of toArray(commsNode?.committee)) {
      const entry = record(cNode);
      if (!entry) continue;
      const rawCode = opt(entry['@_code']);
      if (!rawCode) continue;
      const systemCode = rawCode.toLowerCase();
      const committeeName = opt(entry['#text']) ?? systemCode;
      const role = normalizeCommitteeRole(opt(entry['@_position']));

      assignments.push({
        systemCode,
        name: committeeName,
        ...(role !== undefined ? { role } : {}),
      });
      appendCommitteeMember(byCommittee, systemCode, {
        bioguideId,
        name,
        party,
        state,
        chamber: 'senate',
        ...(role !== undefined ? { role } : {}),
      });
    }
  }

  if (byMember.size === 0) {
    throw new Error('Senate cvc_member_data.xml contained no senators.');
  }

  for (const list of byCommittee.values()) list.sort(compareRosterMembers);

  return {
    chamber: 'senate',
    ...(asOf !== undefined ? { asOf } : {}),
    byCommittee,
    byMember,
  };
}
