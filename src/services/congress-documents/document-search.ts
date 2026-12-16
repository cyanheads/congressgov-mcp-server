/**
 * @fileoverview A rewindable, folded search over the extracted document text.
 * @module services/congress-documents/document-search
 */

import { validationError } from '@cyanheads/mcp-ts-core/errors';
import { isDashCodePoint, isQuoteCodePoint } from '@/utils/text-normalization.js';
import { isWhitespace } from './extract-text.js';

const TOKEN_SPACE = 0;
const TOKEN_DASH = 1;
const TOKEN_QUOTE = 2;
const TOKEN_CHAR = 3;

type TokenKind = typeof TOKEN_SPACE | typeof TOKEN_DASH | typeof TOKEN_QUOTE | typeof TOKEN_CHAR;

const RUN_NONE = 0;
const RUN_WS = 1;
const RUN_DASH = 2;
const RUN_QUOTE = 3;

type RunKind = typeof RUN_NONE | typeof RUN_WS | typeof RUN_DASH | typeof RUN_QUOTE;

/** Single-code-point Unicode nonspacing-mark check (no code point below U+0300 is `\p{Mn}`). */
const NONSPACING_MARK_RE = /\p{Mn}/u;
const FIRST_NONSPACING_MARK = 0x0300;

interface SearchToken {
  readonly char: string;
  /** Lowercased ASCII code point for ASCII `TOKEN_CHAR`, raw code point otherwise. */
  readonly codePoint: number;
  readonly kind: TokenKind;
  /** Lazily built simple-case-folding matcher used when either side is non-ASCII. */
  literal: RegExp | undefined;
}

interface MatchedToken {
  readonly raw: string;
  readonly start: number;
}

interface ListNode {
  readonly next: ListNode | null;
  readonly value: MatchedToken;
}

/** Memoized lazy stream node backing a persistent worst-case-O(1) real-time queue. */
interface StreamNode {
  next: StreamNode | null;
  thunk: (() => StreamNode | null) | undefined;
  readonly value: MatchedToken;
}

interface TokenQueue {
  readonly front: StreamNode | null;
  readonly rear: ListNode | null;
  readonly schedule: StreamNode | null;
}

const EMPTY_QUEUE: TokenQueue = { front: null, rear: null, schedule: null };

interface SearchState {
  matched: number;
  offset: number | undefined;
  pending: string;
  /** First `max(0, matched - 1)` tokens of the active partial match. */
  queue: TokenQueue;
  run: RunKind;
  /** Raw UTF-16 prefix (capped at `limit`) of the most recent active matched token. */
  tailRaw: string;
  /** Starting UTF-16 offset of the most recent active matched token. */
  tailStart: number;
  text: string;
  wsAfterDash: boolean;
  wsHasBreak: boolean;
  wsRaw: string;
  wsStart: number;
}

function streamCons(value: MatchedToken, next: StreamNode | null): StreamNode {
  return { value, next, thunk: undefined };
}

function streamLazy(value: MatchedToken, thunk: () => StreamNode | null): StreamNode {
  return { value, next: null, thunk };
}

function streamTail(node: StreamNode): StreamNode | null {
  if (node.thunk !== undefined) {
    node.next = node.thunk();
    node.thunk = undefined;
  }
  return node.next;
}

/** Lazy incremental `front ++ reverse(rear) ++ acc`, requiring `|rear| === |front| + 1`. */
function rotate(front: StreamNode | null, rear: ListNode, acc: StreamNode | null): StreamNode {
  if (front === null) return streamCons(rear.value, acc);
  const nextRear = rear.next as ListNode;
  const nextAcc = streamCons(rear.value, acc);
  return streamLazy(front.value, () => rotate(streamTail(front), nextRear, nextAcc));
}

function execQueue(
  front: StreamNode | null,
  rear: ListNode | null,
  schedule: StreamNode | null,
): TokenQueue {
  if (schedule !== null) return { front, rear, schedule: streamTail(schedule) };
  if (rear === null) return EMPTY_QUEUE;
  const rotated = rotate(front, rear, null);
  return { front: rotated, rear: null, schedule: rotated };
}

function enqueueToken(queue: TokenQueue, value: MatchedToken): TokenQueue {
  return execQueue(queue.front, { value, next: queue.rear }, queue.schedule);
}

function dequeueToken(queue: TokenQueue): TokenQueue {
  return execQueue(streamTail(queue.front as StreamNode), queue.rear, queue.schedule);
}

