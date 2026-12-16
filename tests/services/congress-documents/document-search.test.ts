/**
 * @fileoverview Unit, boundary, rewind, and linear-time tests for folded streaming
 * document search (`DocumentSearch`).
 *
 * Resolves cyanheads/congressgov-mcp-server#135.
 *
 * @module tests/services/congress-documents/document-search.test
 */

import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { describe, expect, it } from 'vitest';
import { documentWindowInput } from '@/mcp-server/tools/tool-helpers.js';
import {
  DocumentSearch,
  hasSearchableFind,
} from '@/services/congress-documents/document-search.js';

const cp = (...codes: number[]) => String.fromCodePoint(...codes);

const ACUTE = cp(0x0301);
const CIRCUMFLEX = cp(0x0302);
const EN_DASH = cp(0x2013);
const EM_DASH = cp(0x2014);
const MINUS = cp(0x2212);
const GARAY_HYPHEN = cp(0x10d6e);
const YEZIDI_HYPHEN = cp(0x10ead);
const LEFT_DOUBLE = cp(0x201c);
const RIGHT_DOUBLE = cp(0x201d);
const FULLWIDTH_DOUBLE = cp(0xff02);
const LEFT_SINGLE = cp(0x2018);
const RIGHT_SINGLE = cp(0x2019);
const FULLWIDTH_SINGLE = cp(0xff07);
const MODIFIER_APOSTROPHE = cp(0x02bc);
const GREEK_VARIA = cp(0x1fef);
const LINE_SEP = cp(0x2028);
const PARA_SEP = cp(0x2029);
const NBSP = cp(0x00a0);
const SOFT_HYPHEN = cp(0x00ad);
const ZWSP = cp(0x200b);
const DOTTED_I = cp(0x0130);
const DOTLESS_I = cp(0x0131);
const DESERET_UPPER = cp(0x10400);
const DESERET_LOWER = cp(0x10428);
const SIGMA_UPPER = cp(0x03a3);
const SIGMA_FINAL = cp(0x03c2);
const SIGMA_LOWER = cp(0x03c3);
const SHARP_S = cp(0x00df);
const SLASHED_O = cp(0x00f8);
const STROKED_L = cp(0x0142);
const KELVIN = cp(0x212a);
const LONG_S = cp(0x017f);

const CHUNK_SIZES = [1, 2, 3, 4, 5, 7, 13, 64, Number.MAX_SAFE_INTEGER];

/** Feed `text` into `DocumentSearch` in chunks of `chunkSize` UTF-16 code units. */
function runSearch(
  text: string,
  needle: string,
  start = 0,
  limit = text.length + 10,
  chunkSize = Number.MAX_SAFE_INTEGER,
) {
  const search = new DocumentSearch(needle, start, limit);
  for (let i = 0; i < text.length; i += chunkSize) {
    search.append(text, i, Math.min(i + chunkSize, text.length), i);
  }
  return search.finish(text.length);
}

/** Assert every chunk split from 1 code unit upward yields the same match. */
function expectAllChunks(
  text: string,
  needle: string,
  expected: { offset: number; text: string } | undefined,
  start = 0,
  limit = text.length + 10,
) {
  for (const size of CHUNK_SIZES) {
    expect(runSearch(text, needle, start, limit, size), `chunkSize=${size}`).toEqual(expected);
  }
}

