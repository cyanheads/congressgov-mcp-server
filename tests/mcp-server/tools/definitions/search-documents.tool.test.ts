/**
 * @fileoverview Integration and contract tests for `congressgov_search_documents`
 * wired through the real `GovInfoService` behind stubbed `fetch`.
 * @module tests/mcp-server/tools/definitions/search-documents.tool.test
 */

import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetServerConfig } from '@/config/server-config.js';
import {
  formatSearchDocuments,
  searchDocumentsTool,
} from '@/mcp-server/tools/definitions/search-documents.tool.js';
import { initGovInfo } from '@/services/govinfo/govinfo-service.js';
import { jsonResponse } from '../../../helpers/budget-fixtures.js';

const BASE = 'https://govinfo.test';

function renderedText(result: { content: Array<{ type: string; text?: string }> }): string {
  return result.content.map((block) => block.text ?? '').join('\n');
}

describe('congressgov_search_documents', () => {
  const fetchMock = vi.fn<typeof fetch>();

  beforeEach(() => {
    resetServerConfig();
    vi.stubEnv('CONGRESS_API_KEY', 'test-govinfo-key');
    fetchMock.mockReset();
    fetchMock.mockImplementation((url) =>
      Promise.reject(new Error(`unmocked fetch: ${String(url)}`)),
    );
    vi.stubGlobal('fetch', fetchMock);
    initGovInfo(BASE);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    resetServerConfig();
  });

  it('registers unconditionally with read-only, idempotent, open-world annotations', () => {
    expect(searchDocumentsTool.name).toBe('congressgov_search_documents');
    expect(searchDocumentsTool.title).toBe('Congress.gov Document Search');
    expect(searchDocumentsTool.annotations).toEqual({
      readOnlyHint: true,
      idempotentHint: true,
      openWorldHint: true,
    });
    expect('disabled' in searchDocumentsTool).toBe(false);
  });

  it('returns parsed hits for all four collections with structuredContent and content[] parity, Markdown escaping, and nextCursor', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({
        count: 10,
        offsetMark: 'AoIIPage2Mark==',
        results: [
          {
            title: 'AI *Leadership* [Act] & Uniformity',
            packageId: 'BILLS-119hr5388ih',
            granuleId: null,
            dateIssued: '2025-09-16',
            collectionCode: 'BILLS',
          },
          {
            title: 'ONE BIG BEAUTIFUL BILL ACT',
            packageId: 'CREC-2025-05-21',
            granuleId: 'CREC-2025-05-21-pt2-PgH2235-2',
            dateIssued: '2025-05-21',
            collectionCode: 'CREC',
          },
          {
            title: 'ONE BIG BEAUTIFUL BILL ACT',
            packageId: 'CRPT-119hrpt106',
            granuleId: 'CRPT-119hrpt106-pt2',
            dateIssued: '2025-05-20',
            collectionCode: 'CRPT',
          },
          {
            title: 'Generation Victory',
            packageId: 'CHRG-119jhrg66088',
            granuleId: 'CHRG-119jhrg66088',
            dateIssued: '2026-11-16',
            collectionCode: 'CHRG',
          },
        ],
      }),
    );

    const result = await runToolContract(searchDocumentsTool, {
      query: '"artificial intelligence"',
      collections: ['bills', 'CREC', 'crpt', 'chrg', 'BILLS'],
      congress: 119,
      fromDate: '2025-01-01',
      toDate: '2026-12-31',
      bioguideId: 'c000127',
      limit: 4,
    });

    expect(result.isError).not.toBe(true);
    const structured = result.structuredContent as {
      data: Array<Record<string, unknown>>;
      pagination: { count: number; nextCursor?: string };
      effectiveQuery: string;
      totalCount: number;
    };
    expect(structured.totalCount).toBe(10);
    expect(structured.pagination.count).toBe(10);
    expect(structured.pagination.nextCursor).toBeTruthy();
    expect(structured.effectiveQuery).toContain('document search');
    expect(structured.effectiveQuery).toContain('bioguideId=C000127');
    expect(structured.data).toHaveLength(4);
    expect(structured.data[0]).toMatchObject({
      collectionCode: 'BILLS',
      packageId: 'BILLS-119hr5388ih',
      congress: 119,
      billType: 'hr',
      billNumber: 5388,
      textVersionCode: 'ih',
    });
    expect(structured.data[1]).toMatchObject({
      collectionCode: 'CREC',
      packageId: 'CREC-2025-05-21',
      granuleId: 'CREC-2025-05-21-pt2-PgH2235-2',
      date: '2025-05-21',
    });
    expect(structured.data[2]).toMatchObject({
      collectionCode: 'CRPT',
      packageId: 'CRPT-119hrpt106',
      congress: 119,
      reportType: 'hrpt',
      reportNumber: 106,
      part: 2,
    });
    expect(structured.data[3]).toMatchObject({
      collectionCode: 'CHRG',
      packageId: 'CHRG-119jhrg66088',
      congress: 119,
      chamber: 'nochamber',
      jacketNumber: 66088,
    });

    const text = renderedText(result);
    expect(text).toContain('**10 results** | next cursor:');
    expect(text).toContain(structured.pagination.nextCursor);
    expect(text).toContain('AI \\*Leadership\\* \\[Act\\] & Uniformity');
    expect(text).toContain('billType=hr, billNumber=5388, textVersionCode=ih');
    expect(text).toContain('date=2025-05-21, granuleId=CREC-2025-05-21-pt2-PgH2235-2');
    expect(text).toContain('reportType=hrpt, reportNumber=106, part=2');
    expect(text).toContain('chamber=nochamber, jacketNumber=66088');
  });

  it('handles sparse upstream rows and unparseable IDs without fabricating fields', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({
        count: 1,
        offsetMark: null,
        results: [
          {
            collectionCode: 'CHRG',
            packageId: 'GOVPUB-Y1_2-b393b36e6ae38f2f0f0434b83bbf1e49',
            granuleId: null,
            title: null,
            dateIssued: '   ',
          },
        ],
      }),
    );

    const result = await runToolContract(searchDocumentsTool, { query: 'budget' });
    expect(result.isError).not.toBe(true);
    const structured = result.structuredContent as {
      data: Array<Record<string, unknown>>;
      pagination: { count: number; nextCursor?: string };
    };
    expect(structured.data).toEqual([
      {
        collectionCode: 'CHRG',
        packageId: 'GOVPUB-Y1_2-b393b36e6ae38f2f0f0434b83bbf1e49',
      },
    ]);
    expect(structured.pagination).toEqual({ count: 1 });
    const text = renderedText(result);
    expect(text).toContain('GOVPUB-Y1_2-b393b36e6ae38f2f0f0434b83bbf1e49');
    expect(text).not.toContain('**Hearing:**');
  });

  it('clamps limit > 100 with a notice and treats blank optional inputs as unset', async () => {
    fetchMock.mockImplementationOnce(async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as { pageSize: number; query: string };
      expect(body.pageSize).toBe(100);
      expect(body.query).toBe('(tariffs) AND collection:(BILLS OR CREC OR CRPT OR CHRG)');
      return jsonResponse({ count: 0, offsetMark: null, results: [] });
    });

    const result = await runToolContract(searchDocumentsTool, {
      query: 'tariffs',
      fromDate: '',
      toDate: '   ',
      bioguideId: '',
      sort: '' as unknown as 'relevance',
      cursor: '  ',
      limit: 250,
    });

    expect(result.isError).not.toBe(true);
    const structured = result.structuredContent as { notice?: string };
    expect(structured.notice).toContain('Requested limit 250; serving up to 100 rows.');
    expect(structured.notice).toContain('No documents matched "tariffs".');
    const text = renderedText(result);
    expect(text).toContain('Requested limit 250; serving up to 100 rows.');
    expect(text).toContain('_No matching documents._');
  });

  it('distinguishes empty past-the-end page from zero-match search', () => {
    const blocks = formatSearchDocuments({ data: [], pagination: { count: 10 } });
    expect(blocks[0]?.text).toContain('cursor is past the end of 10 total items');
  });

  it('renders base64url nextCursor verbatim inside a code span without backslash-escaping underscores', () => {
    const cursor = 'e123-_456__789_-Q';
    const blocks = formatSearchDocuments({
      data: [],
      pagination: { count: 25, nextCursor: cursor },
    });
    const text = blocks[0]?.text ?? '';
    expect(text).toContain(`next cursor: \`${cursor}\``);
    expect(text).not.toContain('\\_');
  });

  it('renders every field independently when all optional fields are populated together (format-parity safety)', () => {
    const blocks = formatSearchDocuments({
      data: [
        {
          collectionCode: 'MCPPARITY1Z',
          packageId: 'MCPPARITY2Z',
          granuleId: 'MCPPARITY3Z',
          title: 'MCPPARITY4Z',
          dateIssued: 'MCPPARITY5Z',
          congress: 900000001,
          billType: 'hr',
          billNumber: 900000002,
          textVersionCode: 'MCPPARITY6Z',
          date: 'MCPPARITY7Z',
          reportType: 'hrpt',
          reportNumber: 900000003,
          part: 900000004,
          chamber: 'house',
          jacketNumber: 900000005,
        },
      ],
      pagination: { count: 900000006, nextCursor: 'MCPPARITY8Z' },
    });
    const text = blocks[0]?.text ?? '';
    for (const token of [
      'MCPPARITY1Z',
      'MCPPARITY2Z',
      'MCPPARITY3Z',
      'MCPPARITY4Z',
      'MCPPARITY5Z',
      'MCPPARITY6Z',
      'MCPPARITY7Z',
      'MCPPARITY8Z',
      '900000001',
      '900000002',
      '900000003',
      '900000004',
      '900000005',
      '900000006',
      'billType=hr',
      'reportType=hrpt',
      'chamber=house',
    ]) {
      expect(text, token).toContain(token);
    }
  });

  it('surfaces declared caller-input refusals (invalid_query, invalid_cursor, invalid_date_range) with notice severity and recovery hints before any upstream fetch', async () => {
    const cases = [
      { input: { query: '---' }, reason: 'invalid_query' },
      { input: { query: '"collection:CFR"' }, reason: 'invalid_query' },
      { input: { query: 'speaker:Cantwell' }, reason: 'invalid_query' },
      { input: { query: 'tariffs', cursor: 'bad-cursor' }, reason: 'invalid_cursor' },
      {
        input: { query: 'tariffs', fromDate: '2025-12-31', toDate: '2025-01-01' },
        reason: 'invalid_date_range',
      },
    ] as const;

    for (const tc of cases) {
      const declared = searchDocumentsTool.errors?.find((e) => e.reason === tc.reason);
      expect(declared && 'severity' in declared ? declared.severity : undefined).toBe('notice');
      const res = await runToolContract(searchDocumentsTool, { ...tc.input });
      expect(res.isError, JSON.stringify(tc.input)).toBe(true);
      expect(res.structuredContent, JSON.stringify(tc.input)).toMatchObject({
        error: {
          code: JsonRpcErrorCode.ValidationError,
          data: {
            reason: tc.reason,
            retryable: false,
            recovery: { hint: declared?.recovery },
          },
        },
      });
      expect(renderedText(res)).toContain(`reason ${tc.reason}`);
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('surfaces upstream GovInfo errors (rate_limited, api_key_rejected, upstream_error) with search recovery hints', async () => {
    fetchMock.mockResolvedValueOnce(
      new Response('rate limited', { status: 429, headers: { 'retry-after': '30' } }),
    );
    const rate = await runToolContract(searchDocumentsTool, { query: 'tariffs' });
    expect(rate.isError).toBe(true);
    expect(rate.structuredContent).toMatchObject({
      error: {
        code: JsonRpcErrorCode.RateLimited,
        data: { reason: 'rate_limited', retryAfter: 30 },
      },
    });

    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ error: { code: 'API_KEY_INVALID' } }), { status: 403 }),
    );
    const key = await runToolContract(searchDocumentsTool, { query: 'tariffs' });
    expect(key.isError).toBe(true);
    expect(key.structuredContent).toMatchObject({
      error: {
        code: JsonRpcErrorCode.ConfigurationError,
        data: { reason: 'api_key_rejected', upstreamCode: 'API_KEY_INVALID' },
      },
    });

    fetchMock.mockResolvedValueOnce(new Response('bad request', { status: 400 }));
    const upstream = await runToolContract(searchDocumentsTool, { query: 'tariffs' });
    expect(upstream.isError).toBe(true);
    expect(upstream.structuredContent).toMatchObject({
      error: {
        code: JsonRpcErrorCode.ServiceUnavailable,
        data: { reason: 'upstream_error', status: 400 },
      },
    });
    expect(renderedText(upstream)).not.toContain('Omit filter');
  });
});
