/**
 * @fileoverview Tests for congressgov_member_lookup tool.
 * @module tests/mcp-server/tools/definitions/member-lookup.tool.test
 */

import { z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext, getEnrichment, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { contentText } from '../../../helpers/budget-fixtures.js';

vi.mock('@/services/congress-api/congress-api-service.js', () => ({
  getCongressApi: vi.fn(),
  initCongressApi: vi.fn(),
}));

import { memberLookupTool } from '@/mcp-server/tools/definitions/member-lookup.tool.js';
import { getCongressApi } from '@/services/congress-api/congress-api-service.js';

type MockApi = {
  listMembers: ReturnType<typeof vi.fn>;
  getMember: ReturnType<typeof vi.fn>;
  getMemberLegislation: ReturnType<typeof vi.fn>;
};

describe('memberLookupTool', () => {
  let mockApi: MockApi;

  beforeEach(() => {
    vi.clearAllMocks();
    /** Fresh client per test so WeakMap-keyed roster caches stay isolated across cases. */
    mockApi = {
      listMembers: vi.fn().mockRejectedValue(new Error('unmocked listMembers')),
      getMember: vi.fn().mockRejectedValue(new Error('unmocked getMember')),
      getMemberLegislation: vi.fn().mockRejectedValue(new Error('unmocked getMemberLegislation')),
    };
    vi.mocked(getCongressApi).mockReturnValue(mockApi as any);
  });

  it('lists members', async () => {
    const ctx = createMockContext({ errors: memberLookupTool.errors });
    mockApi.listMembers.mockResolvedValue({
      data: [{ name: 'Smith' }],
      pagination: { count: 1, nextOffset: null },
    });
    const input = memberLookupTool.input.parse({ operation: 'list' });
    const result = await memberLookupTool.handler(input, ctx);
    expect(result.data).toHaveLength(1);
  });

  it('lists members filtered by state', async () => {
    const ctx = createMockContext({ errors: memberLookupTool.errors });
    mockApi.listMembers.mockResolvedValue({
      data: [],
      pagination: { count: 0, nextOffset: null },
    });
    const input = memberLookupTool.input.parse({
      operation: 'list',
      stateCode: 'CA',
    });
    await memberLookupTool.handler(input, ctx);
    expect(mockApi.listMembers).toHaveBeenCalledWith(
      expect.objectContaining({ stateCode: 'CA' }),
      ctx,
    );
  });

  it('throws when district is provided without stateCode', async () => {
    const ctx = createMockContext({ errors: memberLookupTool.errors });
    const input = memberLookupTool.input.parse({ operation: 'list', district: 5 });
    await expect(memberLookupTool.handler(input, ctx)).rejects.toThrow(/stateCode/);
  });

  it('lists members by congress combined with state and district via the state-congress roster', async () => {
    const ctx = createMockContext({ errors: memberLookupTool.errors });
    mockApi.listMembers.mockResolvedValue({
      data: [
        { bioguideId: 'P000197', name: 'Pelosi, Nancy', district: 11 },
        { bioguideId: 'L000551', name: 'Lee, Barbara', district: 12 },
      ],
      pagination: { count: 2, nextOffset: null },
    });
    const input = memberLookupTool.input.parse({
      operation: 'list',
      congress: 118,
      stateCode: 'CA',
      district: 12,
    });
    const result = await memberLookupTool.handler(input, ctx);
    expect(mockApi.listMembers).toHaveBeenCalledWith(
      expect.objectContaining({ congress: 118, stateCode: 'CA', limit: 250, offset: 0 }),
      expect.anything(),
    );
    expect(mockApi.listMembers.mock.calls[0]?.[0].district).toBeUndefined();
    expect(result.data).toEqual([{ bioguideId: 'L000551', name: 'Lee, Barbara', district: 12 }]);
    expect(getEnrichment(ctx).totalCount).toBe(1);
    expect(getEnrichment(ctx).notice).toBeUndefined();
  });

  it('gets a member by bioguideId', async () => {
    const ctx = createMockContext({ errors: memberLookupTool.errors });
    mockApi.getMember.mockResolvedValue({ member: { name: 'Pelosi' } });
    const input = memberLookupTool.input.parse({
      operation: 'get',
      bioguideId: 'P000197',
    });
    const result = await memberLookupTool.handler(input, ctx);
    expect(result.member).toEqual({ name: 'Pelosi' });
    expect(mockApi.getMember).toHaveBeenCalledWith('P000197', ctx);
    const enrichment = getEnrichment(ctx);
    expect(enrichment.effectiveQuery).toContain('P000197');
    expect(enrichment.totalCount).toBe(1);
  });

  it('throws when get/sponsored/cosponsored is missing bioguideId', async () => {
    const ctx = createMockContext({ errors: memberLookupTool.errors });
    const input = memberLookupTool.input.parse({ operation: 'get' });
    await expect(memberLookupTool.handler(input, ctx)).rejects.toThrow(/bioguideId/);
  });

  it('fetches sponsored legislation', async () => {
    const ctx = createMockContext({ errors: memberLookupTool.errors });
    mockApi.getMemberLegislation.mockResolvedValue({
      data: [],
      pagination: { count: 0, nextOffset: null },
    });
    const input = memberLookupTool.input.parse({
      operation: 'sponsored',
      bioguideId: 'P000197',
    });
    await memberLookupTool.handler(input, ctx);
    expect(mockApi.getMemberLegislation).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'sponsored-legislation' }),
      ctx,
    );
  });

  it('fetches cosponsored legislation', async () => {
    const ctx = createMockContext({ errors: memberLookupTool.errors });
    mockApi.getMemberLegislation.mockResolvedValue({
      data: [],
      pagination: { count: 0, nextOffset: null },
    });
    const input = memberLookupTool.input.parse({
      operation: 'cosponsored',
      bioguideId: 'P000197',
    });
    await memberLookupTool.handler(input, ctx);
    expect(mockApi.getMemberLegislation).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'cosponsored-legislation' }),
      ctx,
    );
  });

  // ── #97: inputs an operation doesn't use are refused or disclosed ──

  describe('inputs the operation does not use', () => {
    const legislationPage = {
      data: [{ congress: 119, type: 'HR', number: '10875' }],
      pagination: { count: 204, nextOffset: 20 },
    };

    it("refuses bioguideId on 'list' before any request", async () => {
      const ctx = createMockContext({ errors: memberLookupTool.errors });
      const input = memberLookupTool.input.parse({ operation: 'list', bioguideId: 'J000298' });

      await expect(memberLookupTool.handler(input, ctx)).rejects.toMatchObject({
        code: JsonRpcErrorCode.ValidationError,
        message: expect.stringContaining("'get'"),
        data: { reason: 'incompatible_identity', field: 'bioguideId', operation: 'list' },
      });
      expect(mockApi.listMembers).not.toHaveBeenCalled();
    });

    it('serves sponsored legislation and says the congress filter spans every congress', async () => {
      mockApi.getMemberLegislation.mockResolvedValue(structuredClone(legislationPage));

      const result = await runToolContract(memberLookupTool, {
        operation: 'sponsored',
        bioguideId: 'J000298',
        congress: 118,
      });

      expect(result.isError).toBeFalsy();
      expect(mockApi.getMemberLegislation).toHaveBeenCalledWith(
        { bioguideId: 'J000298', type: 'sponsored-legislation', limit: 20, offset: 0 },
        expect.anything(),
      );
      const notice =
        "'sponsored' does not use congress, so it was ignored. Results span every congress.";
      expect(result.structuredContent).toMatchObject({ ...legislationPage, notice });
      const content = (result.content as Array<{ type: string; text?: string }>)
        .map((block) => block.text ?? '')
        .join('\n');
      expect(content).toContain('10875');
      expect(content).toContain(notice);
    });

    it("names every ignored filter on 'get', without the every-congress sentence", async () => {
      mockApi.getMember.mockResolvedValue({ member: { name: 'Pelosi' } });
      const ctx = createMockContext({ errors: memberLookupTool.errors });

      await memberLookupTool.handler(
        memberLookupTool.input.parse({
          operation: 'get',
          bioguideId: 'P000197',
          stateCode: 'CA',
          district: 11,
          currentMember: false,
        }),
        ctx,
      );

      expect(getEnrichment(ctx).notice).toBe(
        "'get' does not use stateCode, district, or currentMember, so they were ignored.",
      );
    });

    it('composes with the empty-result notice', async () => {
      mockApi.getMemberLegislation.mockResolvedValue({
        data: [],
        pagination: { count: 0, nextOffset: null },
      });
      const ctx = createMockContext({ errors: memberLookupTool.errors });

      await memberLookupTool.handler(
        memberLookupTool.input.parse({
          operation: 'cosponsored',
          bioguideId: 'P000197',
          stateCode: 'CA',
          congress: 118,
        }),
        ctx,
      );

      expect(getEnrichment(ctx).notice).toBe(
        "'cosponsored' does not use congress or stateCode, so they were ignored. Results span every congress. No cosponsored legislation found for member P000197.",
      );
    });

    it('keeps the notice to the ignored filter on a page past the end', async () => {
      mockApi.getMemberLegislation.mockResolvedValue({
        data: [],
        pagination: { count: 204, nextOffset: null },
      });
      const ctx = createMockContext({ errors: memberLookupTool.errors });

      await memberLookupTool.handler(
        memberLookupTool.input.parse({
          operation: 'sponsored',
          bioguideId: 'J000298',
          congress: 118,
          offset: 500,
        }),
        ctx,
      );

      expect(getEnrichment(ctx).notice).toBe(
        "'sponsored' does not use congress, so it was ignored. Results span every congress.",
      );
    });

    it('stays silent when no list-only filter is supplied', async () => {
      mockApi.getMemberLegislation.mockResolvedValue(structuredClone(legislationPage));
      const ctx = createMockContext({ errors: memberLookupTool.errors });

      await memberLookupTool.handler(
        memberLookupTool.input.parse({ operation: 'sponsored', bioguideId: 'J000298', limit: 5 }),
        ctx,
      );

      expect(getEnrichment(ctx).notice).toBeUndefined();
    });

    it("applies the filters on 'list' without a notice", async () => {
      mockApi.listMembers.mockResolvedValue({
        data: [{ bioguideId: 'S000001', name: 'Smith, Jane', district: 12 }],
        pagination: { count: 1, nextOffset: null },
      });
      const ctx = createMockContext({ errors: memberLookupTool.errors });

      await memberLookupTool.handler(
        memberLookupTool.input.parse({
          operation: 'list',
          congress: 118,
          stateCode: 'CA',
          district: 12,
          currentMember: true,
        }),
        ctx,
      );

      expect(getEnrichment(ctx).notice).toBeUndefined();
    });

    it('declares the refusal and marks the list-only filters', () => {
      const reasons = memberLookupTool.errors?.map((contract) => contract.reason);
      expect(reasons).toContain('incompatible_identity');
      expect(reasons).toContain('invalid_filter');
      const invalidFilter = memberLookupTool.errors?.find(
        (contract) => contract.reason === 'invalid_filter',
      );
      expect(invalidFilter).toMatchObject({
        code: JsonRpcErrorCode.ValidationError,
        retryable: false,
      });
      const shape = memberLookupTool.input.shape;
      for (const field of [
        'congress',
        'stateCode',
        'district',
        'currentMember',
        'filter',
      ] as const) {
        expect(shape[field].description, field).toContain("'list' only");
      }
      expect(memberLookupTool.description).not.toMatch(/no name search/i);
    });
  });

  // ── #131, #137, #142: currentMember: false, district accuracy, name filter ──

  describe('list routing, filter validation, and notices', () => {
    it('keeps unfiltered list direct with caller limit and offset, including blank filter', async () => {
      mockApi.listMembers.mockResolvedValue({
        data: [{ bioguideId: 'S000033', name: 'Sanders, Bernard' }],
        pagination: { count: 100, nextOffset: 5 },
      });

      const result = await runToolContract(memberLookupTool, {
        operation: 'list',
        filter: '   ',
        limit: 5,
        offset: 0,
      });

      expect(result.isError).toBeFalsy();
      expect(mockApi.listMembers).toHaveBeenCalledTimes(1);
      expect(mockApi.listMembers).toHaveBeenCalledWith(
        expect.objectContaining({ limit: 5, offset: 0 }),
        expect.anything(),
      );
      expect(result.structuredContent).toMatchObject({
        effectiveQuery: 'members',
        totalCount: 100,
      });
      expect((result.structuredContent as Record<string, unknown>).notice).toBeUndefined();
      expect(
        (result.structuredContent as Record<string, unknown>).historicalDistrict,
      ).toBeUndefined();
      expect((result.structuredContent as Record<string, unknown>).surnameFallback).toBeUndefined();
    });

    it('advertises filter as a plain string without a Unicode-property pattern', () => {
      const json = z.toJSONSchema(memberLookupTool.input, { io: 'input' }) as {
        properties?: Record<string, { type?: string; pattern?: string }>;
      };
      expect(json.properties?.filter?.type).toBe('string');
      expect(json.properties?.filter?.pattern).toBeUndefined();
    });

    it.each(['---', "'", '___', String.fromCodePoint(0x0301)])(
      "rejects tokenless filter %o on 'list' with invalid_filter before any request",
      async (filter) => {
        const result = await runToolContract(memberLookupTool, {
          operation: 'list',
          filter,
        });

        expect(mockApi.listMembers).not.toHaveBeenCalled();
        expect(result.isError).toBe(true);
        expect(result.structuredContent).toMatchObject({
          error: {
            code: JsonRpcErrorCode.ValidationError,
            data: {
              reason: 'invalid_filter',
              retryable: false,
              field: 'filter',
              recovery: { hint: expect.stringMatching(/letter or digit/i) },
            },
          },
        });
        expect(contentText(result)).toMatch(/letter or digit/i);
      },
    );

    it("keeps incompatible_identity and missing_scope ahead of invalid_filter on 'list'", async () => {
      const badId = await runToolContract(memberLookupTool, {
        operation: 'list',
        bioguideId: 'P000197',
        filter: '---',
      });
      expect(badId.structuredContent).toMatchObject({
        error: { data: { reason: 'incompatible_identity' } },
      });

      const missingState = await runToolContract(memberLookupTool, {
        operation: 'list',
        district: 12,
        filter: '---',
      });
      expect(missingState.structuredContent).toMatchObject({
        error: { data: { reason: 'missing_scope' } },
      });
      expect(mockApi.listMembers).not.toHaveBeenCalled();
    });

    it('routes currentMember: false through the roster and surfaces former-only totalCount on both surfaces', async () => {
      mockApi.listMembers.mockImplementation(async (params: { currentMember?: boolean }) => {
        if (params.currentMember === true) {
          return {
            data: [{ bioguideId: 'M001111', name: 'Murray, Patty' }],
            pagination: { count: 1, nextOffset: null },
          };
        }
        return {
          data: [
            { bioguideId: 'M001111', name: 'Murray, Patty' },
            { bioguideId: 'M000404', name: 'McDermott, Jim' },
          ],
          pagination: { count: 2, nextOffset: null },
        };
      });

      const result = await runToolContract(memberLookupTool, {
        operation: 'list',
        stateCode: 'WA',
        currentMember: false,
      });

      expect(result.isError).toBeFalsy();
      expect(mockApi.listMembers).toHaveBeenCalledTimes(2);
      expect(result.structuredContent).toMatchObject({
        data: [{ bioguideId: 'M000404', name: 'McDermott, Jim' }],
        pagination: { count: 1, nextOffset: null },
        totalCount: 1,
        effectiveQuery: 'members (stateCode=WA, currentMember=false)',
      });
      const text = contentText(result);
      expect(text).toContain('McDermott, Jim');
      expect(text).not.toContain('Murray, Patty');
      expect((result.structuredContent as Record<string, unknown>).notice).toBeUndefined();
    });

    it('keeps district alone direct and emits the historical-district notice on both surfaces', async () => {
      mockApi.listMembers.mockResolvedValue({
        data: [
          { bioguideId: 'S001231', name: 'Simon, Lateefah', district: 12 },
          { bioguideId: 'P000197', name: 'Pelosi, Nancy', district: 11 },
        ],
        pagination: { count: 11, nextOffset: 2 },
      });

      const result = await runToolContract(memberLookupTool, {
        operation: 'list',
        stateCode: 'CA',
        district: 12,
        limit: 2,
      });

      expect(result.isError).toBeFalsy();
      expect(mockApi.listMembers).toHaveBeenCalledTimes(1);
      expect(mockApi.listMembers).toHaveBeenCalledWith(
        expect.objectContaining({ stateCode: 'CA', district: 12, limit: 2, offset: 0 }),
        expect.anything(),
      );
      const notice = (result.structuredContent as { notice?: string }).notice;
      expect(notice).toMatch(/ever held that district number/i);
      expect(contentText(result)).toContain(notice as string);
    });

    it('emits surname-fallback notice on both surfaces and trims filter in effectiveQuery', async () => {
      mockApi.listMembers.mockResolvedValue({
        data: [{ bioguideId: 'S000033', name: 'Sanders, Bernard' }],
        pagination: { count: 1, nextOffset: null },
      });

      const result = await runToolContract(memberLookupTool, {
        operation: 'list',
        stateCode: 'VT',
        filter: '  bernie sanders  ',
      });

      expect(result.isError).toBeFalsy();
      const sc = result.structuredContent as {
        data: unknown[];
        effectiveQuery: string;
        notice?: string;
        totalCount: number;
      };
      expect(sc.effectiveQuery).toBe('members (stateCode=VT, filter=bernie sanders)');
      expect(sc.totalCount).toBe(1);
      expect(sc.notice).toMatch(/surname/i);
      expect(contentText(result)).toContain('Sanders, Bernard');
      expect(contentText(result)).toContain(sc.notice as string);
    });

    it('composes historical-district, surname-fallback, and clamped-limit notices without leaking flags', async () => {
      mockApi.listMembers.mockResolvedValue({
        data: [{ bioguideId: 'P000197', name: 'Pelosi, Nancy', district: 11 }],
        pagination: { count: 1, nextOffset: null },
      });

      const result = await runToolContract(memberLookupTool, {
        operation: 'list',
        stateCode: 'CA',
        district: 12,
        filter: 'nan pelosi',
        limit: 300,
      });

      expect(result.isError).toBeFalsy();
      const sc = result.structuredContent as Record<string, unknown>;
      expect(sc.notice).toEqual(expect.stringMatching(/250/));
      expect(sc.notice).toEqual(expect.stringMatching(/ever held that district number/i));
      expect(sc.notice).toEqual(expect.stringMatching(/surname/i));
      expect(sc.historicalDistrict).toBeUndefined();
      expect(sc.surnameFallback).toBeUndefined();
      expect(contentText(result)).toContain(sc.notice as string);
    });

    it('emits no-match notice when filter matches nothing, and omits it when paging past the end', async () => {
      mockApi.listMembers.mockResolvedValue({
        data: [{ bioguideId: 'P000197', name: 'Pelosi, Nancy' }],
        pagination: { count: 1, nextOffset: null },
      });

      const noMatch = await runToolContract(memberLookupTool, {
        operation: 'list',
        stateCode: 'CA',
        filter: 'nonexistent',
      });
      const noMatchNotice = (noMatch.structuredContent as { notice?: string }).notice;
      expect(noMatchNotice).toMatch(/No members matched/i);
      expect(contentText(noMatch)).toContain(noMatchNotice as string);

      const pastEnd = await runToolContract(memberLookupTool, {
        operation: 'list',
        stateCode: 'CA',
        filter: 'pelosi',
        offset: 10,
      });
      expect(pastEnd.structuredContent).toMatchObject({
        data: [],
        pagination: { count: 1, nextOffset: null },
        totalCount: 1,
      });
      expect((pastEnd.structuredContent as { notice?: string }).notice).toBeUndefined();
    });

    describe('distinct words matched', () => {
      /** 32 distinct given-name words, none of them a surname. */
      const GIVEN = Array.from({ length: 32 }, (_, i) => `g${i.toString(36)}`);
      /** 32 distinct words in no member's name. */
      const JUNK = Array.from({ length: 32 }, (_, i) => `zz${i.toString(36)}`);
      const ROWS = [
        { bioguideId: 'W000001', name: `Wordsworth, ${GIVEN.join(' ')}` },
        { bioguideId: 'P000197', name: 'Pelosi, Nancy' },
      ];
      const bound = (left: number) =>
        `Only the first 32 distinct words of filter were matched; ${left} more ${left === 1 ? 'was' : 'were'} left out.`;

      beforeEach(() => {
        mockApi.listMembers.mockResolvedValue({
          data: ROWS,
          pagination: { count: ROWS.length, nextOffset: null },
        });
      });

      async function listFiltered(filter: string) {
        const result = await runToolContract(memberLookupTool, { operation: 'list', filter });
        expect(result.isError).toBeFalsy();
        const sc = result.structuredContent as {
          data: Array<{ bioguideId: string }>;
          notice?: string;
        };
        return { result, sc, ids: sc.data.map((row) => row.bioguideId) };
      }

      it('states the bound in the filter description', () => {
        expect(memberLookupTool.input.shape.filter.description).toContain(
          'at most 32 distinct words are matched',
        );
      });

      it('matches every word of a filter with 32 distinct words', async () => {
        const { sc, ids } = await listFiltered(GIVEN.join(' '));
        expect(ids).toEqual(['W000001']);
        expect(sc.notice).toBeUndefined();
      });

      it('counts the 32nd distinct word against a name', async () => {
        const { result, sc, ids } = await listFiltered([...GIVEN.slice(0, 31), 'zzzz'].join(' '));
        expect(ids).toEqual([]);
        expect(sc.notice).toMatch(/^No members matched the filters for '/);
        expect(contentText(result)).not.toContain('distinct words');
      });

      it('leaves out the distinct words past the first 32 and says so on both surfaces', async () => {
        const { result, sc, ids } = await listFiltered([...GIVEN, 'zzzz'].join(' '));
        expect(ids).toEqual(['W000001']);
        expect(sc.notice).toBe(bound(1));
        expect(contentText(result)).toContain(bound(1));
      });

      it('leaves a surname past the first 32 distinct words out of the surname fallback', async () => {
        const { result, sc, ids } = await listFiltered([...JUNK, 'pelosi'].join(' '));
        expect(ids).toEqual([]);
        expect(sc.notice).toMatch(new RegExp(`^${bound(1)} No members matched the filters for '`));
        expect(contentText(result)).toContain(bound(1));
      });

      it('counts a repeated word once', async () => {
        const { sc, ids } = await listFiltered(`${'nancy '.repeat(40)}pelosi`);
        expect(ids).toEqual(['P000197']);
        expect(sc.notice).toBeUndefined();
      });

      it('counts only distinct words toward the bound', async () => {
        const { sc, ids } = await listFiltered(
          [...GIVEN, ...GIVEN, 'zzzz', 'zzzz', 'yyyy'].join(' '),
        );
        expect(ids).toEqual(['W000001']);
        expect(sc.notice).toBe(bound(2));
      });
    });

    it.each(['get', 'sponsored', 'cosponsored'] as const)(
      "reports non-blank filter (including punctuation) as ignored on '%s' and stays silent for blank",
      async (operation) => {
        mockApi.getMember.mockResolvedValue({ member: { name: 'Pelosi, Nancy' } });
        mockApi.getMemberLegislation.mockResolvedValue({
          data: [{ congress: 119, type: 'HR', number: '1' }],
          pagination: { count: 1, nextOffset: null },
        });

        const withFilter = await runToolContract(memberLookupTool, {
          operation,
          bioguideId: 'P000197',
          filter: '  pelosi  ',
        });
        expect(withFilter.isError).toBeFalsy();
        expect((withFilter.structuredContent as { notice?: string }).notice).toBe(
          `'${operation}' does not use filter, so it was ignored.`,
        );

        const withPunct = await runToolContract(memberLookupTool, {
          operation,
          bioguideId: 'P000197',
          filter: '---',
        });
        expect(withPunct.isError).toBeFalsy();
        expect((withPunct.structuredContent as { notice?: string }).notice).toBe(
          `'${operation}' does not use filter, so it was ignored.`,
        );

        const withBlank = await runToolContract(memberLookupTool, {
          operation,
          bioguideId: 'P000197',
          filter: '   ',
        });
        expect(withBlank.isError).toBeFalsy();
        expect((withBlank.structuredContent as { notice?: string }).notice).toBeUndefined();
      },
    );
  });
});