function asciiLower(codePoint: number): number {
  return codePoint >= 65 && codePoint <= 90 ? codePoint + 32 : codePoint;
}

function isHighSurrogate(codeUnit: number): boolean {
  return codeUnit >= 0xd800 && codeUnit <= 0xdbff;
}

function isLowSurrogate(codeUnit: number): boolean {
  return codeUnit >= 0xdc00 && codeUnit <= 0xdfff;
}

function isLineBreak(codePoint: number): boolean {
  return codePoint === 0x0a || codePoint === 0x0d || codePoint === 0x2028 || codePoint === 0x2029;
}

function isNonspacingMark(char: string, codePoint: number): boolean {
  return codePoint >= FIRST_NONSPACING_MARK && NONSPACING_MARK_RE.test(char);
}

function classifyAscii(codePoint: number): TokenKind {
  if (codePoint === 0x20 || (codePoint >= 0x09 && codePoint <= 0x0d)) return TOKEN_SPACE;
  if (codePoint === 0x2d) return TOKEN_DASH;
  if (codePoint === 0x22 || codePoint === 0x27 || codePoint === 0x60) return TOKEN_QUOTE;
  return TOKEN_CHAR;
}

function classifyCodePoint(char: string, codePoint: number): TokenKind {
  if (codePoint < 0x80) return classifyAscii(codePoint);
  if (isWhitespace(char)) return TOKEN_SPACE;
  if (isDashCodePoint(codePoint)) return TOKEN_DASH;
  if (isQuoteCodePoint(codePoint)) return TOKEN_QUOTE;
  return TOKEN_CHAR;
}

/**
 * NFD-decompose a single non-`\p{Mn}` code point and invoke `visit` for each
 * remaining non-`\p{Mn}` code point. Operating per code point keeps NFD O(1)
 * even when an input contains long runs of combining marks.
 */
function forEachNormalizedPart(
  char: string,
  codePoint: number,
  visit: (kind: TokenKind, partCodePoint: number, part: string) => void,
): void {
  const nfd = char.normalize('NFD');
  if (nfd === char) {
    visit(classifyCodePoint(char, codePoint), codePoint, char);
    return;
  }
  for (let i = 0; i < nfd.length; ) {
    const partCodePoint = nfd.codePointAt(i) as number;
    const step = partCodePoint > 0xffff ? 2 : 1;
    const part = step === 1 ? (nfd[i] as string) : nfd.slice(i, i + 2);
    i += step;
    if (isNonspacingMark(part, partCodePoint)) continue;
    visit(classifyCodePoint(part, partCodePoint), partCodePoint, part);
  }
}

function getLiteral(token: SearchToken): RegExp {
  if (token.literal === undefined) {
    token.literal = new RegExp(`^\\u{${token.codePoint.toString(16)}}$`, 'iu');
  }
  return token.literal;
}

function matchesToken(
  expected: SearchToken,
  kind: TokenKind,
  actualCodePoint: number,
  actualChar: string,
): boolean {
  if (expected.kind !== kind) return false;
  if (kind !== TOKEN_CHAR) return true;
  if (expected.codePoint === actualCodePoint) return true;
  if (expected.codePoint < 128 && actualCodePoint < 128) {
    return expected.codePoint === asciiLower(actualCodePoint);
  }
  return getLiteral(expected).test(actualChar);
}

const FLATTEN_MIN_LENGTH = 64;
const FLATTEN_STEP_FLOOR = 4096;
const FLATTEN_CHUNK_SIZE = 8192;

/** Materializes a flat string so long per-character appends do not retain rope trees. */
function flattenString(value: string): string {
  const length = value.length;
  if (length <= FLATTEN_MIN_LENGTH) return value;
  const parts: string[] = [];
  for (let i = 0; i < length; i += FLATTEN_CHUNK_SIZE) {
    const end = Math.min(i + FLATTEN_CHUNK_SIZE, length);
    const codes = new Array<number>(end - i);
    for (let j = i; j < end; j++) codes[j - i] = value.charCodeAt(j);
    parts.push(String.fromCharCode(...codes));
  }
  return parts.length === 1 ? (parts[0] as string) : parts.join('');
}

function appendCapped(current: string, addition: string, limit: number): string {
  if (addition.length === 0 || current.length >= limit) return current;
  const remaining = limit - current.length;
  const next =
    addition.length <= remaining ? current + addition : current + addition.slice(0, remaining);
  if (
    next.length === limit ||
    (next.length >= FLATTEN_STEP_FLOOR && Math.clz32(current.length) !== Math.clz32(next.length))
  ) {
    return flattenString(next);
  }
  return next;
}

