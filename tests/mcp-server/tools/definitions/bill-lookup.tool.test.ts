/**
 * @fileoverview Tests for congressgov_bill_lookup tool.
 * @module tests/mcp-server/tools/definitions/bill-lookup.tool.test
 */

import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext, getEnrichment, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/services/congress-api/congress-api-service.js', () => ({
  getCongressApi: vi.fn(),
  initCongressApi: vi.fn(),
}));
vi.mock('@/config/server-config.js', () => ({
  getServerConfig: vi.fn(() => ({
    apiKey: 'test-api-key',
    baseUrl: 'https://api.congress.gov/v3',
  })),
}));

import { billLookupTool } from '@/mcp-server/tools/definitions/bill-lookup.tool.js';
import {
  DEFAULT_BILL_SUMMARIES_TEXT_CHARACTERS,
  DEFAULT_CONTENT_CHARACTERS,
  DEFAULT_SUMMARY_TEXT_CHARACTERS,
} from '@/mcp-server/tools/tool-helpers.js';
import { getCongressApi } from '@/services/congress-api/congress-api-service.js';
import { initCongressDocuments } from '@/services/congress-documents/congress-documents-service.js';
import {
  type TextVersionRow,
  textVersionsBody,
  versionsByIndex,
  walkTextPages,
} from '../../../helpers/text-versions.js';

