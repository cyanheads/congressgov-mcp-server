/**
 * @fileoverview Unit and linear-time CPU scaling tests for the local GovInfo
 * search query translator, opaque pagination cursor codec, and GovInfo ID parsers.
 * @module tests/services/govinfo/search-query.test
 */

import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import { describe, expect, it } from 'vitest';
import {
  buildGovInfoSearchRequest,
  decodeSearchCursor,
  encodeSearchCursor,
  MAX_GOVINFO_GROUP_DEPTH,
  MAX_GOVINFO_QUERY_WORDS,
  parseGovInfoHitIdentifiers,
  translateGovInfoQuery,
} from '@/services/govinfo/search-query.js';

function expectInvalidQuery(query: string): McpError {
  let caught: unknown;
  try {
    translateGovInfoQuery(query);
  } catch (error) {
    caught = error;
  }
  expect(caught, `expected invalid_query for ${JSON.stringify(query)}`).toBeInstanceOf(McpError);
  const mcp = caught as McpError;
  expect(mcp.code).toBe(JsonRpcErrorCode.ValidationError);
  expect(mcp.data).toMatchObject({ reason: 'invalid_query', retryable: false });
  return mcp;
}

describe('translateGovInfoQuery', () => {
  it('translates words, phrases (including typographic/fullwidth quotes), hyphens, booleans, exclusions, and balanced parens', () => {
    expect(translateGovInfoQuery('tariffs')).toBe('tariffs');
    expect(translateGovInfoQuery('COVID-19')).toBe('COVID-19');
    expect(translateGovInfoQuery('COVID\u201319')).toBe('COVID-19');
    expect(translateGovInfoQuery('right-to-repair OR tariff')).toBe('right-to-repair OR tariff');
    expect(
      translateGovInfoQuery(
        '"political subdivision thereof may enforce" "artificial intelligence"',
      ),
    ).toBe('"political subdivision thereof may enforce" AND "artificial intelligence"');
    expect(
      translateGovInfoQuery('\u201Cartificial intelligence\u201D \uFF02preemption\uFF02'),
    ).toBe('"artificial intelligence" AND "preemption"');
    expect(translateGovInfoQuery('(semiconductor OR tariff) AND export -steel')).toBe(
      '((semiconductor OR tariff) AND export) AND NOT steel',
    );
    expect(translateGovInfoQuery('tariff NOT (steel OR aluminum)')).toBe(
      'tariff AND NOT (steel OR aluminum)',
    );
    expect(translateGovInfoQuery('tariff AND NOT steel')).toBe('tariff AND NOT steel');
    expect(translateGovInfoQuery('tariff \u2014steel \u2212aluminum')).toBe(
      'tariff AND NOT (steel OR aluminum)',
    );
    expect(translateGovInfoQuery('tariff -"steel imports"')).toBe('tariff AND NOT "steel imports"');
    expect(translateGovInfoQuery('501(c)(3) tax')).toBe('"501(c)(3)" AND tax');
    expect(translateGovInfoQuery('freedom and liberty or justice not fear')).toBe(
      'freedom AND and AND liberty AND or AND justice AND not AND fear',
    );
    expect(translateGovInfoQuery('"NOT" "OR" "AND"')).toBe('"NOT" AND "OR" AND "AND"');
    expect(translateGovInfoQuery('"section 3: definitions"')).toBe('"section 3: definitions"');
    expect(translateGovInfoQuery('"recollection: a memoir"')).toBe('"recollection: a memoir"');
    expect(translateGovInfoQuery('"trailing backslash \\"')).toBe('"trailing backslash"');
    expect(translateGovInfoQuery('tariff ---')).toBe('tariff');
  });

  it('normalizes * and ? so phrases and non-prefix tokens never trigger GovInfo 500, while keeping safe single-word word* prefixes', () => {
    expect(translateGovInfoQuery('"What is AI?"')).toBe('"What is AI"');
    expect(translateGovInfoQuery('"Who\'s Watching?"')).toBe('"Who\'s Watching"');
    expect(translateGovInfoQuery('"foo ? bar"')).toBe('"foo bar"');
    expect(translateGovInfoQuery('"foo * bar"')).toBe('"foo bar"');
    expect(translateGovInfoQuery('"tariff*"')).toBe('"tariff"');
    expect(translateGovInfoQuery('"tariff?"')).toBe('"tariff"');
    expect(translateGovInfoQuery('tariff*')).toBe('tariff*');
    expect(translateGovInfoQuery('cyber* -defense*')).toBe('cyber* AND NOT defense*');
    expect(translateGovInfoQuery('What is AI?')).toBe('What AND is AND AI');
    expect(translateGovInfoQuery('tariff?')).toBe('tariff');
    expect(translateGovInfoQuery('*tariff')).toBe('tariff');
    expect(translateGovInfoQuery('tariff**')).toBe('tariff');
    expect(translateGovInfoQuery('foo*bar')).toBe('"foo bar"');
    expect(translateGovInfoQuery('covid-19*')).toBe('covid-19');
    expectInvalidQuery('"???"');
    expectInvalidQuery('"***"');
    expectInvalidQuery('???');
    expectInvalidQuery('***');
    // Still rejects collection: hidden beside * or ? inside quotes.
    expectInvalidQuery('"collection*:CFR"');
    expectInvalidQuery('"collection?:CFR"');
  });

  it('rejects empty, whitespace-only, and bare-punctuation queries as invalid_query', () => {
    for (const q of ['', '   ', '\t\n\r', '---', '!!!', '...', '§', '()', '""', '"   "']) {
      expectInvalidQuery(q);
    }
  });

  it('rejects exclusion-only queries and exclusion-only groups as invalid_query', () => {
    for (const q of [
      '-tariff',
      'NOT tariff',
      '(-tariff)',
      'tariff (-steel)',
      'tariff (NOT steel)',
      '-"artificial intelligence"',
      '-(tariff OR trade)',
    ]) {
      expectInvalidQuery(q);
    }
  });

  it('rejects malformed operators and unbalanced quotes or parentheses as invalid_query', () => {
    for (const q of [
      'AND foo',
      'OR foo',
      'foo AND',
      'foo OR',
      'foo NOT',
      'foo AND OR bar',
      'foo OR -bar',
      'foo OR NOT bar',
      'foo NOT -bar',
      'foo NOT NOT bar',
      'NOT foo OR bar',
      '(foo',
      'foo)',
      '((foo)',
      'foo))',
      'tariff ()',
      '"unclosed',
      'foo "bar',
      '\u201Cunclosed',
    ]) {
      expectInvalidQuery(q);
    }
  });

  it('rejects unquoted field: qualifiers as invalid_query', () => {
    for (const q of [
      'speaker:Cantwell',
      'title:AI',
      'title:"artificial intelligence"',
      'congress:119',
      'publishdate:2025-05-21',
      'mods:congMember:(@bioGuideId:"C000127")',
      '-speaker:Cantwell',
      'tariff AND title : AI',
      '10:30',
    ]) {
      expectInvalidQuery(q);
    }
  });

  it('rejects ANY case-insensitive collection: directive even inside quotes, parens, or with whitespace', () => {
    for (const q of [
      'collection:CFR',
      'COLLECTION:CFR',
      'Collection:USCODE',
      '(tariff OR collection:CFR)',
      '"collection:CFR"',
      '"COLLECTION:CFR"',
      '"foo collection:CFR bar"',
      '"collection : CFR"',
      '"collection\t:CFR"',
      '"collection\n:CFR"',
      'tariff NOT "collection:CFR"',
      '(("Collection : BILLS"))',
      '"\u0130 collection:CFR"',
      '\u0130 collection:CFR',
      '"\u0130\u0130 COLLECTION : CFR"',
    ]) {
      const err = expectInvalidQuery(q);
      expect(err.message).toContain('collection:');
    }
    // Combining mark preceding "collection:" inside one word stays allowed.
    expect(translateGovInfoQuery('"recollection:123"')).toBe('"recollection:123"');
    expect(translateGovInfoQuery('"cafe\u0301collection:123"')).toBe('"cafe\u0301collection:123"');
  });

  it('enforces parenthesis nesting depth and word count bounds', () => {
    const okDepth = `${'('.repeat(MAX_GOVINFO_GROUP_DEPTH)}tariff${')'.repeat(MAX_GOVINFO_GROUP_DEPTH)}`;
    expect(translateGovInfoQuery(okDepth)).toBe('tariff');

    const tooDeep = `${'('.repeat(MAX_GOVINFO_GROUP_DEPTH + 1)}tariff${')'.repeat(MAX_GOVINFO_GROUP_DEPTH + 1)}`;
    expect(expectInvalidQuery(tooDeep).message).toContain(`${MAX_GOVINFO_GROUP_DEPTH}`);

    const okWords = Array.from({ length: MAX_GOVINFO_QUERY_WORDS }, (_, i) => `w${i}`).join(' ');
    expect(translateGovInfoQuery(okWords).split(' AND ')).toHaveLength(MAX_GOVINFO_QUERY_WORDS);

    const tooManyWords = Array.from(
      { length: MAX_GOVINFO_QUERY_WORDS + 1 },
      (_, i) => `w${i}`,
    ).join(' ');
    expect(expectInvalidQuery(tooManyWords).message).toContain(`${MAX_GOVINFO_QUERY_WORDS}`);
  });
});

