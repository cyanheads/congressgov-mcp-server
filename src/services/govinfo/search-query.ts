/**
 * @fileoverview Pure query translation, opaque pagination cursor codec, and
 * collection-specific identifier parsing for GovInfo's `POST /search` endpoint.
 * No I/O.
 *
 * Every caller `query` is translated locally in linear time into GovInfo's
 * query syntax so unbalanced delimiters, unknown `field:` qualifiers, bare
 * punctuation, exclusion-only queries, and any `collection:` directive (which
 * GovInfo hoists case-insensitively even inside quotes and parentheses) are
 * rejected as `invalid_query` before any upstream request is sent.
 *
 * @module services/govinfo/search-query
 */

import { createHash } from 'node:crypto';
import { validationError } from '@cyanheads/mcp-ts-core/errors';
import type {
  BillType,
  CommitteeReportType,
  HEARING_CHAMBERS,
} from '@/services/congress-api/types.js';
import { isDashCodePoint, isDoubleQuoteCodePoint } from '@/utils/text-normalization.js';

/** GovInfo collections searchable through `congressgov_search_documents`, in canonical order. */
export const GOVINFO_SEARCH_COLLECTIONS = ['BILLS', 'CREC', 'CRPT', 'CHRG'] as const;
export type GovInfoSearchCollection = (typeof GOVINFO_SEARCH_COLLECTIONS)[number];

/** Supported sort modes for `POST https://api.govinfo.gov/search`. */
export const GOVINFO_SEARCH_SORTS = ['relevance', 'newest'] as const;
export type GovInfoSearchSort = (typeof GOVINFO_SEARCH_SORTS)[number];

/** Maximum parenthesis nesting depth permitted in a document search query. */
export const MAX_GOVINFO_GROUP_DEPTH = 10;

/** Maximum searchable word count permitted in a single document search query. */
export const MAX_GOVINFO_QUERY_WORDS = 64;

/** Maximum encoded cursor length accepted before rejection (bounds decode allocation). */
const MAX_CURSOR_LENGTH = 4096;

const OPEN = 0x28;
const CLOSE = 0x29;
const ASTERISK = 0x2a;
const COLON = 0x3a;
const QUESTION = 0x3f;
const BACKSLASH = 0x5c;

const LETTER_OR_DIGIT = /[\p{L}\p{N}]/u;
const WORD_CHAR_BEFORE = /[\p{L}\p{N}\p{M}_]/u;
const WORD_RUN_RE = /[\p{L}\p{N}]+/gu;
const SIMPLE_GOVINFO_WORD_RE = /^[\p{L}\p{N}]+(?:-[\p{L}\p{N}]+)*$/u;
const SIMPLE_GOVINFO_PREFIX_RE = /^[\p{L}\p{N}]+\*$/u;
const BASE64URL_RE = /^[A-Za-z0-9_-]+$/;
const BIOGUIDE_RE = /^[A-Za-z]\d{6}$/;
const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

/**
 * Collection-specific package/granule identifier patterns. Adjacent quantifiers
 * match disjoint character classes so every pattern executes in linear time.
 */
const BILLS_PACKAGE_ID_RE =
  /^BILLS-0*([1-9]\d*)(hconres|sconres|hjres|sjres|hres|sres|hr|s)0*([1-9]\d*)([a-z][a-z0-9]*)$/i;
const CREC_PACKAGE_ID_RE = /^CREC-(\d{4}-\d{2}-\d{2})(?:-[iv]\d+)?$/i;
const CRPT_PACKAGE_ID_RE = /^CRPT-0*([1-9]\d*)(hrpt|srpt|erpt)0*([1-9]\d*)$/i;
const CRPT_PART_MARKER_RE = /-pt0*([1-9]\d*)(?=-|$)/i;
const CHRG_PACKAGE_ID_RE = /^(?:GPO-)?CHRG-0*([1-9]\d*)(hhrg|shrg|jhrg)0*([1-9]\d*)$/i;

const CHRG_CHAMBER_MAP: ReadonlyMap<string, (typeof HEARING_CHAMBERS)[number]> = new Map([
  ['hhrg', 'house'],
  ['shrg', 'senate'],
  ['jhrg', 'nochamber'],
]);

const COLLECTION_ORDER = new Map<GovInfoSearchCollection, number>(
  GOVINFO_SEARCH_COLLECTIONS.map((col, idx) => [col, idx]),
);

const COLLECTION_LOOKUP = new Map<string, GovInfoSearchCollection>(
  GOVINFO_SEARCH_COLLECTIONS.map((col) => [col, col]),
);