describe('billLookupTool', () => {
  const mockApi = {
    listBills: vi.fn(),
    getBill: vi.fn(),
    getBillSubResource: vi.fn(),
  };

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getCongressApi).mockReturnValue(mockApi as any);
  });

  it('lists bills by congress', async () => {
    const ctx = createMockContext({ errors: billLookupTool.errors });
    mockApi.listBills.mockResolvedValue({
      data: [{ number: 1 }, { number: 2 }],
      pagination: { count: 2, nextOffset: null },
    });
    const input = billLookupTool.input.parse({ operation: 'list', congress: 118 });
    const result = await billLookupTool.handler(input, ctx);
    expect(result.data).toHaveLength(2);
    expect(mockApi.listBills).toHaveBeenCalledWith(
      expect.objectContaining({ congress: 118, limit: 20, offset: 0 }),
      ctx,
    );
    const enrichment = getEnrichment(ctx);
    expect(enrichment.effectiveQuery).toContain('bills');
    expect(enrichment.totalCount).toBe(2);
    expect(enrichment.notice).toBeUndefined();
  });

  it('lists bills filtered by type', async () => {
    const ctx = createMockContext({ errors: billLookupTool.errors });
    mockApi.listBills.mockResolvedValue({
      data: [{ number: 1 }],
      pagination: { count: 1, nextOffset: null },
    });
    const input = billLookupTool.input.parse({
      operation: 'list',
      congress: 118,
      billType: 'hr',
    });
    await billLookupTool.handler(input, ctx);
    expect(mockApi.listBills).toHaveBeenCalledWith(
      expect.objectContaining({ congress: 118, billType: 'hr' }),
      ctx,
    );
  });

  it('gets a specific bill', async () => {
    const ctx = createMockContext({ errors: billLookupTool.errors });
    mockApi.getBill.mockResolvedValue({ bill: { title: 'Test Bill' } });
    const input = billLookupTool.input.parse({
      operation: 'get',
      congress: 118,
      billType: 'hr',
      billNumber: 1234,
    });
    const result = await billLookupTool.handler(input, ctx);
    expect(result.bill).toEqual({ title: 'Test Bill' });
    expect(mockApi.getBill).toHaveBeenCalledWith(
      {
        congress: 118,
        billType: 'hr',
        billNumber: 1234,
      },
      ctx,
    );
    const enrichment = getEnrichment(ctx);
    expect(enrichment.effectiveQuery).toContain('HR 1234');
    expect(enrichment.totalCount).toBe(1);
  });

  // ── #43: list rows carry `number` as a string — drill-downs must accept it ──

  describe('numeric-string billNumber chaining', () => {
    it('accepts the string form a list row carries and normalizes it to a number', async () => {
      const ctx = createMockContext({ errors: billLookupTool.errors });
      mockApi.getBill.mockResolvedValue({ bill: { title: 'Test Bill' } });
      const input = billLookupTool.input.parse({
        operation: 'get',
        congress: 119,
        billType: 'hr',
        billNumber: '9479',
      });
      await billLookupTool.handler(input, ctx);
      expect(mockApi.getBill).toHaveBeenCalledWith(
        { congress: 119, billType: 'hr', billNumber: 9479 },
        ctx,
      );
      expect(getEnrichment(ctx).effectiveQuery).toContain('HR 9479');
    });

    it('accepts a zero-padded digit string', async () => {
      const ctx = createMockContext({ errors: billLookupTool.errors });
      mockApi.getBill.mockResolvedValue({ bill: { title: 'Test Bill' } });
      const input = billLookupTool.input.parse({
        operation: 'get',
        congress: 119,
        billType: 'hr',
        billNumber: '0009479',
      });
      await billLookupTool.handler(input, ctx);
      expect(mockApi.getBill).toHaveBeenCalledWith(
        expect.objectContaining({ billNumber: 9479 }),
        ctx,
      );
    });

    it('normalizes the string form on sub-resource operations too', async () => {
      const ctx = createMockContext({ errors: billLookupTool.errors });
      mockApi.getBillSubResource.mockResolvedValue({
        data: [],
        pagination: { count: 0, nextOffset: null },
      });
      const input = billLookupTool.input.parse({
        operation: 'actions',
        congress: 119,
        billType: 'hr',
        billNumber: '9479',
      });
      await billLookupTool.handler(input, ctx);
      expect(mockApi.getBillSubResource).toHaveBeenCalledWith(
        expect.objectContaining({ billNumber: 9479, subResource: 'actions' }),
        ctx,
      );
    });

    it.each([
      ['non-numeric', 'abc'],
      ['digits with a trailing letter', '9479x'],
      ['letter-infixed digits', '12a'],
      ['decimal', '94.5'],
      ['negative', '-5'],
      ['explicitly signed', '+5'],
      ['zero', '0'],
      ['zero-padded zero', '000'],
      ['empty', ''],
      ['whitespace-only', '   '],
      ['padded digits', ' 9479 '],
      ['scientific notation', '1e3'],
      ['hexadecimal', '0x10'],
    ])('rejects a %s billNumber at schema parse time', (_label, value) => {
      expect(() =>
        billLookupTool.input.parse({
          operation: 'get',
          congress: 119,
          billType: 'hr',
          billNumber: value,
        }),
      ).toThrow();
    });

    it('still rejects a non-positive numeric billNumber', () => {
      expect(() =>
        billLookupTool.input.parse({
          operation: 'get',
          congress: 119,
          billType: 'hr',
          billNumber: 0,
        }),
      ).toThrow();
      expect(() =>
        billLookupTool.input.parse({
          operation: 'get',
          congress: 119,
          billType: 'hr',
          billNumber: 1.5,
        }),
      ).toThrow();
    });
  });

  // ── #47: the subjects page carries the policy area alongside the subjects ──

  describe('subjects operation', () => {
    const subjectsPage = {
      data: [
        {
          subjectType: 'policyArea',
          name: 'International Affairs',
          updateDate: '2026-08-11T13:47:33Z',
        },
        {
          subjectType: 'legislativeSubject',
          name: 'Income tax deductions',
          updateDate: '2026-04-28T13:58:38Z',
        },
      ],
      pagination: { count: 4, nextOffset: 2 },
    };

    it('carries the policy area on both output surfaces', async () => {
      const ctx = createMockContext({ errors: billLookupTool.errors });
      mockApi.getBillSubResource.mockResolvedValue(subjectsPage);
      const input = billLookupTool.input.parse({
        operation: 'subjects',
        congress: 119,
        billType: 'hr',
        billNumber: 5334,
        limit: 2,
      });
      const result = await billLookupTool.handler(input, ctx);

      expect(result.data?.[0]).toMatchObject({
        subjectType: 'policyArea',
        name: 'International Affairs',
      });

      const content = billLookupTool.format!(result)
        .map((block) => ('text' in block ? block.text : ''))
        .join('\n');
      expect(content).toContain('International Affairs');
      expect(content).toContain('policyArea');
      expect(content).toContain('Income tax deductions');
      expect(content).toContain('next offset: 2');

      const enrichment = getEnrichment(ctx);
      expect(enrichment.totalCount).toBe(4);
      expect(enrichment.effectiveQuery).toContain('subjects for HR 5334');
      expect(enrichment.notice).toBeUndefined();
    });

    it('notices a bill with no subjects at all', async () => {
      const ctx = createMockContext({ errors: billLookupTool.errors });
      mockApi.getBillSubResource.mockResolvedValue({
        data: [],
        pagination: { count: 0, nextOffset: null },
      });
      const input = billLookupTool.input.parse({
        operation: 'subjects',
        congress: 119,
        billType: 'hr',
        billNumber: 5334,
      });
      const result = await billLookupTool.handler(input, ctx);

      expect(result.data).toHaveLength(0);
      expect(getEnrichment(ctx).notice).toMatch(/No subjects found for HR 5334/);
    });
  });

  it('throws when get is missing billType or billNumber', async () => {
    const ctx = createMockContext({ errors: billLookupTool.errors });
    const input = billLookupTool.input.parse({ operation: 'get', congress: 118 });
    await expect(billLookupTool.handler(input, ctx)).rejects.toThrow(/requires/);
  });

  it('fetches bill sub-resources', async () => {
    const ctx = createMockContext({ errors: billLookupTool.errors });
    mockApi.getBillSubResource.mockResolvedValue({
      data: [{ action: 'Introduced' }],
      pagination: { count: 1, nextOffset: null },
    });
    const input = billLookupTool.input.parse({
      operation: 'actions',
      congress: 118,
      billType: 'hr',
      billNumber: 1234,
    });
    const result = await billLookupTool.handler(input, ctx);
    expect(result.data).toHaveLength(1);
    expect(mockApi.getBillSubResource).toHaveBeenCalledWith(
      expect.objectContaining({ subResource: 'actions' }),
      ctx,
    );
  });

  it('maps related operation to relatedbills sub-resource', async () => {
    const ctx = createMockContext({ errors: billLookupTool.errors });
    mockApi.getBillSubResource.mockResolvedValue({
      data: [],
      pagination: { count: 0, nextOffset: null },
    });
    const input = billLookupTool.input.parse({
      operation: 'related',
      congress: 118,
      billType: 's',
      billNumber: 1,
    });
    await billLookupTool.handler(input, ctx);
    expect(mockApi.getBillSubResource).toHaveBeenCalledWith(
      expect.objectContaining({ subResource: 'relatedbills' }),
      ctx,
    );
  });

  it('ignores empty-string date filters from form-based clients', async () => {
    const ctx = createMockContext({ errors: billLookupTool.errors });
    mockApi.listBills.mockResolvedValue({
      data: [],
      pagination: { count: 0, nextOffset: null },
    });
    const input = billLookupTool.input.parse({
      operation: 'list',
      congress: 118,
      fromDateTime: '',
      toDateTime: '',
    });
    await billLookupTool.handler(input, ctx);
    const [paramsArg, passedCtx] = mockApi.listBills.mock.calls[0]!;
    expect(paramsArg.fromDateTime).toBeUndefined();
    expect(paramsArg.toDateTime).toBeUndefined();
    expect(passedCtx).toBe(ctx);
  });

  it('applies default limit and offset', () => {
    const input = billLookupTool.input.parse({ operation: 'list', congress: 118 });
    expect(input.limit).toBe(20);
    expect(input.offset).toBe(0);
  });

  it('populates notice when list returns empty results', async () => {
    const ctx = createMockContext({ errors: billLookupTool.errors });
    mockApi.listBills.mockResolvedValue({
      data: [],
      pagination: { count: 0, nextOffset: null },
    });
    const input = billLookupTool.input.parse({ operation: 'list', congress: 118, billType: 'hr' });
    await billLookupTool.handler(input, ctx);
    const enrichment = getEnrichment(ctx);
    expect(enrichment.totalCount).toBe(0);
    expect(enrichment.notice).toMatch(/No bills/);
  });

  // ── #70: version selection and character windowing on `summaries` ──

  describe('summaries operation', () => {
    /** `text` is exactly `textCharacters` long, wrapper included. */
    const summaryRow = (versionCode: string, actionDesc: string, textCharacters: number) => ({
      actionDate: '2024-03-09',
      actionDesc,
      updateDate: '2024-03-23T05:43:39Z',
      versionCode,
      text: `<p>${versionCode.padEnd(textCharacters - 7, 'z')}</p>`,
    });

    const joinText = (blocks: Array<{ type: string; text?: string }>) =>
      blocks.map((block) => block.text ?? '').join('\n');

    const summariesInput = (extra: Record<string, unknown> = {}) =>
      billLookupTool.input.parse({
        operation: 'summaries',
        congress: 118,
        billType: 'hr',
        billNumber: 2882,
        ...extra,
      });

    it('leaves a page inside both limits byte-identical on each surface', async () => {
      const ctx = createMockContext({ errors: billLookupTool.errors });
      const upstream = {
        data: [summaryRow('00', 'Introduced in House', 800)],
        pagination: { count: 1, nextOffset: null },
      };
      const before = JSON.stringify(upstream);
      const beforeContent = joinText(billLookupTool.format!(structuredClone(upstream)));
      mockApi.getBillSubResource.mockResolvedValue(structuredClone(upstream));

      const result = await billLookupTool.handler(summariesInput(), ctx);

      expect(JSON.stringify(billLookupTool.output.parse(result))).toBe(before);
      expect(joinText(billLookupTool.format!(result))).toBe(beforeContent);
      expect(getEnrichment(ctx).notice).toBeUndefined();
      expect(mockApi.getBillSubResource).toHaveBeenCalledWith(
        expect.objectContaining({ subResource: 'summaries', limit: 20, offset: 0 }),
        ctx,
      );
    });

    it('composes both cap notices and keeps row and text continuations independent', async () => {
      const source = summaryRow('49', 'Public Law', 100_005);
      mockApi.getBillSubResource.mockResolvedValue({
        data: [source],
        pagination: { count: 300, nextOffset: 250 },
      });
      const result = await runToolContract(
        billLookupTool,
        summariesInput({
          limit: 300,
          characterLimit: 120_000,
          fromDateTime: '2026-10-01T00:00:00Z',
        }),
      );
      expect(result.isError).not.toBe(true);
      const payload = result.structuredContent;
      const text = joinText(result.content);
      expect(payload).toMatchObject({
        data: [{ textNextOffset: 100_000, textTotalCharacters: 100_005 }],
        pagination: { count: 300, nextOffset: 250 },
      });
      for (const notice of [
        'fromDateTime, so it was ignored',
        'Requested limit 300; serving up to 250 rows.',
        'Requested characterLimit 120000; serving up to 100000 characters per window.',
      ]) {
        expect(payload).toMatchObject({ notice: expect.stringContaining(notice) });
        expect(text).toContain(notice);
      }
      expect(mockApi.getBillSubResource).toHaveBeenCalledWith(
        expect.objectContaining({ subResource: 'summaries', limit: 250, offset: 0 }),
        expect.anything(),
      );
    });

    it("selects one version over the bill's whole summary list", async () => {
      const ctx = createMockContext({ errors: billLookupTool.errors });
      mockApi.getBillSubResource.mockResolvedValue({
        data: [
          summaryRow('00', 'Introduced in House', 400),
          summaryRow('49', 'Public Law', 900),
          summaryRow('53', 'Passed House', 500),
        ],
        pagination: { count: 3, nextOffset: null },
      });

      const result = await billLookupTool.handler(summariesInput({ versionCode: '49' }), ctx);

      expect(mockApi.getBillSubResource).toHaveBeenCalledWith(
        expect.objectContaining({ subResource: 'summaries', limit: 250, offset: 0 }),
        ctx,
      );
      expect(result.data).toHaveLength(1);
      expect(result.data?.[0]).toMatchObject({ versionCode: '49', actionDesc: 'Public Law' });
      expect(result.pagination).toEqual({ count: 1, nextOffset: null });
      expect(getEnrichment(ctx).effectiveQuery).toContain('versionCode=49');
      expect(getEnrichment(ctx).notice).toBeUndefined();
    });

    it('treats an empty-string versionCode from a form client as omitted', async () => {
      const ctx = createMockContext({ errors: billLookupTool.errors });
      mockApi.getBillSubResource.mockResolvedValue({
        data: [summaryRow('00', 'Introduced in House', 400)],
        pagination: { count: 1, nextOffset: null },
      });

      await billLookupTool.handler(summariesInput({ versionCode: '' }), ctx);

      expect(mockApi.getBillSubResource).toHaveBeenCalledWith(
        expect.objectContaining({ limit: 20, offset: 0 }),
        ctx,
      );
    });

    it('returns an empty page and names the versions published when none match', async () => {
      const ctx = createMockContext({ errors: billLookupTool.errors });
      mockApi.getBillSubResource.mockResolvedValue({
        data: [summaryRow('00', 'Introduced in House', 400), summaryRow('49', 'Public Law', 400)],
        pagination: { count: 2, nextOffset: null },
      });

      const result = await billLookupTool.handler(summariesInput({ versionCode: '99' }), ctx);

      expect(result.data).toEqual([]);
      expect(result.pagination).toEqual({ count: 0, nextOffset: null });
      expect(getEnrichment(ctx).notice).toBe(
        "No summary with versionCode '99' for HR 2882. Versions published: 00, 49.",
      );
    });

    it('says so when the bill publishes no summaries at all', async () => {
      const ctx = createMockContext({ errors: billLookupTool.errors });
      mockApi.getBillSubResource.mockResolvedValue({
        data: [],
        pagination: { count: 0, nextOffset: null },
      });

      await billLookupTool.handler(summariesInput({ versionCode: '49' }), ctx);

      expect(getEnrichment(ctx).notice).toBe(
        "No summary with versionCode '49' for HR 2882. Congress.gov publishes no summaries for this bill.",
      );
    });

    it('pages the matching rows with limit and offset', async () => {
      const ctx = createMockContext({ errors: billLookupTool.errors });
      mockApi.getBillSubResource.mockResolvedValue({
        data: [
          summaryRow('49', 'Public Law', 400),
          summaryRow('00', 'Introduced in House', 400),
          summaryRow('49', 'Public Law (revised)', 400),
        ],
        pagination: { count: 3, nextOffset: null },
      });

      const first = await billLookupTool.handler(
        summariesInput({ versionCode: '49', limit: 1 }),
        ctx,
      );
      expect(first.data).toHaveLength(1);
      expect(first.pagination).toEqual({ count: 2, nextOffset: 1 });

      const second = await billLookupTool.handler(
        summariesInput({ versionCode: '49', limit: 1, offset: 1 }),
        createMockContext({ errors: billLookupTool.errors }),
      );
      expect(second.data?.[0]).toMatchObject({ actionDesc: 'Public Law (revised)' });
      expect(second.pagination).toEqual({ count: 2, nextOffset: null });
    });

    it('does not claim the version is missing when the offset ran past its rows', async () => {
      const ctx = createMockContext({ errors: billLookupTool.errors });
      mockApi.getBillSubResource.mockResolvedValue({
        data: [summaryRow('00', 'Introduced in House', 400), summaryRow('49', 'Public Law', 400)],
        pagination: { count: 2, nextOffset: null },
      });

      const result = await billLookupTool.handler(
        summariesInput({ versionCode: '49', offset: 5 }),
        ctx,
      );

      expect(result.data).toEqual([]);
      expect(result.pagination).toEqual({ count: 1, nextOffset: null });
      expect(getEnrichment(ctx).notice).toBeUndefined();
    });

    it('walks a long summary to the end and reassembles it exactly', async () => {
      const source = summaryRow('49', 'Public Law', 4_000);
      const windows: string[] = [];
      let characterOffset: number | null = 0;
      let total: number | undefined;

      for (let guard = 0; characterOffset !== null; guard++) {
        expect(guard).toBeLessThan(50);
        mockApi.getBillSubResource.mockResolvedValue({
          data: [structuredClone(source)],
          pagination: { count: 1, nextOffset: null },
        });
        const result = await billLookupTool.handler(
          summariesInput({ versionCode: '49', characterOffset, characterLimit: 700 }),
          createMockContext({ errors: billLookupTool.errors }),
        );
        const row = result.data?.[0] as Record<string, unknown>;
        windows.push(row.text as string);
        total = row.textTotalCharacters as number;
        const next = row.textNextOffset;
        characterOffset = typeof next === 'number' ? next : null;
      }

      expect(total).toBe(4_000);
      expect(windows.join('')).toBe(source.text);
      expect(windows.length).toBeGreaterThan(5);
      expect(windows.every((window) => window.length > 0 && window.length <= 700)).toBe(true);
    });

    it('fails with offset_past_end when every row is exhausted', async () => {
      const ctx = createMockContext({ errors: billLookupTool.errors });
      mockApi.getBillSubResource.mockResolvedValue({
        data: [summaryRow('49', 'Public Law', 400)],
        pagination: { count: 1, nextOffset: null },
      });

      await expect(
        billLookupTool.handler(summariesInput({ versionCode: '49', characterOffset: 400 }), ctx),
      ).rejects.toMatchObject({
        code: JsonRpcErrorCode.ValidationError,
        data: {
          reason: 'offset_past_end',
          characterOffset: 400,
          recovery: { hint: expect.stringContaining('textNextOffset') },
        },
      });
    });

    it('still returns the rows that have text left at that offset', async () => {
      const ctx = createMockContext({ errors: billLookupTool.errors });
      mockApi.getBillSubResource.mockResolvedValue({
        data: [summaryRow('00', 'Introduced in House', 300), summaryRow('49', 'Public Law', 900)],
        pagination: { count: 2, nextOffset: null },
      });

      const result = await billLookupTool.handler(summariesInput({ characterOffset: 400 }), ctx);

      const rows = result.data as Array<Record<string, unknown>>;
      expect(rows[0]).toMatchObject({ text: '', textTotalCharacters: 300 });
      expect(rows[1]?.text).toHaveLength(500);
      const content = joinText(billLookupTool.format!(result));
      expect(content).toContain("0 of 300 characters — characterOffset is past this summary's end");
    });

    /** #98: `limit` is the only page boundary — no response-size stop. */
    it('returns every version on the page, whatever it serializes to', async () => {
      const ctx = createMockContext({ errors: billLookupTool.errors });
      const rows = Array.from({ length: 12 }, (_, index) =>
        summaryRow(String(index).padStart(2, '0'), `Version ${index}`, 6_000),
      );
      mockApi.getBillSubResource.mockResolvedValue({
        data: structuredClone(rows),
        pagination: { count: 12, nextOffset: null },
      });

      const result = await billLookupTool.handler(
        summariesInput({ limit: 12, characterLimit: DEFAULT_SUMMARY_TEXT_CHARACTERS }),
        ctx,
      );

      expect(JSON.stringify(result.data).length).toBeGreaterThan(70_000);
      expect(result.data).toEqual(rows);
      expect(result.pagination).toEqual({ count: 12, nextOffset: null });
      expect(getEnrichment(ctx).notice).toBeUndefined();
    });

    it('returns every row past the row window, each one windowed', async () => {
      const lengths = [104_405, 120_000, 135_000, 150_000, 173_872];
      mockApi.getBillSubResource.mockResolvedValue({
        data: lengths.map((length, index) => summaryRow(`0${index}`, `Version ${index}`, length)),
        pagination: { count: 5, nextOffset: null },
      });

      const result = await runToolContract(billLookupTool, {
        operation: 'summaries',
        congress: 119,
        billType: 'hr',
        billNumber: 1,
      });

      expect(result.isError).toBeFalsy();
      const structured = billLookupTool.output.parse(result.structuredContent) as {
        data?: Array<Record<string, unknown>>;
        pagination?: unknown;
        notice?: string;
      };
      expect(structured.data).toHaveLength(5);
      expect(structured.pagination).toEqual({ count: 5, nextOffset: null });
      for (const [index, row] of (structured.data ?? []).entries()) {
        expect(row).toMatchObject({
          textTotalCharacters: lengths[index],
          textTruncated: true,
          textNextOffset: DEFAULT_BILL_SUMMARIES_TEXT_CHARACTERS,
        });
      }
      const notice = (result.structuredContent as { notice: string }).notice;
      expect(notice).toMatch(/^Summary text on row 1 runs 104,405 characters; /);
      expect(notice).toContain('5 rows on this page carry windowed text');
      expect(notice).not.toContain('characterLimit');
      expect(notice).not.toMatch(/budget|rows requested/);
      const content = joinText(result.content as Array<{ type: string; text?: string }>);
      expect(content).toContain('Version 0');
      expect(content).toContain('Version 4');
      expect(content).not.toMatch(/budget|rows requested/);
    });

    it('carries the window fields through the declared output schema and content[]', async () => {
      mockApi.getBillSubResource.mockResolvedValue({
        data: [summaryRow('49', 'Public Law', DEFAULT_SUMMARY_TEXT_CHARACTERS + 3_000)],
        pagination: { count: 1, nextOffset: null },
      });

      const result = await runToolContract(billLookupTool, {
        operation: 'summaries',
        congress: 118,
        billType: 'hr',
        billNumber: 2882,
        versionCode: '49',
      });

      expect(result.isError).toBeFalsy();
      const structured = billLookupTool.output.parse(result.structuredContent) as {
        data?: Array<Record<string, unknown>>;
      };
      expect(structured.data?.[0]).toMatchObject({
        textTotalCharacters: DEFAULT_SUMMARY_TEXT_CHARACTERS + 3_000,
        textTruncated: true,
        textNextOffset: DEFAULT_SUMMARY_TEXT_CHARACTERS,
      });

      const content = joinText(result.content as Array<{ type: string; text?: string }>);
      expect(content).toContain('**Summary text:** characters 1–25,000 of 28,000');
      expect(content).toContain('**Truncated:** true');
      expect(content).toContain('next characterOffset: 25000');
    });

    it('names a continuation call its own schema accepts verbatim', async () => {
      const ctx = createMockContext({ errors: billLookupTool.errors });
      mockApi.getBillSubResource.mockResolvedValue({
        data: [summaryRow('49', 'Public Law', DEFAULT_SUMMARY_TEXT_CHARACTERS + 3_000)],
        pagination: { count: 1, nextOffset: null },
      });

      await billLookupTool.handler(summariesInput({ versionCode: '49' }), ctx);
      const notice = getEnrichment(ctx).notice as string;

      expect(notice).toContain(
        'Continue with: congressgov_bill_lookup {"operation":"summaries","congress":118,"billType":"hr","billNumber":"2882","versionCode":"49","characterOffset":25000}',
      );
      const args = notice.slice(notice.indexOf('{', notice.indexOf('congressgov_bill_lookup ')));
      expect(
        billLookupTool.input.parse(JSON.parse(args.slice(0, args.indexOf('}') + 1))),
      ).toMatchObject({
        operation: 'summaries',
        billType: 'hr',
        billNumber: '2882',
        characterOffset: 25_000,
      });
    });

    it('defaults to 5,000 characters when characterLimit and versionCode are omitted or blank', async () => {
      for (const versionCode of [undefined, '', '   ']) {
        mockApi.getBillSubResource.mockResolvedValue({
          data: [
            summaryRow('00', 'Introduced in House', DEFAULT_BILL_SUMMARIES_TEXT_CHARACTERS),
            summaryRow('49', 'Public Law', DEFAULT_BILL_SUMMARIES_TEXT_CHARACTERS + 1_500),
          ],
          pagination: { count: 2, nextOffset: null },
        });
        const result = await runToolContract(billLookupTool, {
          operation: 'summaries',
          congress: 119,
          billType: 'hr',
          billNumber: 1,
          ...(versionCode !== undefined ? { versionCode } : {}),
        });
        expect(result.isError).toBeFalsy();
        const structured = result.structuredContent as {
          data: Array<Record<string, unknown>>;
          notice: string;
        };
        expect(structured.data[0]).not.toHaveProperty('textTotalCharacters');
        expect(structured.data[1]).toMatchObject({
          textTotalCharacters: DEFAULT_BILL_SUMMARIES_TEXT_CHARACTERS + 1_500,
          textTruncated: true,
          textNextOffset: DEFAULT_BILL_SUMMARIES_TEXT_CHARACTERS,
        });
        expect(structured.notice).toBe(
          'Summary text on row 2 runs 6,500 characters; characters 1–5,000 returned. Continue with: congressgov_bill_lookup {"operation":"summaries","congress":119,"billType":"hr","billNumber":"1","versionCode":"49","characterOffset":5000}',
        );
        expect(joinText(result.content)).toContain('characters 1–5,000 of 6,500');
      }
    });

    it('forwards explicit and clamped characterLimit in summary continuations only when supplied', async () => {
      mockApi.getBillSubResource.mockResolvedValue({
        data: [summaryRow('49', 'Public Law', 120_000)],
        pagination: { count: 1, nextOffset: null },
      });

      const explicit = await runToolContract(billLookupTool, {
        operation: 'summaries',
        congress: 119,
        billType: 'hr',
        billNumber: 1,
        characterLimit: 12_000,
      });
      expect((explicit.structuredContent as { notice: string }).notice).toContain(
        '{"operation":"summaries","congress":119,"billType":"hr","billNumber":"1","versionCode":"49","characterOffset":12000,"characterLimit":12000}',
      );

      const clamped = await runToolContract(billLookupTool, {
        operation: 'summaries',
        congress: 119,
        billType: 'hr',
        billNumber: 1,
        versionCode: '49',
        characterLimit: 150_000,
      });
      const clampedNotice = (clamped.structuredContent as { notice: string }).notice;
      expect(clampedNotice).toContain(
        'Requested characterLimit 150000; serving up to 100000 characters per window.',
      );
      expect(clampedNotice).toContain(
        '{"operation":"summaries","congress":119,"billType":"hr","billNumber":"1","versionCode":"49","characterOffset":100000,"characterLimit":100000}',
      );

      const byVersion = await runToolContract(billLookupTool, {
        operation: 'summaries',
        congress: 119,
        billType: 'hr',
        billNumber: 1,
        versionCode: '49',
      });
      const byVersionNotice = (byVersion.structuredContent as { notice: string }).notice;
      expect(byVersionNotice).toContain('"characterOffset":25000}');
      expect(byVersionNotice).not.toContain('characterLimit');
    });

    it('emits no ignored-input notice for characterLimit on other operations', async () => {
      mockApi.listBills.mockResolvedValue({
        data: [{ number: '1' }],
        pagination: { count: 1, nextOffset: null },
      });
      const list = await runToolContract(billLookupTool, {
        operation: 'list',
        congress: 119,
        characterLimit: 1_000,
      });
      expect(list.structuredContent).not.toHaveProperty('notice');
    });

    it('ignores versionCode on the other sub-resource operations', async () => {
      const ctx = createMockContext({ errors: billLookupTool.errors });
      mockApi.getBillSubResource.mockResolvedValue({
        data: [{ actionDate: '2024-01-01', text: 'Introduced.' }],
        pagination: { count: 1, nextOffset: null },
      });

      await billLookupTool.handler(
        billLookupTool.input.parse({
          operation: 'actions',
          congress: 118,
          billType: 'hr',
          billNumber: 2882,
          versionCode: '49',
        }),
        ctx,
      );

      expect(mockApi.getBillSubResource).toHaveBeenCalledWith(
        expect.objectContaining({ subResource: 'actions', limit: 20, offset: 0 }),
        ctx,
      );
    });

    it.each(['list', 'get', 'actions'] as const)(
      "names versionCode ignored on '%s' on both surfaces",
      async (operation) => {
        mockApi.listBills.mockResolvedValue({
          data: [{ number: '2882' }],
          pagination: { count: 1, nextOffset: null },
        });
        mockApi.getBill.mockResolvedValue({ bill: { title: 'Test Bill' } });
        mockApi.getBillSubResource.mockResolvedValue({
          data: [{ actionDate: '2024-01-01', text: 'Introduced.' }],
          pagination: { count: 1, nextOffset: null },
        });
        const notice = `'${operation}' does not use versionCode, so it was ignored.`;

        const result = await runToolContract(billLookupTool, {
          operation,
          congress: 118,
          ...(operation === 'list' ? {} : { billType: 'hr', billNumber: 2882 }),
          versionCode: '00',
        });

        expect(result.isError).not.toBe(true);
        expect(result.structuredContent).toMatchObject({ notice });
        expect(joinText(result.content)).toContain(notice);
      },
    );

    it('names versionCode beside find in one sentence, and stays silent on a blank versionCode', async () => {
      mockApi.getBill.mockResolvedValue({ bill: { title: 'Test Bill' } });
      const bill = { operation: 'get', congress: 118, billType: 'hr', billNumber: 2882 } as const;

      const both = await runToolContract(billLookupTool, {
        ...bill,
        find: 'tax',
        versionCode: '00',
      });
      expect(both.structuredContent).toMatchObject({
        notice: "'get' does not use find or versionCode, so they were ignored.",
      });

      for (const versionCode of ['', '   ']) {
        const blank = await runToolContract(billLookupTool, { ...bill, versionCode });
        expect(blank.structuredContent, JSON.stringify(versionCode)).not.toHaveProperty('notice');
      }
    });

    it("draws no ignored-input notice for versionCode on 'summaries', which reads it", async () => {
      mockApi.getBillSubResource.mockResolvedValue({
        data: [summaryRow('00', 'Introduced in House', 600)],
        pagination: { count: 1, nextOffset: null },
      });

      const result = await runToolContract(billLookupTool, {
        operation: 'summaries',
        congress: 118,
        billType: 'hr',
        billNumber: 2882,
        versionCode: '00',
      });

      expect(result.isError).not.toBe(true);
      expect(result.structuredContent).not.toHaveProperty('notice');
    });
  });

  // ── #94: the echo spells the congress ordinal ──

  describe('congress ordinal in the echo', () => {
    it.each([
      ['get', 121, 'HR 1 in the 121st Congress'],
      ['titles', 102, 'titles for HR 1 in the 102nd Congress'],
      ['summaries', 103, 'summaries for HR 1 in the 103rd Congress'],
    ] as const)('%s at congress %i echoes %j', async (operation, congress, echo) => {
      mockApi.getBill.mockResolvedValue({ bill: { title: 'Test Bill' } });
      mockApi.getBillSubResource.mockResolvedValue({
        data: [],
        pagination: { count: 0, nextOffset: null },
      });
      const ctx = createMockContext({ errors: billLookupTool.errors });

      await billLookupTool.handler(
        billLookupTool.input.parse({ operation, congress, billType: 'hr', billNumber: 1 }),
        ctx,
      );

      expect(getEnrichment(ctx).effectiveQuery).toBe(echo);
    });
  });

  // ── #97: the date pair filters 'list' only ──

  describe('fromDateTime/toDateTime outside list', () => {
    const actionsPage = {
      data: [{ actionDate: '2024-01-01', text: 'Introduced in House.' }],
      pagination: { count: 1, nextOffset: null },
    };

    it('serves the rows and names the ignored bound on a sub-resource', async () => {
      mockApi.getBillSubResource.mockResolvedValue(structuredClone(actionsPage));

      const result = await runToolContract(billLookupTool, {
        operation: 'actions',
        congress: 118,
        billType: 'hr',
        billNumber: 2,
        fromDateTime: '2024-01-01T00:00:00Z',
      });

      expect(result.isError).toBeFalsy();
      expect(mockApi.getBillSubResource).toHaveBeenCalledWith(
        expect.objectContaining({ subResource: 'actions', limit: 20, offset: 0 }),
        expect.anything(),
      );
      const notice = "'actions' does not use fromDateTime, so it was ignored.";
      expect(result.structuredContent).toMatchObject({ ...actionsPage, notice });
      const content = (result.content as Array<{ type: string; text?: string }>)
        .map((block) => block.text ?? '')
        .join('\n');
      expect(content).toContain('Introduced in House.');
      expect(content).toContain(notice);
    });

    it("names both bounds on 'get'", async () => {
      mockApi.getBill.mockResolvedValue({ bill: { title: 'Test Bill' } });
      const ctx = createMockContext({ errors: billLookupTool.errors });

      const result = await billLookupTool.handler(
        billLookupTool.input.parse({
          operation: 'get',
          congress: 118,
          billType: 'hr',
          billNumber: 2,
          fromDateTime: '2024-01-01T00:00:00Z',
          toDateTime: '2024-12-31T00:00:00Z',
        }),
        ctx,
      );

      expect(result.bill).toEqual({ title: 'Test Bill' });
      expect(getEnrichment(ctx).notice).toBe(
        "'get' does not use fromDateTime or toDateTime, so they were ignored.",
      );
    });

    it('composes with the summary window notice instead of replacing it', async () => {
      mockApi.getBillSubResource.mockResolvedValue({
        data: [{ versionCode: '00', text: 'z'.repeat(DEFAULT_SUMMARY_TEXT_CHARACTERS + 10) }],
        pagination: { count: 1, nextOffset: null },
      });
      const ctx = createMockContext({ errors: billLookupTool.errors });

      await billLookupTool.handler(
        billLookupTool.input.parse({
          operation: 'summaries',
          congress: 118,
          billType: 'hr',
          billNumber: 2,
          toDateTime: '2024-12-31T00:00:00Z',
        }),
        ctx,
      );

      const notice = getEnrichment(ctx).notice as string;
      expect(notice).toMatch(/^'summaries' does not use toDateTime, so it was ignored\. /);
      expect(notice).toContain('Summary text on row 1 runs');
    });

    it('stays silent on blank bounds', async () => {
      mockApi.getBillSubResource.mockResolvedValue(structuredClone(actionsPage));
      const ctx = createMockContext({ errors: billLookupTool.errors });

      await billLookupTool.handler(
        billLookupTool.input.parse({
          operation: 'actions',
          congress: 118,
          billType: 'hr',
          billNumber: 2,
          fromDateTime: '',
          toDateTime: '   ',
        }),
        ctx,
      );

      expect(getEnrichment(ctx).notice).toBeUndefined();
    });

    it("applies the bounds on 'list' without a notice", async () => {
      mockApi.listBills.mockResolvedValue({
        data: [{ number: '1' }],
        pagination: { count: 1, nextOffset: null },
      });
      const ctx = createMockContext({ errors: billLookupTool.errors });

      await billLookupTool.handler(
        billLookupTool.input.parse({
          operation: 'list',
          congress: 118,
          fromDateTime: '2024-01-01T00:00:00Z',
        }),
        ctx,
      );

      expect(mockApi.listBills).toHaveBeenCalledWith(
        expect.objectContaining({ fromDateTime: '2024-01-01T00:00:00Z' }),
        ctx,
      );
      expect(getEnrichment(ctx).notice).toBeUndefined();
    });

    it('still rejects a malformed bound before any request', async () => {
      const ctx = createMockContext({ errors: billLookupTool.errors });

      await expect(
        billLookupTool.handler(
          billLookupTool.input.parse({
            operation: 'actions',
            congress: 118,
            billType: 'hr',
            billNumber: 2,
            toDateTime: '2024-12-31T23:59:59',
          }),
          ctx,
        ),
      ).rejects.toThrow(/ISO 8601/);
      expect(mockApi.getBillSubResource).not.toHaveBeenCalled();
    });

    it('describes both bounds as list-only', () => {
      const shape = billLookupTool.input.shape;
      expect(shape.fromDateTime.description).toContain("'list' only");
      expect(shape.toDateTime.description).toContain("'list' only");
    });
  });

  describe('document window inputs', () => {
    it('leaves characterLimit unset until the operation selects its default', () => {
      const input = billLookupTool.input.parse({ operation: 'list', congress: 118 });
      expect(input.characterOffset).toBe(0);
      expect(input.characterLimit).toBeUndefined();
    });

    it('describes both operations and both defaults that read the window', () => {
      const shape = billLookupTool.input.shape;
      expect(shape.characterOffset.description).toContain("'summaries'");
      expect(shape.characterOffset.description).toContain("'content'");
      expect(shape.characterLimit.description).toContain("'summaries'");
      expect(shape.characterLimit.description).toContain("'content'");
      expect(shape.characterLimit.description).toContain('5000');
      expect(shape.characterLimit.description).toContain('25000');
      expect(shape.characterLimit.description).toContain('100000');
      expect(billLookupTool.description).toContain('5000');
      expect(billLookupTool.description).toContain('25000');
    });
  });
});