describe('member name matching up to the default request body limit', () => {
  /** The framework's default MCP_HTTP_MAX_BODY_BYTES: no larger request reaches the HTTP transport at its default settings. */
  const BODY_LIMIT_CHARS = 1024 * 1024;
  const BASELINE_CHARS = 4096;
  /** As many rows as the full Congress.gov member list, every name holding the word 'given'. */
  const ROWS = Array.from({ length: 2700 }, (_, i) => ({
    bioguideId: `M${String(i).padStart(6, '0')}`,
    name: `Surname${i.toString(36)}, Given ${String.fromCharCode(65 + (i % 26))}.`,
  }));
  const api = {
    listMembers: vi.fn(async (params: { offset?: number }) => {
      const offset = params.offset ?? 0;
      const next = offset + 250;
      return {
        data: ROWS.slice(offset, next),
        pagination: { count: ROWS.length, nextOffset: next < ROWS.length ? next : null },
      };
    }),
    getMember: vi.fn(),
    getMemberLegislation: vi.fn(),
  };

  beforeEach(() => {
    vi.mocked(getCongressApi).mockReturnValue(api as any);
  });

  /** `chars` characters of distinct words, none of them in a member's name. */
  function distinctWords(chars: number): string {
    const words: string[] = [];
    let length = 0;
    for (let i = 0; length < chars; i++) {
      const word = `q${i.toString(36)}`;
      words.push(word);
      length += word.length + 1;
    }
    return words.join(' ').slice(0, chars);
  }

  /** Lists members by `filter`, returning the result and its notice. */
  async function list(filter: string) {
    const ctx = createMockContext({ errors: memberLookupTool.errors });
    const result = await memberLookupTool.handler(
      memberLookupTool.input.parse({ operation: 'list', filter }),
      ctx,
    );
    return { result, notice: getEnrichment(ctx).notice };
  }

  /** Least thread CPU microseconds of `rounds` handler calls. */
  async function leastCpuMicros(filter: string, rounds: number): Promise<number> {
    let least = Number.POSITIVE_INFINITY;
    for (let round = 0; round < rounds; round++) {
      const start = process.threadCpuUsage();
      await list(filter);
      const used = process.threadCpuUsage(start);
      least = Math.min(least, used.user + used.system);
    }
    return least;
  }

  /** A fixed part for the roster pass and a per-character part for reading the value. */
  const boundFor = (chars: number) => 100_000 + chars * 0.25;

  /**
   * Doubles the value from 4,096 characters to `maxChars`, timing the baseline again
   * beside each size and checking the absolute bound before the next doubling.
   * Returns the least size/baseline ratio of three pairs at the largest size.
   */
  async function growthTo(build: (chars: number) => string, maxChars: number): Promise<number> {
    const baseline = build(BASELINE_CHARS);
    let growth = Number.POSITIVE_INFINITY;
    for (let chars = BASELINE_CHARS * 2; chars <= maxChars; chars *= 2) {
      const value = build(chars);
      growth = Number.POSITIVE_INFINITY;
      for (let pair = 0; pair < 3; pair++) {
        const base = await leastCpuMicros(baseline, 3);
        expect(base, `${BASELINE_CHARS} chars`).toBeLessThan(boundFor(BASELINE_CHARS));
        const micros = await leastCpuMicros(value, 2);
        expect(micros, `${chars} chars`).toBeLessThan(boundFor(chars));
        growth = Math.min(growth, micros / base);
      }
    }
    return growth;
  }

  it('lists by distinct words up to the body limit in linear time', { timeout: 0 }, async () => {
    const listed = await list(distinctWords(BODY_LIMIT_CHARS));
    expect(listed.result.data).toEqual([]);
    expect(listed.notice).toMatch(/^Only the first 32 distinct words of filter were matched/);
    expect(await growthTo(distinctWords, BODY_LIMIT_CHARS)).toBeLessThan(256);
  });

  it('lists by a repeated word up to the body limit in linear time', { timeout: 0 }, async () => {
    /** A word every name holds. */
    const repeated = (chars: number) => 'given '.repeat(Math.floor(chars / 6));
    const listed = await list(repeated(BODY_LIMIT_CHARS));
    expect(listed.result.pagination).toMatchObject({ count: ROWS.length });
    expect(listed.notice).toBeUndefined();
    expect(await growthTo(repeated, BODY_LIMIT_CHARS)).toBeLessThan(256);
  });

  it('lists with one long line ending in a break in linear time', { timeout: 0 }, async () => {
    const line = (chars: number) => `${'§1 x'.repeat(chars / 4)}\ny`;
    const listed = await list(line(65_536));
    expect(listed.result.data).toEqual([]);
    expect(listed.notice).toMatch(/^No members matched the filters for '/);
    expect(await growthTo(line, 80_000)).toBeLessThan(64);
  });

  it('lists with breaks throughout in linear time', { timeout: 0 }, async () => {
    const breaks = (chars: number) => `x${'  \r\n'.repeat(chars / 4)}y`;
    const listed = await list(breaks(65_536));
    expect(listed.result.data).toEqual([]);
    expect(listed.notice).toMatch(/^No members matched the filters for '/);
    expect(await growthTo(breaks, 80_000)).toBeLessThan(64);
  });
});