type Operator = 'AND' | 'OR' | 'NOT';

type Token =
  | { kind: 'term'; text: string; quoted: boolean; negated: boolean; start: number; end: number }
  | { kind: 'operator'; operator: Operator; start: number; end: number }
  | { kind: 'open'; negated: boolean; close: number; start: number; end: number }
  | { kind: 'close'; start: number; end: number };

type Expr =
  | { kind: 'term'; text: string }
  | { kind: 'and' | 'or'; items: Expr[] }
  | { kind: 'not'; searched: Expr; excluded: Expr };

interface Operand {
  end: number;
  expr: Expr;
  start: number;
}

interface Span {
  end: number;
  start: number;
}

type Entry =
  | { kind: 'operand'; negated: boolean; span: Span }
  | { kind: 'not'; negated: boolean; span: Span; start: number };

interface Group {
  alternatives: Operand[][];
  end: number;
  entry: Entry | null;
  excluded: Operand[];
  operandSincePending: boolean;
  pending: Operator | null;
}

/** Parsed Congress.gov chaining identifiers extracted from a GovInfo search hit. */
export interface GovInfoSearchHitIdentifiers {
  billNumber?: number;
  billType?: BillType;
  chamber?: (typeof HEARING_CHAMBERS)[number];
  congress?: number;
  date?: string;
  jacketNumber?: number;
  part?: number;
  reportNumber?: number;
  reportType?: CommitteeReportType;
  textVersionCode?: string;
}

/** Input parameters accepted by {@link buildGovInfoSearchRequest}. */
export interface GovInfoSearchRequestParams {
  bioguideId?: string | undefined;
  collections?: readonly string[] | undefined;
  congress?: number | undefined;
  cursor?: string | undefined;
  fromDate?: string | undefined;
  limit: number;
  query: string;
  sort?: GovInfoSearchSort | undefined;
  toDate?: string | undefined;
}

/** Validated, normalized request ready to post to `https://api.govinfo.gov/search`. */
export interface BuiltGovInfoSearchRequest {
  bioguideId?: string;
  collections: GovInfoSearchCollection[];
  congress?: number;
  fingerprint: string;
  fromDate?: string;
  govinfoQuery: string;
  offsetMark: string;
  pageSize: number;
  priorSeen: number;
  sort: GovInfoSearchSort;
  toDate?: string;
  translatedQuery: string;
}