/**
 * Returns true when `needle` retains at least one searchable token after
 * trimming whitespace and stripping Unicode nonspacing marks (`\p{Mn}`).
 */
export function hasSearchableFind(needle: string): boolean {
  for (let i = 0; i < needle.length; ) {
    const codePoint = needle.codePointAt(i) as number;
    const step = codePoint > 0xffff ? 2 : 1;
    const char = step === 1 ? (needle[i] as string) : needle.slice(i, i + 2);
    if (!isWhitespace(char) && !isNonspacingMark(char, codePoint)) return true;
    i += step;
  }
  return false;
}

/** Fold `needle` (trimmed) with the same run-collapsing rules the stream uses. */
function foldNeedle(needle: string): SearchToken[] {
  const trimmed = needle.trim();
  if (trimmed.length === 0) return [];
  const tokens: SearchToken[] = [];
  let run: RunKind = RUN_NONE;
  let wsHasBreak = false;
  let wsAfterDash = false;

  const push = (kind: TokenKind, codePoint: number, char: string): void => {
    if (kind === TOKEN_SPACE) {
      const hasBreak = isLineBreak(codePoint);
      if (run === RUN_WS) {
        if (hasBreak) wsHasBreak = true;
      } else {
        wsAfterDash = run === RUN_DASH;
        wsHasBreak = hasBreak;
        run = RUN_WS;
      }
      return;
    }
    if (run === RUN_WS) {
      const dropWs = wsHasBreak && (wsAfterDash || kind === TOKEN_DASH);
      if (!dropWs) {
        tokens.push({ kind: TOKEN_SPACE, codePoint: 0x20, char: ' ', literal: undefined });
      } else if (wsAfterDash && kind === TOKEN_DASH) {
        run = RUN_DASH;
        return;
      }
      run = RUN_NONE;
    }
    if (kind === TOKEN_DASH) {
      if (run === RUN_DASH) return;
      run = RUN_DASH;
      tokens.push({ kind: TOKEN_DASH, codePoint: 0x2d, char: '-', literal: undefined });
      return;
    }
    if (kind === TOKEN_QUOTE) {
      if (run === RUN_QUOTE) return;
      run = RUN_QUOTE;
      tokens.push({ kind: TOKEN_QUOTE, codePoint: 0x22, char: '"', literal: undefined });
      return;
    }
    run = RUN_NONE;
    tokens.push({
      kind: TOKEN_CHAR,
      codePoint: asciiLower(codePoint),
      char,
      literal: undefined,
    });
  };

  for (let i = 0; i < trimmed.length; ) {
    const codePoint = trimmed.codePointAt(i) as number;
    const step = codePoint > 0xffff ? 2 : 1;
    if (codePoint < 0x80) {
      push(classifyAscii(codePoint), codePoint, trimmed[i] as string);
    } else {
      const char = step === 1 ? (trimmed[i] as string) : trimmed.slice(i, i + 2);
      if (!isNonspacingMark(char, codePoint)) {
        forEachNormalizedPart(char, codePoint, push);
      }
    }
    i += step;
  }

  let head = 0;
  while (head < tokens.length && tokens[head]?.kind === TOKEN_SPACE) head++;
  let tail = tokens.length;
  while (tail > head && tokens[tail - 1]?.kind === TOKEN_SPACE) tail--;
  return head === 0 && tail === tokens.length ? tokens : tokens.slice(head, tail);
}

/**
 * Search the extracted text with KMP over folded tokens while retaining the
 * matched window verbatim in original UTF-16 code units.
 *
 * Throws `ValidationError` (`invalid_arguments`) when `needle` folds to empty.
 */
export class DocumentSearch {
  private readonly pattern: SearchToken[];
  private readonly fallback: number[];
  private state: SearchState = {
    matched: 0,
    offset: undefined,
    pending: '',
    queue: EMPTY_QUEUE,
    run: RUN_NONE,
    tailRaw: '',
    tailStart: 0,
    text: '',
    wsAfterDash: false,
    wsHasBreak: false,
    wsRaw: '',
    wsStart: 0,
  };

