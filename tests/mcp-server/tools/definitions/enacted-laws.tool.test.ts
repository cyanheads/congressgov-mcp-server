/**
 * @fileoverview Tests for congressgov_enacted_laws tool.
 * @module tests/mcp-server/tools/definitions/enacted-laws.tool.test
 */

import { z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext, getEnrichment, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/services/congress-api/congress-api-service.js', () => ({
  getCongressApi: vi.fn(),
  initCongressApi: vi.fn(),
}));

import { enactedLawsTool } from '@/mcp-server/tools/definitions/enacted-laws.tool.js';
import { getCongressApi } from '@/services/congress-api/congress-api-service.js';
import { contentText } from '../../../helpers/budget-fixtures.js';

describe('enactedLawsTool', () => {
  const mockApi = {
    listLaws: vi.fn(),
    getLaw: vi.fn(),
  };

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getCongressApi).mockReturnValue(mockApi as any);
  });

  it('lists laws by congress', async () => {
    const ctx = createMockContext({ errors: enactedLawsTool.errors });
    mockApi.listLaws.mockResolvedValue({
      data: [{ lawNumber: 1 }],
      pagination: { count: 1, nextOffset: null },
    });
    const input = enactedLawsTool.input.parse({ operation: 'list', congress: 118 });
    const result = await enactedLawsTool.handler(input, ctx);
    expect(result.data).toHaveLength(1);
    expect(mockApi.listLaws).toHaveBeenCalledWith(expect.objectContaining({ congress: 118 }), ctx);
  });

  it('lists laws filtered by type', async () => {
    const ctx = createMockContext({ errors: enactedLawsTool.errors });
    mockApi.listLaws.mockResolvedValue({
      data: [],
      pagination: { count: 0, nextOffset: null },
    });
    const input = enactedLawsTool.input.parse({
      operation: 'list',
      congress: 118,
      lawType: 'pub',
    });
    await enactedLawsTool.handler(input, ctx);
    expect(mockApi.listLaws).toHaveBeenCalledWith(expect.objectContaining({ lawType: 'pub' }), ctx);
  });

  it.each([0, 1])(
    'caps a filtered final page with %i rows and preserves its notices',
    async (size) => {
      const data = [{ number: '3377', laws: [{ number: '119-1', type: 'Private Law' }] }].slice(
        0,
        size,
      );
      const pagination = { count: size, nextOffset: null };
      mockApi.listLaws.mockResolvedValue({ data, pagination });
      const input = { operation: 'list', congress: 119, lawType: 'priv' } as const;
      const capped = await runToolContract(enactedLawsTool, { ...input, limit: 250 });
      const over = await runToolContract(enactedLawsTool, { ...input, limit: 500 });

      expect(capped.structuredContent).toMatchObject({ data, pagination, totalCount: size });
      const response = z.looseObject({ notice: z.string().optional() });
      const { notice, ...payload } = response.parse(over.structuredContent);
      const { notice: priorNotice, ...cappedPayload } = response.parse(capped.structuredContent);
      expect(payload).toEqual(cappedPayload);
      expect(mockApi.listLaws.mock.calls.map(([query]) => query)).toEqual([
        { congress: 119, lawType: 'priv', limit: 250, offset: 0 },
        { congress: 119, lawType: 'priv', limit: 250, offset: 0 },
      ]);
      expect(notice).toMatch(/500.*250/);
      expect(contentText(over)).toContain(String(notice));
      if (size === 0) expect(notice).toContain(String(priorNotice));
    },
  );

  it('does not announce a cap on an unused get limit', async () => {
    mockApi.getLaw.mockResolvedValue({ law: { title: 'Laken Riley Act' } });
    const result = await runToolContract(enactedLawsTool, {
      operation: 'get',
      congress: 119,
      lawType: 'pub',
      lawNumber: 1,
      limit: 500,
    });
    expect(result.structuredContent).toMatchObject({ law: { title: 'Laken Riley Act' } });
    expect(result.structuredContent).not.toHaveProperty('notice');
    expect(contentText(result)).not.toContain('500');
  });

  it('gets a specific law', async () => {
    const ctx = createMockContext({ errors: enactedLawsTool.errors });
    mockApi.getLaw.mockResolvedValue({ law: { title: 'Public Law 118-1' } });
    const input = enactedLawsTool.input.parse({
      operation: 'get',
      congress: 118,
      lawType: 'pub',
      lawNumber: 1,
    });
    const result = await enactedLawsTool.handler(input, ctx);
    expect(result.law).toEqual({ title: 'Public Law 118-1' });
    expect(mockApi.getLaw).toHaveBeenCalledWith(
      expect.objectContaining({ congress: 118, lawType: 'pub', lawNumber: 1 }),
      ctx,
    );
  });

  it('throws when get is missing lawType or lawNumber', async () => {
    const ctx = createMockContext({ errors: enactedLawsTool.errors });
    const input = enactedLawsTool.input.parse({ operation: 'get', congress: 118 });
    await expect(enactedLawsTool.handler(input, ctx)).rejects.toThrow(/requires/);
  });

  // ── #97: 'list' refuses the identity only 'get' reads ──

  describe('lawNumber on list', () => {
    it.each([['118-2'], ['2'], [2]])(
      'refuses lawNumber %j before any request',
      async (lawNumber) => {
        const ctx = createMockContext({ errors: enactedLawsTool.errors });
        const input = enactedLawsTool.input.parse({
          operation: 'list',
          congress: 118,
          lawType: 'pub',
          lawNumber,
        });

        await expect(enactedLawsTool.handler(input, ctx)).rejects.toMatchObject({
          code: JsonRpcErrorCode.ValidationError,
          message: expect.stringContaining("'get'"),
          data: { reason: 'incompatible_identity', field: 'lawNumber', operation: 'list' },
        });
        expect(mockApi.listLaws).not.toHaveBeenCalled();
      },
    );

    it('declares the refusal', () => {
      expect(enactedLawsTool.errors?.map((contract) => contract.reason)).toContain(
        'incompatible_identity',
      );
    });
  });

  // ── #54: the citation is the only law identifier list output exposes ──

  describe('list → get chaining on the law citation', () => {
    const getLaw = (lawNumber: unknown) =>
      enactedLawsTool.input.parse({
        operation: 'get',
        congress: 118,
        lawType: 'pub',
        lawNumber,
      });

    it.each([
      ['P.L. 119-1', 'pub', 'Public Law', '5', 'Laken Riley Act'],
      ['pub. l. no. 119-1', 'pub', 'Public Law', '5', 'Laken Riley Act'],
      ['Public Law 119-1', 'pub', 'Public Law', '5', 'Laken Riley Act'],
      ['PL119-1', 'pub', 'Public Law', '5', 'Laken Riley Act'],
      ['Private Law 119-1', 'priv', 'Private Law', '3377', 'Medal of Honor'],
      ['Priv. L. 119-1', 'priv', 'Private Law', '3377', 'Medal of Honor'],
      ['Pvt. L. No. 0119-001', 'priv', 'Private Law', '3377', 'Medal of Honor'],
    ])('reads %s as the matching law', async (lawNumber, lawType, type, number, title) => {
      const law = { number, title, laws: [{ number: '119-1', type }] };
      mockApi.getLaw.mockResolvedValue({ law });
      const result = await runToolContract(enactedLawsTool, {
        operation: 'get',
        congress: 119,
        lawType,
        lawNumber,
      });
      expect(result.structuredContent).toMatchObject({ law });
      expect(contentText(result)).toContain(`${type} 119-1`);
      expect(contentText(result)).toContain(title);
      expect(mockApi.getLaw).toHaveBeenCalledWith(
        { congress: 119, lawType, lawNumber: 1 },
        expect.anything(),
      );
    });

    it.each([
      ['Private Law 119-1', 'pub', 119, /priv.*lawType=pub/],
      ['P.L. 119-1', 'priv', 119, /pub.*lawType=priv/],
      ['Pub. L. No. 119-1', 'pub', 118, /119.*congress=118/],
      ['Private Law 119-1', 'pub', 118, /priv in congress 119.*lawType=pub and congress=118/],
    ])(
      'refuses conflicting citations before fetching: %s',
      async (lawNumber, lawType, congress, message) => {
        const result = await runToolContract(enactedLawsTool, {
          operation: 'get',
          congress,
          lawType,
          lawNumber,
        });
        expect(result.structuredContent).toMatchObject({
          error: {
            code: JsonRpcErrorCode.ValidationError,
            message: expect.stringMatching(message),
            data: { field: 'lawNumber' },
          },
        });
        expect(contentText(result)).toMatch(message);
        expect(mockApi.getLaw).not.toHaveBeenCalled();
      },
    );

    it('accepts the citation a list row carries and normalizes it to the law number', async () => {
      const ctx = createMockContext({ errors: enactedLawsTool.errors });
      mockApi.getLaw.mockResolvedValue({
        law: { title: 'Sample Act', laws: [{ number: '118-90' }] },
      });

      const result = await enactedLawsTool.handler(getLaw('118-90'), ctx);

      expect(mockApi.getLaw).toHaveBeenCalledWith(
        { congress: 118, lawType: 'pub', lawNumber: 90 },
        ctx,
      );
      expect(result.law).toMatchObject({ title: 'Sample Act' });
      expect(getEnrichment(ctx).effectiveQuery).toBe('Public Law 118-90');
    });

    it('accepts the bare number and its digit-string form', async () => {
      const ctx = createMockContext({ errors: enactedLawsTool.errors });
      mockApi.getLaw.mockResolvedValue({ law: {} });

      await enactedLawsTool.handler(getLaw(90), ctx);
      await enactedLawsTool.handler(getLaw('90'), ctx);
      await enactedLawsTool.handler(getLaw('0090'), ctx);

      for (const call of mockApi.getLaw.mock.calls) {
        expect(call[0]).toMatchObject({ lawNumber: 90 });
      }
    });

    it('rejects a citation whose congress contradicts the congress input', async () => {
      const ctx = createMockContext({ errors: enactedLawsTool.errors });
      await expect(enactedLawsTool.handler(getLaw('119-90'), ctx)).rejects.toThrow(
        /119.*congress=118/s,
      );
      expect(mockApi.getLaw).not.toHaveBeenCalled();
    });

    it.each([
      ['a prefix with no law number', '118-'],
      ['a bare hyphen prefix', '-90'],
      ['a zero law number', '118-0'],
      ['a three-part citation', '118-90-1'],
      ['an en-dash citation', '118–90'],
      ['an unrecognized law type', 'Law 118-90'],
      ['a recognized law type with no number', 'Public Law'],
      ['a padded citation', ' 118-90 '],
      ['zero', 0],
    ])('rejects %s at schema parse time', (_label, value) => {
      expect(() => getLaw(value)).toThrow();
    });

    it('documents where the value comes from in the advertised schema', () => {
      const json = z.toJSONSchema(enactedLawsTool.input, { io: 'input' }) as {
        properties: Record<string, { description?: string; anyOf?: Array<{ type: string }> }>;
      };
      const lawNumber = json.properties.lawNumber;
      expect(lawNumber?.description).toContain('laws[].number');
      expect(lawNumber?.description).toContain('118-90');
      /** Serializable union — no transform, no coercion (#43's precedent). */
      expect(lawNumber?.anyOf?.map((variant) => variant.type)).toEqual(['integer', 'string']);
    });
  });
});