/** Decoded, verified cursor state bound to a specific normalized query fingerprint. */
export interface DecodedSearchCursor {
  fingerprint: string;
  offsetMark: string;
  seen: number;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

function widthAt(text: string, i: number): number {
  const code = text.charCodeAt(i);
  return code >= 0xd800 && code <= 0xdbff && isLowSurrogate(text.charCodeAt(i + 1)) ? 2 : 1;
}

/**
 * Whether `text[i]` separates tokens: ASCII whitespace, C0/DEL/C1 control
 * characters, Unicode spaces, or an unpaired surrogate.
 */
function isSeparator(text: string, i: number): boolean {
  const code = text.charCodeAt(i);
  if (code >= 0xd800 && code <= 0xdfff) {
    return !(code <= 0xdbff && isLowSurrogate(text.charCodeAt(i + 1)));
  }
  return (
    code <= 0x20 ||
    (code >= 0x7f && code <= 0xa0) ||
    code === 0x1680 ||
    (code >= 0x2000 && code <= 0x200a) ||
    code === 0x2028 ||
    code === 0x2029 ||
    code === 0x202f ||
    code === 0x205f ||
    code === 0x3000 ||
    code === 0xfeff
  );
}

/**
 * Strict linear-time scan for any case-insensitive `collection:` directive
 * (with optional whitespace/separators before `:`), even inside quotes or
 * parentheses. Advances past scanned separators so every character is visited
 * at most once.
 */
function containsCollectionDirective(text: string): boolean {
  const lower = text.toLowerCase();
  const needle = 'collection';
  let pos = 0;
  while (pos < lower.length) {
    const idx = lower.indexOf(needle, pos);
    if (idx === -1) return false;

    let leftBoundary = idx === 0;
    if (!leftBoundary) {
      const prevCode = lower.charCodeAt(idx - 1);
      const prevChar =
        prevCode >= 0xdc00 && prevCode <= 0xdfff && idx >= 2
          ? lower.slice(idx - 2, idx)
          : lower.charAt(idx - 1);
      leftBoundary = !WORD_CHAR_BEFORE.test(prevChar);
    }

    let j = idx + needle.length;
    if (leftBoundary) {
      while (j < lower.length && isSeparator(lower, j)) j += widthAt(lower, j);
      if (j < lower.length && lower.charCodeAt(j) === COLON) return true;
      pos = j;
    } else {
      pos = idx + needle.length;
    }
  }
  return false;
}

const COLLECTION_DIRECTIVE_ERROR =
  'The query cannot contain a "collection:" directive. Use the collections parameter to choose collections instead.';
const INVALID_CURSOR_MESSAGE =
  'Invalid pagination cursor. Omit cursor to start from the first page, or pass nextCursor verbatim from the previous page.';

function invalidQuery(message: string): never {
  throw validationError(message, { reason: 'invalid_query', retryable: false, field: 'query' });
}

function invalidCursor(message = INVALID_CURSOR_MESSAGE): never {
  throw validationError(message, { reason: 'invalid_cursor', retryable: false, field: 'cursor' });
}

function invalidDateRange(message: string, data: Record<string, unknown>): never {
  throw validationError(message, { reason: 'invalid_date_range', retryable: false, ...data });
}

function missingOperand(operator: Operator): never {
  return invalidQuery(
    operator === 'NOT'
      ? 'NOT needs a term or group after it to exclude, as in tariff NOT steel. Quote it ("NOT") to search for the word itself.'
      : `${operator} needs a term or group on each side, as in tariff ${operator} export. Quote it ("${operator}") to search for the word itself.`,
  );
}

/**
 * Normalize a quoted phrase body: turn separators, backslashes, and GovInfo
 * wildcard metacharacters (`*`, `?` — which trigger HTTP 500 inside quotes on
 * GovInfo `POST /search`) into single spaces and trim ends so no character can
 * break the enclosing quotes or crash upstream parsing.
 */
function normalizePhraseText(query: string, from: number, to: number): string {
  const pieces: string[] = [];
  let pieceStart = -1;
  for (let i = from; i < to; ) {
    const w = widthAt(query, i);
    const code = query.charCodeAt(i);
    const sep =
      isSeparator(query, i) || code === BACKSLASH || code === ASTERISK || code === QUESTION;
    if (sep) {
      if (pieceStart !== -1) {
        pieces.push(query.slice(pieceStart, i));
        pieceStart = -1;
      }
    } else if (pieceStart === -1) {
      pieceStart = i;
    }
    i += w;
  }
  if (pieceStart !== -1) pieces.push(query.slice(pieceStart, to));
  return pieces.join(' ');
}

/**
 * Normalize an unquoted token: preserve safe single-word trailing prefix
 * wildcards (`word*`), convert internal Unicode dashes to ASCII `-`, and turn
 * backslashes, `?`, and non-prefix `*` runs into single spaces so no wildcard
 * metacharacter reaches GovInfo inside quotes or as a leading `*`.
 */
function normalizeWordText(raw: string): string {
  if (SIMPLE_GOVINFO_PREFIX_RE.test(raw)) return raw;
  const pieces: string[] = [];
  let piece = '';
  let pieceStart = 0;
  for (let i = 0; i < raw.length; ) {
    const w = widthAt(raw, i);
    const cp = raw.codePointAt(i) as number;
    if (cp === BACKSLASH || cp === ASTERISK || cp === QUESTION) {
      piece += raw.slice(pieceStart, i);
      if (piece.length > 0) {
        pieces.push(piece);
        piece = '';
      }
      pieceStart = i + w;
    } else if (cp !== 0x2d && isDashCodePoint(cp)) {
      piece += `${raw.slice(pieceStart, i)}-`;
      pieceStart = i + w;
    }
    i += w;
  }
  piece += raw.slice(pieceStart);
  if (piece.length > 0) pieces.push(piece);
  return pieces.join(' ');
}

/**
 * Lex `query` into terms, uppercase boolean operators, and parenthesis tokens
 * in a single linear pass. Rejects unmatched quotes and unquoted `:` qualifiers.
 */
function lexGovInfoQuery(query: string): Token[] {
  const tokens: Token[] = [];
  let phraseNegation = -1;

  const pushWord = (from: number, to: number, spanStart: number, negated: boolean) => {
    const raw = query.slice(from, to);
    if (raw.includes(':')) {
      invalidQuery(
        `Field qualifiers such as "${raw}" are not supported in query. Use the dedicated filter parameters (collections, congress, fromDate, toDate, bioguideId) or wrap literal text containing a colon in quotes.`,
      );
    }
    if (!LETTER_OR_DIGIT.test(raw)) return;
    if (!negated && (raw === 'AND' || raw === 'OR' || raw === 'NOT')) {
      tokens.push({ kind: 'operator', operator: raw, start: from, end: to });
      return;
    }
    const text = normalizeWordText(raw).trim();
    if (!LETTER_OR_DIGIT.test(text)) return;
    tokens.push({ kind: 'term', text, quoted: false, negated, start: spanStart, end: to });
  };

  const lexRun = (start: number, end: number, beforePhrase: boolean) => {
    let p = start;
    let negation = -1;
    for (;;) {
      while (p < end && query.charCodeAt(p) === OPEN) {
        tokens.push({ kind: 'open', negated: false, close: -1, start: p, end: p + 1 });
        p++;
      }
      if (p >= end) break;
      const cp = query.codePointAt(p);
      if (cp === undefined || !isDashCodePoint(cp)) break;
      const dashWidth = widthAt(query, p);
      if (p + dashWidth === end) {
        if (!beforePhrase) break;
        phraseNegation = p;
        return;
      }
      if (query.charCodeAt(p + dashWidth) !== OPEN) {
        negation = p;
        p += dashWidth;
        break;
      }
      tokens.push({ kind: 'open', negated: true, close: -1, start: p, end: p + dashWidth + 1 });
      p += dashWidth + 1;
    }

    let trailing = 0;
    while (end - trailing > p && query.charCodeAt(end - trailing - 1) === CLOSE) trailing++;
    let inner = 0;
    for (let k = p; k < end - trailing; k++) {
      const code = query.charCodeAt(k);
      if (code === OPEN) inner++;
      else if (code === CLOSE && inner > 0) inner--;
    }
    const wordEnd = end - (trailing - Math.min(inner, trailing));
    if (wordEnd > p) pushWord(p, wordEnd, negation === -1 ? p : negation, negation !== -1);
    for (let k = wordEnd; k < end; k++) {
      tokens.push({ kind: 'close', start: k, end: k + 1 });
    }
  };

  let i = 0;
  while (i < query.length) {
    if (isSeparator(query, i)) {
      phraseNegation = -1;
      i += widthAt(query, i);
      continue;
    }
    if (isDoubleQuoteCodePoint(query.charCodeAt(i))) {
      let close = i + 1;
      while (close < query.length && !isDoubleQuoteCodePoint(query.charCodeAt(close))) {
        close += widthAt(query, close);
      }
      if (close >= query.length) {
        invalidQuery('Unmatched quotation mark in query. Put " on both sides of an exact phrase.');
      }
      const text = normalizePhraseText(query, i + 1, close);
      if (!LETTER_OR_DIGIT.test(text)) {
        invalidQuery('Quoted phrase in query must contain at least one letter or digit.');
      }
      if (containsCollectionDirective(text)) invalidQuery(COLLECTION_DIRECTIVE_ERROR);
      const negated = phraseNegation !== -1;
      tokens.push({
        kind: 'term',
        text,
        quoted: true,
        negated,
        start: negated ? phraseNegation : i,
        end: close + 1,
      });
      phraseNegation = -1;
      i = close + 1;
      continue;
    }
    phraseNegation = -1;
    let end = i;
    while (
      end < query.length &&
      !isSeparator(query, end) &&
      !isDoubleQuoteCodePoint(query.charCodeAt(end))
    ) {
      end += widthAt(query, end);
    }
    lexRun(i, end, end < query.length && isDoubleQuoteCodePoint(query.charCodeAt(end)));
    i = end;
  }

  return tokens;
}

function countWords(text: string): number {
  let count = 0;
  for (const _ of text.matchAll(WORD_RUN_RE)) count++;
  return count;
}

function formatTerm(text: string, quoted: boolean): string {
  if (
    !quoted &&
    (SIMPLE_GOVINFO_WORD_RE.test(text) || SIMPLE_GOVINFO_PREFIX_RE.test(text)) &&
    text !== 'AND' &&
    text !== 'OR' &&
    text !== 'NOT' &&
    text !== 'TO'
  ) {
    return text;
  }
  return `"${text}"`;
}

function joinExpr(kind: 'and' | 'or', items: Expr[]): Expr {
  return items.length === 1 ? (items[0] as Expr) : { kind, items };
}

function openGroup(end: number, entry: Entry | null): Group {
  return {
    alternatives: [[]],
    end,
    entry,
    excluded: [],
    operandSincePending: false,
    pending: null,
  };
}

function addOperand(group: Group, operand: Operand, negated: boolean): void {
  if (group.pending === 'OR' && negated) missingOperand('OR');
  if (negated) group.excluded.push(operand);
  else if (group.pending === 'OR') group.alternatives.push([operand]);
  else group.alternatives.at(-1)?.push(operand);
  group.pending = null;
  group.operandSincePending = true;
}

function closeGroup(query: string, group: Group): Expr {
  if (group.pending) missingOperand(group.pending);
  const included = group.alternatives.filter((alt) => alt.length > 0);
  const firstExcluded = group.excluded[0];
  if (included.length === 0) {
    if (!firstExcluded) {
      if (group.entry) {
        invalidQuery(
          'Empty parentheses "()" are not allowed in query. Put terms inside parentheses or remove them.',
        );
      }
      invalidQuery(
        'The query has no term to search for. Include at least one word containing a letter or digit.',
      );
    }
    const token = query.slice(firstExcluded.start, firstExcluded.end);
    if (group.entry) {
      const groupText = query.slice(group.entry.span.start, group.entry.span.end);
      invalidQuery(
        `The group ${groupText} has no positive term to search for: ${token} only excludes. Add a positive term inside the group or move ${token} out of it.`,
      );
    }
    invalidQuery(
      `The query has no positive term to search for: ${token} only excludes. Add at least one positive term beside it, as in tariff ${token}.`,
    );
  }

  const searched = joinExpr(
    'or',
    included.map((alt) =>
      joinExpr(
        'and',
        alt.map((op) => op.expr),
      ),
    ),
  );
  if (!firstExcluded) return searched;
  return {
    kind: 'not',
    searched,
    excluded: joinExpr(
      'or',
      group.excluded.map((op) => op.expr),
    ),
  };
}

function writeGovInfoExpr(root: Expr): string {
  const parts: string[] = [];
  const work: (Expr | string)[] = [root];
  const push = (child: Expr, bare: boolean) => {
    if (bare) work.push(child);
    else work.push(')', child, '(');
  };
  for (let next = work.pop(); next !== undefined; next = work.pop()) {
    if (typeof next === 'string') {
      parts.push(next);
    } else if (next.kind === 'term') {
      parts.push(next.text);
    } else if (next.kind === 'not') {
      push(next.excluded, next.excluded.kind === 'term');
      work.push(' AND NOT ');
      push(next.searched, next.searched.kind === 'term');
    } else {
      const glue = next.kind === 'and' ? ' AND ' : ' OR ';
      for (let i = next.items.length - 1; i >= 0; i--) {
        const item = next.items[i] as Expr;
        push(item, item.kind === 'term' || item.kind === next.kind);
        if (i > 0) work.push(glue);
      }
    }
  }
  return parts.join('');
}

/**
 * Translate a caller `query` locally in linear time into a safe GovInfo query
 * expression. Simple words and hyphenated terms (`COVID-19`, `right-to-repair`)
 * stay unquoted to preserve GovInfo stemming, while phrases and punctuation-bearing
 * tokens (`501(c)(3)`) are double-quoted.
 *
 * @throws McpError `ValidationError` (`reason: 'invalid_query'`) for empty,
 *   bare-punctuation, exclusion-only, unbalanced, over-deep, over-word-limit,
 *   unquoted `field:`, or any case-insensitive `collection:` query.
 */
export function translateGovInfoQuery(query: string): string {
  if (containsCollectionDirective(query)) invalidQuery(COLLECTION_DIRECTIVE_ERROR);

  const tokens = lexGovInfoQuery(query);

  const opens: number[] = [];
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index] as Token;
    if (token.kind === 'open') {
      opens.push(index);
      if (opens.length > MAX_GOVINFO_GROUP_DEPTH) {
        invalidQuery(
          `Query parentheses nest more than ${MAX_GOVINFO_GROUP_DEPTH} levels deep. Flatten nested groups.`,
        );
      }
    } else if (token.kind === 'close') {
      const openIdx = opens.pop();
      if (openIdx === undefined) {
        invalidQuery(
          'Unmatched closing parenthesis ")" in query. Pair every "(" with a matching ")".',
        );
      }
      (tokens[openIdx] as Extract<Token, { kind: 'open' }>).close = index;
    }
  }
  if (opens.length > 0) {
    invalidQuery('Unmatched opening parenthesis "(" in query. Pair every "(" with a matching ")".');
  }

  let totalWords = 0;
  for (const token of tokens) {
    if (token.kind !== 'term') continue;
    totalWords += countWords(token.text);
    if (totalWords > MAX_GOVINFO_QUERY_WORDS) {
      invalidQuery(
        `Query exceeds the ${MAX_GOVINFO_QUERY_WORDS}-word maximum. Shorten the query to key terms or phrases.`,
      );
    }
  }

  const groups: Group[] = [openGroup(tokens.length, null)];
  let k = 0;
  for (;;) {
    const group = groups.at(-1) as Group;
    if (k === group.end) {
      const closed = closeGroup(query, group);
      groups.pop();
      const around = groups.at(-1);
      const { entry } = group;
      if (!around || !entry) {
        const emitted = writeGovInfoExpr(closed);
        if (containsCollectionDirective(emitted)) invalidQuery(COLLECTION_DIRECTIVE_ERROR);
        return emitted;
      }
      const negated = entry.kind === 'not' || entry.negated;
      const start = entry.kind === 'not' ? entry.start : entry.span.start;
      addOperand(around, { expr: closed, start, end: entry.span.end }, negated);
      k = group.end + 1;
      continue;
    }

    const token = tokens[k] as Token;
    if (token.kind === 'operator') {
      if (token.operator === 'NOT') {
        const operand = k + 1 < group.end ? tokens[k + 1] : undefined;
        if (operand?.kind === 'term') {
          if (operand.negated) missingOperand('NOT');
          addOperand(
            group,
            {
              expr: { kind: 'term', text: formatTerm(operand.text, operand.quoted) },
              start: token.start,
              end: operand.end,
            },
            true,
          );
          k += 2;
          continue;
        }
        if (operand?.kind === 'open') {
          if (operand.negated) missingOperand('NOT');
          groups.push(
            openGroup(operand.close, {
              kind: 'not',
              negated: false,
              span: { start: operand.start, end: (tokens[operand.close] as Token).end },
              start: token.start,
            }),
          );
          k += 2;
          continue;
        }
        missingOperand('NOT');
      }

      if (group.pending) missingOperand(group.pending);
      if (
        !group.operandSincePending ||
        (token.operator === 'OR' && group.alternatives.at(-1)?.length === 0)
      ) {
        missingOperand(token.operator);
      }
      group.pending = token.operator;
      group.operandSincePending = false;
      k++;
      continue;
    }

    if (token.kind === 'term') {
      addOperand(
        group,
        {
          expr: { kind: 'term', text: formatTerm(token.text, token.quoted) },
          start: token.start,
          end: token.end,
        },
        token.negated,
      );
      k++;
      continue;
    }

    if (token.kind === 'open') {
      groups.push(
        openGroup(token.close, {
          kind: 'operand',
          negated: token.negated,
          span: { start: token.start, end: (tokens[token.close] as Token).end },
        }),
      );
      k++;
      continue;
    }

    k++;
  }
}