  constructor(
    needle: string,
    private readonly start: number,
    private readonly limit: number,
  ) {
    this.pattern = foldNeedle(needle);
    if (this.pattern.length === 0) {
      throw validationError(
        'find must contain at least one searchable character after folding whitespace and combining marks.',
        { field: 'find', reason: 'invalid_arguments', retryable: false },
      );
    }
    this.fallback = [0];
    for (let i = 1, prefix = 0; i < this.pattern.length; i++) {
      const token = this.pattern[i] as SearchToken;
      prefix = this.advance(prefix, token.kind, token.codePoint, token.char);
      this.fallback.push(prefix);
    }
  }

  /** Strings and the real-time queue share structure without mutating saved snapshots. */
  mark(): Readonly<SearchState> {
    return { ...this.state };
  }

  restore(state: Readonly<SearchState>): void {
    this.state = { ...state };
  }

  append(source: string, from: number, to: number, offset: number): void {
    if (from === to) return;
    const state = this.state;
    if (state.pending) {
      const paired = isLowSurrogate(source.charCodeAt(from));
      const pendingChar = paired ? state.pending + (source[from] as string) : state.pending;
      state.pending = '';
      if (state.offset === undefined) {
        this.acceptChar(pendingChar, offset - 1);
      } else {
        state.text = appendCapped(state.text, pendingChar, this.limit);
      }
      if (paired) {
        from++;
        offset++;
      }
    }
    if (state.offset === undefined) {
      const first = this.pattern[0] as SearchToken;
      while (from < to) {
        const codeUnit = source.charCodeAt(from);
        if (codeUnit < 0x80) {
          const kind = classifyAscii(codeUnit);
          if (
            kind === TOKEN_CHAR &&
            state.run === RUN_NONE &&
            state.matched === 0 &&
            (first.kind !== TOKEN_CHAR ||
              (first.codePoint < 128 && asciiLower(codeUnit) !== first.codePoint))
          ) {
            from++;
            offset++;
            continue;
          }
          const char = source[from] as string;
          this.feedAtomic(kind, codeUnit, char, offset, char, char);
          from++;
          offset++;
          if (state.offset !== undefined) break;
          continue;
        }
        if (isHighSurrogate(codeUnit)) {
          if (from + 1 === to) {
            state.pending = source[from] as string;
            return;
          }
          if (isLowSurrogate(source.charCodeAt(from + 1))) {
            this.acceptChar(source.slice(from, from + 2), offset);
            from += 2;
            offset += 2;
            if (state.offset !== undefined) break;
            continue;
          }
        }
        this.acceptChar(source[from] as string, offset);
        from++;
        offset++;
        if (state.offset !== undefined) break;
      }
    }
    const remaining = this.limit - state.text.length;
    if (state.offset !== undefined && remaining > 0) {
      state.text += source.slice(from, Math.min(from + remaining, to));
    }
  }

  finish(totalCharacters: number): { offset: number; text: string } | undefined {
    if (this.state.pending) {
      const pending = this.state.pending;
      this.state.pending = '';
      if (this.state.offset === undefined) {
        this.acceptChar(pending, totalCharacters - 1);
      } else {
        this.state.text = appendCapped(this.state.text, pending, this.limit);
      }
    }
    const { offset, text } = this.state;
    if (offset === undefined) return;
    return { offset, text: text.slice(0, Math.max(0, totalCharacters - offset)) };
  }

  private advance(prefix: number, kind: TokenKind, codePoint: number, char: string): number {
    while (!matchesToken(this.pattern[prefix] as SearchToken, kind, codePoint, char)) {
      if (prefix === 0) return 0;
      prefix = this.fallback[prefix - 1] as number;
    }
    return prefix + 1;
  }

  private acceptChar(char: string, offset: number): void {
    const codePoint = char.codePointAt(0) as number;
    if (codePoint < 0x80) {
      this.feedAtomic(classifyAscii(codePoint), codePoint, char, offset, char, char);
      return;
    }
    if (isNonspacingMark(char, codePoint)) {
      const state = this.state;
      if (state.matched > 0) {
        if (state.run === RUN_WS) {
          state.wsRaw = appendCapped(state.wsRaw, char, this.limit);
        } else {
          state.tailRaw = appendCapped(state.tailRaw, char, this.limit);
        }
      }
      return;
    }
    let firstPart = true;
    forEachNormalizedPart(char, codePoint, (kind, partCodePoint, part) => {
      if (this.state.offset !== undefined) return;
      this.feedAtomic(kind, partCodePoint, part, offset, firstPart ? char : '', char);
      firstPart = false;
    });
  }

