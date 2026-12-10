/**
 * @fileoverview A rewindable literal search over the extracted document text.
 * @module services/congress-documents/document-search
 */

interface SearchState {
  matched: number;
  offset: number | undefined;
  pending: string;
  previous: string;
  recent: string;
  text: string;
}

interface SearchCharacter {
  codePoint: number;
  literal: RegExp;
}

function asciiLower(codePoint: number): number {
  return codePoint >= 65 && codePoint <= 90 ? codePoint + 32 : codePoint;
}

function matches(expected: SearchCharacter, actual: string): boolean {
  const codePoint = actual.charCodeAt(0);
  if (expected.codePoint < 128 && codePoint < 128) {
    return expected.codePoint === asciiLower(codePoint);
  }
  return expected.literal.test(actual);
}

function isHighSurrogate(codeUnit: number): boolean {
  return codeUnit >= 0xd800 && codeUnit <= 0xdbff;
}

function isLowSurrogate(codeUnit: number): boolean {
  return codeUnit >= 0xdc00 && codeUnit <= 0xdfff;
}

/** Search the final text with KMP and retain the match window in its original casing. */
export class DocumentSearch {
  private readonly pattern: SearchCharacter[];
  private readonly fallback: number[];
  private state: SearchState = {
    matched: 0,
    previous: '',
    recent: '',
    pending: '',
    offset: undefined,
    text: '',
  };

  constructor(
    private readonly needle: string,
    private readonly start: number,
    private readonly limit: number,
  ) {
    const characters = Array.from(needle);
    this.pattern = characters.map((character) => {
      const codePoint = character.codePointAt(0) as number;
      return {
        codePoint: asciiLower(codePoint),
        literal: new RegExp(`\\u{${codePoint.toString(16)}}`, 'iu'),
      };
    });
    this.fallback = [0];
    for (let i = 1, prefix = 0; i < characters.length; i++) {
      prefix = this.advance(prefix, characters[i] as string);
      this.fallback.push(prefix);
    }
  }

  /** String snapshots share their contents and are never written through. */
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
      this.accept(paired ? state.pending + (source[from] as string) : state.pending, offset - 1);
      state.pending = '';
      if (paired) {
        from++;
        offset++;
      }
    }
    if (state.offset === undefined) {
      while (from < to) {
        const character = source[from] as string;
        if (isHighSurrogate(character.charCodeAt(0))) {
          if (from + 1 === to) {
            state.pending = character;
            return;
          }
          if (isLowSurrogate(source.charCodeAt(from + 1))) {
            this.accept(source.slice(from, from + 2), offset);
            from += 2;
            offset += 2;
            if (state.offset !== undefined) break;
            continue;
          }
        }
        this.accept(character, offset++);
        from++;
        if (state.offset !== undefined) break;
      }
    }
    const remaining = this.limit - state.text.length;
    if (state.offset !== undefined && remaining > 0) {
      state.text += source.slice(from, Math.min(from + remaining, to));
    }
  }

  finish(totalCharacters: number): { offset: number; text: string } | undefined {
    if (this.state.pending) this.accept(this.state.pending, totalCharacters - 1);
    const { offset, text } = this.state;
    if (offset === undefined) return;
    return { offset, text: text.slice(0, totalCharacters - offset) };
  }

  private advance(prefix: number, character: string): number {
    while (!matches(this.pattern[prefix] as SearchCharacter, character)) {
      if (prefix === 0) return 0;
      prefix = this.fallback[prefix - 1] as number;
    }
    return prefix + 1;
  }

  private accept(character: string, offset: number): void {
    if (offset < this.start) return;
    const state = this.state;
    state.matched = this.advance(state.matched, character);
    /**
     * Keep up to two needle-sized runs. Rotating whole strings keeps mark/restore
     * constant-size and avoids sliding or copying a suffix on each character.
     */
    if (state.recent.length >= this.needle.length) {
      state.previous = state.recent;
      state.recent = '';
    }
    state.recent += character;
    if (state.matched === this.pattern.length) {
      const retained = (state.previous + state.recent).slice(-this.needle.length);
      state.offset = offset + character.length - retained.length;
      state.text = retained.slice(0, this.limit);
    }
  }
}
