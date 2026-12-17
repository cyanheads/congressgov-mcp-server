/**
 * @fileoverview Tests for shared tool-helpers — normalizeOptionalString, validateIsoDateTime,
 * numericIdentifier/toIdentifierNumber, lawNumberIdentifier/toLawNumber,
 * validateDateTimeRange, buildEffectiveQuery, notifyIfNoMatches, addNotice, noticeIgnoredInputs,
 * noticeOmittedWords.
 * @module tests/mcp-server/tools/tool-helpers.test
 */

import { z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext, getEnrichment } from '@cyanheads/mcp-ts-core/testing';
import { describe, expect, it } from 'vitest';
import {
  addNotice,
  buildEffectiveQuery,
  congressErrorContracts,
  DEFAULT_BILL_SUMMARIES_TEXT_CHARACTERS,
  documentErrorContracts,
  identityErrorContracts,
  invalidDateRangeErrorContract,
  invalidFilterErrorContract,
  lawNumberIdentifier,
  missingIdentityErrorContract,
  missingScopeErrorContract,
  normalizeOptionalString,
  noticeIgnoredInputs,
  noticeOmittedWords,
  notifyIfNoMatches,
  numericIdentifier,
  parseCalendarDate,
  toIdentifierNumber,
  toLawNumber,
  validateDateTimeRange,
  validateIsoDateTime,
} from '@/mcp-server/tools/tool-helpers.js';

function catchError(fn: () => unknown): McpError {
  try {
    fn();
  } catch (error) {
    if (error instanceof McpError) return error;
    throw error;
  }
  throw new Error('Expected function to throw McpError');
}

describe('normalizeOptionalString', () => {
  it('returns undefined for undefined input', () => {
    expect(normalizeOptionalString(undefined)).toBeUndefined();
  });

  it('returns undefined for empty string', () => {
    expect(normalizeOptionalString('')).toBeUndefined();
  });

  it('returns undefined for whitespace-only string', () => {
    expect(normalizeOptionalString('   ')).toBeUndefined();
  });

  it('trims and returns non-empty string', () => {
    expect(normalizeOptionalString('  hello  ')).toBe('hello');
  });

  it('returns value unchanged when no surrounding whitespace', () => {
    expect(normalizeOptionalString('value')).toBe('value');
  });
});