/**
 * Parse a strict `YYYY-MM-DD` calendar date and confirm it survives a UTC
 * round-trip (rejecting impossible dates like Feb 30 and years 0000–0099).
 */
function parseStrictCalendarDate(trimmed: string): string | undefined {
  if (trimmed.length !== 10) return;
  const parts = ISO_DATE_RE.exec(trimmed);
  if (!parts) return;
  const year = Number(parts[1]);
  const month = Number(parts[2]);
  const day = Number(parts[3]);
  const date = new Date(Date.UTC(year, month - 1, day));
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day
  ) {
    return;
  }
  return trimmed;
}

function normalizeCollections(raw: readonly string[] | undefined): GovInfoSearchCollection[] {
  if (!raw || raw.length === 0) return [...GOVINFO_SEARCH_COLLECTIONS];
  const seen = new Set<GovInfoSearchCollection>();
  for (const entry of raw) {
    const upper = entry.trim().toUpperCase();
    const matched = COLLECTION_LOOKUP.get(upper);
    if (!matched) {
      throw validationError(
        `Unsupported collection '${entry}'. Supported collections are ${GOVINFO_SEARCH_COLLECTIONS.join(', ')}.`,
        { reason: 'invalid_query', retryable: false, field: 'collections', value: entry },
      );
    }
    seen.add(matched);
  }
  return [...seen].sort((a, b) => (COLLECTION_ORDER.get(a) ?? 0) - (COLLECTION_ORDER.get(b) ?? 0));
}