describe('DocumentSearch — folding and original offsets', () => {
  it('folds realistic wrapped GPO phrases and preserves exact raw text and offsets', () => {
    const reportWrap = 'funds pending \n          assessment of Army Trackless';
    expectAllChunks(reportWrap, 'funds pending assessment of Army Trackless', {
      offset: 0,
      text: reportWrap,
    });

    const vehicleWrap = 'for Army tactical wheeled vehicle \n          program. Later.';
    expectAllChunks(vehicleWrap, 'Army tactical wheeled vehicle program', {
      offset: 4,
      text: vehicleWrap.slice(4),
    });

    const hyphenWrap = 'in safety-\n        critical applications';
    expectAllChunks(hyphenWrap, 'safety-critical', {
      offset: 3,
      text: hyphenWrap.slice(3),
    });

    const trailingSpaceHyphen = 'the drug- \nand human';
    expectAllChunks(trailingSpaceHyphen, 'drug-and', {
      offset: 4,
      text: trailingSpaceHyphen.slice(4),
    });

    const leadingBreakHyphen = 'in safety\n-critical applications';
    expectAllChunks(leadingBreakHyphen, 'safety-critical', {
      offset: 3,
      text: leadingBreakHyphen.slice(3),
    });

    const gpoSingleQuotes = "term `qualified tips' means";
    expectAllChunks(gpoSingleQuotes, '"qualified tips"', {
      offset: 5,
      text: gpoSingleQuotes.slice(5),
    });

    const gpoDoubleQuotes = "king ``section 3(u)(4)'' and";
    expectAllChunks(gpoDoubleQuotes, '"section 3(u)(4)"', {
      offset: 5,
      text: gpoDoubleQuotes.slice(5),
    });

    const possessive = "the taxpayer's spouse";
    expectAllChunks(possessive, `taxpayer${RIGHT_SINGLE}s`, {
      offset: 4,
      text: possessive.slice(4),
    });

    const emDash = '(a) In General.--Section 3';
    expectAllChunks(emDash, `In general.${EM_DASH}`, {
      offset: 4,
      text: emDash.slice(4),
    });

    const hearingName = 'LYDIA M. VELAZQUEZ, New York';
    expectAllChunks(hearingName, `Vela${ACUTE}zquez`, {
      offset: 9,
      text: hearingName.slice(9),
    });
    expectAllChunks(hearingName, `Vel${cp(0x00e1)}zquez`, {
      offset: 9,
      text: hearingName.slice(9),
    });
  });

  it('drops line-break whitespace beside a dash before collapsing dashes, keeping inline spaces', () => {
    expectAllChunks(`a-\r\n-b`, 'a-b', { offset: 0, text: 'a-\r\n-b' });
    expectAllChunks(`a-${LINE_SEP}-b`, 'a-b', { offset: 0, text: `a-${LINE_SEP}-b` });
    expectAllChunks(`a-${PARA_SEP}b`, 'a-b', { offset: 0, text: `a-${PARA_SEP}b` });
    expectAllChunks(`a  \n  -  \r\n  b`, 'a-b', { offset: 0, text: 'a  \n  -  \r\n  b' });
    expectAllChunks('a-\n-b', '-\n-', { offset: 1, text: '-\n-b' });
    expectAllChunks('a\n-critical', '-critical', { offset: 2, text: '-critical' });
    expectAllChunks('a - b', 'a-b', undefined);
    expectAllChunks('low-\nand middle-income', 'low- and', undefined);
    expectAllChunks(`low- \tand`, 'low- and', { offset: 0, text: 'low- \tand' });
    expectAllChunks(`low-${NBSP}and`, 'low- and', { offset: 0, text: `low-${NBSP}and` });
    expectAllChunks('low- and', 'low- and', { offset: 0, text: 'low- and' });
    expectAllChunks('a-b', 'a-\n  b', { offset: 0, text: 'a-b' });
  });

  it('collapses dash runs across BMP, minus sign, and supplementary-plane Pd code points', () => {
    for (const dash of ['-', EN_DASH, EM_DASH, MINUS, GARAY_HYPHEN, YEZIDI_HYPHEN]) {
      expectAllChunks(`x${dash}${EM_DASH}y`, 'x-y', { offset: 0, text: `x${dash}${EM_DASH}y` });
      expectAllChunks('x-y', `x${dash}y`, { offset: 0, text: 'x-y' });
    }
    expectAllChunks('In general.--', 'general.-', { offset: 3, text: 'general.--' });
    expectAllChunks('In general.-', 'general.--', { offset: 3, text: 'general.-' });
    expectAllChunks(`a${SOFT_HYPHEN}b`, 'a-b', undefined);
    expectAllChunks(`a${ZWSP}b`, 'ab', undefined);
  });

  it('collapses straight, curly, fullwidth, single, double, backtick, and NFD-varia quote runs', () => {
    const quotes = [
      '"',
      "'",
      '`',
      LEFT_DOUBLE,
      RIGHT_DOUBLE,
      FULLWIDTH_DOUBLE,
      LEFT_SINGLE,
      RIGHT_SINGLE,
      MODIFIER_APOSTROPHE,
      FULLWIDTH_SINGLE,
      GREEK_VARIA,
    ];
    for (const quote of quotes) {
      expectAllChunks(`x${quote}${RIGHT_SINGLE}y`, 'x"y', {
        offset: 0,
        text: `x${quote}${RIGHT_SINGLE}y`,
      });
    }
    expectAllChunks("tips''", "tips'", { offset: 0, text: "tips''" });
    expectAllChunks("tips'", "tips''", { offset: 0, text: "tips'" });
    expectAllChunks(`x${LEFT_DOUBLE}y`, '""', { offset: 1, text: `${LEFT_DOUBLE}y` });
  });

  it('preserves Unicode simple case folding, strips Mn marks, and keeps non-decomposing letters distinct', () => {
    const mixed = `${DOTTED_I}${DESERET_UPPER}${SIGMA_UPPER}${SIGMA_FINAL}${SIGMA_LOWER} tail`;
    expectAllChunks(
      mixed,
      `${DESERET_LOWER}${SIGMA_LOWER}`,
      {
        offset: 1,
        text: DESERET_UPPER,
      },
      0,
      2,
    );
    expectAllChunks(
      mixed,
      `${SIGMA_LOWER}${SIGMA_LOWER}`,
      {
        offset: 3,
        text: `${SIGMA_UPPER}${SIGMA_FINAL}`,
      },
      3,
      2,
    );
    expectAllChunks(
      mixed,
      `${SIGMA_LOWER}${SIGMA_LOWER}`,
      {
        offset: 4,
        text: `${SIGMA_FINAL}${SIGMA_LOWER}`,
      },
      4,
      2,
    );
    expectAllChunks(mixed, `${SIGMA_LOWER}${SIGMA_LOWER}`, undefined, 5, 2);
    expectAllChunks(
      mixed,
      `i${DESERET_LOWER}`,
      {
        offset: 0,
        text: `${DOTTED_I}${DESERET_UPPER}`,
      },
      0,
      3,
    );
    expectAllChunks(`a${ACUTE}b`, 'ab', { offset: 0, text: `a${ACUTE}b` });
    expectAllChunks('ab', `a${ACUTE}b`, { offset: 0, text: 'ab' });
    expectAllChunks(`a${ACUTE}${CIRCUMFLEX}b`, 'ab', { offset: 0, text: `a${ACUTE}` }, 0, 2);
    expectAllChunks(`a${ACUTE}b`, `a${ACUTE}`, { offset: 0, text: `a${ACUTE}` }, 0, 2);
    expectAllChunks(KELVIN, 'k', { offset: 0, text: KELVIN });
    expectAllChunks('k', KELVIN, { offset: 0, text: 'k' });
    expectAllChunks(LONG_S, 's', { offset: 0, text: LONG_S });
    expectAllChunks(SHARP_S, 'ss', undefined);
    expectAllChunks(DOTLESS_I, 'i', undefined);
    expectAllChunks(SLASHED_O, 'o', undefined);
    expectAllChunks(STROKED_L, 'l', undefined);
    expectAllChunks(`a \t${ACUTE} b`, 'a b', { offset: 0, text: `a \t${ACUTE} b` });
    const hangul = cp(0xac00, 0xb098);
    expectAllChunks(hangul, hangul, { offset: 0, text: hangul });
    expectAllChunks(hangul, cp(0xb098), { offset: 1, text: cp(0xb098) });
    expectAllChunks(hangul, cp(0x1100, 0x1161), { offset: 0, text: hangul });
    expectAllChunks(hangul, cp(0x1161, 0x1102), { offset: 0, text: hangul });
    expectAllChunks(`a${cp(0xd800)}b`, `a${cp(0xd800)}`, { offset: 0, text: `a${cp(0xd800)}b` });
    expectAllChunks(`a${cp(0xd800)}`, cp(0xd800), { offset: 1, text: cp(0xd800) });
  });

  it('tracks run continuity from offset 0 so mid-run characterOffset never repeats a hit', () => {
    expectAllChunks('--foo', '-foo', { offset: 0, text: '--foo' }, 0);
    expectAllChunks('--foo', '-foo', undefined, 1);
    expectAllChunks('--foo', 'foo', { offset: 2, text: 'foo' }, 1);
    expectAllChunks('-\n-foo', '-foo', undefined, 2);
    expectAllChunks('a\n-foo', '-foo', { offset: 2, text: '-foo' }, 1);
    expectAllChunks('a\n-foo', '-foo', undefined, 3);
    expectAllChunks("``hi''", '"hi"', { offset: 0, text: "``hi''" }, 0);
    expectAllChunks("``hi''", '"hi"', undefined, 1);
    expectAllChunks(`a${ACUTE}b`, `a${ACUTE}`, undefined, 1);
    expectAllChunks(`${GARAY_HYPHEN}foo`, '-foo', undefined, 1);
    expectAllChunks('--foo and --foo', '-foo', { offset: 0, text: '--foo' }, 0, 5);
    expectAllChunks('--foo and --foo', '-foo', { offset: 10, text: '--foo' }, 1, 5);
    expectAllChunks('--foo and --foo', '-foo', undefined, 11, 5);
  });

  it('preserves exact raw match text when a folded run exceeds characterLimit and across overlapping prefixes', () => {
    const wideSpace = `a${' '.repeat(500)}b tail`;
    expectAllChunks(wideSpace, 'a b', { offset: 0, text: 'a         ' }, 0, 10);

    const wideDash = `-${EN_DASH.repeat(200)}x`;
    expectAllChunks(wideDash, '-x', { offset: 0, text: `-${EN_DASH.repeat(4)}` }, 0, 5);

    const wideBreakDash = `a-\n${' '.repeat(200)}b tail`;
    expectAllChunks(wideBreakDash, 'a-b', { offset: 0, text: 'a-\n   ' }, 0, 6);

    const overlap = `a${' '.repeat(50)}a${'\t'.repeat(50)}a   b end`;
    expectAllChunks(overlap, 'a a b', { offset: 51, text: `a${'\t'.repeat(9)}` }, 0, 10);

    const longMarks = `a${ACUTE.repeat(300)}b`;
    expectAllChunks(longMarks, 'ab', { offset: 0, text: `a${ACUTE.repeat(4)}` }, 0, 5);
  });

  it('keeps mark and restore isolated across partial matches, pending runs, and split surrogates', () => {
    const high = GARAY_HYPHEN.slice(0, 1);
    const low = GARAY_HYPHEN.slice(1, 2);

    const search = new DocumentSearch('a-b', 0, 20);
    search.append('a\n', 0, 2, 0);
    const afterBreak = search.mark();
    search.append('NOPE-b', 0, 6, 2);
    search.restore(afterBreak);
    search.append(high, 0, 1, 2);
    const afterHigh = search.mark();
    search.append('x', 0, 1, 3);
    search.restore(afterHigh);
    search.append(`${low} tail`, 0, 6, 3);
    expect(search.finish(9)).toBeUndefined();

    const searchHit = new DocumentSearch('a-b', 0, 20);
    searchHit.append(`a\n${high}`, 0, 3, 0);
    const midSurrogate = searchHit.mark();
    searchHit.append(`${low}c`, 0, 2, 3);
    searchHit.restore(midSurrogate);
    searchHit.append(`${low}b!`, 0, 3, 3);
    expect(searchHit.finish(6)).toEqual({ offset: 0, text: `a\n${GARAY_HYPHEN}b!` });

    const rewindAfterMatch = new DocumentSearch('ab', 0, 10);
    rewindAfterMatch.append('a', 0, 1, 0);
    const beforeMatch = rewindAfterMatch.mark();
    rewindAfterMatch.append('b', 0, 1, 1);
    rewindAfterMatch.restore(beforeMatch);
    rewindAfterMatch.append('c ab', 0, 4, 1);
    expect(rewindAfterMatch.finish(5)).toEqual({ offset: 3, text: 'ab' });
  });

  it('rejects empty-folded find values in DocumentSearch and documentWindowInput.find while keeping single-token folds', () => {
    for (const empty of [
      '',
      '   ',
      `${ACUTE}${CIRCUMFLEX}`,
      ` ${ACUTE}${CIRCUMFLEX} `,
      `${ACUTE} ${CIRCUMFLEX}`,
    ]) {
      expect(() => new DocumentSearch(empty, 0, 10), JSON.stringify(empty)).toThrow();
      try {
        new DocumentSearch(empty, 0, 10);
      } catch (error) {
        expect(error).toMatchObject({
          code: JsonRpcErrorCode.ValidationError,
          data: { field: 'find', reason: 'invalid_arguments' },
        });
      }
    }

    expect(hasSearchableFind(`${ACUTE}${CIRCUMFLEX}`)).toBe(false);
    expect(hasSearchableFind(`${ACUTE} ${CIRCUMFLEX}`)).toBe(false);
    expect(hasSearchableFind('   ')).toBe(false);
    expect(hasSearchableFind('--')).toBe(true);
    expect(hasSearchableFind(`a${ACUTE}`)).toBe(true);
    expect(documentWindowInput.find.safeParse(`${ACUTE}${CIRCUMFLEX}`).success).toBe(false);
    expect(documentWindowInput.find.safeParse(`${ACUTE} ${CIRCUMFLEX}`).success).toBe(false);
    expect(documentWindowInput.find.safeParse('--').success).toBe(true);
    expect(documentWindowInput.find.safeParse('""').success).toBe(true);
    expect(documentWindowInput.find.safeParse('-\n-').success).toBe(true);
    expect(documentWindowInput.find.safeParse(`a${ACUTE}`).success).toBe(true);
    expect(documentWindowInput.find.safeParse(undefined).success).toBe(true);
  });
});

