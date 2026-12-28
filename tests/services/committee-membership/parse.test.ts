/**
 * @fileoverview Pure XML parser tests for House Clerk `MemberData.xml` and
 * Senate `cvc_member_data.xml` committee rosters (#167).
 * @module tests/services/committee-membership/parse.test
 */

import { describe, expect, it } from 'vitest';
import {
  parseHouseMemberDataXml,
  parseHumanDateToIso,
  parseSenateCvcXml,
} from '@/services/committee-membership/parse.js';
import {
  HOUSE_FIXTURE_XML,
  HOUSE_TRUNCATED_TWO_RECORD_XML,
  SENATE_ACCESS_DENIED_HTML,
  SENATE_FIXTURE_XML,
  SENATE_TRUNCATED_TWO_RECORD_XML,
  SENATE_UNAUTHORIZED_HTML,
} from './fixtures.js';

describe('parseHumanDateToIso', () => {
  it('parses House publish-date and Senate weekday-prefixed dates to ISO YYYY-MM-DD', () => {
    expect(parseHumanDateToIso('December 3, 2026')).toBe('2026-12-03');
    expect(parseHumanDateToIso('Monday, December 28, 2026')).toBe('2026-12-28');
    expect(parseHumanDateToIso('  January   3, 2025  ')).toBe('2025-01-03');
    expect(parseHumanDateToIso('2026-12-28')).toBe('2026-12-28');
  });

  it('rejects impossible calendar dates and non-date strings', () => {
    expect(parseHumanDateToIso('February 30, 2026')).toBeUndefined();
    expect(parseHumanDateToIso('2026-02-29')).toBeUndefined();
    expect(parseHumanDateToIso('Not a date')).toBeUndefined();
    expect(parseHumanDateToIso('')).toBeUndefined();
    expect(parseHumanDateToIso(undefined)).toBeUndefined();
  });
});