/** Compute the stable filter fingerprint bound into opaque pagination cursors. */
function computeFingerprint(input: {
  bioguideId?: string | undefined;
  collections: readonly GovInfoSearchCollection[];
  congress?: number | undefined;
  fromDate?: string | undefined;
  sort: GovInfoSearchSort;
  toDate?: string | undefined;
  translatedQuery: string;
}): string {
  const payload = JSON.stringify([
    input.translatedQuery,
    input.collections,
    input.congress ?? null,
    input.fromDate ?? null,
    input.toDate ?? null,
    input.bioguideId ?? null,
    input.sort,
  ]);
  return createHash('sha256').update(payload).digest('base64url').slice(0, 22);
}

/** Encode a validated GovInfo `offsetMark`, filter fingerprint, and cumulative seen count. */
export function encodeSearchCursor(payload: {
  fingerprint: string;
  offsetMark: string;
  seen: number;
}): string {
  return Buffer.from(
    JSON.stringify({
      v: 1,
      offsetMark: payload.offsetMark,
      fingerprint: payload.fingerprint,
      seen: payload.seen,
    }),
    'utf8',
  ).toString('base64url');
}

/**
 * Decode and validate an opaque pagination cursor against `expectedFingerprint`.
 *
 * @throws McpError `ValidationError` (`reason: 'invalid_cursor'`) when the
 *   cursor is malformed, tampered, has an unknown version, or does not match
 *   the current normalized query/filter/sort fingerprint.
 */