describe('buildGovInfoSearchRequest & cursor codec', () => {
  it('builds closed, open-from, open-to, bioguideId, congress, and deduplicated collection filters', () => {
    const req = buildGovInfoSearchRequest({
      query: 'tariffs',
      collections: ['crpt', 'BILLS', 'bills'],
      congress: 119,
      fromDate: '2025-01-01',
      toDate: '2025-06-30',
      bioguideId: 'c000127',
      sort: 'newest',
      limit: 20,
    });
    expect(req.collections).toEqual(['BILLS', 'CRPT']);
    expect(req.bioguideId).toBe('C000127');
    expect(req.govinfoQuery).toBe(
      '(tariffs) AND collection:(BILLS OR CRPT) AND congress:119 AND publishdate:range(2025-01-01,2025-06-30) AND mods:congMember:(@bioGuideId:"C000127")',
    );
    expect(req.offsetMark).toBe('*');
    expect(req.priorSeen).toBe(0);

    const openFrom = buildGovInfoSearchRequest({
      query: 'tariffs',
      fromDate: '2026-01-01',
      limit: 10,
    });
    expect(openFrom.govinfoQuery).toContain('publishdate:range(2026-01-01,)');

    const openTo = buildGovInfoSearchRequest({
      query: 'tariffs',
      toDate: '2025-01-05',
      limit: 10,
    });
    expect(openTo.govinfoQuery).toContain('publishdate:range(,2025-01-05)');
  });

  it('rejects malformed, impossible, and reversed dates as invalid_date_range', () => {
    for (const params of [
      { query: 'tariffs', fromDate: '2025-02-30', limit: 10 },
      { query: 'tariffs', toDate: '2025-13-01', limit: 10 },
      { query: 'tariffs', fromDate: '2025-01-01T00:00:00Z', limit: 10 },
      { query: 'tariffs', fromDate: '0050-01-01', limit: 10 },
      { query: 'tariffs', fromDate: '2025-07-01', toDate: '2025-06-30', limit: 10 },
    ]) {
      expect(() => buildGovInfoSearchRequest(params)).toThrow(McpError);
      try {
        buildGovInfoSearchRequest(params);
      } catch (err) {
        expect(err).toMatchObject({
          code: JsonRpcErrorCode.ValidationError,
          data: { reason: 'invalid_date_range', retryable: false },
        });
      }
    }
  });

  it('round-trips opaque cursors and rejects malformed, tampered, or mismatched cursors as invalid_cursor', () => {
    const base = buildGovInfoSearchRequest({
      query: 'tariffs',
      collections: ['BILLS', 'CREC'],
      congress: 119,
      sort: 'relevance',
      limit: 10,
    });
    const cursor = encodeSearchCursor({
      offsetMark: 'AoIIQbsOrz8MQ1JFQy0yMDI1LTA1LTE1',
      fingerprint: base.fingerprint,
      seen: 10,
    });

    // Reordered / different-case collections + changed limit still match the same fingerprint.
    const next = buildGovInfoSearchRequest({
      query: 'tariffs',
      collections: ['crec', 'bills'],
      congress: 119,
      sort: 'relevance',
      limit: 25,
      cursor,
    });
    expect(next.offsetMark).toBe('AoIIQbsOrz8MQ1JFQy0yMDI1LTA1LTE1');
    expect(next.priorSeen).toBe(10);

    // Mismatched query, collections, congress, dates, bioguideId, or sort fails invalid_cursor.
    for (const mutated of [
      { query: 'trade', collections: ['BILLS', 'CREC'], congress: 119, sort: 'relevance' as const },
      { query: 'tariffs', collections: ['BILLS'], congress: 119, sort: 'relevance' as const },
      {
        query: 'tariffs',
        collections: ['BILLS', 'CREC'],
        congress: 118,
        sort: 'relevance' as const,
      },
      {
        query: 'tariffs',
        collections: ['BILLS', 'CREC'],
        congress: 119,
        fromDate: '2025-01-01',
        sort: 'relevance' as const,
      },
      {
        query: 'tariffs',
        collections: ['BILLS', 'CREC'],
        congress: 119,
        bioguideId: 'C000127',
        sort: 'relevance' as const,
      },
      { query: 'tariffs', collections: ['BILLS', 'CREC'], congress: 119, sort: 'newest' as const },
    ]) {
      try {
        buildGovInfoSearchRequest({ ...mutated, limit: 10, cursor });
        expect.unreachable('expected invalid_cursor');
      } catch (err) {
        expect(err).toMatchObject({
          code: JsonRpcErrorCode.ValidationError,
          data: { reason: 'invalid_cursor', retryable: false },
        });
      }
    }

    // Malformed / tampered cursor payloads fail invalid_cursor.
    const badCursors = [
      'not-a-valid-cursor!',
      'not-json-at-all',
      Buffer.from('[]').toString('base64url'),
      Buffer.from(
        JSON.stringify({ v: 2, offsetMark: 'a', fingerprint: base.fingerprint, seen: 10 }),
      ).toString('base64url'),
      Buffer.from(
        JSON.stringify({ v: 1, offsetMark: '*', fingerprint: base.fingerprint, seen: 10 }),
      ).toString('base64url'),
      Buffer.from(
        JSON.stringify({ v: 1, offsetMark: 'bad\nmark', fingerprint: base.fingerprint, seen: 10 }),
      ).toString('base64url'),
      Buffer.from(
        JSON.stringify({ v: 1, offsetMark: 'a', fingerprint: base.fingerprint, seen: 0 }),
      ).toString('base64url'),
      Buffer.from(
        JSON.stringify({
          v: 1,
          offsetMark: 'a',
          fingerprint: base.fingerprint,
          seen: 10,
          extra: true,
        }),
      ).toString('base64url'),
      'a'.repeat(5000),
    ];
    for (const bad of badCursors) {
      expect(() => decodeSearchCursor(bad, base.fingerprint)).toThrow(McpError);
      try {
        decodeSearchCursor(bad, base.fingerprint);
      } catch (err) {
        expect(err, bad.slice(0, 40)).toMatchObject({
          code: JsonRpcErrorCode.ValidationError,
          data: { reason: 'invalid_cursor', retryable: false },
        });
      }
    }
  });
});

