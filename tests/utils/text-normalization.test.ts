/**
 * @fileoverview Tests for shared Unicode dash, quote, apostrophe, word-tokenization, and word-bounding helpers.
 * @module tests/utils/text-normalization.test
 */

import { describe, expect, it } from 'vitest';
import {
  APOSTROPHE_CODE_POINTS,
  boundWords,
  DOUBLE_QUOTE_CODE_POINTS,
  isApostropheCodePoint,
  isDashCodePoint,
  isDoubleQuoteCodePoint,
  isQuoteCodePoint,
  tokenizeWords,
} from '@/utils/text-normalization.js';

describe('text-normalization predicates', () => {
  it('matches ASCII hyphen, typographic dashes, minus sign, and supplementary-plane Pd code points', () => {
    for (const cp of [
      0x2d, 0x2010, 0x2011, 0x2012, 0x2013, 0x2014, 0x2015, 0x2212, 0x10d6e, 0x10ead,
    ]) {
      expect(isDashCodePoint(cp), `U+${cp.toString(16)}`).toBe(true);
    }
    for (const cp of [0x20, 0x2b, 0x3d, 0x5f, 0x61, 0x00ad, -1, 0x110000]) {
      expect(isDashCodePoint(cp), `U+${cp.toString(16)}`).toBe(false);
    }
  });

  it('classifies double quotes, apostrophes, and combined quote marks', () => {
    for (const cp of DOUBLE_QUOTE_CODE_POINTS) {
      expect(isDoubleQuoteCodePoint(cp)).toBe(true);
      expect(isApostropheCodePoint(cp)).toBe(false);
      expect(isQuoteCodePoint(cp)).toBe(true);
    }
    for (const cp of APOSTROPHE_CODE_POINTS) {
      expect(isApostropheCodePoint(cp)).toBe(true);
      expect(isDoubleQuoteCodePoint(cp)).toBe(false);
      expect(isQuoteCodePoint(cp)).toBe(true);
    }
    expect(isQuoteCodePoint(0x60)).toBe(true);
    expect(isDoubleQuoteCodePoint(0x60)).toBe(false);
    expect(isApostropheCodePoint(0x60)).toBe(false);
    expect(isQuoteCodePoint(0x41)).toBe(false);
  });
});

describe('boundWords', () => {
  it.each<[string, string[], number, string[], number]>([
    ['no words', [], 3, [], 0],
    ['distinct words under the cap', ['a', 'b'], 3, ['a', 'b'], 0],
    ['exactly the cap', ['a', 'b', 'c'], 3, ['a', 'b', 'c'], 0],
    ['one distinct word past the cap', ['a', 'b', 'c', 'd'], 3, ['a', 'b', 'c'], 1],
    ['several distinct words past the cap', ['a', 'b', 'c', 'd', 'e', 'f'], 3, ['a', 'b', 'c'], 3],
    ['a repeat under the cap', ['a', 'b', 'a'], 3, ['a', 'b'], 0],
    ['repeats kept in order of first appearance', ['b', 'a', 'b', 'c', 'a'], 3, ['b', 'a', 'c'], 0],
    ['a matched word repeated past the cap', ['a', 'b', 'c', 'a', 'b'], 3, ['a', 'b', 'c'], 0],
    ['a left-out word repeated', ['a', 'b', 'c', 'd', 'd', 'e', 'd'], 3, ['a', 'b', 'c'], 2],
    ['one word repeated past the cap', Array(40).fill('a'), 3, ['a'], 0],
  ])('%s', (_label, words, cap, matched, omitted) => {
    expect(boundWords(words, cap)).toEqual({ matched, omitted, cap });
  });

  it('leaves the given words unchanged', () => {
    const words = ['a', 'b', 'a', 'c', 'd'];
    boundWords(words, 2);
    expect(words).toEqual(['a', 'b', 'a', 'c', 'd']);
  });
});

describe('tokenizeWords', () => {
  it('folds case and accents, drops apostrophes, and splits on non-letter/digit runs', () => {
    expect(tokenizeWords('Luján, Ben Ray')).toEqual(['lujan', 'ben', 'ray']);
    expect(tokenizeWords('Ocasio-Cortez, Alexandria')).toEqual(['ocasio', 'cortez', 'alexandria']);
    expect(tokenizeWords(`O${String.fromCodePoint(0x2019)}Brien, George M.`)).toEqual([
      'obrien',
      'george',
      'm',
    ]);
    expect(
      tokenizeWords(`foo${String.fromCodePoint(0x02bc)}s_bar${String.fromCodePoint(0x2013)}baz`),
    ).toEqual(['foos', 'bar', 'baz']);
    expect(tokenizeWords('García, Jesús G. "Chuy"')).toEqual(['garcia', 'jesus', 'g', 'chuy']);
  });

  it('returns an empty array for blank, punctuation-only, or combining-mark-only inputs', () => {
    expect(tokenizeWords('')).toEqual([]);
    expect(tokenizeWords('   \t\n  ')).toEqual([]);
    expect(tokenizeWords(`---'___${String.fromCodePoint(0x0301, 0x0302)}`)).toEqual([]);
  });

  it('handles decomposed accents, dotted uppercase I, and long combining-mark runs', () => {
    expect(
      tokenizeWords(`Luja${String.fromCodePoint(0x6e)} e${String.fromCodePoint(0x0301)}`),
    ).toEqual(['lujan', 'e']);
    expect(tokenizeWords(`${String.fromCodePoint(0x0130)}stanbul`)).toEqual(['istanbul']);
    expect(tokenizeWords(`a${String.fromCodePoint(0x0301).repeat(10_000)}b`)).toEqual(['ab']);
  });

  it('scales linearly across long inputs', { timeout: 0 }, () => {
    const minCpuUs = (input: string, runs = 5): number => {
      let best = Number.POSITIVE_INFINITY;
      for (let r = 0; r < runs; r++) {
        const start = process.threadCpuUsage();
        tokenizeWords(input);
        const delta = process.threadCpuUsage(start);
        const total = delta.user + delta.system;
        if (total < best) best = total;
      }
      return best;
    };

    const shapes: Array<{ name: string; build: (n: number) => string; maxSize: number }> = [
      {
        name: 'combining marks',
        build: (n) => `a${String.fromCodePoint(0x0301).repeat(n)}b`,
        maxSize: 320_000,
      },
      {
        name: 'combining marks after a letter',
        build: (n) => `a${'\u0301\u0316'.repeat(n / 2)}b`,
        maxSize: 320_000,
      },
      {
        name: 'apostrophe run',
        build: (n) => `o${String.fromCodePoint(0x2019).repeat(n)}brien`,
        maxSize: 80_000,
      },
      {
        name: 'single long line ending in break',
        build: (n) => `${'a'.repeat(n)}\n`,
        maxSize: 80_000,
      },
      {
        name: 'repeated line breaks',
        build: (n) => '  \r\n'.repeat(Math.floor(n / 4)),
        maxSize: 80_000,
      },
    ];

    for (const shape of shapes) {
      for (let size = 10_000; size <= shape.maxSize; size *= 2) {
        const base = Math.max(minCpuUs(shape.build(5_000)), 500);
        const cur = minCpuUs(shape.build(size));
        expect(cur, `${shape.name} at ${size}`).toBeLessThan(2_000_000);
        expect(cur / base, `${shape.name} ratio at ${size}`).toBeLessThan(256);
      }
    }
  });
});