// ── #102: a bill action's recorded vote points at congressgov_roll_votes ──

describe('billLookupTool — actions roll vote pointer (issue #102)', () => {
  const mockApi = { getBillSubResource: vi.fn() };

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getCongressApi).mockReturnValue(mockApi as any);
  });

  /** A `recordedVotes` entry as Congress.gov's bill actions carry it (2026-11-03). */
  const recorded = (
    chamber: 'House' | 'Senate',
    congress: number,
    sessionNumber: number,
    rollNumber: number,
  ) => ({ chamber, congress, date: '2021-11-06T03:27:28Z', rollNumber, sessionNumber });

  /** /bill/117/hr/3684/actions — House passage (Roll no. 369). */
  const house369 = {
    actionCode: 'H41610',
    actionDate: '2021-11-05',
    actionTime: '23:27:28',
    recordedVotes: [
      { ...recorded('House', 117, 1, 369), url: 'https://clerk.house.gov/evs/2021/roll369.xml' },
    ],
    sourceSystem: { code: 2, name: 'House floor actions' },
    text: 'On motion that the House agree to the Senate amendment Agreed to by the Yeas and Nays: 228 - 206 (Roll no. 369). (consideration: CR H6230-6231)',
    type: 'ResolvingDifferences',
  };
  /** /bill/117/hr/3684/actions — Senate passage (Record Vote Number: 314). */
  const senate314 = {
    actionDate: '2021-08-10',
    recordedVotes: [recorded('Senate', 117, 1, 314)],
    sourceSystem: { name: 'Senate' },
    text: 'Passed Senate with an amendment by Yea-Nay Vote. 69 - 30. Record Vote Number: 314.',
    type: 'Floor',
  };
  /** /bill/117/hr/3684/actions — an action recording no vote. */
  const introduced = {
    actionCode: 'Intro-H',
    actionDate: '2021-06-04',
    sourceSystem: { code: 9, name: 'Library of Congress' },
    text: 'Introduced in House',
    type: 'IntroReferral',
  };

  const actionsOf = async (billCongress: number, billNumber: number, rows: unknown[]) => {
    mockApi.getBillSubResource.mockResolvedValue({
      data: rows,
      pagination: { count: rows.length, nextOffset: null },
    });
    const ctx = createMockContext({ errors: billLookupTool.errors });
    const input = billLookupTool.input.parse({
      operation: 'actions',
      congress: billCongress,
      billType: 'hr',
      billNumber,
    });
    const result = await billLookupTool.handler(input, ctx);
    return result.data as Array<Record<string, unknown>>;
  };

  it('points H.R. 3684 (117th) rows at their House and Senate roll calls, leaving the rest as served', async () => {
    const rows = await actionsOf(117, 3684, [house369, senate314, introduced]);
    expect(rows).toEqual([
      { ...house369, rollVote: { chamber: 'house', congress: 117, session: 1, voteNumber: 369 } },
      { ...senate314, rollVote: { chamber: 'senate', congress: 117, session: 1, voteNumber: 314 } },
      introduced,
    ]);
    expect('rollVote' in (rows[2] as object)).toBe(false);
  });

  it("points the H.R. 6395 (116th) veto override cast on 2021-01-01 at session 2's vote 292", async () => {
    const override = {
      actionDate: '2021-01-01',
      recordedVotes: [recorded('Senate', 116, 2, 292)],
      sourceSystem: { name: 'Senate' },
      text: 'Passed Senate over veto by Yea-Nay Vote. 81 - 13. Record Vote Number: 292.',
      type: 'Veto',
    };
    const [row] = await actionsOf(116, 6395, [override]);
    expect(row?.rollVote).toEqual({
      chamber: 'senate',
      congress: 116,
      session: 2,
      voteNumber: 292,
    });
  });

  it('points H.R. 2029 (114th) House and Senate rows, and omits H.R. 1 (108th) House rows while keeping Senate', async () => {
    const house703 = { ...house369, recordedVotes: [recorded('House', 114, 1, 703)] };
    const house705 = { ...house369, recordedVotes: [recorded('House', 114, 1, 705)] };
    const senate339 = { ...senate314, recordedVotes: [recorded('Senate', 114, 1, 339)] };
    const [h703, h705, s339] = await actionsOf(114, 2029, [house703, house705, senate339]);
    expect(h703?.rollVote).toEqual({
      chamber: 'house',
      congress: 114,
      session: 1,
      voteNumber: 703,
    });
    expect(h705?.rollVote).toEqual({
      chamber: 'house',
      congress: 114,
      session: 1,
      voteNumber: 705,
    });
    expect(s339?.rollVote).toEqual({
      chamber: 'senate',
      congress: 114,
      session: 1,
      voteNumber: 339,
    });

    const house669 = { ...house369, recordedVotes: [recorded('House', 108, 1, 669)] };
    const house670 = { ...house369, recordedVotes: [recorded('House', 108, 1, 670)] };
    const senate459 = { ...senate314, recordedVotes: [recorded('Senate', 108, 1, 459)] };
    const [h669, h670, s459] = await actionsOf(108, 1, [house669, house670, senate459]);
    expect(h669).toEqual(house669);
    expect(h670).toEqual(house670);
    expect(s459?.rollVote).toEqual({
      chamber: 'senate',
      congress: 108,
      session: 1,
      voteNumber: 459,
    });
  });

  it('gives every H.R. 1 (100th) row none', async () => {
    const house14 = { ...house369, recordedVotes: [recorded('House', 100, 1, 14)] };
    const senate19 = { ...senate314, recordedVotes: [recorded('Senate', 100, 1, 19)] };
    expect(await actionsOf(100, 1, [house14, senate19])).toEqual([house14, senate19]);
  });

  it('gives a row recording several votes none', async () => {
    const both = {
      ...house369,
      recordedVotes: [...house369.recordedVotes, ...senate314.recordedVotes],
    };
    expect(await actionsOf(117, 3684, [both])).toEqual([both]);
  });

  it('adds no pointer on another sub-resource', async () => {
    mockApi.getBillSubResource.mockResolvedValue({
      data: [{ ...house369 }],
      pagination: { count: 1, nextOffset: null },
    });
    const ctx = createMockContext({ errors: billLookupTool.errors });
    const input = billLookupTool.input.parse({
      operation: 'amendments',
      congress: 117,
      billType: 'hr',
      billNumber: 3684,
    });
    const result = await billLookupTool.handler(input, ctx);
    expect(result.data).toEqual([house369]);
  });

  it('carries the pointer through the declared output schema and onto content[]', async () => {
    mockApi.getBillSubResource.mockResolvedValue({
      data: [house369, senate314],
      pagination: { count: 101, nextOffset: 2 },
    });
    const result = await runToolContract(billLookupTool, {
      operation: 'actions',
      congress: 117,
      billType: 'hr',
      billNumber: 3684,
      limit: 2,
    });
    expect(result.isError).toBeFalsy();
    const structured = billLookupTool.output.parse(result.structuredContent) as {
      data?: Array<{ rollVote?: unknown }>;
    };
    expect(structured.data?.map((row) => row.rollVote)).toEqual([
      { chamber: 'house', congress: 117, session: 1, voteNumber: 369 },
      { chamber: 'senate', congress: 117, session: 1, voteNumber: 314 },
    ]);
    const content = (result.content as Array<{ type: string; text?: string }>)
      .map((b) => b.text ?? '')
      .join('\n');
    expect(content).toContain(
      '**House Roll Vote:** congressgov_roll_votes chamber=house, congress=117, session=1, voteNumber=369',
    );
    expect(content).toContain(
      '**Senate Roll Vote:** congressgov_roll_votes chamber=senate, congress=117, session=1, voteNumber=314',
    );
  });

  it('names the chain to congressgov_roll_votes in its description', () => {
    expect(billLookupTool.description).toContain('rollVote');
    expect(billLookupTool.description).toContain('congressgov_roll_votes');
  });
});