describe('validateIsoDateTime', () => {
  it('returns undefined when value is undefined or blank after normalizeOptionalString', () => {
    expect(validateIsoDateTime(undefined, 'fromDateTime')).toBeUndefined();
    expect(validateIsoDateTime(undefined, 'toDateTime')).toBeUndefined();
    expect(validateIsoDateTime(normalizeOptionalString(''), 'fromDateTime')).toBeUndefined();
    expect(validateIsoDateTime(normalizeOptionalString('   '), 'toDateTime')).toBeUndefined();
    expect(validateIsoDateTime(normalizeOptionalString('\t\n'), 'fromDateTime')).toBeUndefined();
  });

  it('accepts well-formed ISO 8601 datetime strings (including trimmed via normalizeOptionalString)', () => {
    expect(validateIsoDateTime('2026-01-15T00:00:00Z', 'fromDateTime')).toBe(
      '2026-01-15T00:00:00Z',
    );
    expect(validateIsoDateTime('2023-12-31T23:59:59Z', 'toDateTime')).toBe('2023-12-31T23:59:59Z');
    expect(
      validateIsoDateTime(normalizeOptionalString('  2026-12-10T00:00:00Z  '), 'fromDateTime'),
    ).toBe('2026-12-10T00:00:00Z');
  });

  it('expands plain YYYY-MM-DD dates to start/end of UTC day', () => {
    expect(validateIsoDateTime('2026-12-10', 'fromDateTime')).toBe('2026-12-10T00:00:00Z');
    expect(validateIsoDateTime('2026-12-10', 'toDateTime')).toBe('2026-12-10T23:59:59Z');
    expect(validateIsoDateTime(normalizeOptionalString('  2026-12-10  '), 'fromDateTime')).toBe(
      '2026-12-10T00:00:00Z',
    );
    expect(validateIsoDateTime(normalizeOptionalString('  2026-12-10  '), 'toDateTime')).toBe(
      '2026-12-10T23:59:59Z',
    );
    expect(validateIsoDateTime('2024-02-29', 'fromDateTime')).toBe('2024-02-29T00:00:00Z');
    expect(validateIsoDateTime('2024-02-29', 'toDateTime')).toBe('2024-02-29T23:59:59Z');
  });

  it.each([
    '2026-01-15T00:00:00+05:00',
    '2026-12-10T00:00:00.000Z',
    '2026-12-10t00:00:00z',
    '2026-12-10T00:00:00',
    '2026-12-10 00:00:00Z',
    '2026-12-10T00:00Z',
    '2026-12',
    '2026',
    '2026-1-5',
    '2026/12/10',
    '2026-12-10Z',
    '0050-01-01',
    '2026-02-29',
    '2026-02-30',
    '2026-04-31',
    '2026-13-01',
    '2026-00-10',
    '2026-01-00',
    '  2026-12-10  ',
    'not-a-date',
  ])('rejects %j with invalid_date_range, both forms named, and raw value intact', (value) => {
    const error = catchError(() => validateIsoDateTime(value, 'fromDateTime'));
    expect(error.code).toBe(JsonRpcErrorCode.ValidationError);
    expect(error.message).toBe(
      `'fromDateTime' must be an ISO 8601 date (2026-05-01) or date-time (2026-05-01T00:00:00Z). Got: ${value}`,
    );
    expect(error.data).toEqual({
      reason: 'invalid_date_range',
      retryable: false,
      field: 'fromDateTime',
      value,
    });
  });

  it('includes the field name and bad value in the error message', () => {
    const error = catchError(() => validateIsoDateTime('bad-date', 'toDateTime'));
    expect(error.message).toContain('toDateTime');
    expect(error.message).toContain('Got: bad-date');
  });

  it('rejects injection-like strings without crashing', () => {
    const injection = "2026-01-01'; DROP TABLE bills; --";
    expect(() => validateIsoDateTime(injection, 'fromDateTime')).toThrow(/ISO 8601/);
  });

  it('rejects very long strings (oversized input)', () => {
    const oversized = `2026-01-15T00:00:00Z${'x'.repeat(5000)}`;
    expect(() => validateIsoDateTime(oversized, 'fromDateTime')).toThrow(/ISO 8601/);
  });

  // ── Calendar validity (shape matches but the date is impossible) — #35 ──────

  it('accepts a real leap-day datetime', () => {
    expect(validateIsoDateTime('2024-02-29T12:00:00Z', 'fromDateTime')).toBe(
      '2024-02-29T12:00:00Z',
    );
  });

  it('rejects February 30 even with a valid time component', () => {
    expect(() => validateIsoDateTime('2023-02-30T00:00:00Z', 'fromDateTime')).toThrow(/ISO 8601/);
  });

  it('rejects month 13', () => {
    expect(() => validateIsoDateTime('2023-13-01T00:00:00Z', 'fromDateTime')).toThrow(/ISO 8601/);
  });

  it('rejects February 29 in a non-leap year', () => {
    expect(() => validateIsoDateTime('2023-02-29T00:00:00Z', 'toDateTime')).toThrow(/ISO 8601/);
  });

  it('rejects day 00 and month 00', () => {
    expect(() => validateIsoDateTime('2023-01-00T00:00:00Z', 'fromDateTime')).toThrow(/ISO 8601/);
    expect(() => validateIsoDateTime('2023-00-15T00:00:00Z', 'fromDateTime')).toThrow(/ISO 8601/);
  });

  it('rejects impossible time components (hour 25, minute 60, second 60)', () => {
    expect(() => validateIsoDateTime('2023-05-01T25:00:00Z', 'fromDateTime')).toThrow(/ISO 8601/);
    expect(() => validateIsoDateTime('2023-05-01T00:60:00Z', 'fromDateTime')).toThrow(/ISO 8601/);
    expect(() => validateIsoDateTime('2023-05-01T00:00:60Z', 'fromDateTime')).toThrow(/ISO 8601/);
  });
});

