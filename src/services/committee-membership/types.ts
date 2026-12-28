/**
 * @fileoverview Domain types for official House Clerk and Senate committee
 * membership XML rosters.
 * @module services/committee-membership/types
 */

/** Normalized leadership role on a committee or subcommittee. */
export type CommitteeMemberRole = 'chair' | 'vice chair' | 'ranking member';

/** Official chamber XML feed backing a committee roster. */
export type RosterChamber = 'house' | 'senate';

/** One member row attached to `committee.members` on `congressgov_committee_lookup` `get`. */
export interface CommitteeRosterMember {
  readonly bioguideId: string;
  readonly chamber: RosterChamber;
  readonly name: string;
  readonly party: string;
  readonly rank?: number;
  readonly role?: CommitteeMemberRole;
  readonly state: string;
}

/** One committee assignment row attached to `member.committees` on `congressgov_member_lookup` `get`. */
export interface MemberCommitteeAssignment {
  readonly name: string;
  readonly parentSystemCode?: string;
  readonly rank?: number;
  readonly role?: CommitteeMemberRole;
  readonly systemCode: string;
}

/** Parsed snapshot of one chamber's official XML committee roster. */
export interface ChamberRoster {
  /** Publication or last-update date (`YYYY-MM-DD`) when present and valid in the XML. */
  readonly asOf?: string;
  /** Lowercase committee or subcommittee `systemCode` → deterministically ordered members. */
  readonly byCommittee: Map<string, CommitteeRosterMember[]>;
  /** Uppercase `bioguideId` → committee assignments (`[]` for active in-roster members with none). */
  readonly byMember: Map<string, MemberCommitteeAssignment[]>;
  readonly chamber: RosterChamber;
}

/** Result of looking up one committee in a single chamber's roster. */
export interface ChamberCommitteeMembersResult {
  readonly asOf?: string;
  /** Cloned member rows, or `undefined` when the committee is absent from the loaded roster. */
  readonly members: CommitteeRosterMember[] | undefined;
}

/** Result of looking up one member in a single chamber's roster. */
export interface MemberCommitteesResult {
  readonly asOf?: string;
  /** Cloned committee assignments (`[]` for in-roster zero-assignment members), or `undefined` when absent. */
  readonly committees: MemberCommitteeAssignment[] | undefined;
}

/** Configuration options for {@link CommitteeMembershipService}. */
export interface CommitteeMembershipOptions {
  /** Override for the House Clerk `MemberData.xml` endpoint. */
  houseUrl?: string;
  /** Maximum estimated heap bytes held in the in-process `BoundedCache`. */
  maxBytes?: number;
  /** Maximum response bytes accepted from an XML feed before aborting the stream. */
  maxResponseBytes?: number;
  /** Clock override forwarded to `BoundedCache` for deterministic TTL tests. */
  now?: () => number;
  /** Override for the Senate `cvc_member_data.xml` endpoint. */
  senateUrl?: string;
  /** Cache entry lifetime in milliseconds. */
  ttlMs?: number;
}

/** Per-call wait options for optional committee roster enrichment. */
export interface RosterLookupOptions {
  /** Maximum milliseconds this caller waits on a cache miss, clamped to the remaining call budget. */
  maxWaitMs?: number;
}