// ── 'text' rows carry the textVersionIndex 'content' reads them by ──

/**
 * Run through the real CongressApiService and CongressDocumentsService behind a
 * fetch stub that pages `/text` the way Congress.gov does (`textVersionsBody`):
 * an enacted bill's Public Law version follows every page, and its index is the
 * last one, not its position on the page.
 */
describe("billLookupTool — 'text' rows carry the index 'content' reads", () => {
  /** A version row whose one Formatted Text URL names the version. */
  const version = (congress: number, slug: string, type: string, date: string | null) => ({
    date,
    formats: [
      {
        type: 'Formatted Text',
        url: `https://www.congress.gov/${congress}/bills/hr/BILLS-${congress}-${slug}.htm`,
      },
    ],
    type,
  });

  /** /bill/119/hr/1/text (2026-11-11): five versions paged, the Public Law version after every page. */
  const ENACTED_PAGED: TextVersionRow[] = [
    version(119, 'enr', 'Enrolled Bill', null),
    version(119, 'eas', 'Engrossed Amendment Senate', '2025-07-01T04:00:00Z'),
    version(119, 'pcs', 'Placed on Calendar Senate', '2025-06-28T04:00:00Z'),
    version(119, 'eh', 'Engrossed in House', '2025-05-22T04:00:00Z'),
    version(119, 'rh', 'Reported in House', '2025-05-20T04:00:00Z'),
  ];
  const PUBLIC_LAW = version(119, 'pl', 'Public Law', '2025-07-05T03:59:59Z');
  /** /bill/118/hr/2/text (2026-11-11): never enrolled, nothing appended. */
  const NEVER_ENACTED: TextVersionRow[] = [
    version(118, 'pcs', 'Placed on Calendar Senate', '2023-05-16T04:00:00Z'),
    version(118, 'eh', 'Engrossed in House', '2023-05-11T04:00:00Z'),
    version(118, 'ih', 'Introduced in House', '2023-05-02T04:00:00Z'),
  ];
  const DOCUMENT_URLS = [...ENACTED_PAGED, PUBLIC_LAW, ...NEVER_ENACTED].map(
    (row) => row.formats[0]!.url,
  );

  function fetchStub(input: string | URL | Request): Promise<Response> {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.hostname === 'www.congress.gov') {
      return Promise.resolve(
        DOCUMENT_URLS.includes(url.href)
          ? new Response(`<pre>${url.pathname}</pre>`, { headers: { 'content-type': 'text/html' } })
          : new Response('Not Found', { status: 404, headers: { 'content-type': 'text/html' } }),
      );
    }
    const body =
      url.pathname === '/v3/bill/119/hr/1/text'
        ? textVersionsBody(url, ENACTED_PAGED, PUBLIC_LAW)
        : url.pathname === '/v3/bill/118/hr/2/text'
          ? textVersionsBody(url, NEVER_ENACTED)
          : undefined;
    return Promise.resolve(
      body
        ? new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } })
        : new Response('{}', { status: 404, headers: { 'content-type': 'application/json' } }),
    );
  }

  beforeEach(async () => {
    const actual = await vi.importActual<
      typeof import('@/services/congress-api/congress-api-service.js')
    >('@/services/congress-api/congress-api-service.js');
    vi.mocked(getCongressApi).mockReturnValue(new actual.CongressApiService());
    vi.stubGlobal('fetch', vi.fn(fetchStub));
    initCongressDocuments();
  });

  afterEach(() => vi.unstubAllGlobals());

  const BILLS = {
    enacted: { congress: 119, billNumber: 1, versions: [...ENACTED_PAGED, PUBLIC_LAW] },
    'never enacted': { congress: 118, billNumber: 2, versions: NEVER_ENACTED },
  } as const;

  const text = (bill: keyof typeof BILLS) => (paging: { limit: number; offset: number }) =>
    runToolContract(billLookupTool, {
      operation: 'text',
      congress: BILLS[bill].congress,
      billType: 'hr',
      billNumber: BILLS[bill].billNumber,
      ...paging,
    });

  const content = (bill: keyof typeof BILLS, textVersionIndex: number) =>
    runToolContract(billLookupTool, {
      operation: 'content',
      congress: BILLS[bill].congress,
      billType: 'hr',
      billNumber: BILLS[bill].billNumber,
      textVersionIndex,
    });

  it.each(Object.keys(BILLS) as Array<keyof typeof BILLS>)(
    "'content' reads the version at each index of the %s bill, and fails one past the last",
    async (bill) => {
      const { billNumber, versions } = BILLS[bill];
      for (const [index, row] of versions.entries()) {
        const result = await content(bill, index);
        expect(result.structuredContent, `index ${index}`).toMatchObject({
          content: {
            sourceUrl: row.formats[0]!.url,
            documentTitle: `HR ${billNumber} — ${row.type}`,
          },
        });
      }
      const past = await content(bill, versions.length);
      expect(past.structuredContent).toMatchObject({
        error: { data: { reason: 'document_unavailable', available: versions.length } },
      });
    },
  );

  it.each([
    [1, [[0], [1], [2], [3], [4], [5], []]],
    [2, [[0, 1], [2, 3], [4, 5], []]],
    [3, [[0, 1, 2], [3, 4, 5], []]],
    [5, [[0, 1, 2, 3, 4], [5], []]],
    [20, [[0, 1, 2, 3, 4, 5], []]],
  ])(
    'heads every row of the enacted bill at limit %i with the index content reads, each version once',
    async (limit, indices) => {
      const pages = await walkTextPages(text('enacted'), limit);
      expect(pages.map((page) => page.rows.map((row) => row.textVersionIndex))).toEqual(indices);
      const publicLaw = pages
        .flatMap((page) => page.rows)
        .filter((row) => row.type === 'Public Law');
      expect(publicLaw).toEqual([{ ...PUBLIC_LAW, textVersionIndex: 5 }]);

      const byIndex = versionsByIndex(pages);
      expect([...byIndex.keys()].sort((a, b) => a - b)).toEqual([0, 1, 2, 3, 4, 5]);
      for (const [index, row] of byIndex) {
        const result = await content('enacted', index);
        expect(result.structuredContent, `index ${index}`).toMatchObject({
          content: { sourceUrl: row.formats[0]!.url },
        });
      }
    },
  );

  it.each([
    [1, [[0], [1], [2], []]],
    [2, [[0, 1], [2], []]],
    [20, [[0, 1, 2], []]],
  ])(
    'heads every row of the never-enacted bill at limit %i by its offset, with nothing appended',
    async (limit, indices) => {
      const pages = await walkTextPages(text('never enacted'), limit);
      expect(pages.map((page) => page.rows.map((row) => row.textVersionIndex))).toEqual(indices);

      for (const [index, row] of versionsByIndex(pages)) {
        const result = await content('never enacted', index);
        expect(result.structuredContent, `index ${index}`).toMatchObject({
          content: { sourceUrl: row.formats[0]!.url },
        });
      }
    },
  );

  it('advertises textVersionIndex on the data rows of the output schema', () => {
    const parsed = billLookupTool.output.parse({
      data: [{ ...PUBLIC_LAW, textVersionIndex: 5 }],
      pagination: { count: 6, nextOffset: null },
    }) as { data: Array<Record<string, unknown>> };
    expect(parsed.data[0]?.textVersionIndex).toBe(5);
    expect(() =>
      billLookupTool.output.parse({
        data: [{ ...PUBLIC_LAW, textVersionIndex: -1 }],
        pagination: { count: 6, nextOffset: null },
      }),
    ).toThrow();
  });

  it("defaults 'content' characterLimit to 25,000 when omitted", async () => {
    const longDoc = 'b'.repeat(DEFAULT_CONTENT_CHARACTERS + 1_000);
    const url = PUBLIC_LAW.formats[0]!.url;
    const fetchSpy = vi.fn((input: string | URL | Request) => {
      const parsed = new URL(input instanceof Request ? input.url : String(input));
      if (parsed.pathname === '/v3/bill/119/hr/1/text') {
        return Promise.resolve(
          new Response(JSON.stringify(textVersionsBody(parsed, ENACTED_PAGED, PUBLIC_LAW)), {
            headers: { 'content-type': 'application/json' },
          }),
        );
      }
      if (parsed.href === url) {
        return Promise.resolve(
          new Response(`<pre>${longDoc}</pre>`, { headers: { 'content-type': 'text/html' } }),
        );
      }
      return Promise.reject(new Error(`unmocked fetch: ${parsed.href}`));
    });
    vi.stubGlobal('fetch', fetchSpy);
    initCongressDocuments();

    const result = await content('enacted', 5);
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({
      content: {
        offset: 0,
        nextOffset: DEFAULT_CONTENT_CHARACTERS,
        truncated: true,
        totalCharacters: longDoc.length,
        text: 'b'.repeat(DEFAULT_CONTENT_CHARACTERS),
      },
    });
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it("reads textVersionIndex 0 in one limit=1 lookup when 'content' omits textVersionIndex", async () => {
    const requestedUrls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn((input: string | URL | Request) => {
        const parsed = new URL(input instanceof Request ? input.url : String(input));
        requestedUrls.push(parsed.pathname + parsed.search);
        return fetchStub(input);
      }),
    );
    initCongressDocuments();

    const result = await runToolContract(billLookupTool, {
      operation: 'content',
      congress: 119,
      billType: 'hr',
      billNumber: 1,
    });

    expect(result.isError).not.toBe(true);
    expect(requestedUrls[0]).toContain('/v3/bill/119/hr/1/text?');
    expect(requestedUrls[0]).toContain('limit=1');
    expect(requestedUrls[0]).toContain('offset=0');
    expect(result.structuredContent).toMatchObject({
      content: {
        sourceUrl: ENACTED_PAGED[0]!.formats[0]!.url,
        documentTitle: 'HR 1 — Enrolled Bill',
      },
    });
    const text = result.content.map((b) => ('text' in b ? b.text : '')).join('\n');
    expect(text).toContain('HR 1 — Enrolled Bill');
  });
});