describe('numericIdentifier / toIdentifierNumber', () => {
  const schema = numericIdentifier('Test identifier.');

  it('accepts a positive integer', () => {
    expect(schema.parse(9479)).toBe(9479);
  });

  it('accepts a digit string, including zero-padded', () => {
    expect(schema.parse('9479')).toBe('9479');
    expect(schema.parse('0009479')).toBe('0009479');
  });

  it.each(['abc', '12a', '9479x', '94.5', '-5', '+5', '0', '000', '', '   ', ' 9479 ', '1e3'])(
    'rejects %o',
    (value) => {
      expect(() => schema.parse(value)).toThrow();
    },
  );

  it.each([0, -5, 1.5])('rejects the non-positive-integer number %o', (value) => {
    expect(() => schema.parse(value)).toThrow();
  });

  it('emits a JSON-Schema-serializable union (no transform)', () => {
    const json = z.toJSONSchema(schema) as { anyOf?: Array<Record<string, unknown>> };
    expect(json.anyOf).toHaveLength(2);
    expect(json.anyOf?.map((variant) => variant.type)).toEqual(['integer', 'string']);
  });

  it('normalizes both forms to a number', () => {
    expect(toIdentifierNumber(9479)).toBe(9479);
    expect(toIdentifierNumber('9479')).toBe(9479);
    expect(toIdentifierNumber('0009479')).toBe(9479);
  });
});

describe('lawNumberIdentifier / toLawNumber', () => {
  const schema = lawNumberIdentifier('Test law number.');

  it('accepts a positive integer', () => {
    expect(schema.parse(90)).toBe(90);
  });

  it('accepts a digit string, including zero-padded', () => {
    expect(schema.parse('90')).toBe('90');
    expect(schema.parse('0090')).toBe('0090');
  });

  it('accepts the compound citation form list rows carry', () => {
    expect(schema.parse('118-90')).toBe('118-90');
  });

  it.each([
    ['prefix with no law number', '118-'],
    ['law number with a bare hyphen prefix', '-90'],
    ['zero law number in a citation', '118-0'],
    ['a three-part citation', '118-90-1'],
    ['an en-dash citation', '118–90'],
    ['non-numeric', 'abc'],
    ['digits with a trailing letter', '90x'],
    ['decimal', '9.5'],
    ['negative', '-5'],
    ['zero', '0'],
    ['empty', ''],
    ['whitespace-only', '   '],
    ['padded digits', ' 90 '],
    ['scientific notation', '1e3'],
    ['hexadecimal', '0x10'],
  ])('rejects %s', (_label, value) => {
    expect(() => schema.parse(value)).toThrow();
  });

  it.each([0, -5, 1.5])('rejects the non-positive-integer number %o', (value) => {
    expect(() => schema.parse(value)).toThrow();
  });

  it('emits a JSON-Schema-serializable union (no transform)', () => {
    const json = z.toJSONSchema(schema) as { anyOf?: Array<Record<string, unknown>> };
    expect(json.anyOf).toHaveLength(2);
    expect(json.anyOf?.map((variant) => variant.type)).toEqual(['integer', 'string']);
  });

  it('normalizes every accepted form to the bare law number', () => {
    expect(toLawNumber(90, 118, 'pub')).toBe(90);
    expect(toLawNumber('90', 118, 'pub')).toBe(90);
    expect(toLawNumber('0090', 118, 'pub')).toBe(90);
    expect(toLawNumber('118-90', 118, 'pub')).toBe(90);
  });

  it('rejects a citation whose congress contradicts the congress input', () => {
    expect(() => toLawNumber('119-90', 118, 'pub')).toThrow(/119/);
    expect(() => toLawNumber('119-90', 118, 'pub')).toThrow(/congress=118/);
  });

  it('names both recovery paths and carries conflicting_identity on congress mismatch', () => {
    const error = catchError(() => toLawNumber('119-90', 118, 'pub'));
    expect(error.code).toBe(JsonRpcErrorCode.ValidationError);
    expect(error.message).toBe(
      "Law citation '119-90' is from congress 119, but congress=118 was supplied. Pass congress=119, or drop the prefix and pass lawNumber=90.",
    );
    expect(error.data).toEqual({
      reason: 'conflicting_identity',
      retryable: false,
      field: 'lawNumber',
      lawNumber: '119-90',
      congress: 118,
    });
  });

  it('carries conflicting_identity and existing data fields on lawType mismatch', () => {
    const error = catchError(() => toLawNumber('Pvt. L. No. 119-1', 118, 'pub'));
    expect(error.code).toBe(JsonRpcErrorCode.ValidationError);
    expect(error.message).toBe(
      "Law citation 'Pvt. L. No. 119-1' names law type priv in congress 119, but lawType=pub and congress=118 were supplied. Pass lawType=priv and congress=119 to retrieve the cited law.",
    );
    expect(error.data).toEqual({
      reason: 'conflicting_identity',
      retryable: false,
      field: 'lawNumber',
      lawNumber: 'Pvt. L. No. 119-1',
      lawType: 'pub',
      congress: 118,
      citedLawType: 'priv',
      citedCongress: 119,
    });
  });
});