describe('parseHouseMemberDataXml', () => {
  it('maps standing, select, joint, and subcommittee codes and collapses XML whitespace', () => {
    const roster = parseHouseMemberDataXml(`\uFEFF${HOUSE_FIXTURE_XML}`);
    expect(roster.chamber).toBe('house');
    expect(roster.asOf).toBe('2026-12-03');

    // Standing committee & subcommittee (`hs*`)
    expect(roster.byCommittee.get('hsju00')).toEqual([
      {
        bioguideId: 'J000289',
        name: 'Jim Jordan',
        party: 'R',
        state: 'OH',
        chamber: 'house',
        rank: 1,
        role: 'chair',
      },
      {
        bioguideId: 'R000606',
        name: 'Jamie Raskin',
        party: 'D',
        state: 'MD',
        chamber: 'house',
        rank: 1,
        role: 'ranking member',
      },
      {
        bioguideId: 'K000401',
        name: 'Kevin Kiley',
        party: 'I',
        state: 'CA',
        chamber: 'house',
        rank: 14,
      },
    ]);

    // Select committee (`hl*`) + parent-prefix inheritance on subcommittee (`IG01` -> `hlig01`)
    expect(roster.byCommittee.get('hlig01')).toEqual([
      {
        bioguideId: 'F000466',
        name: 'Brian K. Fitzpatrick',
        party: 'R',
        state: 'PA',
        chamber: 'house',
        rank: 1,
        role: 'chair',
      },
      {
        bioguideId: 'L000585',
        name: 'Darin LaHood',
        party: 'R',
        state: 'IL',
        chamber: 'house',
        rank: 2,
        role: 'vice chair',
      },
      {
        bioguideId: 'C001091',
        name: 'Joaquin Castro',
        party: 'D',
        state: 'TX',
        chamber: 'house',
        rank: 2,
      },
    ]);

    // Joint committees (`EC00->jsec00`, `IT00->jstx00`, `JL00->jslc00`, `JP00->jspr00`)
    expect(roster.byCommittee.get('jsec00')).toEqual([
      {
        bioguideId: 'S001183',
        name: 'David Schweikert',
        party: 'R',
        state: 'AZ',
        chamber: 'house',
        rank: 1,
        role: 'chair',
      },
      {
        bioguideId: 'B001292',
        name: 'Donald S. Beyer, Jr.',
        party: 'D',
        state: 'VA',
        chamber: 'house',
        rank: 7,
      },
    ]);
    expect(roster.byCommittee.get('jstx00')?.[0]).toMatchObject({
      bioguideId: 'S001195',
      role: 'vice chair',
      rank: 1,
    });
    expect(roster.byCommittee.get('jslc00')?.[0]).toMatchObject({
      bioguideId: 'S001213',
      role: 'chair',
      rank: 1,
    });
    expect(roster.byCommittee.get('jspr00')?.[0]).toMatchObject({
      bioguideId: 'S001213',
      role: 'vice chair',
      rank: 1,
    });

    // Unknown joint code (`XX00`) is skipped cleanly rather than guessed
    expect(roster.byCommittee.has('jsxx00')).toBe(false);
    expect(roster.byCommittee.has('hsxx00')).toBe(false);
    expect(roster.byCommittee.has('xx00')).toBe(false);

    // Double space in `ZS00` committee-fullname is collapsed
    const steilCommittees = roster.byMember.get('S001213');
    expect(steilCommittees?.find((c) => c.systemCode === 'hlzs00')?.name).toBe(
      'Select Committee on the Strategic Competition Between the United States and the Chinese Communist Party',
    );
  });

  it('skips vacant seats and empty committee elements while keeping active zero-assignment members', () => {
    const roster = parseHouseMemberDataXml(HOUSE_FIXTURE_XML);
    expect(roster.byMember.has('')).toBe(false);
    expect(roster.byMember.get('P000197')).toEqual([]);
    expect(roster.byMember.get('J000299')).toEqual([]);
  });

  it('normalizes Chairwoman, Vice Chairwoman, Vice Chair, Chair, Chairman, and Vice Chairman', () => {
    const roster = parseHouseMemberDataXml(HOUSE_FIXTURE_XML);
    expect(roster.byCommittee.get('hsvr03')?.[0]).toMatchObject({
      bioguideId: 'M001215',
      role: 'chair',
      rank: 1,
    });
    expect(roster.byCommittee.get('hsag03')?.[0]).toMatchObject({
      bioguideId: 'D000594',
      role: 'vice chair',
      rank: 2,
    });
    expect(roster.byCommittee.get('hsba04')?.[0]).toMatchObject({
      bioguideId: 'D000594',
      role: 'vice chair',
      rank: 2,
    });
  });

  it('attaches parentSystemCode on House subcommittees to disambiguate duplicate names', () => {
    const roster = parseHouseMemberDataXml(HOUSE_FIXTURE_XML);
    const millerMeeksHealth = roster.byMember.get('M001215')?.filter((c) => c.name === 'Health');
    expect(millerMeeksHealth).toEqual([
      { systemCode: 'hsif14', name: 'Health', parentSystemCode: 'hsif00', rank: 9 },
      { systemCode: 'hsvr03', name: 'Health', parentSystemCode: 'hsvr00', rank: 1, role: 'chair' },
    ]);
    const schweikertHealth = roster.byMember.get('S001183')?.find((c) => c.systemCode === 'hswm02');
    expect(schweikertHealth).toEqual({
      systemCode: 'hswm02',
      name: 'Health',
      parentSystemCode: 'hswm00',
      rank: 2,
    });
  });

  it('infers ranking member only at rank 1 in the minority caucus without explicit leadership', () => {
    const roster = parseHouseMemberDataXml(HOUSE_FIXTURE_XML);

    // K000401 is party="I", caucus="R" at rank 1 on ED00 -> NOT ranking member (minority is D)
    expect(roster.byCommittee.get('hsed00')).toEqual([
      {
        bioguideId: 'K000401',
        name: 'Kevin Kiley',
        party: 'I',
        state: 'CA',
        chamber: 'house',
        rank: 1,
      },
    ]);

    // Vacant minority rank 1 on QJ00 (D starts at rank 2) -> NO ranking member inferred
    const qj = roster.byCommittee.get('hlqj00');
    expect(qj?.find((m) => m.role === 'ranking member')).toBeUndefined();
    expect(qj?.find((m) => m.bioguideId === 'C001130')).toMatchObject({ rank: 2 });

    // Vacant minority rank 1 on IG01 (D starts at rank 2) -> NO ranking member inferred
    expect(
      roster.byCommittee.get('hlig01')?.find((m) => m.role === 'ranking member'),
    ).toBeUndefined();

    // Continuous 1..N joint ranks on EC00 (D starts at rank 7) -> NO ranking member inferred
    expect(
      roster.byCommittee.get('jsec00')?.find((m) => m.role === 'ranking member'),
    ).toBeUndefined();
  });

  it('falls back to party when caucus is absent and never overrides an explicit leadership title', () => {
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<MemberData publish-date="December 3, 2026">
  <title-info><majority>R</majority><minority>D</minority></title-info>
  <members>
    <member>
      <member-info>
        <bioguideID>T000001</bioguideID>
        <official-name>Fallback Caucus</official-name>
        <party>D</party>
        <caucus/>
        <state postal-code="WA"/>
      </member-info>
      <committee-assignments>
        <committee comcode="JU00" rank="1"/>
      </committee-assignments>
    </member>
    <member>
      <member-info>
        <bioguideID>T000002</bioguideID>
        <official-name>Minority Caucus Independent</official-name>
        <party>I</party>
        <caucus>D</caucus>
        <state postal-code="VT"/>
      </member-info>
      <committee-assignments>
        <committee comcode="AG00" rank="1"/>
      </committee-assignments>
    </member>
    <member>
      <member-info>
        <bioguideID>T000003</bioguideID>
        <official-name>Explicit Minority Title</official-name>
        <party>D</party>
        <caucus>D</caucus>
        <state postal-code="NY"/>
      </member-info>
      <committee-assignments>
        <committee comcode="ED00" rank="1" leadership="Vice Chair"/>
      </committee-assignments>
    </member>
  </members>
  <committees>
    <committee type="standing" comcode="JU00"><committee-fullname>Judiciary</committee-fullname></committee>
    <committee type="standing" comcode="AG00"><committee-fullname>Agriculture</committee-fullname></committee>
    <committee type="standing" comcode="ED00"><committee-fullname>Education</committee-fullname></committee>
  </committees>
</MemberData>`;
    const roster = parseHouseMemberDataXml(xml);
    expect(roster.byCommittee.get('hsju00')?.[0]?.role).toBe('ranking member');
    expect(roster.byCommittee.get('hsag00')?.[0]?.role).toBe('ranking member');
    expect(roster.byCommittee.get('hsed00')?.[0]?.role).toBe('vice chair');
  });

  it('rejects truncated two-record House XML before invoking fast-xml-parser', () => {
    expect(() => parseHouseMemberDataXml(HOUSE_TRUNCATED_TWO_RECORD_XML)).toThrow(/<\/MemberData>/);
    expect(() => parseHouseMemberDataXml('')).toThrow(/empty/i);
    expect(() => parseHouseMemberDataXml('<!DOCTYPE html><html></html>')).toThrow(/HTML/i);
  });
});

describe('parseSenateCvcXml', () => {
  it('parses Senate codes, leadership roles, co-chairs, suffixes, whitespace, and zero-assignment senators', () => {
    const roster = parseSenateCvcXml(SENATE_FIXTURE_XML);
    expect(roster.chamber).toBe('senate');
    expect(roster.asOf).toBe('2026-12-28');

    // Collapsed trailing spaces/newlines on names and suffixes
    expect(roster.byCommittee.get('ssas00')).toEqual([
      {
        bioguideId: 'K000383',
        name: 'Angus S. King Jr.',
        party: 'I',
        state: 'ME',
        chamber: 'senate',
      },
    ]);
    expect(roster.byCommittee.get('slia00')).toEqual([
      {
        bioguideId: 'M001153',
        name: 'Lisa Murkowski',
        party: 'R',
        state: 'AK',
        chamber: 'senate',
        role: 'chair',
      },
      {
        bioguideId: 'H001082',
        name: 'Kevin Hern',
        party: 'R',
        state: 'OK',
        chamber: 'senate',
      },
    ]);

    // Zero-assignment active senator (`B000944`) tracked in byMember with `[]`
    expect(roster.byMember.get('B000944')).toEqual([]);

    // Co-chairs preserved on `scnc00`
    const scncChairs = roster.byCommittee
      .get('scnc00')
      ?.filter((m) => m.role === 'chair')
      .map((m) => m.bioguideId);
    expect(scncChairs).toEqual(['C001056', 'W000802']);

    // Chairman / Vice Chairman / Ranking normalized
    expect(roster.byCommittee.get('ssju00')?.slice(0, 2)).toEqual([
      {
        bioguideId: 'G000386',
        name: 'Chuck Grassley',
        party: 'R',
        state: 'IA',
        chamber: 'senate',
        role: 'chair',
      },
      {
        bioguideId: 'D000563',
        name: 'Richard J. Durbin',
        party: 'D',
        state: 'IL',
        chamber: 'senate',
        role: 'ranking member',
      },
    ]);
    expect(roster.byCommittee.get('slet00')).toEqual([
      {
        bioguideId: 'C001088',
        name: 'Christopher A. Coons',
        party: 'D',
        state: 'DE',
        chamber: 'senate',
        role: 'vice chair',
      },
    ]);

    // `jcse00` and `jsik00` retained cleanly
    expect(roster.byCommittee.get('jcse00')?.map((m) => m.bioguideId)).toEqual([
      'B001236',
      'W000802',
    ]);
    expect(roster.byMember.get('K000367')?.find((c) => c.systemCode === 'jsik00')).toEqual({
      systemCode: 'jsik00',
      name: 'Joint Congressional Committee on Inaugural Ceremonies - 2024',
      role: 'chair',
    });
  });

  it('rejects truncated two-record Senate XML, HTML, and refusal pages before parsing', () => {
    expect(() => parseSenateCvcXml(SENATE_TRUNCATED_TWO_RECORD_XML)).toThrow(/<\/senators>/);
    expect(() => parseSenateCvcXml(SENATE_UNAUTHORIZED_HTML)).toThrow(/refused/i);
    expect(() => parseSenateCvcXml(SENATE_ACCESS_DENIED_HTML)).toThrow(/refused/i);
    expect(() => parseSenateCvcXml('')).toThrow(/empty/i);
  });
});