describe('DocumentSearch — linear scaling', () => {
  const repeatTo = (unit: string, chars: number) => unit.repeat(Math.ceil(chars / unit.length));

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

  function scanText(text: string, needle: string, limit = 1_000): void {
    const search = new DocumentSearch(needle, 0, limit);
    for (let i = 0; i < text.length; i += 16_384) {
      search.append(text, i, Math.min(i + 16_384, text.length), i);
    }
    search.finish(text.length);
  }

  function assertLinearSpan(
    label: string,
    build: (chars: number) => string,
    run: (sample: string) => void,
    maxMicrosPerChar = 10,
  ): void {
    const baseline = build(5_000);
    const batchFor = (sample: string) => Math.max(1, Math.round(640_000 / sample.length));
    const perCall: number[] = [];
    const baselines: number[] = [];
    for (let chars = 5_000; chars <= 320_000; chars *= 2) {
      const sample = build(chars);
      const micros = leastCpuMicrosPerCall(() => run(sample), batchFor(sample));
      expect(micros, `${label}, ${sample.length} chars`).toBeLessThan(
        sample.length * maxMicrosPerChar,
      );
      perCall.push(micros);
      baselines.push(
        chars === 5_000 ? micros : leastCpuMicrosPerCall(() => run(baseline), batchFor(baseline)),
      );
    }
    expect(perCall).toHaveLength(7);
    const base = Math.max(...baselines, 1);
    expect((perCall.at(-1) as number) / base, `${label} 64x ratio`).toBeLessThan(256);
  }

  const scanShapes: ReadonlyArray<readonly [string, (chars: number) => string, string]> = [
    ['combining mark sequence', (n) => `a${repeatTo(ACUTE, n)}c`, 'ab'],
    ['dash sequence', (n) => `${repeatTo(EM_DASH, n)}c`, '-b'],
    ['supplementary dash sequence', (n) => `${repeatTo(GARAY_HYPHEN, n)}c`, '-b'],
    ['quote sequence', (n) => `${repeatTo(`"'${LEFT_DOUBLE}`, n)}c`, '"b'],
    ['dash and line-break sequence', (n) => `a${repeatTo('- \r\n', n)}c`, 'a-b'],
    ['whitespace and combining mark sequence', (n) => `a${repeatTo(` ${ACUTE}`, n)}c`, 'a b'],
    ['overlapping prefix sequence', (n) => repeatTo('abab', n), 'abababc'],
    ['unclosed quote span', (n) => `"${repeatTo('a', n)}`, '"b"'],
    ['dash followed by inline spaces', (n) => `-${repeatTo(' ', n)}c`, '-b'],
    ['single long line ending in a break', (n) => `${repeatTo('a', n)}\ny`, 'ay'],
    ['repeated line breaks', (n) => repeatTo('  \r\n', n), 'a b'],
  ];

  for (const [label, build, needle] of scanShapes) {
    it(`scans ${label} in linear time across 64x`, { timeout: 0 }, () => {
      assertLinearSpan(`scan ${label}`, build, (sample) => scanText(sample, needle));
    });
  }

  it('keeps mark and restore linear during repeated rewinds', { timeout: 0 }, () => {
    const needle = `${'a'.repeat(64)}b`;
    assertLinearSpan(
      'rewind on partial match',
      (n) => 'x'.repeat(n),
      (sample) => {
        const search = new DocumentSearch(needle, 0, 100);
        const prefix = 'a'.repeat(64);
        search.append(prefix, 0, prefix.length, 0);
        const saved = search.mark();
        for (let i = 0; i < sample.length; i += 4) {
          search.append('a<c>', 0, 4, 64);
          search.restore(saved);
        }
        search.finish(64);
      },
    );
  });

  const needleShapes: ReadonlyArray<readonly [string, (chars: number) => string, boolean]> = [
    ['combining mark needle', (n) => `a${repeatTo(ACUTE, n)}b`, true],
    ['combining mark only needle', (n) => repeatTo(ACUTE, n), false],
    ['dash and line-break needle', (n) => `a${repeatTo('- \r\n', n)}b`, true],
    ['single long line needle', (n) => `${repeatTo('a', n)}\n`, true],
    ['repeated line-break needle', (n) => `a${repeatTo('  \r\n', n)}b`, true],
  ];

  for (const [label, build, searchable] of needleShapes) {
    it(`folds ${label} in linear time across 64x`, { timeout: 0 }, () => {
      assertLinearSpan(`fold ${label}`, build, (sample) => {
        if (searchable) {
          new DocumentSearch(sample, 0, 100);
        } else {
          hasSearchableFind(sample);
        }
      });
    });
  }
});