describe('validateDateTimeRange', () => {
  const EARLY = '2026-08-01T00:00:00Z';
  const LATE = '2026-08-11T00:00:00Z';

  it('accepts an ordered range', () => {
    expect(() => validateDateTimeRange(EARLY, LATE)).not.toThrow();
  });

  it('accepts a zero-width range (from === to)', () => {
    expect(() => validateDateTimeRange(EARLY, EARLY)).not.toThrow();
  });

  it('accepts fromDateTime alone', () => {
    expect(() => validateDateTimeRange(EARLY, undefined)).not.toThrow();
  });

  it('accepts toDateTime alone', () => {
    expect(() => validateDateTimeRange(undefined, LATE)).not.toThrow();
  });

  it('accepts both bounds absent', () => {
    expect(() => validateDateTimeRange(undefined, undefined)).not.toThrow();
  });

  it('rejects a reversed range', () => {
    expect(() => validateDateTimeRange(LATE, EARLY)).toThrow(/earlier than or equal to/);
  });

  it('rejects a range reversed by only one second', () => {
    expect(() => validateDateTimeRange('2026-08-01T00:00:01Z', '2026-08-01T00:00:00Z')).toThrow(
      /earlier than or equal to/,
    );
  });

  it('names both bounds and carries invalid_date_range with retryable false', () => {
    const error = catchError(() => validateDateTimeRange(LATE, EARLY));
    expect(error.code).toBe(JsonRpcErrorCode.ValidationError);
    expect(error.message).toBe(
      `'fromDateTime' must be earlier than or equal to 'toDateTime'. Got fromDateTime=${LATE}, toDateTime=${EARLY}. Swap the two bounds or widen the range.`,
    );
    expect(error.data).toEqual({
      reason: 'invalid_date_range',
      retryable: false,
      field: 'fromDateTime',
      fromDateTime: LATE,
      toDateTime: EARLY,
    });
  });

  it('compares expanded plain-date and mixed pairs accurately', () => {
    const expand = (from: string, to: string) =>
      [validateIsoDateTime(from, 'fromDateTime'), validateIsoDateTime(to, 'toDateTime')] as const;
    expect(() => validateDateTimeRange(...expand('2026-12-10', '2026-12-10'))).not.toThrow();
    expect(() =>
      validateDateTimeRange(...expand('2026-12-10', '2026-12-10T12:00:00Z')),
    ).not.toThrow();
    expect(() =>
      validateDateTimeRange(...expand('2026-12-10T12:00:00Z', '2026-12-10')),
    ).not.toThrow();
    expect(() => validateDateTimeRange(...expand('2026-12-11', '2026-12-10'))).toThrow(
      /earlier than or equal to/,
    );
    expect(() => validateDateTimeRange(...expand('2026-12-11', '2026-12-10T23:59:59Z'))).toThrow(
      /earlier than or equal to/,
    );
  });
});