export function decodeSearchCursor(
  cursor: string,
  expectedFingerprint: string,
): DecodedSearchCursor {
  if (cursor.length === 0 || cursor.length > MAX_CURSOR_LENGTH || !BASE64URL_RE.test(cursor)) {
    invalidCursor();
  }

  let parsed: unknown;
  try {
    const json = Buffer.from(cursor, 'base64url').toString('utf8');
    parsed = JSON.parse(json);
  } catch {
    invalidCursor();
  }

  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    invalidCursor();
  }
  const record = parsed as Record<string, unknown>;
  const keys = Object.keys(record);
  if (
    keys.length !== 4 ||
    record.v !== 1 ||
    typeof record.offsetMark !== 'string' ||
    record.offsetMark.length === 0 ||
    record.offsetMark === '*' ||
    typeof record.fingerprint !== 'string' ||
    record.fingerprint.length === 0 ||
    typeof record.seen !== 'number' ||
    !Number.isSafeInteger(record.seen) ||
    record.seen <= 0
  ) {
    invalidCursor();
  }

  /** Reject control characters inside decoded offsetMark before sending to GovInfo. */
  for (let i = 0; i < record.offsetMark.length; i++) {
    const code = record.offsetMark.charCodeAt(i);
    if (code <= 0x20 || code === 0x7f) invalidCursor();
  }

  if (record.fingerprint !== expectedFingerprint) {
    invalidCursor(
      'Pagination cursor does not match the current query, filters, or sort. Keep query, collections, congress, fromDate, toDate, bioguideId, and sort unchanged when paging, or omit cursor to start a new search.',
    );
  }

  return {
    offsetMark: record.offsetMark,
    fingerprint: record.fingerprint,
    seen: record.seen,
  };
}

