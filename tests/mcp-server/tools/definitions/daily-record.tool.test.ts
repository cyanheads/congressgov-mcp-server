/**
 * @fileoverview Tests for congressgov_daily_record tool.
 * @module tests/mcp-server/tools/definitions/daily-record.tool.test
 */

import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext, getEnrichment, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/config/server-config.js', () => ({
  getServerConfig: vi.fn().mockReturnValue({
    apiKey: 'test-api-key',
    baseUrl: 'https://api.congress.gov/v3',
  }),
}));

vi.mock('@/services/congress-api/congress-api-service.js', () => ({
  getCongressApi: vi.fn(),
  initCongressApi: vi.fn(),
}));

import { dailyRecordTool } from '@/mcp-server/tools/definitions/daily-record.tool.js';
import { getCongressApi } from '@/services/congress-api/congress-api-service.js';

function renderedText(result: { content: Array<{ type: string; text?: string }> }): string {
  return result.content.map((block) => block.text ?? '').join('\n');
}

describe('dailyRecordTool', () => {
  const mockApi = {
    listDailyRecord: vi.fn(),
    getDailyIssues: vi.fn(),
    getDailyIssuesByDate: vi.fn(),
    getDailyArticles: vi.fn(),
  };

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getCongressApi).mockReturnValue(mockApi as any);
  });

  it('lists daily record volumes', async () => {
    const ctx = createMockContext({ errors: dailyRecordTool.errors });
    mockApi.listDailyRecord.mockResolvedValue({
      data: [{ volumeNumber: 170 }],
      pagination: { count: 1, nextOffset: null },
    });
    const input = dailyRecordTool.input.parse({ operation: 'list' });
    const result = await dailyRecordTool.handler(input, ctx);
    expect(result.data).toHaveLength(1);
  });

  it('gets issues for a volume', async () => {
    const ctx = createMockContext({ errors: dailyRecordTool.errors });
    mockApi.getDailyIssues.mockResolvedValue({
      data: [{ issueNumber: 1 }],
      pagination: { count: 1, nextOffset: null },
    });
    const input = dailyRecordTool.input.parse({
      operation: 'issues',
      volumeNumber: 170,
    });
    const result = await dailyRecordTool.handler(input, ctx);
    expect(result.data).toHaveLength(1);
  });

  it('throws when issues is missing volumeNumber', async () => {
    const ctx = createMockContext({ errors: dailyRecordTool.errors });
    const input = dailyRecordTool.input.parse({ operation: 'issues' });
    await expect(dailyRecordTool.handler(input, ctx)).rejects.toThrow(/volumeNumber/);
  });

  it('gets articles for a specific issue', async () => {
    const ctx = createMockContext({ errors: dailyRecordTool.errors });
    mockApi.getDailyArticles.mockResolvedValue({
      data: [{ title: 'Speech' }],
      pagination: { count: 1, nextOffset: null },
    });
    const input = dailyRecordTool.input.parse({
      operation: 'articles',
      volumeNumber: 170,
      issueNumber: 5,
    });
    const result = await dailyRecordTool.handler(input, ctx);
    expect(result.data).toHaveLength(1);
  });

  it('throws when articles is missing issueNumber', async () => {
    const ctx = createMockContext({ errors: dailyRecordTool.errors });
    const input = dailyRecordTool.input.parse({
      operation: 'articles',
      volumeNumber: 170,
    });
    await expect(dailyRecordTool.handler(input, ctx)).rejects.toThrow(/issueNumber/);
  });

  // ── #43: list rows carry `issueNumber` as a string — drill-downs must accept it ──

  describe('numeric-string volume/issue chaining', () => {
    it('accepts the string form a list row carries and normalizes both to numbers', async () => {
      const ctx = createMockContext({ errors: dailyRecordTool.errors });
      mockApi.getDailyArticles.mockResolvedValue({
        data: [{ title: 'Speech' }],
        pagination: { count: 1, nextOffset: null },
      });
      const input = dailyRecordTool.input.parse({
        operation: 'articles',
        volumeNumber: '172',
        issueNumber: '109',
      });
      await dailyRecordTool.handler(input, ctx);
      expect(mockApi.getDailyArticles).toHaveBeenCalledWith(
        expect.objectContaining({ volumeNumber: 172, issueNumber: 109 }),
        ctx,
      );
      expect(getEnrichment(ctx).effectiveQuery).toContain('volume 172, issue 109');
    });

    it('accepts a mixed number/string pair as upstream returns them', async () => {
      const ctx = createMockContext({ errors: dailyRecordTool.errors });
      mockApi.getDailyArticles.mockResolvedValue({
        data: [],
        pagination: { count: 0, nextOffset: null },
      });
      const input = dailyRecordTool.input.parse({
        operation: 'articles',
        volumeNumber: 172,
        issueNumber: '0109',
      });
      await dailyRecordTool.handler(input, ctx);
      expect(mockApi.getDailyArticles).toHaveBeenCalledWith(
        expect.objectContaining({ volumeNumber: 172, issueNumber: 109 }),
        ctx,
      );
    });

    it('normalizes a numeric-string volumeNumber on the issues operation', async () => {
      const ctx = createMockContext({ errors: dailyRecordTool.errors });
      mockApi.getDailyIssues.mockResolvedValue({
        data: [],
        pagination: { count: 0, nextOffset: null },
      });
      const input = dailyRecordTool.input.parse({ operation: 'issues', volumeNumber: '172' });
      await dailyRecordTool.handler(input, ctx);
      expect(mockApi.getDailyIssues).toHaveBeenCalledWith(
        expect.objectContaining({ volumeNumber: 172 }),
        ctx,
      );
    });

    it.each(['abc', '17.2', '-5', '+5', '0', '', '   ', '1e3', '172x'])(
      'rejects %o for volumeNumber and issueNumber at schema parse time',
      (value) => {
        expect(() =>
          dailyRecordTool.input.parse({ operation: 'issues', volumeNumber: value }),
        ).toThrow();
        expect(() =>
          dailyRecordTool.input.parse({
            operation: 'articles',
            volumeNumber: 172,
            issueNumber: value,
          }),
        ).toThrow();
      },
    );
  });

  it('populates enrichment on list', async () => {
    const ctx = createMockContext({ errors: dailyRecordTool.errors });
    mockApi.listDailyRecord.mockResolvedValue({
      data: [{ volumeNumber: 170 }],
      pagination: { count: 1, nextOffset: null },
    });
    const input = dailyRecordTool.input.parse({ operation: 'list' });
    await dailyRecordTool.handler(input, ctx);
    const enrichment = getEnrichment(ctx);
    expect(enrichment.effectiveQuery).toContain('Congressional Record');
    expect(enrichment.totalCount).toBe(1);
    expect(enrichment.notice).toBeUndefined();
  });

  it('populates notice when list is empty', async () => {
    const ctx = createMockContext({ errors: dailyRecordTool.errors });
    mockApi.listDailyRecord.mockResolvedValue({
      data: [],
      pagination: { count: 0, nextOffset: null },
    });
    const input = dailyRecordTool.input.parse({ operation: 'list' });
    await dailyRecordTool.handler(input, ctx);
    const enrichment = getEnrichment(ctx);
    expect(enrichment.notice).toMatch(/No Congressional Record/);
  });

  // ── #140: articles rows carry the articleIndex that content takes ──────────

  describe('articleIndex stamping and output schema (#140)', () => {
    it('stamps 0-based articleIndex starting at offset on both surfaces without mutating input rows', async () => {
      const sourceRows = [
        {
          sectionName: 'Extensions of Remarks Section',
          title:
            'CONDEMNING ANTISEMITISM ON UNIVERSITY CAMPUSES AND THE TESTIMONY OF UNIVERSITY PRESIDENTS IN THE HOUSE COMMITTEE ON EDUCATION AND THE WORKFORCE; Congressional Record Vol. 169, No. 206',
          startPage: 'E1225',
          endPage: 'E1226',
          extra: 'preserved',
        },
        {
          sectionName: 'Extensions of Remarks Section',
          title:
            "DR. EMMANUEL BILIRAKIS AND HONORABLE JENNIFER WEXTON NATIONAL PLAN TO END PARKINSON'S ACT; Congressional Record Vol. 169, No. 206",
          startPage: 'E1225',
          endPage: 'E1225',
        },
        {
          sectionName: 'Extensions of Remarks Section',
          title:
            "DR. EMMANUEL BILIRAKIS AND HONORABLE JENNIFER WEXTON NATIONAL PLAN TO END PARKINSON'S ACT; Congressional Record Vol. 169, No. 206",
          startPage: 'E1225',
          endPage: 'E1225',
        },
      ];
      mockApi.getDailyArticles.mockResolvedValue({
        data: sourceRows,
        pagination: { count: 243, nextOffset: 43 },
      });

      const result = await runToolContract(dailyRecordTool, {
        operation: 'articles',
        volumeNumber: 169,
        issueNumber: 206,
        limit: 3,
        offset: 40,
      });

      expect(result.isError).not.toBe(true);
      const data = (result.structuredContent as { data: Array<Record<string, unknown>> }).data;
      expect(data.map((row) => row.articleIndex)).toEqual([40, 41, 42]);
      expect(data[0]).toMatchObject({ extra: 'preserved' });
      expect(sourceRows[0]).not.toHaveProperty('articleIndex');

      const text = renderedText(result);
      expect(text).toContain('### articleIndex 40: CONDEMNING ANTISEMITISM');
      expect(text).toContain('### articleIndex 41: DR. EMMANUEL BILIRAKIS');
      expect(text).toContain('### articleIndex 42: DR. EMMANUEL BILIRAKIS');
      expect(text).not.toContain('**articleIndex:**');
      expect(text).toContain('preserved');
    });

    it('stamps articleIndex 0..N-1 on the first page and returns empty past the end', async () => {
      mockApi.getDailyArticles.mockResolvedValueOnce({
        data: [{ title: 'Alpha' }, { title: 'Beta' }],
        pagination: { count: 243, nextOffset: 2 },
      });
      const first = await runToolContract(dailyRecordTool, {
        operation: 'articles',
        volumeNumber: 169,
        issueNumber: 206,
        limit: 2,
      });
      expect(
        (first.structuredContent as { data: Array<Record<string, unknown>> }).data.map(
          (row) => row.articleIndex,
        ),
      ).toEqual([0, 1]);

      mockApi.getDailyArticles.mockResolvedValueOnce({
        data: [],
        pagination: { count: 243, nextOffset: null },
      });
      const pastEnd = await runToolContract(dailyRecordTool, {
        operation: 'articles',
        volumeNumber: 169,
        issueNumber: 206,
        limit: 5,
        offset: 243,
      });
      expect(pastEnd.isError).not.toBe(true);
      expect(pastEnd.structuredContent).toMatchObject({
        data: [],
        pagination: { count: 243, nextOffset: null },
      });
      expect((pastEnd.structuredContent as Record<string, unknown>).notice).toBeUndefined();
    });

    it('advertises optional non-negative integer articleIndex on output data rows with passthrough', () => {
      const parsed = dailyRecordTool.output.parse({
        data: [
          { title: 'NDAA', articleIndex: 150, unmapped: { nested: true } },
          { volumeNumber: 169, issueNumber: '206' },
        ],
      });
      expect(parsed.data?.[0]?.articleIndex).toBe(150);
      expect(parsed.data?.[0]).toMatchObject({ unmapped: { nested: true } });
      expect(parsed.data?.[1]?.articleIndex).toBeUndefined();
      expect(() => dailyRecordTool.output.parse({ data: [{ articleIndex: -1 }] })).toThrow();
      expect(() => dailyRecordTool.output.parse({ data: [{ articleIndex: 1.5 }] })).toThrow();
    });
  });

  // ── #132: date lookup, validation, conflicts, and transition days ──────────

  describe('date lookup end-to-end against real CongressApiService (#132)', () => {
    const mockFetch = vi.fn();

    const jsonOk = (body: unknown) => ({
      ok: true,
      status: 200,
      headers: new Headers(),
      text: async () => JSON.stringify(body),
    });

    beforeEach(async () => {
      mockFetch.mockReset();
      mockFetch.mockRejectedValue(new Error('unmocked fetch'));
      vi.stubGlobal('fetch', mockFetch);
      const actual = await vi.importActual<
        typeof import('@/services/congress-api/congress-api-service.js')
      >('@/services/congress-api/congress-api-service.js');
      vi.mocked(getCongressApi).mockReturnValue(new actual.CongressApiService());
    });

    afterEach(() => {
      vi.unstubAllGlobals();
    });

    it('resolves a single-issue date on issues in 1 request with trimmed input', async () => {
      mockFetch.mockResolvedValueOnce(
        jsonOk({
          Results: {
            IndexStart: 1,
            Issues: [
              {
                Congress: '118',
                Id: 27295,
                Issue: '206',
                Links: { FullRecord: { Ordinal: 5 } },
                PublishDate: '2023-12-14',
                Session: '1',
                Volume: '169',
              },
            ],
            SetSize: 1,
            TotalCount: 1,
          },
          Status: { Code: '200', Message: 'success' },
        }),
      );

      const result = await runToolContract(dailyRecordTool, {
        operation: 'issues',
        date: '  2023-12-14  ',
      });
      expect(mockFetch).toHaveBeenCalledTimes(1);
      expect(result.isError).not.toBe(true);
      expect(result.structuredContent).toMatchObject({
        data: [
          {
            volumeNumber: 169,
            issueNumber: '206',
            issueDate: '2023-12-14',
            congress: 118,
            sessionNumber: 1,
          },
        ],
        pagination: { count: 1, nextOffset: null },
        effectiveQuery: 'issues for 2023-12-14',
        totalCount: 1,
      });
      const text = renderedText(result);
      expect(text).toContain('Volume 169, Issue 206 — 2023-12-14');
      expect(text).not.toContain('27295');
    });

    it('resolves a single-issue date on articles in 2 requests and stamps articleIndex', async () => {
      mockFetch.mockImplementation(async (rawUrl: string | URL) => {
        const url = new URL(String(rawUrl));
        if (url.pathname === '/v3/congressional-record') {
          return jsonOk({
            Results: {
              Issues: [
                {
                  Congress: '118',
                  Id: 27295,
                  Issue: '206',
                  PublishDate: '2023-12-14',
                  Session: '1',
                  Volume: '169',
                },
              ],
            },
            Status: { Code: '200', Message: 'success' },
          });
        }
        if (url.pathname === '/v3/daily-congressional-record/169/206/articles') {
          return jsonOk({
            articles: [
              {
                name: 'House Section',
                sectionArticles: [
                  {
                    endPage: 'H6961',
                    startPage: 'H6947',
                    title:
                      'CONFERENCE REPORT ON H.R. 2670, NATIONAL DEFENSE AUTHORIZATION ACT FOR FISCAL YEAR 2024; Congressional Record Vol. 169, No. 206',
                  },
                ],
              },
            ],
            pagination: { count: 243, next: 'https://api.congress.gov/v3/next' },
          });
        }
        throw new Error(`unmocked fetch: ${url.toString()}`);
      });

      const result = await runToolContract(dailyRecordTool, {
        operation: 'articles',
        date: '2023-12-14',
        limit: 1,
        offset: 150,
      });
      expect(mockFetch).toHaveBeenCalledTimes(2);
      expect(result.isError).not.toBe(true);
      expect(result.structuredContent).toMatchObject({
        data: [{ articleIndex: 150, sectionName: 'House Section', startPage: 'H6947' }],
        pagination: { count: 243, nextOffset: 151 },
        effectiveQuery: 'articles for volume 169, issue 206 (2023-12-14)',
        totalCount: 243,
      });
      expect(renderedText(result)).toContain(
        '### articleIndex 150: CONFERENCE REPORT ON H.R. 2670',
      );
    });

    it('returns both transition-day issues on issues with local limit/offset slicing and cap clamping', async () => {
      const transitionPayload = {
        Results: {
          IndexStart: 1,
          Issues: [
            {
              Congress: '118',
              Id: 27150,
              Issue: '1',
              PublishDate: '2023-01-03',
              Session: '1',
              Volume: '169',
            },
            {
              Congress: '117',
              Id: 27054,
              Issue: '204',
              PublishDate: '2023-01-03',
              Session: '2',
              Volume: '168',
            },
          ],
          SetSize: 2,
          TotalCount: 2,
        },
        Status: { Code: '200', Message: 'success' },
      };

      mockFetch.mockResolvedValueOnce(jsonOk(transitionPayload));
      const page1 = await runToolContract(dailyRecordTool, {
        operation: 'issues',
        date: '2023-01-03',
        limit: 1,
        offset: 0,
      });
      expect(page1.structuredContent).toMatchObject({
        data: [{ volumeNumber: 169, issueNumber: '1' }],
        pagination: { count: 2, nextOffset: 1 },
        effectiveQuery: 'issues for 2023-01-03',
        totalCount: 2,
      });

      mockFetch.mockResolvedValueOnce(jsonOk(transitionPayload));
      const page2 = await runToolContract(dailyRecordTool, {
        operation: 'issues',
        date: '2023-01-03',
        limit: 1,
        offset: 1,
      });
      expect(page2.structuredContent).toMatchObject({
        data: [{ volumeNumber: 168, issueNumber: '204' }],
        pagination: { count: 2, nextOffset: null },
      });

      mockFetch.mockResolvedValueOnce(jsonOk(transitionPayload));
      const pastEnd = await runToolContract(dailyRecordTool, {
        operation: 'issues',
        date: '2023-01-03',
        limit: 5,
        offset: 2,
      });
      expect(pastEnd.structuredContent).toMatchObject({
        data: [],
        pagination: { count: 2, nextOffset: null },
        totalCount: 2,
      });
      expect((pastEnd.structuredContent as Record<string, unknown>).notice).toBeUndefined();
      expect(renderedText(pastEnd)).toContain('past the end of 2 total items');

      mockFetch.mockResolvedValueOnce(jsonOk(transitionPayload));
      const overCap = await runToolContract(dailyRecordTool, {
        operation: 'issues',
        date: '2023-01-03',
        limit: 500,
      });
      expect(overCap.structuredContent).toMatchObject({
        pagination: { count: 2, nextOffset: null },
        notice: 'Requested limit 500; serving up to 250 rows.',
      });
      expect(mockFetch).toHaveBeenCalledTimes(4);
    });

    it('fails ambiguous_date with sorted ascending pairs on transition days in 1 request', async () => {
      mockFetch.mockResolvedValueOnce(
        jsonOk({
          Results: {
            Issues: [
              {
                Congress: '118',
                Issue: '1',
                PublishDate: '2023-01-03',
                Session: '1',
                Volume: '169',
              },
              {
                Congress: '117',
                Issue: '204',
                PublishDate: '2023-01-03',
                Session: '2',
                Volume: '168',
              },
            ],
          },
          Status: { Code: '200', Message: 'success' },
        }),
      );

      const res2023 = await runToolContract(dailyRecordTool, {
        operation: 'articles',
        date: '2023-01-03',
      });
      expect(mockFetch).toHaveBeenCalledTimes(1);
      expect(res2023.isError).toBe(true);
      expect(res2023.structuredContent).toMatchObject({
        error: {
          code: JsonRpcErrorCode.ValidationError,
          message: expect.stringContaining('volume 168, issue 204; volume 169, issue 1'),
          data: {
            reason: 'ambiguous_date',
            retryable: false,
            date: '2023-01-03',
            issues: [
              { volumeNumber: 168, issueNumber: '204' },
              { volumeNumber: 169, issueNumber: '1' },
            ],
          },
        },
      });

      mockFetch.mockResolvedValueOnce(
        jsonOk({
          Results: {
            Issues: [
              {
                Congress: '119',
                Issue: '1',
                PublishDate: '2025-01-03',
                Session: '1',
                Volume: '171',
              },
              {
                Congress: '118',
                Issue: '198',
                PublishDate: '2025-01-03',
                Session: '2',
                Volume: '170',
              },
            ],
          },
          Status: { Code: '200', Message: 'success' },
        }),
      );
      const res2025 = await runToolContract(dailyRecordTool, {
        operation: 'content',
        date: '2025-01-03',
      });
      expect(mockFetch).toHaveBeenCalledTimes(2);
      expect(res2025.isError).toBe(true);
      expect(res2025.structuredContent).toMatchObject({
        error: {
          code: JsonRpcErrorCode.ValidationError,
          data: {
            reason: 'ambiguous_date',
            issues: [
              { volumeNumber: 170, issueNumber: '198' },
              { volumeNumber: 171, issueNumber: '1' },
            ],
          },
        },
      });
    });

    it('returns empty page + notice for issues and articles on a no-issue date in 1 request', async () => {
      const emptyPayload = {
        Results: { IndexStart: 1, Issues: [], SetSize: 1, TotalCount: 0 },
        Status: { Code: '200', Message: 'success' },
      };

      mockFetch.mockResolvedValueOnce(jsonOk(emptyPayload));
      const issuesRes = await runToolContract(dailyRecordTool, {
        operation: 'issues',
        date: '2023-12-17',
      });
      expect(issuesRes.isError).not.toBe(true);
      expect(issuesRes.structuredContent).toMatchObject({
        data: [],
        pagination: { count: 0, nextOffset: null },
        effectiveQuery: 'issues for 2023-12-17',
        totalCount: 0,
        notice: 'No Congressional Record issue was published on 2023-12-17.',
      });
      expect(renderedText(issuesRes)).toContain('**0 results**');

      mockFetch.mockResolvedValueOnce(jsonOk(emptyPayload));
      const articlesRes = await runToolContract(dailyRecordTool, {
        operation: 'articles',
        date: '2023-12-17',
      });
      expect(articlesRes.isError).not.toBe(true);
      expect(articlesRes.structuredContent).toMatchObject({
        data: [],
        pagination: { count: 0, nextOffset: null },
        effectiveQuery: 'articles for 2023-12-17',
        totalCount: 0,
        notice: 'No Congressional Record issue was published on 2023-12-17.',
      });
      expect(mockFetch).toHaveBeenCalledTimes(2);

      mockFetch.mockResolvedValueOnce(
        jsonOk({
          Results: {
            Issues: [
              {
                Congress: '118',
                Issue: '10',
                PublishDate: '2023-01-03',
                Session: '1',
                Volume: '169',
              },
              {
                Congress: '118',
                Issue: '2',
                PublishDate: '2023-01-03',
                Session: '1',
                Volume: '169',
              },
            ],
          },
          Status: { Code: '200', Message: 'success' },
        }),
      );
      const sameVol = await runToolContract(dailyRecordTool, {
        operation: 'articles',
        date: '2023-01-03',
      });
      expect(sameVol.structuredContent).toMatchObject({
        error: {
          data: {
            reason: 'ambiguous_date',
            issues: [
              { volumeNumber: 169, issueNumber: '2' },
              { volumeNumber: 169, issueNumber: '10' },
            ],
          },
        },
      });

      mockFetch.mockResolvedValueOnce(
        jsonOk({
          Results: {
            Issues: [
              {
                Congress: '118',
                Issue: '1',
                PublishDate: '2023-01-03',
                Session: '1',
                Volume: '169',
              },
              {
                Congress: '117',
                Issue: 'bad',
                PublishDate: '2023-01-03',
                Session: '2',
                Volume: '168',
              },
            ],
          },
          Status: { Code: '200', Message: 'success' },
        }),
      );
      const malformedMulti = await runToolContract(dailyRecordTool, {
        operation: 'articles',
        date: '2023-01-03',
      });
      expect(malformedMulti.structuredContent).toMatchObject({
        error: {
          code: JsonRpcErrorCode.ServiceUnavailable,
          data: { reason: 'upstream_error' },
        },
      });
    });

    it.each([
      ['missing volumeNumber', { Issue: '206', PublishDate: '2023-12-14' }],
      ['non-integer volumeNumber', { Volume: 'abc', Issue: '206', PublishDate: '2023-12-14' }],
      ['missing issueNumber', { Volume: '169', PublishDate: '2023-12-14' }],
      ['non-numeric issueNumber', { Volume: '169', Issue: '206A', PublishDate: '2023-12-14' }],
      ['zero issueNumber', { Volume: '169', Issue: '0', PublishDate: '2023-12-14' }],
    ])('fails upstream_error on articles when resolved row has %s', async (_label, issue) => {
      mockFetch.mockResolvedValueOnce(
        jsonOk({ Results: { Issues: [issue] }, Status: { Code: '200', Message: 'success' } }),
      );
      const res = await runToolContract(dailyRecordTool, {
        operation: 'articles',
        date: '2023-12-14',
      });
      expect(mockFetch).toHaveBeenCalledTimes(1);
      expect(res.isError).toBe(true);
      expect(res.structuredContent).toMatchObject({
        error: {
          code: JsonRpcErrorCode.ServiceUnavailable,
          data: { reason: 'upstream_error' },
        },
      });
    });

    it('rejects malformed/impossible dates on every operation with 0 upstream requests', async () => {
      const badDates = [
        '2023-02-30',
        '2023-13-01',
        '2023-12',
        '2023-1-3',
        '0050-01-01',
        '2023-12-14T00:00:00Z',
        '  2026-02-30  ',
      ];
      for (const operation of ['list', 'issues', 'articles', 'content'] as const) {
        const res = await runToolContract(dailyRecordTool, { operation, date: '2023-02-30' });
        expect(res.isError, operation).toBe(true);
        expect(res.structuredContent, operation).toMatchObject({
          error: {
            code: JsonRpcErrorCode.ValidationError,
            data: {
              reason: 'invalid_date_range',
              retryable: false,
              field: 'date',
              value: '2023-02-30',
            },
          },
        });
      }
      for (const date of badDates) {
        const res = await runToolContract(dailyRecordTool, { operation: 'issues', date });
        expect(res.isError, date).toBe(true);
        expect(res.structuredContent, date).toMatchObject({
          error: {
            code: JsonRpcErrorCode.ValidationError,
            data: { reason: 'invalid_date_range', field: 'date', value: date.trim() },
          },
        });
      }
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it('treats blank or whitespace-only date as unset on list and issues', async () => {
      mockFetch.mockResolvedValueOnce(
        jsonOk({ dailyCongressionalRecord: [], pagination: { count: 0 } }),
      );
      const listRes = await runToolContract(dailyRecordTool, { operation: 'list', date: '   ' });
      expect(listRes.isError).not.toBe(true);
      expect(listRes.structuredContent).toMatchObject({
        effectiveQuery: 'Congressional Record issues',
        notice: 'No Congressional Record issues found.',
      });

      mockFetch.mockResolvedValueOnce(
        jsonOk({ dailyCongressionalRecord: [], pagination: { count: 0 } }),
      );
      const issuesRes = await runToolContract(dailyRecordTool, {
        operation: 'issues',
        volumeNumber: 169,
        date: '',
      });
      expect(issuesRes.isError).not.toBe(true);
      expect(mockFetch).toHaveBeenCalledTimes(2);

      const missingRes = await runToolContract(dailyRecordTool, { operation: 'issues', date: ' ' });
      expect(missingRes.isError).toBe(true);
      expect(missingRes.structuredContent).toMatchObject({
        error: { code: JsonRpcErrorCode.ValidationError, data: { reason: 'missing_identity' } },
      });
    });

    it('rejects date on list (incompatible_identity) and date combined with volumeNumber/issueNumber (conflicting_identity)', async () => {
      const listRes = await runToolContract(dailyRecordTool, {
        operation: 'list',
        date: '2023-12-14',
      });
      expect(listRes.isError).toBe(true);
      expect(listRes.structuredContent).toMatchObject({
        error: {
          code: JsonRpcErrorCode.ValidationError,
          data: { reason: 'incompatible_identity', field: 'date', operation: 'list' },
        },
      });

      const conflicts = [
        { operation: 'issues', date: '2023-12-14', volumeNumber: 169 },
        { operation: 'issues', date: '2023-12-14', issueNumber: 206 },
        { operation: 'articles', date: '2023-12-14', volumeNumber: 169 },
        { operation: 'articles', date: '2023-12-14', issueNumber: 206 },
        { operation: 'content', date: '2023-12-14', volumeNumber: 169, issueNumber: 206 },
      ] as const;
      for (const payload of conflicts) {
        const res = await runToolContract(dailyRecordTool, payload);
        expect(res.isError, JSON.stringify(payload)).toBe(true);
        expect(res.structuredContent, JSON.stringify(payload)).toMatchObject({
          error: {
            code: JsonRpcErrorCode.ValidationError,
            data: { reason: 'conflicting_identity', retryable: false, field: 'date' },
          },
        });
      }
      expect(mockFetch).not.toHaveBeenCalled();
    });
  });

  // ── #151: 'list' refuses issueNumber; 'issues' names it ignored ───────────

  describe('issueNumber outside articles and content (#151)', () => {
    const LIST_ISSUE_MESSAGE =
      "'list' does not use issueNumber. Remove issueNumber to browse, or use 'articles' or 'content' with volumeNumber and issueNumber (or date).";

    function noServiceCalls(): boolean {
      return Object.values(mockApi).every((mock) => mock.mock.calls.length === 0);
    }

    it.each(['206', 206])(
      "refuses issueNumber %o on 'list' as incompatible_identity before any request",
      async (issueNumber) => {
        const result = await runToolContract(dailyRecordTool, {
          operation: 'list',
          issueNumber,
          limit: 1,
        });
        expect(result.isError).toBe(true);
        expect(result.structuredContent).toMatchObject({
          error: {
            code: JsonRpcErrorCode.ValidationError,
            message: LIST_ISSUE_MESSAGE,
            data: {
              reason: 'incompatible_identity',
              field: 'issueNumber',
              operation: 'list',
              retryable: false,
            },
          },
        });
        expect(renderedText(result)).toContain(LIST_ISSUE_MESSAGE);
        expect(noServiceCalls()).toBe(true);
      },
    );

    it("still names volumeNumber, then date, ahead of issueNumber on 'list'", async () => {
      for (const [payload, field] of [
        [{ operation: 'list', volumeNumber: 169, issueNumber: '206' }, 'volumeNumber'],
        [{ operation: 'list', date: '2023-12-14', issueNumber: '206' }, 'date'],
      ] as const) {
        const result = await runToolContract(dailyRecordTool, payload);
        expect(result.structuredContent, field).toMatchObject({
          error: { data: { reason: 'incompatible_identity', field, operation: 'list' } },
        });
      }
      expect(noServiceCalls()).toBe(true);
    });

    it("treats blank issueNumber on 'list' as unset and rejects whitespace-only issueNumber as invalid_arguments (#139)", async () => {
      const page = {
        data: [{ volumeNumber: '169', issueNumber: '206' }],
        pagination: { count: 5913, nextOffset: 1 },
      };
      mockApi.listDailyRecord.mockResolvedValue(page);
      const blank = await runToolContract(dailyRecordTool, { operation: 'list', issueNumber: '' });
      expect(blank.isError).not.toBe(true);
      expect(blank.structuredContent).toMatchObject(page);
      expect(blank.structuredContent).not.toHaveProperty('notice');
      expect(mockApi.listDailyRecord).toHaveBeenCalledTimes(1);

      mockApi.listDailyRecord.mockClear();
      const whitespace = await runToolContract(dailyRecordTool, {
        operation: 'list',
        issueNumber: '   ',
      });
      expect(whitespace.isError).toBe(true);
      expect(whitespace.structuredContent).toMatchObject({
        error: { code: JsonRpcErrorCode.InvalidParams, data: { reason: 'invalid_arguments' } },
      });
      expect(noServiceCalls()).toBe(true);
    });

    it("serves 'list' without issueNumber with no notice", async () => {
      const page = {
        data: [{ volumeNumber: '169', issueNumber: '206' }],
        pagination: { count: 5913, nextOffset: 1 },
      };
      mockApi.listDailyRecord.mockResolvedValue(page);
      const result = await runToolContract(dailyRecordTool, { operation: 'list', limit: 1 });
      expect(result.isError).not.toBe(true);
      expect(result.structuredContent).toMatchObject(page);
      expect(result.structuredContent).not.toHaveProperty('notice');
    });

    it("serves 'issues' by volume with issueNumber and names issueNumber ignored on both surfaces", async () => {
      const page = { data: [{ issueNumber: '1' }], pagination: { count: 215, nextOffset: 1 } };
      mockApi.getDailyIssues.mockResolvedValue(page);
      const result = await runToolContract(dailyRecordTool, {
        operation: 'issues',
        volumeNumber: 169,
        issueNumber: '206',
        limit: 1,
      });
      expect(result.isError).not.toBe(true);
      expect(mockApi.getDailyIssues).toHaveBeenCalledWith(
        { volumeNumber: 169, limit: 1, offset: 0 },
        expect.anything(),
      );
      expect(result.structuredContent).toMatchObject({
        ...page,
        notice: "'issues' does not use issueNumber, so it was ignored.",
      });
      expect(renderedText(result)).toContain(
        "'issues' does not use issueNumber, so it was ignored.",
      );
    });

    it("names issueNumber beside find in one sentence on 'issues'", async () => {
      mockApi.getDailyIssues.mockResolvedValue({
        data: [{ issueNumber: '1' }],
        pagination: { count: 215, nextOffset: 1 },
      });
      const result = await runToolContract(dailyRecordTool, {
        operation: 'issues',
        volumeNumber: 169,
        issueNumber: 206,
        find: 'budget',
      });
      expect(result.structuredContent).toMatchObject({
        notice: "'issues' does not use find or issueNumber, so they were ignored.",
      });
    });

    it("serves 'issues' by volume alone, and 'articles' with issueNumber, with no notice", async () => {
      mockApi.getDailyIssues.mockResolvedValue({
        data: [{ issueNumber: '1' }],
        pagination: { count: 215, nextOffset: 1 },
      });
      mockApi.getDailyArticles.mockResolvedValue({
        data: [{ title: 'Speech' }],
        pagination: { count: 1, nextOffset: null },
      });
      const issues = await runToolContract(dailyRecordTool, {
        operation: 'issues',
        volumeNumber: 169,
      });
      const articles = await runToolContract(dailyRecordTool, {
        operation: 'articles',
        volumeNumber: 169,
        issueNumber: '206',
      });
      expect(issues.structuredContent).not.toHaveProperty('notice');
      expect(articles.structuredContent).not.toHaveProperty('notice');
      expect(mockApi.getDailyArticles).toHaveBeenCalledWith(
        expect.objectContaining({ volumeNumber: 169, issueNumber: 206 }),
        expect.anything(),
      );
    });

    it("still fails conflicting_identity for 'issues' with date and issueNumber", async () => {
      const result = await runToolContract(dailyRecordTool, {
        operation: 'issues',
        date: '2023-12-14',
        issueNumber: '206',
      });
      expect(result.structuredContent).toMatchObject({
        error: { data: { reason: 'conflicting_identity', field: 'date', issueNumber: '206' } },
      });
      expect(noServiceCalls()).toBe(true);
    });
  });

  describe('content default articleIndex characterization', () => {
    it("reads article index 0 in a limit=1 call when 'content' omits articleIndex", async () => {
      const docUrl =
        'https://www.congress.gov/119/crec/2025/05/21/171/86/modified/CREC-2025-05-21-pt1-PgD517-2.htm';
      mockApi.getDailyArticles.mockResolvedValue({
        data: [
          {
            title: 'Daily Digest/COMMITTEE MEETINGS',
            text: [{ type: 'Formatted Text', url: docUrl }],
          },
        ],
        pagination: { count: 238, nextOffset: 1 },
      });
      const { initCongressDocuments } = await import(
        '@/services/congress-documents/congress-documents-service.js'
      );
      vi.stubGlobal(
        'fetch',
        vi.fn(async (rawUrl: string | URL) => {
          expect(String(rawUrl)).toBe(docUrl);
          return new Response('<pre>Committee meeting schedule.</pre>', {
            headers: { 'content-type': 'text/html' },
          });
        }),
      );
      initCongressDocuments();

      try {
        const result = await runToolContract(dailyRecordTool, {
          operation: 'content',
          volumeNumber: 171,
          issueNumber: 86,
        });
        expect(result.isError).not.toBe(true);
        expect(mockApi.getDailyArticles).toHaveBeenCalledWith(
          { volumeNumber: 171, issueNumber: 86, limit: 1, offset: 0 },
          expect.anything(),
        );
        expect(result.structuredContent).toMatchObject({
          content: {
            sourceUrl: docUrl,
            documentTitle: 'Daily Digest/COMMITTEE MEETINGS',
            text: 'Committee meeting schedule.',
          },
          effectiveQuery: expect.stringContaining('article 0 of volume 171, issue 86'),
        });
        expect(renderedText(result)).toContain('Committee meeting schedule.');
      } finally {
        vi.unstubAllGlobals();
      }
    });
  });

  // ── #164: daily_record content granuleId selection ──

  describe('granuleId support (#164)', () => {
    const fetchMock = vi.fn();

    const jsonOk = (body: unknown) =>
      new Response(JSON.stringify(body), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });

    beforeEach(async () => {
      fetchMock.mockReset();
      fetchMock.mockRejectedValue(new Error('unmocked fetch'));
      vi.stubGlobal('fetch', fetchMock);
      const actual = await vi.importActual<
        typeof import('@/services/congress-api/congress-api-service.js')
      >('@/services/congress-api/congress-api-service.js');
      vi.mocked(getCongressApi).mockReturnValue(new actual.CongressApiService());
      const { initCongressDocuments } = await import(
        '@/services/congress-documents/congress-documents-service.js'
      );
      initCongressDocuments();
    });

    afterEach(() => vi.unstubAllGlobals());

    it('rejects granuleId on list as incompatible_identity with 0 upstream requests', async () => {
      const result = await runToolContract(dailyRecordTool, {
        operation: 'list',
        granuleId: 'CREC-2025-05-21-pt2-PgH2235-2',
      });
      expect(result.isError).toBe(true);
      expect(fetchMock).not.toHaveBeenCalled();
      expect(result.structuredContent).toMatchObject({
        error: {
          code: JsonRpcErrorCode.ValidationError,
          data: {
            reason: 'incompatible_identity',
            field: 'granuleId',
            operation: 'list',
            retryable: false,
          },
        },
      });
      expect(renderedText(result)).toContain('granuleId');
    });

    it('treats blank or whitespace-only granuleId as unset on list', async () => {
      for (const blank of ['', '   ']) {
        fetchMock.mockResolvedValueOnce(
          jsonOk({ dailyCongressionalRecord: [], pagination: { count: 0 } }),
        );
        const result = await runToolContract(dailyRecordTool, {
          operation: 'list',
          granuleId: blank,
        });
        expect(result.isError, JSON.stringify(blank)).not.toBe(true);
      }
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it.each(['issues', 'articles'] as const)(
      "notices granuleId ignored on '%s' on both surfaces",
      async (operation) => {
        fetchMock.mockResolvedValueOnce(
          jsonOk(
            operation === 'issues'
              ? { dailyCongressionalRecord: [{ issueNumber: '86' }], pagination: { count: 1 } }
              : {
                  articles: [
                    { name: 'House Section', sectionArticles: [{ title: 'Floor Debate' }] },
                  ],
                  pagination: { count: 1 },
                },
          ),
        );
        const result = await runToolContract(dailyRecordTool, {
          operation,
          volumeNumber: 171,
          ...(operation === 'articles' ? { issueNumber: 86 } : {}),
          granuleId: 'CREC-2025-05-21-pt2-PgH2235-2',
        });
        const expectedNotice = `'${operation}' does not use granuleId, so it was ignored.`;
        expect(result.isError).not.toBe(true);
        expect(result.structuredContent).toMatchObject({ notice: expectedNotice });
        expect(renderedText(result)).toContain(expectedNotice);
      },
    );

    it('fails conflicting_identity with 0 requests when both articleIndex and granuleId are supplied on content', async () => {
      const result = await runToolContract(dailyRecordTool, {
        operation: 'content',
        date: '2025-05-21',
        articleIndex: 0,
        granuleId: 'CREC-2025-05-21-pt2-PgH2235-2',
      });
      expect(result.isError).toBe(true);
      expect(fetchMock).not.toHaveBeenCalled();
      expect(result.structuredContent).toMatchObject({
        error: {
          code: JsonRpcErrorCode.ValidationError,
          data: {
            reason: 'conflicting_identity',
            retryable: false,
            field: 'granuleId',
            articleIndex: 0,
            granuleId: 'CREC-2025-05-21-pt2-PgH2235-2',
          },
        },
      });
      expect(renderedText(result)).toContain('articleIndex');
      expect(renderedText(result)).toContain('granuleId');
    });

    it('resolves granuleId by date across multiple getDailyArticles pages (past page 1), case-insensitively, using metadata URL only', async () => {
      const targetUrl =
        'https://www.congress.gov/119/crec/2025/05/21/171/86/modified/CREC-2025-05-21-pt2-PgH2235-2.htm';
      const requested: string[] = [];

      fetchMock.mockImplementation(async (raw: string | URL | Request) => {
        const url = new URL(raw instanceof Request ? raw.url : String(raw));
        requested.push(url.pathname + url.search);
        if (url.pathname === '/v3/congressional-record') {
          return jsonOk({
            Results: {
              Issues: [
                {
                  Congress: '119',
                  Issue: '86',
                  PublishDate: '2025-05-21',
                  Session: '1',
                  Volume: '171',
                },
              ],
            },
            Status: { Code: '200', Message: 'success' },
          });
        }
        if (url.pathname === '/v3/daily-congressional-record/171/86/articles') {
          const offset = Number(url.searchParams.get('offset') ?? '0');
          expect(url.searchParams.get('limit')).toBe('250');
          if (offset === 0) {
            return jsonOk({
              articles: [
                {
                  name: 'Daily Digest',
                  sectionArticles: Array.from({ length: 250 }, (_, i) => ({
                    title: `Digest item ${i}`,
                    text: [
                      {
                        type: 'Formatted Text',
                        url: `https://www.congress.gov/119/crec/2025/05/21/171/86/modified/CREC-2025-05-21-pt1-PgD${i + 1}.htm`,
                      },
                    ],
                  })),
                },
              ],
              pagination: { count: 252, next: 'https://api.congress.gov/v3/next' },
            });
          }
          if (offset === 250) {
            return jsonOk({
              articles: [
                {
                  name: 'House Section',
                  sectionArticles: [
                    {
                      title: 'OTHER DEBATE',
                      text: [
                        {
                          type: 'Formatted Text',
                          url: 'https://www.congress.gov/119/crec/2025/05/21/171/86/modified/CREC-2025-05-21-pt2-PgH2234.htm',
                        },
                      ],
                    },
                    {
                      title: 'ONE BIG BEAUTIFUL BILL ACT',
                      text: [
                        { type: 'Formatted Text', url: targetUrl },
                        {
                          type: 'PDF',
                          url: 'https://www.congress.gov/119/crec/2025/05/21/171/86/CREC-2025-05-21-pt2-PgH2235-2.pdf',
                        },
                      ],
                    },
                  ],
                },
              ],
              pagination: { count: 252 },
            });
          }
        }
        if (url.href === targetUrl) {
          return new Response(
            '<pre>Floor debate text on political subdivision thereof may enforce artificial intelligence.</pre>',
            { headers: { 'content-type': 'text/html' } },
          );
        }
        throw new Error(`unmocked fetch: ${url.toString()}`);
      });

      const result = await runToolContract(dailyRecordTool, {
        operation: 'content',
        date: '2025-05-21',
        granuleId: '  crec-2025-05-21-pt2-pgh2235-2  ',
      });

      expect(result.isError).not.toBe(true);
      expect(requested).toHaveLength(4);
      expect(result.structuredContent).toMatchObject({
        content: {
          sourceUrl: targetUrl,
          documentTitle: 'ONE BIG BEAUTIFUL BILL ACT',
          text: expect.stringContaining('political subdivision thereof may enforce'),
        },
        effectiveQuery: expect.stringContaining('crec-2025-05-21-pt2-pgh2235-2'),
      });
      expect(renderedText(result)).toContain('ONE BIG BEAUTIFUL BILL ACT');
      expect(renderedText(result)).toContain('political subdivision thereof may enforce');
    });

    it('preserves ambiguous_date on transition days when granuleId is supplied with date', async () => {
      fetchMock.mockResolvedValueOnce(
        jsonOk({
          Results: {
            Issues: [
              {
                Congress: '118',
                Issue: '1',
                PublishDate: '2023-01-03',
                Session: '1',
                Volume: '169',
              },
              {
                Congress: '117',
                Issue: '204',
                PublishDate: '2023-01-03',
                Session: '2',
                Volume: '168',
              },
            ],
          },
          Status: { Code: '200', Message: 'success' },
        }),
      );

      const result = await runToolContract(dailyRecordTool, {
        operation: 'content',
        date: '2023-01-03',
        granuleId: 'CREC-2023-01-03-pt1-PgH1',
      });

      expect(result.isError).toBe(true);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(result.structuredContent).toMatchObject({
        error: {
          code: JsonRpcErrorCode.ValidationError,
          data: {
            reason: 'ambiguous_date',
            issues: [
              { volumeNumber: 168, issueNumber: '204' },
              { volumeNumber: 169, issueNumber: '1' },
            ],
          },
        },
      });
    });

    it('fails document_unavailable naming the issue and granuleId when no article matches (never constructing a URL)', async () => {
      fetchMock.mockResolvedValueOnce(
        jsonOk({
          articles: [
            {
              name: 'House Section',
              sectionArticles: [
                {
                  title: 'Other Article',
                  text: [
                    {
                      type: 'Formatted Text',
                      url: 'https://www.congress.gov/119/crec/2025/05/21/171/86/modified/CREC-2025-05-21-pt1-PgH1.htm',
                    },
                  ],
                },
              ],
            },
          ],
          pagination: { count: 1 },
        }),
      );

      const result = await runToolContract(dailyRecordTool, {
        operation: 'content',
        volumeNumber: 171,
        issueNumber: 86,
        granuleId: 'CREC-2025-05-21-pt2-PgH9999',
      });

      expect(result.isError).toBe(true);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(result.structuredContent).toMatchObject({
        error: {
          code: JsonRpcErrorCode.NotFound,
          message: expect.stringContaining('CREC-2025-05-21-pt2-PgH9999'),
          data: {
            reason: 'document_unavailable',
            granuleId: 'CREC-2025-05-21-pt2-PgH9999',
            volumeNumber: 171,
            issueNumber: 86,
          },
        },
      });
      expect(renderedText(result)).toContain('volume 171, issue 86');
    });

    it('fails format_unavailable when a matched granuleId lacks the requested format', async () => {
      fetchMock.mockResolvedValueOnce(
        jsonOk({
          articles: [
            {
              name: 'House Section',
              sectionArticles: [
                {
                  title: 'PDF Only Debate',
                  text: [
                    {
                      type: 'PDF',
                      url: 'https://www.congress.gov/119/crec/2025/05/21/171/86/CREC-2025-05-21-pt2-PgH2235-2.pdf',
                    },
                  ],
                },
              ],
            },
          ],
          pagination: { count: 1 },
        }),
      );

      const result = await runToolContract(dailyRecordTool, {
        operation: 'content',
        volumeNumber: 171,
        issueNumber: 86,
        granuleId: 'CREC-2025-05-21-pt2-PgH2235-2',
        format: 'xml',
      });

      expect(result.isError).toBe(true);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(result.structuredContent).toMatchObject({
        error: {
          code: JsonRpcErrorCode.NotFound,
          data: {
            reason: 'format_unavailable',
            format: 'xml',
            granuleId: 'CREC-2025-05-21-pt2-PgH2235-2',
          },
        },
      });
    });
  });
});