// ── #164: bill_lookup content textVersionCode selection ──

describe("billLookupTool — 'content' textVersionCode (#164)", () => {
  /** Real 119th H.R. 1 `/text` rows (captured in fixture 27_cg_bill_119_hr_1_text.json). */
  const HR1_TEXT_VERSIONS = [
    {
      date: null,
      type: 'Enrolled Bill',
      formats: [
        {
          type: 'Formatted Text',
          url: 'https://www.congress.gov/119/bills/hr1/BILLS-119hr1enr.htm',
        },
        { type: 'PDF', url: 'https://www.congress.gov/119/bills/hr1/BILLS-119hr1enr.pdf' },
        {
          type: 'United States Legislative Markup',
          url: 'https://www.congress.gov/119/bills/hr1/BILLS-119hr1enr_uslm.xml',
        },
        {
          type: 'Formatted XML',
          url: 'https://www.congress.gov/119/bills/hr1/BILLS-119hr1enr.xml',
        },
      ],
    },
    {
      date: '2025-07-01T04:00:00Z',
      type: 'Engrossed Amendment Senate',
      formats: [
        {
          type: 'Formatted Text',
          url: 'https://www.congress.gov/119/bills/hr1/BILLS-119hr1eas.htm',
        },
        { type: 'PDF', url: 'https://www.congress.gov/119/bills/hr1/BILLS-119hr1eas.pdf' },
      ],
    },
    {
      date: '2025-06-28T04:00:00Z',
      type: 'Placed on Calendar Senate',
      formats: [
        {
          type: 'Formatted Text',
          url: 'https://www.congress.gov/119/bills/hr1/BILLS-119hr1pcs.htm',
        },
        {
          type: 'Formatted XML',
          url: 'https://www.congress.gov/119/bills/hr1/BILLS-119hr1pcs.xml',
        },
      ],
    },
    {
      date: '2025-05-22T04:00:00Z',
      type: 'Engrossed in House',
      formats: [
        {
          type: 'Formatted Text',
          url: 'https://www.congress.gov/119/bills/hr1/BILLS-119hr1eh.htm',
        },
      ],
    },
    {
      date: '2025-05-20T04:00:00Z',
      type: 'Reported in House',
      formats: [
        {
          type: 'Formatted Text',
          url: 'https://www.congress.gov/119/bills/hr1/BILLS-119hr1rh.htm',
        },
        { type: 'PDF', url: 'https://www.congress.gov/119/bills/hr1/BILLS-119hr1rh.pdf' },
        { type: 'Formatted XML', url: 'https://www.congress.gov/119/bills/hr1/BILLS-119hr1rh.xml' },
      ],
    },
    {
      date: '2025-07-05T03:59:59Z',
      type: 'Public Law',
      formats: [
        {
          type: 'Formatted Text',
          url: 'https://www.congress.gov/119/plaws/publ21/PLAW-119publ21.htm',
        },
      ],
    },
  ];

  const fetchMock = vi.fn();

  beforeEach(async () => {
    fetchMock.mockReset();
    const actual = await vi.importActual<
      typeof import('@/services/congress-api/congress-api-service.js')
    >('@/services/congress-api/congress-api-service.js');
    vi.mocked(getCongressApi).mockReturnValue(new actual.CongressApiService());
    vi.stubGlobal('fetch', fetchMock);
    initCongressDocuments();
  });

  afterEach(() => vi.unstubAllGlobals());

  const renderText = (result: Awaited<ReturnType<typeof runToolContract>>) =>
    result.content.map((b) => ('text' in b ? b.text : '')).join('\n');

  it('resolves case-insensitive trimmed textVersionCode in one /text?limit=250 call and supports find', async () => {
    const requestedUrls: string[] = [];
    fetchMock.mockImplementation(async (raw: string | URL | Request) => {
      const url = new URL(raw instanceof Request ? raw.url : String(raw));
      requestedUrls.push(url.toString());
      if (url.pathname === '/v3/bill/119/hr/1/text') {
        return new Response(
          JSON.stringify({ textVersions: HR1_TEXT_VERSIONS, pagination: { count: 6 } }),
          { headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.href === 'https://www.congress.gov/119/bills/hr1/BILLS-119hr1rh.htm') {
        return new Response(
          '<pre>SEC. 43201. No State or political subdivision thereof may enforce any law regulating artificial intelligence models.</pre>',
          { headers: { 'content-type': 'text/html' } },
        );
      }
      return new Response('Not Found', { status: 404 });
    });

    const result = await runToolContract(billLookupTool, {
      operation: 'content',
      congress: 119,
      billType: 'HR',
      billNumber: '1',
      textVersionCode: '  RH  ',
      find: 'political subdivision thereof may enforce',
    });

    expect(result.isError).not.toBe(true);
    expect(requestedUrls).toHaveLength(2);
    expect(requestedUrls[0]).toContain('/v3/bill/119/hr/1/text?');
    expect(requestedUrls[0]).toContain('limit=250');
    expect(requestedUrls[0]).toContain('offset=0');
    expect(result.structuredContent).toMatchObject({
      content: {
        sourceUrl: 'https://www.congress.gov/119/bills/hr1/BILLS-119hr1rh.htm',
        documentTitle: 'HR 1 — Reported in House',
        found: true,
        text: expect.stringContaining('political subdivision thereof may enforce'),
      },
    });
    const rendered = renderText(result);
    expect(rendered).toContain('HR 1 — Reported in House');
    expect(rendered).toContain('political subdivision thereof may enforce');
  });

  it('matches _uslm.xml basenames and avoids prefix collisions (hr1 vs hr10)', async () => {
    const rows = [
      {
        date: '2025-05-01T00:00:00Z',
        type: 'Wrong Bill Prefix',
        formats: [
          {
            type: 'Formatted Text',
            url: 'https://www.congress.gov/119/bills/hr10/BILLS-119hr10ih.htm',
          },
        ],
      },
      {
        date: null,
        type: 'Enrolled Bill',
        formats: [
          {
            type: 'United States Legislative Markup',
            url: 'https://www.congress.gov/119/bills/hr1/BILLS-119hr1enr_uslm.xml',
          },
        ],
      },
    ];
    fetchMock.mockImplementation(async (raw: string | URL | Request) => {
      const url = new URL(raw instanceof Request ? raw.url : String(raw));
      if (url.pathname === '/v3/bill/119/hr/1/text') {
        return new Response(JSON.stringify({ textVersions: rows, pagination: { count: 2 } }), {
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.href === 'https://www.congress.gov/119/bills/hr1/BILLS-119hr1enr_uslm.xml') {
        return new Response('<bill><title>Enrolled USLM</title></bill>', {
          headers: { 'content-type': 'application/xml' },
        });
      }
      return new Response('Not Found', { status: 404 });
    });

    const hit = await runToolContract(billLookupTool, {
      operation: 'content',
      congress: 119,
      billType: 'hr',
      billNumber: 1,
      textVersionCode: 'enr',
      format: 'xml',
    });
    expect(hit.isError).not.toBe(true);
    expect(hit.structuredContent).toMatchObject({
      content: {
        sourceUrl: 'https://www.congress.gov/119/bills/hr1/BILLS-119hr1enr_uslm.xml',
        format: 'xml',
      },
    });

    const miss = await runToolContract(billLookupTool, {
      operation: 'content',
      congress: 119,
      billType: 'hr',
      billNumber: 1,
      textVersionCode: '0ih',
    });
    expect(miss.isError).toBe(true);
    expect(miss.structuredContent).toMatchObject({
      error: {
        code: JsonRpcErrorCode.NotFound,
        data: { reason: 'document_unavailable', availableCodes: ['enr'] },
      },
    });
  });

  it('fails conflicting_identity with 0 requests when both textVersionIndex and textVersionCode are supplied on content', async () => {
    const result = await runToolContract(billLookupTool, {
      operation: 'content',
      congress: 119,
      billType: 'hr',
      billNumber: 1,
      textVersionIndex: 0,
      textVersionCode: 'rh',
    });
    expect(result.isError).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(result.structuredContent).toMatchObject({
      error: {
        code: JsonRpcErrorCode.ValidationError,
        data: {
          reason: 'conflicting_identity',
          retryable: false,
          field: 'textVersionCode',
          textVersionIndex: 0,
          textVersionCode: 'rh',
        },
      },
    });
    expect(renderText(result)).toContain('textVersionIndex');
    expect(renderText(result)).toContain('textVersionCode');
    const declared = billLookupTool.errors?.find((e) => e.reason === 'conflicting_identity');
    expect(declared && 'severity' in declared ? declared.severity : undefined).toBe('notice');
  });

  it('treats blank or whitespace textVersionCode as unset alongside textVersionIndex on content', async () => {
    fetchMock.mockImplementation(async (raw: string | URL | Request) => {
      const url = new URL(raw instanceof Request ? raw.url : String(raw));
      if (url.pathname === '/v3/bill/119/hr/1/text') {
        return new Response(
          JSON.stringify({ textVersions: [HR1_TEXT_VERSIONS[4]], pagination: { count: 6 } }),
          { headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response('<pre>Reported in House text</pre>', {
        headers: { 'content-type': 'text/html' },
      });
    });

    for (const blank of ['', '   ']) {
      const result = await runToolContract(billLookupTool, {
        operation: 'content',
        congress: 119,
        billType: 'hr',
        billNumber: 1,
        textVersionIndex: 4,
        textVersionCode: blank,
      });
      expect(result.isError, JSON.stringify(blank)).not.toBe(true);
      expect(result.structuredContent).toMatchObject({
        content: { sourceUrl: 'https://www.congress.gov/119/bills/hr1/BILLS-119hr1rh.htm' },
      });
    }
  });

  it('fails document_unavailable naming available version codes when textVersionCode does not match (never falling back to index 0)', async () => {
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ textVersions: HR1_TEXT_VERSIONS, pagination: { count: 6 } }), {
        headers: { 'content-type': 'application/json' },
      }),
    );

    const result = await runToolContract(billLookupTool, {
      operation: 'content',
      congress: 119,
      billType: 'hr',
      billNumber: 1,
      textVersionCode: 'ih',
    });

    expect(result.isError).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(result.structuredContent).toMatchObject({
      error: {
        code: JsonRpcErrorCode.NotFound,
        message: expect.stringContaining('enr, eas, pcs, eh, rh'),
        data: {
          reason: 'document_unavailable',
          textVersionCode: 'ih',
          availableCodes: ['enr', 'eas', 'pcs', 'eh', 'rh'],
        },
      },
    });
    expect(renderText(result)).toContain('enr, eas, pcs, eh, rh');
  });

  it('fails format_unavailable when the matched textVersionCode lacks the requested format', async () => {
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ textVersions: HR1_TEXT_VERSIONS, pagination: { count: 6 } }), {
        headers: { 'content-type': 'application/json' },
      }),
    );

    const result = await runToolContract(billLookupTool, {
      operation: 'content',
      congress: 119,
      billType: 'hr',
      billNumber: 1,
      textVersionCode: 'eas',
      format: 'xml',
    });

    expect(result.isError).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(result.structuredContent).toMatchObject({
      error: {
        code: JsonRpcErrorCode.NotFound,
        data: { reason: 'format_unavailable', format: 'xml', textVersionCode: 'eas' },
      },
    });
  });

  it.each(['list', 'get', 'summaries', 'text'] as const)(
    "notices textVersionCode ignored on '%s' on both surfaces (distinct from versionCode)",
    async (operation) => {
      fetchMock.mockImplementation(async (raw: string | URL | Request) => {
        const url = new URL(raw instanceof Request ? raw.url : String(raw));
        if (url.pathname === '/v3/bill/119/hr/1') {
          return new Response(JSON.stringify({ bill: { title: 'One Big Beautiful Bill Act' } }), {
            headers: { 'content-type': 'application/json' },
          });
        }
        return new Response(
          JSON.stringify({
            bills: [{ number: '1', type: 'HR', title: 'One Big Beautiful Bill Act' }],
            summaries: [{ versionCode: '00', text: '<p>Summary.</p>' }],
            textVersions: HR1_TEXT_VERSIONS,
            pagination: { count: 1 },
          }),
          { headers: { 'content-type': 'application/json' } },
        );
      });

      const result = await runToolContract(billLookupTool, {
        operation,
        congress: 119,
        ...(operation === 'list' ? {} : { billType: 'hr', billNumber: 1 }),
        textVersionCode: 'rh',
      });
      const expectedNotice = `'${operation}' does not use textVersionCode, so it was ignored.`;
      expect(result.isError).not.toBe(true);
      expect(result.structuredContent).toMatchObject({ notice: expectedNotice });
      expect(renderText(result)).toContain(expectedNotice);
    },
  );
});