describe('buildEffectiveQuery', () => {
  it('returns scope alone when no filters are provided', () => {
    expect(buildEffectiveQuery('bills')).toBe('bills');
  });

  it('returns scope alone when filters is empty object', () => {
    expect(buildEffectiveQuery('bills', {})).toBe('bills');
  });

  it('appends non-empty filter values in (key=val) format', () => {
    const result = buildEffectiveQuery('bills', { congress: 118, billType: 'hr' });
    expect(result).toBe('bills (congress=118, billType=hr)');
  });

  it('omits undefined filter values', () => {
    const result = buildEffectiveQuery('members', { congress: undefined, stateCode: 'CA' });
    expect(result).toBe('members (stateCode=CA)');
  });

  it('omits null filter values', () => {
    const result = buildEffectiveQuery('members', { congress: null, stateCode: 'TX' });
    expect(result).toBe('members (stateCode=TX)');
  });

  it('omits empty-string filter values', () => {
    const result = buildEffectiveQuery('bills', { congress: 118, billType: '' });
    expect(result).toBe('bills (congress=118)');
  });

  it('returns scope alone when all filters are empty/null/undefined', () => {
    const result = buildEffectiveQuery('bills', { a: undefined, b: null, c: '' });
    expect(result).toBe('bills');
  });

  it('handles boolean false as a valid filter value', () => {
    const result = buildEffectiveQuery('members', { currentMember: false });
    expect(result).toBe('members (currentMember=false)');
  });

  it('handles numeric zero as a valid filter value', () => {
    const result = buildEffectiveQuery('members', { district: 0 });
    expect(result).toBe('members (district=0)');
  });
});

describe('notifyIfNoMatches', () => {
  const MESSAGE = 'No bills matched the filters.';

  const notify = (data: unknown[], count: number) => {
    const ctx = createMockContext();
    notifyIfNoMatches(ctx, { data, pagination: { count } }, MESSAGE);
    return getEnrichment(ctx).notice;
  };

  it('emits the notice when the result set is genuinely empty', () => {
    expect(notify([], 0)).toBe(MESSAGE);
  });

  it('stays silent on an empty page of a non-empty result set', () => {
    expect(notify([], 10_081)).toBeUndefined();
  });

  it('stays silent when the total is one — a single-row set paged past', () => {
    expect(notify([], 1)).toBeUndefined();
  });

  it('stays silent when the page carries rows', () => {
    expect(notify([{ number: 1 }], 1)).toBeUndefined();
  });

  it('stays silent when the page carries rows and more pages remain', () => {
    expect(notify([{ number: 1 }, { number: 2 }], 500)).toBeUndefined();
  });

  it('passes the caller-supplied message through verbatim', () => {
    const ctx = createMockContext();
    notifyIfNoMatches(ctx, { data: [], pagination: { count: 0 } }, 'No actions found for HR 9479.');
    expect(getEnrichment(ctx).notice).toBe('No actions found for HR 9479.');
  });
});

describe('addNotice', () => {
  it('writes a single sentence as the notice', () => {
    const ctx = createMockContext();
    addNotice(ctx, 'First.');
    expect(getEnrichment(ctx).notice).toBe('First.');
  });

  it('composes later sentences after earlier ones instead of replacing them', () => {
    const ctx = createMockContext();
    addNotice(ctx, "Resolved 'judiciary' → ssju00 (Judiciary Committee)");
    notifyIfNoMatches(ctx, { data: [], pagination: { count: 0 } }, 'No bills found.');
    expect(getEnrichment(ctx).notice).toBe(
      "Resolved 'judiciary' → ssju00 (Judiciary Committee) No bills found.",
    );
  });

  it('keeps each call context separate', () => {
    const first = createMockContext();
    const second = createMockContext();
    addNotice(first, 'One.');
    addNotice(second, 'Two.');
    expect(getEnrichment(first).notice).toBe('One.');
    expect(getEnrichment(second).notice).toBe('Two.');
  });
});