/**
 * Validate and assemble the full `POST /search` request payload from caller
 * parameters, before any upstream HTTP request is sent.
 */
export function buildGovInfoSearchRequest(
  params: GovInfoSearchRequestParams,
): BuiltGovInfoSearchRequest {
  const translatedQuery = translateGovInfoQuery(params.query);
  const collections = normalizeCollections(params.collections);

  const rawFrom = params.fromDate?.trim() || undefined;
  const fromDate = rawFrom === undefined ? undefined : parseStrictCalendarDate(rawFrom);
  if (rawFrom !== undefined && fromDate === undefined) {
    invalidDateRange(
      `'fromDate' must be a valid calendar date formatted as YYYY-MM-DD (for example, 2025-01-01). Got: ${rawFrom}`,
      { field: 'fromDate', value: rawFrom },
    );
  }

  const rawTo = params.toDate?.trim() || undefined;
  const toDate = rawTo === undefined ? undefined : parseStrictCalendarDate(rawTo);
  if (rawTo !== undefined && toDate === undefined) {
    invalidDateRange(
      `'toDate' must be a valid calendar date formatted as YYYY-MM-DD (for example, 2025-12-31). Got: ${rawTo}`,
      { field: 'toDate', value: rawTo },
    );
  }

  if (fromDate !== undefined && toDate !== undefined && fromDate > toDate) {
    invalidDateRange(
      `'fromDate' must be earlier than or equal to 'toDate'. Got fromDate=${fromDate}, toDate=${toDate}. Swap the two bounds or widen the range.`,
      { field: 'fromDate', fromDate, toDate },
    );
  }

  const rawBioguide = params.bioguideId?.trim() || undefined;
  let bioguideId: string | undefined;
  if (rawBioguide !== undefined) {
    if (!BIOGUIDE_RE.test(rawBioguide)) {
      throw validationError(
        `'bioguideId' must be one letter followed by six digits (for example, C000127). Got: ${rawBioguide}`,
        { reason: 'invalid_query', retryable: false, field: 'bioguideId', value: rawBioguide },
      );
    }
    bioguideId = rawBioguide.toUpperCase();
  }

  const congress = params.congress;
  const sort: GovInfoSearchSort = params.sort ?? 'relevance';
  const fingerprint = computeFingerprint({
    translatedQuery,
    collections,
    congress,
    fromDate,
    toDate,
    bioguideId,
    sort,
  });

  const rawCursor = params.cursor?.trim() || undefined;
  const decoded = rawCursor !== undefined ? decodeSearchCursor(rawCursor, fingerprint) : undefined;

  const clauses = [`(${translatedQuery})`, `collection:(${collections.join(' OR ')})`];
  if (congress !== undefined) clauses.push(`congress:${congress}`);
  if (fromDate !== undefined || toDate !== undefined) {
    clauses.push(`publishdate:range(${fromDate ?? ''},${toDate ?? ''})`);
  }
  if (bioguideId !== undefined) {
    clauses.push(`mods:congMember:(@bioGuideId:"${bioguideId}")`);
  }

  return {
    ...(bioguideId !== undefined ? { bioguideId } : {}),
    collections,
    ...(congress !== undefined ? { congress } : {}),
    fingerprint,
    ...(fromDate !== undefined ? { fromDate } : {}),
    govinfoQuery: clauses.join(' AND '),
    offsetMark: decoded?.offsetMark ?? '*',
    pageSize: params.limit,
    priorSeen: decoded?.seen ?? 0,
    sort,
    ...(toDate !== undefined ? { toDate } : {}),
    translatedQuery,
  };
}

