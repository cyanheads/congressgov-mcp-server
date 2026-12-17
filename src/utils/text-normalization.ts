/**
 * @fileoverview Shared Unicode dash, quote, apostrophe, word-tokenization, and word-bounding helpers.
 * @module utils/text-normalization
 */

const DASH_RE = /\p{Pd}/u;
const COMBINING_MARK_RE = /\p{M}+/gu;
const NON_WORD_RUN_RE = /[^\p{L}\p{N}]+/gu;

/** ASCII double quote, curly/low/reversed double quotes (U+201C–U+201F), and fullwidth quotation mark (U+FF02). */
export const DOUBLE_QUOTE_CODE_POINTS: ReadonlySet<number> = new Set([
  0x22, 0x201c, 0x201d, 0x201e, 0x201f, 0xff02,
]);

/** ASCII apostrophe, curly/low/reversed single quotes (U+2018–U+201B), modifier letter apostrophe (U+02BC), and fullwidth apostrophe (U+FF07). */
export const APOSTROPHE_CODE_POINTS: ReadonlySet<number> = new Set([
  0x27, 0x2018, 0x2019, 0x201a, 0x201b, 0x02bc, 0xff07,
]);

const BACKTICK_CODE_POINT = 0x60;
const MINUS_SIGN_CODE_POINT = 0x2212;
const ASCII_HYPHEN_CODE_POINT = 0x2d;

const APOSTROPHE_RUN_RE = new RegExp(
  `[${Array.from(APOSTROPHE_CODE_POINTS, (cp) => String.fromCodePoint(cp)).join('')}]+`,
  'gu',
);

/** Returns true when `codePoint` is a Unicode dash (`\p{Pd}`, including supplementary-plane dashes) or minus sign (U+2212). */
export function isDashCodePoint(codePoint: number): boolean {
  if (codePoint === ASCII_HYPHEN_CODE_POINT || codePoint === MINUS_SIGN_CODE_POINT) return true;
  if (codePoint <= 0x7f || codePoint < 0 || codePoint > 0x10ffff) return false;
  return DASH_RE.test(String.fromCodePoint(codePoint));
}

/** Returns true when `codePoint` is an ASCII, typographic, or fullwidth double quotation mark. */
export function isDoubleQuoteCodePoint(codePoint: number): boolean {
  return DOUBLE_QUOTE_CODE_POINTS.has(codePoint);
}

/** Returns true when `codePoint` is an apostrophe, typographic/fullwidth single quote, or modifier letter apostrophe. */
export function isApostropheCodePoint(codePoint: number): boolean {
  return APOSTROPHE_CODE_POINTS.has(codePoint);
}

/** Returns true when `codePoint` is any double quote, apostrophe/single quote, or backtick (U+0060). */
export function isQuoteCodePoint(codePoint: number): boolean {
  return (
    codePoint === BACKTICK_CODE_POINT ||
    DOUBLE_QUOTE_CODE_POINTS.has(codePoint) ||
    APOSTROPHE_CODE_POINTS.has(codePoint)
  );
}

/**
 * Splits `text` into lowercase, accent-folded letter/digit word tokens in linear time.
 * Drops apostrophes and single quotes before splitting on runs outside `[\p{L}\p{N}]`, so
 * `O'Brien` → `['obrien']` and `Ocasio-Cortez` → `['ocasio', 'cortez']`.
 */
export function tokenizeWords(text: string): string[] {
  // Strip combining marks before and after NFD to keep normalization linear.
  const folded = text
    .toLowerCase()
    .replace(COMBINING_MARK_RE, '')
    .normalize('NFD')
    .replace(COMBINING_MARK_RE, '')
    .replace(APOSTROPHE_RUN_RE, '');
  return folded.split(NON_WORD_RUN_RE).filter((token) => token.length > 0);
}

/** The words of a caller's value that take part in matching, and how many distinct words past the cap were left out. */
export interface BoundedWords {
  /** The cap applied. */
  cap: number;
  /** Distinct words in order of first appearance, at most `cap` of them. */
  matched: string[];
  /** Distinct words past the cap, left out of matching. */
  omitted: number;
}

/**
 * Bounds the work one caller value costs a word matcher: repeated words count once,
 * and only the first `cap` distinct words, in order of first appearance, take part.
 */
export function boundWords(words: readonly string[], cap: number): BoundedWords {
  const distinct = [...new Set(words)];
  return {
    cap,
    matched: distinct.slice(0, cap),
    omitted: Math.max(0, distinct.length - cap),
  };
}