describe('noticeIgnoredInputs', () => {
  it('names one ignored input', () => {
    const ctx = createMockContext();
    noticeIgnoredInputs(ctx, 'sponsored', { congress: 118 });
    expect(getEnrichment(ctx).notice).toBe("'sponsored' does not use congress, so it was ignored.");
  });

  it('names several ignored inputs in the order given and appends the detail', () => {
    const ctx = createMockContext();
    noticeIgnoredInputs(
      ctx,
      'bills',
      { congress: 118, stateCode: 'WA' },
      'Results span every congress.',
    );
    expect(getEnrichment(ctx).notice).toBe(
      "'bills' does not use congress or stateCode, so they were ignored. Results span every congress.",
    );
  });

  it('lists three or more ignored names as a series ending in "or"', () => {
    const ctx = createMockContext();
    noticeIgnoredInputs(ctx, 'get', { stateCode: 'WA', district: 9, currentMember: true });
    expect(getEnrichment(ctx).notice).toBe(
      "'get' does not use stateCode, district, or currentMember, so they were ignored.",
    );
  });

  it('treats undefined, null, and blank values as unset', () => {
    const ctx = createMockContext();
    noticeIgnoredInputs(ctx, 'get', { congress: undefined, filter: '', district: null });
    expect(getEnrichment(ctx).notice).toBeUndefined();
  });

  it('counts falsy but set values as supplied', () => {
    const ctx = createMockContext();
    noticeIgnoredInputs(ctx, 'get', { district: 0, currentMember: false });
    expect(getEnrichment(ctx).notice).toBe(
      "'get' does not use district or currentMember, so they were ignored.",
    );
  });

  it('composes with a notice written before it', () => {
    const ctx = createMockContext();
    addNotice(ctx, 'Earlier.');
    noticeIgnoredInputs(ctx, 'actions', { fromDateTime: '2024-01-01T00:00:00Z' });
    expect(getEnrichment(ctx).notice).toBe(
      "Earlier. 'actions' does not use fromDateTime, so it was ignored.",
    );
  });
});

describe('noticeOmittedWords', () => {
  it('stays silent when no word was left out', () => {
    const ctx = createMockContext();
    noticeOmittedWords(ctx, 'filter', { matched: ['a', 'b'], omitted: 0, cap: 32 });
    expect(getEnrichment(ctx).notice).toBeUndefined();
  });

  it('names the field and the cap and counts one left-out word in the singular', () => {
    const ctx = createMockContext();
    noticeOmittedWords(ctx, 'committeeCode', { matched: ['a'], omitted: 1, cap: 32 });
    expect(getEnrichment(ctx).notice).toBe(
      'Only the first 32 distinct words of committeeCode were matched; 1 more was left out.',
    );
  });

  it('counts several left-out words in the plural with the cap it was given', () => {
    const ctx = createMockContext();
    noticeOmittedWords(ctx, 'filter', { matched: ['a'], omitted: 7, cap: 512 });
    expect(getEnrichment(ctx).notice).toBe(
      'Only the first 512 distinct words of filter were matched; 7 more were left out.',
    );
  });

  it('composes with a notice written before it', () => {
    const ctx = createMockContext();
    addNotice(ctx, 'Earlier.');
    noticeOmittedWords(ctx, 'filter', { matched: ['a'], omitted: 2, cap: 32 });
    expect(getEnrichment(ctx).notice).toBe(
      'Earlier. Only the first 32 distinct words of filter were matched; 2 more were left out.',
    );
  });
});

describe('congressErrorContracts invalid_request recovery', () => {
  it('names both ISO 8601 date and date-time forms', () => {
    const entry = congressErrorContracts.find((contract) => contract.reason === 'invalid_request');
    expect(entry?.recovery).toContain('ISO 8601');
    expect(entry?.recovery).toContain('2026-05-01');
    expect(entry?.recovery).toContain('2026-05-01T00:00:00Z');
    expect(entry?.recovery).toMatch(/date\b.*date-time/);
  });
});