describe('parseGovInfoHitIdentifiers', () => {
  it('parses BILLS, CREC (including -iN multi-issue packages), CRPT (with -ptN part), and CHRG (including GPO- and sub-granules)', () => {
    expect(parseGovInfoHitIdentifiers('BILLS', 'BILLS-119hr5388ih')).toEqual({
      congress: 119,
      billType: 'hr',
      billNumber: 5388,
      textVersionCode: 'ih',
    });
    expect(parseGovInfoHitIdentifiers('BILLS', 'BILLS-119sres763ats')).toEqual({
      congress: 119,
      billType: 'sres',
      billNumber: 763,
      textVersionCode: 'ats',
    });
    expect(parseGovInfoHitIdentifiers('BILLS', 'BILLS-119hconres12eas2')).toEqual({
      congress: 119,
      billType: 'hconres',
      billNumber: 12,
      textVersionCode: 'eas2',
    });

    expect(
      parseGovInfoHitIdentifiers('CREC', 'CREC-2025-05-21', 'CREC-2025-05-21-pt2-PgH2235-2'),
    ).toEqual({ date: '2025-05-21' });
    expect(
      parseGovInfoHitIdentifiers('CREC', 'CREC-2025-03-11-i45', 'CREC-2025-03-11-pt1-PgH1133'),
    ).toEqual({ date: '2025-03-11' });
    expect(
      parseGovInfoHitIdentifiers('CREC', 'CREC-2025-01-03-v171', 'CREC-2025-01-03-pt1-PgH43-24'),
    ).toEqual({ date: '2025-01-03' });

    expect(parseGovInfoHitIdentifiers('CRPT', 'CRPT-119hrpt106', 'CRPT-119hrpt106-pt2')).toEqual({
      congress: 119,
      reportType: 'hrpt',
      reportNumber: 106,
      part: 2,
    });
    expect(parseGovInfoHitIdentifiers('CRPT', 'CRPT-119srpt180', 'CRPT-119srpt180')).toEqual({
      congress: 119,
      reportType: 'srpt',
      reportNumber: 180,
      part: 1,
    });
    expect(parseGovInfoHitIdentifiers('CRPT', 'CRPT-119erpt5')).toEqual({
      congress: 119,
      reportType: 'erpt',
      reportNumber: 5,
      part: 1,
    });

    expect(parseGovInfoHitIdentifiers('CHRG', 'CHRG-119hhrg60818', 'CHRG-119hhrg60818')).toEqual({
      congress: 119,
      chamber: 'house',
      jacketNumber: 60818,
    });
    expect(parseGovInfoHitIdentifiers('CHRG', 'CHRG-119shrg65876', 'CHRG-119shrg65876')).toEqual({
      congress: 119,
      chamber: 'senate',
      jacketNumber: 65876,
    });
    expect(parseGovInfoHitIdentifiers('CHRG', 'CHRG-119jhrg66088', 'CHRG-119jhrg66088')).toEqual({
      congress: 119,
      chamber: 'nochamber',
      jacketNumber: 66088,
    });
    expect(
      parseGovInfoHitIdentifiers('CHRG', 'CHRG-119hhrg64103', 'CHRG-119hhrg64103-add1'),
    ).toEqual({
      congress: 119,
      chamber: 'house',
      jacketNumber: 64103,
    });
    expect(parseGovInfoHitIdentifiers('CHRG', 'GPO-CHRG-105jhrg0041800')).toEqual({
      congress: 105,
      chamber: 'nochamber',
      jacketNumber: 41800,
    });
  });

  it('returns empty identifiers when packageId is unparseable, impossible date, unknown collection, or unsafe integer', () => {
    expect(parseGovInfoHitIdentifiers('BILLS', 'BILLS-119unknown1ih')).toEqual({});
    expect(parseGovInfoHitIdentifiers('BILLS', 'BILLS-119hr9007199254740993ih')).toEqual({});
    expect(parseGovInfoHitIdentifiers('CREC', 'CREC-2025-02-30')).toEqual({});
    expect(
      parseGovInfoHitIdentifiers('CRPT', 'CRPT-119hrpt106', 'CRPT-119hrpt106-pt9007199254740993'),
    ).toEqual({});
    expect(
      parseGovInfoHitIdentifiers('CHRG', 'GOVPUB-Y1_2-b393b36e6ae38f2f0f0434b83bbf1e49'),
    ).toEqual({});
    expect(parseGovInfoHitIdentifiers('CFR', 'CFR-2026-title14-vol4')).toEqual({});
  });
});