function parseSafePositiveInt(digits: string): number | undefined {
  const n = Number(digits);
  if (!Number.isSafeInteger(n) || n <= 0 || String(n) !== digits) return;
  return n;
}

/**
 * Parse collection-specific Congress.gov chaining identifiers from a GovInfo
 * search hit's `packageId` and optional `granuleId`. Returns an empty object
 * when the identifier does not match a known pattern (never fabricates fields).
 */
export function parseGovInfoHitIdentifiers(
  collectionCode: string,
  packageId: string,
  granuleId?: string,
): GovInfoSearchHitIdentifiers {
  switch (collectionCode.toUpperCase()) {
    case 'BILLS': {
      const match = BILLS_PACKAGE_ID_RE.exec(packageId);
      if (!match) return {};
      const congress = parseSafePositiveInt(match[1] as string);
      const billNumber = parseSafePositiveInt(match[3] as string);
      if (congress === undefined || billNumber === undefined) return {};
      return {
        congress,
        billType: (match[2] as string).toLowerCase() as BillType,
        billNumber,
        textVersionCode: (match[4] as string).toLowerCase(),
      };
    }

    case 'CREC': {
      const match = CREC_PACKAGE_ID_RE.exec(packageId);
      if (!match) return {};
      const date = parseStrictCalendarDate(match[1] as string);
      if (date === undefined) return {};
      return { date };
    }

    case 'CRPT': {
      const match = CRPT_PACKAGE_ID_RE.exec(packageId);
      if (!match) return {};
      const congress = parseSafePositiveInt(match[1] as string);
      const reportNumber = parseSafePositiveInt(match[3] as string);
      if (congress === undefined || reportNumber === undefined) return {};
      let part = 1;
      if (granuleId !== undefined) {
        const partMatch = CRPT_PART_MARKER_RE.exec(granuleId);
        if (partMatch) {
          const parsedPart = parseSafePositiveInt(partMatch[1] as string);
          if (parsedPart === undefined) return {};
          part = parsedPart;
        }
      }
      return {
        congress,
        reportType: (match[2] as string).toLowerCase() as CommitteeReportType,
        reportNumber,
        part,
      };
    }

    case 'CHRG': {
      const match = CHRG_PACKAGE_ID_RE.exec(packageId);
      if (!match) return {};
      const congress = parseSafePositiveInt(match[1] as string);
      const jacketNumber = parseSafePositiveInt(match[3] as string);
      const chamber = CHRG_CHAMBER_MAP.get((match[2] as string).toLowerCase());
      if (congress === undefined || jacketNumber === undefined || chamber === undefined) return {};
      return { congress, chamber, jacketNumber };
    }

    default:
      return {};
  }
}