describe('shared exports for argument refusals and date helpers', () => {
  it('parses valid strict YYYY-MM-DD dates and rejects invalid or non-canonical values', () => {
    expect(parseCalendarDate('2026-12-10')).toEqual({
      year: 2026,
      month: 12,
      day: 10,
      normalized: '2026-12-10',
    });
    expect(parseCalendarDate('2024-02-29')).toEqual({
      year: 2024,
      month: 2,
      day: 29,
      normalized: '2024-02-29',
    });
    for (const bad of [
      '',
      '2026-02-29',
      '2026-02-30',
      '2026-04-31',
      '2026-13-01',
      '2026-00-10',
      '2026-01-00',
      '0050-01-01',
      '2026-1-5',
      '2026/12/10',
      '2026-12-10T00:00:00Z',
      ' 2026-12-10',
    ]) {
      expect(parseCalendarDate(bad), bad).toBeUndefined();
    }
  });

  it('exports the four shared validation error contracts with required structure', () => {
    const contracts = [
      missingIdentityErrorContract,
      missingScopeErrorContract,
      invalidDateRangeErrorContract,
      invalidFilterErrorContract,
    ] as const;
    expect(contracts.map((contract) => contract.reason)).toEqual([
      'missing_identity',
      'missing_scope',
      'invalid_date_range',
      'invalid_filter',
    ]);
    for (const contract of contracts) {
      expect(contract.code).toBe(JsonRpcErrorCode.ValidationError);
      expect(contract.retryable).toBe(false);
      expect(contract.when).toMatch(/[A-Za-z]\.$/);
      expect(contract.recovery.trim().split(/\s+/).filter(Boolean).length).toBeGreaterThanOrEqual(
        5,
      );
      expect(contract.severity, contract.reason).toBe('notice');
    }
    expect(invalidDateRangeErrorContract.thrownBy).toBe('service');
    expect('thrownBy' in invalidFilterErrorContract).toBe(false);
  });

  /** A caller-input refusal logs at notice; a server ceiling or upstream failure keeps error (#153). */
  it('declares notice severity on exactly the caller-input refusals among the shared contracts', () => {
    const severities = Object.fromEntries(
      [...identityErrorContracts, ...documentErrorContracts, ...congressErrorContracts].map(
        (contract) => [contract.reason, 'severity' in contract ? contract.severity : undefined],
      ),
    );
    expect(severities).toEqual({
      incompatible_identity: 'notice',
      document_unavailable: undefined,
      format_unavailable: undefined,
      document_fetch_failed: undefined,
      document_too_large: undefined,
      offset_past_end: 'notice',
      not_found: undefined,
      rate_limited: undefined,
      invalid_request: undefined,
      api_key_rejected: undefined,
      upstream_error: undefined,
      upstream_timeout: undefined,
    });
  });

  it('exports DEFAULT_BILL_SUMMARIES_TEXT_CHARACTERS as 5,000', () => {
    expect(DEFAULT_BILL_SUMMARIES_TEXT_CHARACTERS).toBe(5_000);
  });
});

describe('calendar date scan timing', () => {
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

  function timeShape(build: (chars: number) => string, maxChars: number): void {
    const baseText = build(5_000);
    let maxRatio = 0;
    for (let chars = 5_000; chars <= maxChars; chars *= 2) {
      const text = build(chars);
      const batch = Math.max(200, Math.round(5_120_000 / chars));
      const baseMicros = leastCpuMicrosPerCall(() => parseCalendarDate(baseText), batch);
      const micros = leastCpuMicrosPerCall(() => parseCalendarDate(text), batch);
      expect(micros, `${chars} chars`).toBeLessThan(chars * 0.1);
      maxRatio = Math.max(maxRatio, micros / Math.max(baseMicros, 0.05));
    }
    expect(maxRatio).toBeLessThan(256);
  }

  it.each([
    ['long digit input', (chars: number) => '9'.repeat(chars), 320_000],
    ['repeated date prefix', (chars: number) => '2026-12-'.repeat(chars / 8), 80_000],
    ['repeated date token', (chars: number) => '2026-12-10-'.repeat(chars / 11), 80_000],
    [
      'one long line ending in a break',
      (chars: number) => `${'2026-'.repeat(chars / 5)}\n1`,
      80_000,
    ],
    ['breaks throughout', (chars: number) => '  \r\n'.repeat(chars / 4), 80_000],
  ])(
    'stays bounded on %s',
    (_label, build, maxChars) => {
      timeShape(build, maxChars);
    },
    0,
  );
});