  private feedAtomic(
    kind: TokenKind,
    codePoint: number,
    char: string,
    offset: number,
    raw: string,
    sourceRaw: string,
  ): void {
    const state = this.state;
    if (kind === TOKEN_SPACE) {
      const hasBreak = isLineBreak(codePoint);
      if (state.run === RUN_WS) {
        if (hasBreak) state.wsHasBreak = true;
        if (state.matched > 0) state.wsRaw = appendCapped(state.wsRaw, raw, this.limit);
      } else {
        state.wsAfterDash = state.run === RUN_DASH;
        state.wsHasBreak = hasBreak;
        state.wsStart = offset;
        state.wsRaw = state.matched > 0 ? appendCapped('', raw, this.limit) : '';
        state.run = RUN_WS;
      }
      return;
    }
    if (state.run === RUN_WS) {
      const dropWs = state.wsHasBreak && (state.wsAfterDash || kind === TOKEN_DASH);
      const wsRaw = state.wsRaw;
      const wsStart = state.wsStart;
      const wsAfterDash = state.wsAfterDash;
      state.wsRaw = '';
      if (dropWs) {
        if (state.matched > 0) state.tailRaw = appendCapped(state.tailRaw, wsRaw, this.limit);
        if (wsAfterDash && kind === TOKEN_DASH) {
          if (state.matched > 0) state.tailRaw = appendCapped(state.tailRaw, raw, this.limit);
          state.run = RUN_DASH;
          return;
        }
      } else {
        state.run = RUN_NONE;
        this.emitToken(TOKEN_SPACE, 0x20, ' ', wsStart, wsRaw, wsRaw);
      }
      state.run = RUN_NONE;
    }
    if (kind === TOKEN_DASH) {
      if (state.run === RUN_DASH) {
        if (state.matched > 0) state.tailRaw = appendCapped(state.tailRaw, raw, this.limit);
        return;
      }
      state.run = RUN_DASH;
      this.emitToken(TOKEN_DASH, 0x2d, '-', offset, raw, sourceRaw);
      return;
    }
    if (kind === TOKEN_QUOTE) {
      if (state.run === RUN_QUOTE) {
        if (state.matched > 0) state.tailRaw = appendCapped(state.tailRaw, raw, this.limit);
        return;
      }
      state.run = RUN_QUOTE;
      this.emitToken(TOKEN_QUOTE, 0x22, '"', offset, raw, sourceRaw);
      return;
    }
    state.run = RUN_NONE;
    this.emitToken(TOKEN_CHAR, codePoint, char, offset, raw, sourceRaw);
  }

  private emitToken(
    kind: TokenKind,
    codePoint: number,
    char: string,
    start: number,
    raw: string,
    sourceRaw: string,
  ): void {
    /** Run continuity is tracked from offset 0 above; tokens starting before `start` cannot open a match. */
    if (start < this.start) return;
    const state = this.state;
    const oldMatched = state.matched;
    const nextMatched = this.advance(oldMatched, kind, codePoint, char);
    if (nextMatched === 0) {
      if (oldMatched > 0) {
        state.queue = EMPTY_QUEUE;
        state.tailRaw = '';
        state.tailStart = 0;
        state.matched = 0;
      }
      return;
    }
    if (nextMatched === 1) {
      state.queue = EMPTY_QUEUE;
      state.tailStart = start;
      state.tailRaw = appendCapped('', raw.length > 0 ? raw : sourceRaw, this.limit);
      state.matched = 1;
    } else {
      let queue = enqueueToken(state.queue, {
        start: state.tailStart,
        raw: flattenString(state.tailRaw),
      });
      const drop = oldMatched - (nextMatched - 1);
      for (let i = 0; i < drop; i++) queue = dequeueToken(queue);
      state.queue = queue;
      state.tailStart = start;
      state.tailRaw = appendCapped('', raw, this.limit);
      state.matched = nextMatched;
    }
    if (nextMatched === this.pattern.length) {
      if (nextMatched === 1) {
        state.offset = state.tailStart;
        state.text = state.tailRaw;
      } else {
        let queue = state.queue;
        state.offset = (queue.front as StreamNode).value.start;
        let text = '';
        while (queue.front !== null && text.length < this.limit) {
          text = appendCapped(text, queue.front.value.raw, this.limit);
          queue = dequeueToken(queue);
        }
        state.text = appendCapped(text, state.tailRaw, this.limit);
      }
      state.queue = EMPTY_QUEUE;
      state.tailRaw = '';
      state.wsRaw = '';
    }
  }
}