describe('translateGovInfoQuery & parseGovInfoHitIdentifiers linear-time CPU scaling', () => {
  function leastCpuMicrosPerCall(fn: () => void, batch: number, rounds = 3): number {
    let least = Number.POSITIVE_INFINITY;
    for (let round = 0; round < rounds; round++) {
      const start = process.threadCpuUsage();
      for (let i = 0; i < batch; i++) fn();
      const used = process.threadCpuUsage(start);
      least = Math.min(least, (used.user + used.system) / batch);
    }
    return least;
  }

  function runTranslate(query: string, rejected: boolean): void {
    try {
      translateGovInfoQuery(query);
    } catch (error) {
      if (rejected && (error as McpError).data?.reason === 'invalid_query') return;
      throw error;
    }
    if (rejected) throw new Error('expected invalid_query');
  }

  const MICROS_PER_CHARACTER = 2;

  function time(fn: () => void, len: number): number {
    const batch = Math.max(1, Math.round(160_000 / Math.max(1, len)));
    return leastCpuMicrosPerCall(fn, batch);
  }

  function growth(
    build: (chars: number) => string,
    exec: (input: string) => void,
    from = 5_000,
  ): number {
    const base = build(from);
    let current = base;
    let micros = 0;
    for (let chars = from * 2; chars <= from * 64; chars *= 2) {
      current = build(chars);
      micros = time(() => exec(current), current.length);
      expect(micros, `${current.length} chars`).toBeLessThan(current.length * MICROS_PER_CHARACTER);
    }
    const baseTime = Math.max(
      time(() => exec(base), base.length),
      1,
    );
    const first = micros / baseTime;
    return Math.min(first, time(() => exec(current), current.length) / baseTime);
  }

  const repeatTo = (unit: string, chars: number) => unit.repeat(Math.ceil(chars / unit.length));

  const QUERY_SHAPES: ReadonlyArray<readonly [string, (chars: number) => string, boolean]> = [
    ['one long line ending in a break', (n) => `${repeatTo('§1 x', n)}\ny`, true],
    ['repeated line breaks', (n) => repeatTo('  \r\n', n), true],
    ['whitespace padded single term', (n) => `${repeatTo('  \r\n', n)}tariff`, false],
    ['repeated openers', (n) => repeatTo('(', n), true],
    ['nested parens around a term', (n) => `${repeatTo('(', n / 2)}x${repeatTo(')', n / 2)}`, true],
    ['unclosed quote run', (n) => `"${repeatTo('a ', n)}`, true],
    ['unclosed curly quote run', (n) => `\u201C${repeatTo('  \r\n', n)}x`, true],
    ['repeated collection keyword with spaces', (n) => `collection${repeatTo(' ', n)}x`, false],
    ['repeated collection words', (n) => repeatTo('collection ', n), true],
    ['repeated dashes', (n) => repeatTo('-', n), true],
  ];

  for (const [label, build, rejected] of QUERY_SHAPES) {
    it(`translateGovInfoQuery stays linear on ${label} across 5k -> 320k`, () => {
      expect(growth(build, (q) => runTranslate(q, rejected), 5_000)).toBeLessThan(256);
    }, 0);
  }

  const ID_SHAPES: ReadonlyArray<readonly [string, string, (chars: number) => string]> = [
    ['BILLS', 'long digit run', (n) => `BILLS-${'1'.repeat(n)}hr1ih`],
    ['CRPT', 'long zero run', (n) => `CRPT-119hrpt${'0'.repeat(n)}x`],
    ['CHRG', 'repeated GPO-CHRG-', (n) => repeatTo('GPO-CHRG-', n)],
    ['CREC', 'repeated line breaks', (n) => `CREC-2025-05-21${repeatTo('  \r\n', n)}`],
  ];

  for (const [collection, label, build] of ID_SHAPES) {
    it(`parseGovInfoHitIdentifiers(${collection}) stays linear on ${label} across 5k -> 320k`, () => {
      expect(
        growth(
          build,
          (id) => {
            parseGovInfoHitIdentifiers(collection, id, id);
          },
          5_000,
        ),
      ).toBeLessThan(256);
    }, 0);
  }
});
