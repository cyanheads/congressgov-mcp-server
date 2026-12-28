/**
 * @fileoverview Tests for CongressApiService — URL construction, rate limiting, error handling.
 * @module tests/services/congress-api/congress-api-service.test
 */

import { JsonRpcErrorCode, type McpError } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/config/server-config.js', () => ({
  getServerConfig: vi.fn().mockReturnValue({
    apiKey: 'test-api-key',
    baseUrl: 'https://api.congress.gov/v3',
  }),
}));

import { getServerConfig } from '@/config/server-config.js';
import { billLookupTool } from '@/mcp-server/tools/definitions/bill-lookup.tool.js';
import { formatBills } from '@/mcp-server/tools/format-helpers.js';
import { congressErrorContracts } from '@/mcp-server/tools/tool-helpers.js';
import {
  CongressApiService,
  getCongressApi,
  initCongressApi,
} from '@/services/congress-api/congress-api-service.js';
import { createCongressBillIngester } from '@/services/congress-mirror/ingest.js';
import {
  ABORT_REASONS,
  abortedWith,
  type FetchInput,
  LIVE_SIGNALS,
  signalAwareFetch,
} from '../../helpers/abort-reasons.js';
import {
  CALL_BUDGET_MS,
  CLIENT_TIMEOUT_MS,
  contentText,
  expectBudgetTimeout,
  jsonResponse,
  retryAfterResponse,
  stalledHeadersFetch,
  track,
  useFakeClock,
} from '../../helpers/budget-fixtures.js';
import { halvedBodyResponse } from '../congress-mirror/fake-bill-list.js';

function okJson(data: unknown) {
  return {
    ok: true,
    status: 200,
    headers: new Headers(),
    text: async () => JSON.stringify(data),
  };
}

function errorResponse(status: number, body: string, statusText = 'Error') {
  return {
    ok: false,
    status,
    statusText,
    headers: new Headers(),
    text: async () => body,
  };
}

describe('CongressApiService', () => {
  let service: CongressApiService;
  const mockFetch = vi.fn();

  beforeEach(() => {
    vi.mocked(getServerConfig).mockReturnValue({
      apiKey: 'test-api-key',
      baseUrl: 'https://api.congress.gov/v3',
    } as ReturnType<typeof getServerConfig>);
    mockFetch.mockReset();
    mockFetch.mockResolvedValue(okJson({}));
    vi.stubGlobal('fetch', mockFetch);
    service = new CongressApiService();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  describe('URL construction', () => {
    it('sends api key via X-Api-Key header and format=json in query', async () => {
      mockFetch.mockResolvedValue(okJson({ congress: {} }));
      await service.getCurrentCongress(createMockContext());
      const url = new URL(mockFetch.mock.calls[0]![0]);
      const init = mockFetch.mock.calls[0]![1] as RequestInit;
      const headers = init.headers as Record<string, string>;
      expect(headers['X-Api-Key']).toBe('test-api-key');
      expect(url.searchParams.get('api_key')).toBeNull();
      expect(url.searchParams.get('format')).toBe('json');
    });

    it('builds correct path for listBills', async () => {
      mockFetch.mockResolvedValue(okJson({ bills: [] }));
      await service.listBills({ congress: 118 }, createMockContext());
      const url = new URL(mockFetch.mock.calls[0]![0]);
      expect(url.pathname).toBe('/v3/bill/118');
    });

    it('builds correct path for listBills with billType', async () => {
      mockFetch.mockResolvedValue(okJson({ bills: [] }));
      await service.listBills({ congress: 118, billType: 'hr' }, createMockContext());
      const url = new URL(mockFetch.mock.calls[0]![0]);
      expect(url.pathname).toBe('/v3/bill/118/hr');
    });

    it('includes pagination params in query string', async () => {
      mockFetch.mockResolvedValue(okJson({ bills: [] }));
      await service.listBills({ congress: 118, limit: 50, offset: 100 }, createMockContext());
      const url = new URL(mockFetch.mock.calls[0]![0]);
      expect(url.searchParams.get('limit')).toBe('50');
      expect(url.searchParams.get('offset')).toBe('100');
    });
  });

  // ── #96: every interpolated identifier is exactly one path segment ──

  describe('identifier path segments', () => {
    /** Run each call and return the pathname of the one request it sent. */
    async function sentPathnames(calls: Array<() => Promise<unknown>>): Promise<string[]> {
      const pathnames: string[] = [];
      for (const call of calls) {
        mockFetch.mockClear();
        await call();
        expect(mockFetch).toHaveBeenCalledTimes(1);
        pathnames.push(new URL(mockFetch.mock.calls[0]![0]).pathname);
      }
      return pathnames;
    }

    it('builds the path of every documented identifier shape unchanged', async () => {
      const ctx = createMockContext();
      mockFetch.mockImplementation(async () =>
        okJson({ committeeReports: [{ citation: 'H. Rept. 118-301' }] }),
      );
      expect(
        await sentPathnames([
          () => service.getCrsReport({ reportNumber: 'R40097' }, ctx),
          () => service.getCrsReport({ reportNumber: '96-548' }, ctx),
          () => service.getNomination(119, '730-2', ctx),
          () => service.getNominee(119, '730-2', 1, undefined, ctx),
          () =>
            service.getNominationSubResource(
              { congress: 119, nominationNumber: '1000', subResource: 'actions' },
              ctx,
            ),
          () =>
            service.getCommitteeReport(
              { congress: 118, reportType: 'hrpt', reportNumber: 301 },
              ctx,
            ),
          () => service.getCommittee('house', 'hspw00', ctx),
          () => service.getMember('P000197', ctx),
          () =>
            service.getBillSubResource(
              { congress: 119, billType: 'hr', billNumber: 1, subResource: 'relatedbills' },
              ctx,
            ),
          () => service.getDailyArticles({ volumeNumber: 171, issueNumber: 5 }, ctx),
        ]),
      ).toEqual([
        '/v3/crsreport/R40097',
        '/v3/crsreport/96-548',
        '/v3/nomination/119/730-2',
        '/v3/nomination/119/730-2/1',
        '/v3/nomination/119/1000/actions',
        '/v3/committee-report/118/hrpt/301',
        '/v3/committee/house/hspw00',
        '/v3/member/P000197',
        '/v3/bill/119/hr/1/relatedbills',
        '/v3/daily-congressional-record/171/5/articles',
      ]);
    });

    it('sends reserved characters inside an identifier as part of its one segment', async () => {
      const ctx = createMockContext();
      expect(
        await sentPathnames([
          () =>
            service.getNominationSubResource(
              { congress: 119, nominationNumber: '730/2', subResource: 'actions' },
              ctx,
            ),
          () => service.getCrsReport({ reportNumber: 'R40097?format=xml' }, ctx),
          () => service.getCrsReport({ reportNumber: '%2e%2e' }, ctx),
          () => service.getCrsReport({ reportNumber: ' R40097 ' }, ctx),
          () => service.getMember('P000197#x', ctx),
          () => service.listMembers({ congress: 118, stateCode: 'C/A' }, ctx),
        ]),
      ).toEqual([
        '/v3/nomination/119/730%2F2/actions',
        '/v3/crsreport/R40097%3Fformat%3Dxml',
        '/v3/crsreport/%252e%252e',
        '/v3/crsreport/%20R40097%20',
        '/v3/member/P000197%23x',
        '/v3/member/congress/118/C%2FA',
      ]);
      mockFetch.mockClear();
      await service.getCrsReport({ reportNumber: 'R40097?format=xml' }, ctx);
      const sent = new URL(mockFetch.mock.calls[0]![0]);
      expect([...sent.searchParams.entries()]).toEqual([['format', 'json']]);
    });

    it('refuses an identifier that would not stay its own path segment, before any request', async () => {
      const ctx = createMockContext();
      for (const call of [
        () => service.getCrsReport({ reportNumber: '..' }, ctx),
        () => service.getCrsReport({ reportNumber: '.' }, ctx),
        () => service.getCrsReport({ reportNumber: '' }, ctx),
        () => service.getNomination(119, '..', ctx),
        () =>
          service.getNominationSubResource(
            { congress: 119, nominationNumber: '..', subResource: 'actions' },
            ctx,
          ),
        () => service.getNominee(119, '.', 1, undefined, ctx),
        () => service.getMember('..', ctx),
      ]) {
        await expect(call()).rejects.toMatchObject({
          code: JsonRpcErrorCode.ValidationError,
          message: expect.stringContaining('no request was sent'),
        });
      }
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it('names both report ID shapes when a CRS report is not found', async () => {
      mockFetch.mockResolvedValue(errorResponse(404, 'Unknown resource', 'Not Found'));
      await expect(
        service.getCrsReport({ reportNumber: 'R99999' }, createMockContext()),
      ).rejects.toMatchObject({
        code: JsonRpcErrorCode.NotFound,
        message: expect.stringMatching(/R99999.*R40097.*96-548/),
      });
    });

    it.each([
      [
        'a committee',
        () => service.getCommittee('senate', 'n79043125', createMockContext()),
        "Committee n79043125 not found in the senate chamber. Most committee codes are a chamber prefix, letters, and two digits (`hsju00`); some historical ones are not (`n79043125`, `sp2k00`). Call `congressgov_committee_lookup` with `operation: 'list'` and an optional `filter` to discover valid codes.",
      ],
      [
        "a committee's sub-resource",
        () =>
          service.getCommitteeSubResource(
            { chamber: 'house', committeeCode: 'hsxx99', subResource: 'reports' },
            createMockContext(),
          ),
        "Committee hsxx99 (house) or its reports not found. Most committee codes are a chamber prefix, letters, and two digits (`hsju00`); some historical ones are not (`n79043125`, `sp2k00`). Call `congressgov_committee_lookup` with `operation: 'list'` and an optional `filter` to discover valid codes.",
      ],
    ])(
      'describes the code shapes and the list recovery when %s is not found',
      async (_label, request, message) => {
        mockFetch.mockResolvedValue(errorResponse(404, 'Unknown resource', 'Not Found'));
        await expect(request()).rejects.toMatchObject({ code: JsonRpcErrorCode.NotFound, message });
      },
    );
  });

  // ── #103: the list filters the three list endpoints honor ──

  describe('list filters', () => {
    const FROM = '2026-10-01T00:00:00Z';
    const TO = '2026-10-31T23:59:59Z';

    it('sends the update-date window on the CRS, nomination, and committee report lists', async () => {
      const ctx = createMockContext();
      await service.listCrsReports({ limit: 5, fromDateTime: FROM, toDateTime: TO }, ctx);
      await service.listNominations({ congress: 119, fromDateTime: FROM, toDateTime: TO }, ctx);
      await service.listCommitteeReports(
        { congress: 118, reportType: 'hrpt', fromDateTime: FROM, toDateTime: TO },
        ctx,
      );
      const urls = mockFetch.mock.calls.map(([url]) => new URL(url));
      expect(urls.map((url) => url.pathname)).toEqual([
        '/v3/crsreport',
        '/v3/nomination/119',
        '/v3/committee-report/118/hrpt',
      ]);
      for (const url of urls) {
        expect(url.searchParams.get('fromDateTime')).toBe(FROM);
        expect(url.searchParams.get('toDateTime')).toBe(TO);
      }
    });

    it('sends conference as true or false on both committee report list paths, and nothing when absent', async () => {
      const ctx = createMockContext();
      for (const reportType of [undefined, 'hrpt'] as const) {
        mockFetch.mockClear();
        await service.listCommitteeReports({ congress: 115, reportType, conference: true }, ctx);
        await service.listCommitteeReports({ congress: 115, reportType, conference: false }, ctx);
        await service.listCommitteeReports({ congress: 115, reportType }, ctx);
        expect(
          mockFetch.mock.calls.map(([url]) => new URL(url).searchParams.get('conference')),
        ).toEqual(['true', 'false', null]);
      }
    });
  });

  // ── #119: a committee's bills and reports take the update-date window ──

  describe('committee sub-resource update-date window', () => {
    const FROM = '2025-03-01T00:00:00Z';
    const TO = '2025-03-31T23:59:59Z';

    it('sends the window on bills and reports, and no window parameter when absent', async () => {
      const ctx = createMockContext();
      const committee = { chamber: 'senate', committeeCode: 'ssju00' } as const;
      await service.getCommitteeSubResource(
        {
          ...committee,
          subResource: 'bills',
          limit: 1,
          offset: 0,
          fromDateTime: FROM,
          toDateTime: TO,
        },
        ctx,
      );
      await service.getCommitteeSubResource(
        { ...committee, subResource: 'reports', fromDateTime: FROM },
        ctx,
      );
      await service.getCommitteeSubResource({ ...committee, subResource: 'bills' }, ctx);
      expect(
        mockFetch.mock.calls.map(([url]) => {
          const parsed = new URL(url);
          return [
            parsed.pathname,
            parsed.searchParams.get('fromDateTime'),
            parsed.searchParams.get('toDateTime'),
          ];
        }),
      ).toEqual([
        ['/v3/committee/senate/ssju00/bills', FROM, TO],
        ['/v3/committee/senate/ssju00/reports', FROM, null],
        ['/v3/committee/senate/ssju00/bills', null, null],
      ]);
    });
  });

  describe('error handling', () => {
    it('runs the real fetch deadline and retries through both tool error surfaces (#78)', async () => {
      vi.useFakeTimers();
      initCongressApi();
      mockFetch.mockImplementation(
        (_url, init: RequestInit) =>
          new Promise((_resolve, reject) => {
            init.signal?.addEventListener('abort', () => reject(init.signal?.reason), {
              once: true,
            });
          }),
      );
      const pending = runToolContract(billLookupTool, { operation: 'list', congress: 118 });
      await vi.runAllTimersAsync();
      const result = await pending;
      expect(result.structuredContent).toMatchObject({
        error: {
          code: JsonRpcErrorCode.Timeout,
          data: { reason: 'upstream_timeout', retryable: true },
        },
      });
      const rendered = result.content
        .map((block) => ('text' in block ? block.text : ''))
        .join('\n');
      expect(rendered).toContain('10000-millisecond deadline');
      expect(rendered).toContain('Recovery:');
      expect(rendered).not.toContain('api.congress.gov');
      expect(mockFetch).toHaveBeenCalledTimes(3);
    });

    it('renders a dynamic upstream quota error and recovery on both surfaces (#71)', async () => {
      initCongressApi();
      mockFetch.mockResolvedValue({
        ...errorResponse(429, 'Too Many Requests'),
        headers: new Headers({
          'retry-after': '42',
          'x-ratelimit-limit': '20000',
          'x-ratelimit-remaining': '0',
        }),
      });
      const result = await runToolContract(billLookupTool, { operation: 'list', congress: 118 });
      expect(result.structuredContent).toMatchObject({
        error: {
          code: JsonRpcErrorCode.RateLimited,
          data: { reason: 'rate_limited', retryAfter: 42 },
        },
      });
      const rendered = result.content
        .map((block) => ('text' in block ? block.text : ''))
        .join('\n');
      expect(rendered).toContain('shared');
      expect(rendered).toContain('Retry-After');
      expect(rendered).toContain('retry after 42 s');
      expect(rendered).not.toContain('5,000');
    });
    it('preserves in-flight caller cancellation without retrying', async () => {
      const controller = new AbortController();
      mockFetch.mockImplementation(
        (_url, init: RequestInit) =>
          new Promise((_resolve, reject) => {
            init.signal?.addEventListener('abort', () =>
              reject(new DOMException('Aborted', 'AbortError')),
            );
            queueMicrotask(() => controller.abort());
          }),
      );
      await expect(
        service.getCurrentCongress({ ...createMockContext(), signal: controller.signal }),
      ).rejects.toMatchObject({ code: JsonRpcErrorCode.RequestCancelled });
      expect(mockFetch).toHaveBeenCalledOnce();
    });

    it('does not retry an upstream 501 declared non-retryable', async () => {
      mockFetch.mockResolvedValue(errorResponse(501, 'Not Implemented'));
      await expect(service.getCurrentCongress(createMockContext())).rejects.toMatchObject({
        code: JsonRpcErrorCode.ServiceUnavailable,
        data: { reason: 'upstream_error', retryable: false },
      });
      expect(mockFetch).toHaveBeenCalledTimes(1);
    });

    it('throws rate-limited error on 429', async () => {
      mockFetch.mockResolvedValue(errorResponse(429, 'Too Many Requests', 'Too Many Requests'));
      await expect(service.getCurrentCongress(createMockContext())).rejects.toMatchObject({
        code: JsonRpcErrorCode.RateLimited,
      });
    });

    it('throws service-unavailable error on 5xx after retries', async () => {
      mockFetch.mockResolvedValue(errorResponse(503, '', 'Service Unavailable'));
      await expect(service.getCurrentCongress(createMockContext())).rejects.toMatchObject({
        code: JsonRpcErrorCode.ServiceUnavailable,
      });
      expect(mockFetch).toHaveBeenCalledTimes(3);
    });

    it('classifies 404 responses as not found', async () => {
      mockFetch.mockResolvedValue(errorResponse(404, 'Resource not found', 'Not Found'));
      await expect(service.getCurrentCongress(createMockContext())).rejects.toMatchObject({
        code: JsonRpcErrorCode.NotFound,
      });
    });

    it('classifies an upstream 400 as invalid_request and never echoes the URL (#34)', async () => {
      mockFetch.mockResolvedValue(errorResponse(400, 'Bad Request', 'Bad Request'));
      const error = (await service
        .listBills({ congress: 118 }, createMockContext())
        .catch((e: unknown) => e)) as McpError;
      expect(error.code).toBe(JsonRpcErrorCode.InvalidParams);
      expect(error.data?.reason).toBe('invalid_request');
      expect((error.data?.recovery as { hint: string } | undefined)?.hint).toMatch(/ISO 8601/);
      expect(error.message).not.toContain('api.congress.gov');
      expect(error.message).not.toContain('Fetch failed');
    });

    it('classifies an upstream 403 as invalid_request without leaking the path (#34)', async () => {
      mockFetch.mockResolvedValue(errorResponse(403, 'Forbidden', 'Forbidden'));
      const error = (await service
        .getMember("P000197' OR '1'='1", createMockContext())
        .catch((e: unknown) => e)) as McpError;
      expect(error.code).toBe(JsonRpcErrorCode.InvalidParams);
      expect(error.data?.reason).toBe('invalid_request');
      expect(error.message).not.toContain('api.congress.gov');
      expect(mockFetch).toHaveBeenCalledTimes(1);
    });

    describe('api.data.gov key rejection (#84)', () => {
      /** The gateway's error envelope, as api.congress.gov returns it for a rejected key. */
      const gatewayBody = (code: string, message = 'An invalid api_key was supplied.') =>
        JSON.stringify({ error: { code, message } });

      it.each([
        [403, 'API_KEY_MISSING'],
        [403, 'API_KEY_INVALID'],
        [403, 'API_KEY_DISABLED'],
        [403, 'API_KEY_UNAUTHORIZED'],
        [403, 'API_KEY_UNVERIFIED'],
        [401, 'API_KEY_INVALID'],
      ])(
        'classifies HTTP %i with gateway code %s as api_key_rejected on one attempt',
        async (status, code) => {
          mockFetch.mockResolvedValue(errorResponse(status, gatewayBody(code), 'Forbidden'));
          const error = (await service
            .getCurrentCongress(createMockContext())
            .catch((e: unknown) => e)) as McpError;
          expect(error.code).toBe(JsonRpcErrorCode.ConfigurationError);
          expect(error.data).toMatchObject({
            reason: 'api_key_rejected',
            upstreamCode: code,
            retryable: false,
            status,
          });
          expect(error.message).toContain(code);
          expect(error.message).not.toContain('api.congress.gov');
          expect((error.data?.recovery as { hint: string } | undefined)?.hint).toContain(
            'CONGRESS_API_KEY',
          );
          expect(mockFetch).toHaveBeenCalledTimes(1);
        },
      );

      it('keeps a 403 whose gateway code is not a key rejection as invalid_request', async () => {
        mockFetch.mockResolvedValue(
          errorResponse(
            403,
            gatewayBody('HTTPS_REQUIRED', 'Requests must be made over HTTPS.'),
            'Forbidden',
          ),
        );
        const error = (await service
          .getCurrentCongress(createMockContext())
          .catch((e: unknown) => e)) as McpError;
        expect(error.code).toBe(JsonRpcErrorCode.InvalidParams);
        expect(error.data?.reason).toBe('invalid_request');
        expect(error.data?.upstreamCode).toBeUndefined();
        expect(mockFetch).toHaveBeenCalledTimes(1);
      });

      it('declares api_key_rejected on the shared contract as a non-retryable service configuration error', () => {
        expect(
          congressErrorContracts.find((entry) => entry.reason === 'api_key_rejected'),
        ).toMatchObject({
          code: JsonRpcErrorCode.ConfigurationError,
          thrownBy: 'service',
          retryable: false,
        });
      });

      it('keeps a 400 UserInputException body as invalid_request', async () => {
        mockFetch.mockResolvedValue(
          errorResponse(
            400,
            JSON.stringify({
              error:
                "time data '2025-13-45T00:00:00Z' does not match format '%Y-%m-%dT%H:%M:%SZ' (UserInputException)",
              request: { contentType: 'application/json', format: 'json' },
            }),
            'Bad Request',
          ),
        );
        const error = (await service
          .listBills({ congress: 118, fromDateTime: '2025-13-45T00:00:00Z' }, createMockContext())
          .catch((e: unknown) => e)) as McpError;
        expect(error.code).toBe(JsonRpcErrorCode.InvalidParams);
        expect(error.data?.reason).toBe('invalid_request');
        expect(error.data?.upstreamCode).toBeUndefined();
      });

      it('keeps a 429 OVER_RATE_LIMIT body as rate_limited', async () => {
        mockFetch.mockResolvedValue(
          errorResponse(
            429,
            gatewayBody('OVER_RATE_LIMIT', 'You have exceeded your rate limit.'),
            'Too Many Requests',
          ),
        );
        const error = (await service
          .getCurrentCongress(createMockContext())
          .catch((e: unknown) => e)) as McpError;
        expect(error.code).toBe(JsonRpcErrorCode.RateLimited);
        expect(error.data?.reason).toBe('rate_limited');
        expect(error.data?.upstreamCode).toBeUndefined();
        expect(mockFetch).toHaveBeenCalledTimes(1);
      });

      it('renders the operator hint on both tool surfaces without echoing the configured key', async () => {
        const sentinel = 'sentinel-key-7Qx9-must-not-echo';
        vi.mocked(getServerConfig).mockReturnValue({
          apiKey: sentinel,
          baseUrl: 'https://api.congress.gov/v3',
        } as ReturnType<typeof getServerConfig>);
        initCongressApi();
        mockFetch.mockResolvedValue(
          errorResponse(
            403,
            gatewayBody(
              'API_KEY_INVALID',
              'An invalid api_key was supplied. Get one at https://api.congress.gov:443',
            ),
            'Forbidden',
          ),
        );
        const result = await runToolContract(billLookupTool, {
          operation: 'get',
          congress: 118,
          billType: 's',
          billNumber: 3764,
        });
        const init = mockFetch.mock.calls[0]![1] as RequestInit;
        expect((init.headers as Record<string, string>)['X-Api-Key']).toBe(sentinel);
        expect(mockFetch).toHaveBeenCalledTimes(1);
        expect(result.structuredContent).toMatchObject({
          error: {
            code: JsonRpcErrorCode.ConfigurationError,
            message: expect.stringContaining('API_KEY_INVALID'),
            data: {
              reason: 'api_key_rejected',
              upstreamCode: 'API_KEY_INVALID',
              retryable: false,
              recovery: { hint: expect.stringContaining('CONGRESS_API_KEY') },
            },
          },
        });
        const rendered = contentText(result);
        expect(rendered).toContain('API_KEY_INVALID');
        expect(rendered).toContain('Recovery:');
        expect(rendered).toContain('CONGRESS_API_KEY');
        expect(rendered).toContain('reason api_key_rejected');
        expect(rendered).toContain('not retryable');
        expect(JSON.stringify(result)).not.toContain(sentinel);
      });
    });

    it('attaches a machine-readable reason and recovery hint on 404 (#32)', async () => {
      mockFetch.mockResolvedValue(errorResponse(404, 'Not Found', 'Not Found'));
      const error = (await service
        .getCurrentCongress(createMockContext())
        .catch((e: unknown) => e)) as McpError;
      expect(error.code).toBe(JsonRpcErrorCode.NotFound);
      expect(error.data?.reason).toBe('not_found');
      expect((error.data?.recovery as { hint: string } | undefined)?.hint).toBeTruthy();
      expect(error.message).not.toContain('api.congress.gov');
    });

    it('attaches the rate_limited reason on 429 (#32)', async () => {
      mockFetch.mockResolvedValue(errorResponse(429, 'Too Many Requests', 'Too Many Requests'));
      const error = (await service
        .getCurrentCongress(createMockContext())
        .catch((e: unknown) => e)) as McpError;
      expect(error.code).toBe(JsonRpcErrorCode.RateLimited);
      expect(error.data?.reason).toBe('rate_limited');
    });

    it('wraps network failures as service unavailable and retries them', async () => {
      mockFetch.mockRejectedValue(new Error('socket hang up'));
      await expect(service.getCurrentCongress(createMockContext())).rejects.toMatchObject({
        code: JsonRpcErrorCode.ServiceUnavailable,
      });
      expect(mockFetch).toHaveBeenCalledTimes(3);
    });

    it('classifies structured CRS 500 responses as not found', async () => {
      mockFetch.mockResolvedValue(
        errorResponse(500, JSON.stringify({ error: 'No data found for report R99999' })),
      );
      await expect(
        service.getCrsReport({ reportNumber: 'R99999' }, createMockContext()),
      ).rejects.toMatchObject({
        code: JsonRpcErrorCode.NotFound,
      });
    });

    it('does not misclassify CRS outages as not found', async () => {
      mockFetch.mockResolvedValue(
        errorResponse(500, '<!DOCTYPE html><html><body>Unavailable</body></html>'),
      );
      await expect(
        service.getCrsReport({ reportNumber: 'R99999' }, createMockContext()),
      ).rejects.toMatchObject({
        code: JsonRpcErrorCode.ServiceUnavailable,
      });
    });

    it('classifies committee sub-resource 500 with DoesNotExist body as not found', async () => {
      mockFetch.mockResolvedValue(
        errorResponse(
          500,
          JSON.stringify({
            error:
              "Committee matching query does not exist.\n    query was: (), {\n 'ext_system_cd': 'hstn00'} (DoesNotExist)",
          }),
        ),
      );
      await expect(
        service.getCommitteeSubResource(
          { chamber: 'house', committeeCode: 'hstn00', subResource: 'reports' },
          createMockContext(),
        ),
      ).rejects.toMatchObject({
        code: JsonRpcErrorCode.NotFound,
      });
    });

    describe('captured upstream bodies stay server-side', () => {
      const SENTINEL = 'sentinel-upstream-body-4Kq7';
      it.each([
        [
          400,
          JSON.stringify({ error: `${SENTINEL} (UserInputException)` }),
          JsonRpcErrorCode.InvalidParams,
          'invalid_request',
        ],
        [
          403,
          JSON.stringify({ error: { code: 'API_KEY_INVALID', message: SENTINEL } }),
          JsonRpcErrorCode.ConfigurationError,
          'api_key_rejected',
        ],
        [429, SENTINEL, JsonRpcErrorCode.RateLimited, 'rate_limited'],
        [500, `<html><body>${SENTINEL}</body></html>`, undefined, 'upstream_error'],
      ])(
        'classifies HTTP %i on its body and leaves the body off both tool surfaces',
        async (status, body, code, reason) => {
          vi.useFakeTimers();
          initCongressApi();
          mockFetch.mockResolvedValue(errorResponse(status, body));
          const pending = runToolContract(billLookupTool, {
            operation: 'get',
            congress: 118,
            billType: 'hr',
            billNumber: 1,
          });
          await vi.runAllTimersAsync();
          const result = await pending;
          const error = (result.structuredContent as { error: McpError }).error;
          expect(error.data).toMatchObject({ reason, status });
          if (code !== undefined) expect(error.code).toBe(code);
          expect(error.data).not.toHaveProperty('body');
          expect(error.data).not.toHaveProperty('responseBody');
          expect(JSON.stringify(result.structuredContent)).not.toContain(SENTINEL);
          expect(contentText(result)).not.toContain(SENTINEL);
        },
      );
    });
  });

  /** #155: every reason a caller's signal can abort with ends the call as cancelled. */
  describe('caller cancellation', () => {
    /** Records the signal each request is sent under; answers like the platform fetch. */
    function serveCurrentCongress() {
      const sent: AbortSignal[] = [];
      mockFetch.mockImplementation((url: FetchInput, init?: RequestInit) => {
        if (init?.signal) sent.push(init.signal);
        return signalAwareFetch(() => okJson({ congress: { number: 119 } }))(url, init);
      });
      return sent;
    }

    it.each(ABORT_REASONS)(
      'a signal aborted with %s rejects RequestCancelled, sending its one request under the aborted signal',
      async (_label, reason) => {
        const sent = serveCurrentCongress();
        const ctx = createMockContext({ signal: abortedWith(reason()) });

        await expect(service.getCurrentCongress(ctx)).rejects.toMatchObject({
          code: JsonRpcErrorCode.RequestCancelled,
        });
        expect(mockFetch).toHaveBeenCalledOnce();
        expect(sent[0]?.aborted).toBe(true);
      },
    );

    it.each(LIVE_SIGNALS)(
      '%s answers, and the request carries the caller signal',
      async (_label, signal) => {
        const sent = serveCurrentCongress();
        const callerSignal = signal();

        await expect(
          service.getCurrentCongress(createMockContext({ signal: callerSignal })),
        ).resolves.toEqual({ number: 119 });
        expect(mockFetch).toHaveBeenCalledOnce();
        expect(sent[0]?.aborted).toBe(false);
      },
    );

    it('a call with no context (the mirror scripts) answers', async () => {
      serveCurrentCongress();

      await expect(service.getCurrentCongress()).resolves.toEqual({ number: 119 });
      expect(mockFetch).toHaveBeenCalledOnce();
    });
  });

  describe('rate limiting', () => {
    it('honors the demo hourly fallback at the actual fetch boundary (#71)', async () => {
      vi.mocked(getServerConfig).mockReturnValue({
        apiKey: 'DEMO_KEY',
        baseUrl: 'https://api.congress.gov/v3',
      } as ReturnType<typeof getServerConfig>);
      const demo = new CongressApiService();
      for (let i = 0; i < 30; i++) await demo.getCurrentCongress();
      await expect(demo.getCurrentCongress()).rejects.toMatchObject({
        code: JsonRpcErrorCode.RateLimited,
      });
      expect(mockFetch).toHaveBeenCalledTimes(30);
      vi.mocked(getServerConfig).mockReturnValue({
        apiKey: 'test-api-key',
        baseUrl: 'https://api.congress.gov/v3',
      } as ReturnType<typeof getServerConfig>);
    });

    it('classifies HTTP timeout responses separately (#78)', async () => {
      vi.useFakeTimers();
      mockFetch.mockResolvedValue(errorResponse(504, 'Gateway Timeout'));
      const pending = service.getCurrentCongress().catch((error: unknown) => error);
      await vi.runAllTimersAsync();
      expect(await pending).toMatchObject({
        code: JsonRpcErrorCode.Timeout,
        data: { reason: 'upstream_timeout', status: 504 },
      });
      expect(mockFetch).toHaveBeenCalledTimes(3);
    });
    it('rejects when the registered fallback reaches 5000 attempts', async () => {
      /** 4,999 attempts already in this hour, seeded rather than sent, so the test's time never depends on machine speed. */
      const seeded = Array.from({ length: 4999 }, () => Date.now());
      (service as unknown as { attempts: number[] }).attempts = seeded;
      await service.getCurrentCongress();
      await expect(service.getCurrentCongress()).rejects.toMatchObject({
        code: JsonRpcErrorCode.RateLimited,
        data: { reason: 'rate_limited', scope: 'process-local', hourlyLimit: 5000 },
      });
      expect(mockFetch).toHaveBeenCalledOnce();
    });

    it('expires hourly attempts at the rolling boundary and keeps demo daily attempts', async () => {
      let now = 100000;
      vi.spyOn(Date, 'now').mockImplementation(() => now);
      vi.mocked(getServerConfig).mockReturnValue({
        apiKey: 'DEMO_KEY',
        baseUrl: 'https://api.congress.gov/v3',
      } as ReturnType<typeof getServerConfig>);
      const demo = new CongressApiService();
      for (let i = 0; i < 30; i++) await demo.getCurrentCongress();
      now += 3600000;
      for (let i = 0; i < 20; i++) await demo.getCurrentCongress();
      await expect(demo.getCurrentCongress()).rejects.toMatchObject({
        code: JsonRpcErrorCode.RateLimited,
        data: { dailyLimit: 50 },
      });
      now += 23 * 3600000;
      await demo.getCurrentCongress();
      expect(mockFetch).toHaveBeenCalledTimes(51);
    });

    it.each(['bad', '-1', '0', 'Infinity', '9007199254740992'])(
      'ignores invalid hourly limit %s',
      async (limit) => {
        mockFetch.mockResolvedValue({
          ...okJson({ congress: {} }),
          headers: new Headers({ 'x-ratelimit-limit': limit, 'x-ratelimit-remaining': '0' }),
        });
        await service.getCurrentCongress();
        await service.getCurrentCongress();
        expect(mockFetch).toHaveBeenCalledTimes(2);
      },
    );

    it('uses upstream bounds and never replenishes from a late concurrent response', async () => {
      let resolveFirst!: (value: ReturnType<typeof okJson>) => void;
      mockFetch.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveFirst = resolve;
          }),
      );
      mockFetch.mockResolvedValueOnce({
        ...okJson({ congress: {} }),
        headers: new Headers({ 'x-ratelimit-limit': '20000', 'x-ratelimit-remaining': '0' }),
      });
      const first = service.getCurrentCongress();
      await service.getCurrentCongress();
      resolveFirst({
        ...okJson({ congress: {} }),
        headers: new Headers({ 'x-ratelimit-limit': '20000', 'x-ratelimit-remaining': '19999' }),
      });
      await first;
      await expect(service.getCurrentCongress()).rejects.toMatchObject({
        code: JsonRpcErrorCode.RateLimited,
        data: { hourlyLimit: 20000 },
      });
      expect(mockFetch).toHaveBeenCalledTimes(2);
    });

    it('reserves concurrent requests before either finishes', async () => {
      mockFetch.mockResolvedValueOnce({
        ...okJson({}),
        headers: new Headers({ 'x-ratelimit-limit': '2', 'x-ratelimit-remaining': '1' }),
      });
      await service.getCurrentCongress();
      const next = service.getCurrentCongress();
      await expect(service.getCurrentCongress()).rejects.toMatchObject({
        code: JsonRpcErrorCode.RateLimited,
      });
      await next;
      expect(mockFetch).toHaveBeenCalledTimes(2);
    });

    it('counts retry and failed attempts before dispatch', async () => {
      vi.useFakeTimers();
      mockFetch.mockResolvedValueOnce({
        ...okJson({}),
        headers: new Headers({ 'x-ratelimit-limit': '3', 'x-ratelimit-remaining': '2' }),
      });
      await service.getCurrentCongress();
      mockFetch.mockResolvedValue(errorResponse(503, 'Unavailable'));
      const result = service.getCurrentCongress().catch((error: unknown) => error);
      await vi.runAllTimersAsync();
      expect(await result).toMatchObject({ code: JsonRpcErrorCode.RateLimited });
      expect(mockFetch).toHaveBeenCalledTimes(3);
    });

    it('retains Retry-After and quota headers on a non-retried 429', async () => {
      let now = 100000;
      vi.spyOn(Date, 'now').mockImplementation(() => now);
      mockFetch.mockResolvedValue({
        ...errorResponse(429, 'Too Many Requests'),
        headers: new Headers({
          'retry-after': '42',
          'x-ratelimit-limit': '10',
          'x-ratelimit-remaining': '0',
        }),
      });
      await expect(service.getCurrentCongress()).rejects.toMatchObject({
        data: { reason: 'rate_limited', retryAfter: 42 },
      });
      await expect(service.getCurrentCongress()).rejects.toMatchObject({
        data: { hourlyLimit: 10 },
      });
      expect(mockFetch).toHaveBeenCalledOnce();
      mockFetch.mockResolvedValue(okJson({ congress: {} }));
      now += 3_600_000 - 1;
      await expect(service.getCurrentCongress()).rejects.toMatchObject({
        code: JsonRpcErrorCode.RateLimited,
      });
      now++;
      await service.getCurrentCongress();
      expect(mockFetch).toHaveBeenCalledTimes(2);
    });

    it('preserves numeric Retry-After 0 and omits invalid Retry-After headers on 429', async () => {
      initCongressApi();
      mockFetch.mockResolvedValueOnce({
        ...errorResponse(429, 'Too Many Requests'),
        headers: new Headers({ 'retry-after': '0' }),
      });
      const zeroResult = await runToolContract(billLookupTool, {
        operation: 'list',
        congress: 118,
      });
      expect(zeroResult.structuredContent).toMatchObject({
        error: {
          code: JsonRpcErrorCode.RateLimited,
          data: { reason: 'rate_limited', retryAfter: 0 },
        },
      });
      const zeroText = zeroResult.content
        .map((block) => ('text' in block ? block.text : ''))
        .join('\n');
      expect(zeroText).toContain('retry after 0 s');

      for (const bad of ['-5', 'NaN', 'Infinity']) {
        mockFetch.mockResolvedValueOnce({
          ...errorResponse(429, 'Too Many Requests'),
          headers: new Headers({ 'retry-after': bad }),
        });
        const err = (await service.getCurrentCongress().catch((e: unknown) => e)) as McpError;
        expect(err.code, bad).toBe(JsonRpcErrorCode.RateLimited);
        expect(err.data, bad).not.toHaveProperty('retryAfter');
      }
    });
  });

  describe('list response normalization', () => {
    it('extracts array from list key', async () => {
      mockFetch.mockResolvedValue(
        okJson({
          bills: [{ number: 1 }, { number: 2 }],
          request: { format: 'json' },
          pagination: { count: 2 },
        }),
      );
      const result = await service.listBills({ congress: 118 }, createMockContext());
      expect(result.data).toHaveLength(2);
      expect(result.pagination.count).toBe(2);
    });

    it('returns empty array when list key is missing', async () => {
      mockFetch.mockResolvedValue(okJson({}));
      const result = await service.listBills({ congress: 118 }, createMockContext());
      expect(result.data).toEqual([]);
    });

    it('filters non-record list items so data is uniformly ApiRecord[]', async () => {
      mockFetch.mockResolvedValue(
        okJson({
          bills: ['raw-token', { number: 2 }],
          pagination: { count: 2 },
        }),
      );
      const result = await service.listBills({ congress: 118 }, createMockContext());
      expect(result.data).toEqual([{ number: 2 }]);
    });

    it('unwraps the nested array of an object-shaped list container (committee-bills)', async () => {
      mockFetch.mockResolvedValue(
        okJson({
          'committee-bills': {
            bills: [{ number: '1234' }, { number: '5678' }],
            count: 2,
            url: 'https://api.congress.gov/v3/committee/house/hspw00/bills',
          },
          pagination: { count: 2 },
        }),
      );
      const result = await service.getCommitteeSubResource(
        { chamber: 'house', committeeCode: 'hspw00', subResource: 'bills' },
        createMockContext(),
      );
      /** The container's `count`/`url` siblings are metadata, not rows — only the array becomes data. */
      expect(result.data).toEqual([{ number: '1234' }, { number: '5678' }]);
    });

    /** /bill/119/hr/1/text?limit=2&offset=0 (2026-11-11): two versions, then the Public Law version. */
    it("cuts the copy of the Public Law version an enacted bill's text page carries past the limit", async () => {
      mockFetch.mockResolvedValue(
        okJson({
          textVersions: [
            { type: 'Enrolled Bill', date: null },
            { type: 'Engrossed Amendment Senate', date: '2025-07-01T04:00:00Z' },
            { type: 'Public Law', date: '2025-07-05T03:59:59Z' },
          ],
          pagination: { count: 6, next: 'https://api.congress.gov/v3/bill/119/hr/1/text' },
        }),
      );
      const result = await service.getBillSubResource(
        { congress: 119, billType: 'hr', billNumber: 1, subResource: 'text', limit: 2, offset: 0 },
        createMockContext(),
      );
      expect(result.data.map((row) => row.type)).toEqual([
        'Enrolled Bill',
        'Engrossed Amendment Senate',
      ]);
      expect(result.pagination).toEqual({ count: 6, nextOffset: 2 });
    });
  });

  // ── #47: the subjects container pairs an array with a sibling policyArea ──

  describe('bill subjects extraction', () => {
    const subjectsParams = {
      congress: 119,
      billType: 'hr',
      billNumber: 5334,
      subResource: 'subjects',
    } as const;

    const POLICY_AREA = { name: 'International Affairs', updateDate: '2026-08-11T13:47:33Z' };
    const TAX = { name: 'Income tax deductions', updateDate: '2026-04-28T13:58:38Z' };
    const PRESCHOOL = { name: 'Preschool education', updateDate: '2026-04-28T13:58:53Z' };
    const TEACHING = { name: 'Teaching, teachers, curricula', updateDate: '2026-04-28T13:58:46Z' };

    it('returns the policy area ahead of the legislative subjects, each tagged', async () => {
      mockFetch.mockResolvedValue(
        okJson({
          pagination: { count: 4, next: 'https://api.congress.gov/v3/...offset=2' },
          subjects: { legislativeSubjects: [TAX], policyArea: POLICY_AREA },
        }),
      );
      const result = await service.getBillSubResource(
        { ...subjectsParams, limit: 2, offset: 0 },
        createMockContext(),
      );
      expect(result.data).toEqual([
        { subjectType: 'policyArea', ...POLICY_AREA },
        { subjectType: 'legislativeSubject', ...TAX },
      ]);
      expect(result.pagination).toEqual({ count: 4, nextOffset: 2 });
    });

    it('renders the policy area into content[] alongside the legislative subjects', async () => {
      mockFetch.mockResolvedValue(
        okJson({
          pagination: { count: 4, next: 'https://api.congress.gov/v3/...offset=2' },
          subjects: { legislativeSubjects: [TAX], policyArea: POLICY_AREA },
        }),
      );
      const result = await service.getBillSubResource(
        { ...subjectsParams, limit: 2, offset: 0 },
        createMockContext(),
      );
      const content = formatBills(result)
        .map((block) => block.text)
        .join('\n');
      expect(content).toContain('International Affairs');
      expect(content).toContain('policyArea');
      expect(content).toContain('Income tax deductions');
      expect(content).toContain('legislativeSubject');
    });

    it('walks every page for exactly the advertised total', async () => {
      const ctx = createMockContext();
      mockFetch.mockResolvedValueOnce(
        okJson({
          pagination: { count: 4, next: 'https://api.congress.gov/v3/...offset=2' },
          subjects: { legislativeSubjects: [TAX], policyArea: POLICY_AREA },
        }),
      );
      const first = await service.getBillSubResource(
        { ...subjectsParams, limit: 2, offset: 0 },
        ctx,
      );

      /** Upstream omits policyArea past its slot — it is counted once, on page one. */
      mockFetch.mockResolvedValueOnce(
        okJson({
          pagination: { count: 4, prev: 'https://api.congress.gov/v3/...offset=0' },
          subjects: { legislativeSubjects: [PRESCHOOL, TEACHING] },
        }),
      );
      const second = await service.getBillSubResource(
        { ...subjectsParams, limit: 2, offset: 2 },
        ctx,
      );

      expect(second.data).toEqual([
        { subjectType: 'legislativeSubject', ...PRESCHOOL },
        { subjectType: 'legislativeSubject', ...TEACHING },
      ]);
      expect(second.pagination.nextOffset).toBeNull();
      expect(first.data.length + second.data.length).toBe(first.pagination.count);
    });

    it('returns the policy area alone when it is the whole page', async () => {
      mockFetch.mockResolvedValue(
        okJson({
          pagination: { count: 4, next: 'https://api.congress.gov/v3/...offset=1' },
          subjects: { legislativeSubjects: [], policyArea: POLICY_AREA },
        }),
      );
      const result = await service.getBillSubResource(
        { ...subjectsParams, limit: 1, offset: 0 },
        createMockContext(),
      );
      expect(result.data).toEqual([{ subjectType: 'policyArea', ...POLICY_AREA }]);
    });

    it('honors the requested page size when the container overflows it', async () => {
      mockFetch.mockResolvedValue(
        okJson({
          pagination: { count: 4, next: 'https://api.congress.gov/v3/...offset=2' },
          subjects: { legislativeSubjects: [TAX, PRESCHOOL], policyArea: POLICY_AREA },
        }),
      );
      const result = await service.getBillSubResource(
        { ...subjectsParams, limit: 2, offset: 0 },
        createMockContext(),
      );
      expect(result.data).toEqual([
        { subjectType: 'policyArea', ...POLICY_AREA },
        { subjectType: 'legislativeSubject', ...TAX },
      ]);
    });

    it('returns no rows for a bill with no subjects at all', async () => {
      mockFetch.mockResolvedValue(okJson({ pagination: { count: 0 }, subjects: {} }));
      const result = await service.getBillSubResource(
        { ...subjectsParams, limit: 20, offset: 0 },
        createMockContext(),
      );
      expect(result.data).toEqual([]);
      expect(result.pagination).toEqual({ count: 0, nextOffset: null });
    });

    it('returns no rows for an offset past the end while keeping the upstream total', async () => {
      mockFetch.mockResolvedValue(
        okJson({ pagination: { count: 4 }, subjects: { legislativeSubjects: [] } }),
      );
      const result = await service.getBillSubResource(
        { ...subjectsParams, limit: 20, offset: 500 },
        createMockContext(),
      );
      expect(result.data).toEqual([]);
      expect(result.pagination.count).toBe(4);
      const content = formatBills(result)
        .map((block) => block.text)
        .join('\n');
      expect(content).toContain('past the end of 4 total items');
    });

    it('drops non-record entries from legislativeSubjects', async () => {
      mockFetch.mockResolvedValue(
        okJson({
          pagination: { count: 2 },
          subjects: { legislativeSubjects: ['raw-token', TAX] },
        }),
      );
      const result = await service.getBillSubResource(
        { ...subjectsParams, limit: 20, offset: 0 },
        createMockContext(),
      );
      expect(result.data).toEqual([{ subjectType: 'legislativeSubject', ...TAX }]);
    });

    it('ignores a non-record policyArea', async () => {
      mockFetch.mockResolvedValue(
        okJson({
          pagination: { count: 1 },
          subjects: { legislativeSubjects: [TAX], policyArea: 'International Affairs' },
        }),
      );
      const result = await service.getBillSubResource(
        { ...subjectsParams, limit: 20, offset: 0 },
        createMockContext(),
      );
      expect(result.data).toEqual([{ subjectType: 'legislativeSubject', ...TAX }]);
    });
  });

  describe('law endpoints', () => {
    it('populates the law field from the upstream bill key', async () => {
      mockFetch.mockResolvedValue(
        okJson({
          bill: { number: 4, title: 'NOTAM Improvement Act of 2023', type: 'HR' },
          request: { format: 'json' },
        }),
      );
      const result = await service.getLaw(
        { congress: 118, lawType: 'pub', lawNumber: 4 },
        createMockContext(),
      );
      expect(result.law).toMatchObject({
        number: 4,
        title: 'NOTAM Improvement Act of 2023',
      });
    });
  });

  describe('singleton', () => {
    it('initializes without error', () => {
      expect(() => initCongressApi()).not.toThrow();
    });

    it('returns the initialized service', () => {
      initCongressApi();
      expect(() => getCongressApi()).not.toThrow();
    });
  });

  describe('member endpoints', () => {
    it('builds correct path for listMembers with state and district', async () => {
      mockFetch.mockResolvedValue(okJson({ members: [] }));
      await service.listMembers({ stateCode: 'CA', district: 12 }, createMockContext());
      const url = new URL(mockFetch.mock.calls[0]![0]);
      expect(url.pathname).toBe('/v3/member/CA/12');
    });

    it('builds correct path for listMembers by congress', async () => {
      mockFetch.mockResolvedValue(okJson({ members: [] }));
      await service.listMembers({ congress: 118 }, createMockContext());
      const url = new URL(mockFetch.mock.calls[0]![0]);
      expect(url.pathname).toBe('/v3/member/congress/118');
    });

    it('builds combined path for listMembers with congress and state', async () => {
      mockFetch.mockResolvedValue(okJson({ members: [] }));
      await service.listMembers({ congress: 118, stateCode: 'CA' }, createMockContext());
      const url = new URL(mockFetch.mock.calls[0]![0]);
      expect(url.pathname).toBe('/v3/member/congress/118/CA');
    });

    it('builds combined path for listMembers with congress, state, and district', async () => {
      mockFetch.mockResolvedValue(okJson({ members: [] }));
      await service.listMembers(
        { congress: 118, stateCode: 'CA', district: 12 },
        createMockContext(),
      );
      const url = new URL(mockFetch.mock.calls[0]![0]);
      expect(url.pathname).toBe('/v3/member/congress/118/CA/12');
    });

    it('sends currentMember=true only when true and omits it for false or undefined', async () => {
      mockFetch.mockImplementation(() => Promise.reject(new Error('unmocked fetch')));
      mockFetch
        .mockResolvedValueOnce(okJson({ members: [] }))
        .mockResolvedValueOnce(okJson({ members: [] }))
        .mockResolvedValueOnce(okJson({ members: [] }));

      await service.listMembers({ stateCode: 'WA', currentMember: true }, createMockContext());
      await service.listMembers({ stateCode: 'WA', currentMember: false }, createMockContext());
      await service.listMembers({ stateCode: 'WA' }, createMockContext());

      expect(mockFetch).toHaveBeenCalledTimes(3);
      expect(new URL(mockFetch.mock.calls[0]![0]).searchParams.get('currentMember')).toBe('true');
      expect(new URL(mockFetch.mock.calls[1]![0]).searchParams.has('currentMember')).toBe(false);
      expect(new URL(mockFetch.mock.calls[2]![0]).searchParams.has('currentMember')).toBe(false);
    });
  });

  /**
   * Every request a call makes spends one budget counted from the call's start.
   * The mechanism is tabled in tests/services/call-budget.test.ts; these cases
   * prove this service's wiring and the paths where no budget applies.
   */
  describe('call budget', () => {
    /** The service's hint for every transient upstream failure. */
    const CONGRESS_RETRY_HINT =
      'Retry after a short delay; the Congress.gov service may be temporarily degraded.';

    beforeEach(() => useFakeClock());

    it('gives an attempt its full 10 s and retries into a success while the budget has room', async () => {
      mockFetch
        .mockImplementationOnce(stalledHeadersFetch)
        .mockResolvedValueOnce(jsonResponse({ congress: { number: 119 } }));
      const start = Date.now();
      const call = track(service.getCurrentCongress(createMockContext()));
      await vi.advanceTimersByTimeAsync(CLIENT_TIMEOUT_MS);

      expect(call.state.error).toBeUndefined();
      expect(call.state.value).toEqual({ number: 119 });
      /** The first attempt ran its own 10 s timeout, then one backoff preceded the success. */
      expect((call.state.settledAt as number) - start).toBeGreaterThanOrEqual(10_000);
      expect((call.state.settledAt as number) - start).toBeLessThan(12_000);
      expect(mockFetch).toHaveBeenCalledTimes(2);
    });

    it('clamps the attempt to what the call has left and settles at the budget', async () => {
      mockFetch.mockImplementation(stalledHeadersFetch);
      const ctx = createMockContext();
      const start = Date.now();
      /** Earlier requests in the same call spent 45 s. */
      await vi.advanceTimersByTimeAsync(45_000);
      const call = track(service.getCurrentCongress(ctx));
      await vi.advanceTimersByTimeAsync(CLIENT_TIMEOUT_MS);

      expect(call.state.settledAt).toBe(start + CALL_BUDGET_MS);
      expect(call.state.error).toMatchObject({
        code: JsonRpcErrorCode.Timeout,
        data: {
          reason: 'upstream_timeout',
          budgetMs: CALL_BUDGET_MS,
          retryAttempts: 1,
          recovery: { hint: CONGRESS_RETRY_HINT },
        },
      });
      expect((call.state.error as McpError).message).toBe(
        "Congress.gov did not deliver the API response within this call's 50-second budget for upstream requests (1 attempt).",
      );
      expect(mockFetch).toHaveBeenCalledOnce();
    });

    it('settles a one-request tool call inside the budget when Retry-After and stalls would carry it past', async () => {
      initCongressApi();
      mockFetch
        .mockResolvedValueOnce(retryAfterResponse(503, 30))
        .mockImplementation(stalledHeadersFetch);
      const start = Date.now();
      const call = track(
        runToolContract(billLookupTool, {
          operation: 'get',
          congress: 118,
          billType: 'hr',
          billNumber: 1,
        }),
      );
      await vi.advanceTimersByTimeAsync(CLIENT_TIMEOUT_MS);

      expectBudgetTimeout(call, start, { hint: CONGRESS_RETRY_HINT });
      const text = contentText(call.state.value as { content: unknown[] });
      expect(text).toContain("this call's 50-second budget for upstream requests (3 attempts)");
      expect(text).toContain(CONGRESS_RETRY_HINT);
      /** The honored 30 s wait, a full 10 s attempt, a backoff, then a clamped third attempt. */
      expect(mockFetch).toHaveBeenCalledTimes(3);
    });

    it('runs the mirror ingester unbudgeted, past the 50 s a call would get', async () => {
      let summaryAttempts = 0;
      mockFetch.mockImplementation((url: string | URL) => {
        const { pathname } = new URL(String(url));
        if (pathname === '/v3/summaries/119') {
          summaryAttempts++;
          return Promise.resolve(
            summaryAttempts < 3 ? retryAfterResponse(503, 30) : jsonResponse({ summaries: [] }),
          );
        }
        return Promise.resolve(jsonResponse({ bills: [] }));
      });
      const sync = createCongressBillIngester(() => service, [119]);
      const start = Date.now();
      const run = track(
        (async () => {
          const pages = [];
          for await (const page of sync({ mode: 'init', signal: new AbortController().signal })) {
            pages.push(page);
          }
          return pages;
        })(),
      );
      await vi.advanceTimersByTimeAsync(2 * CLIENT_TIMEOUT_MS);

      expect(run.state.error).toBeUndefined();
      expect(run.state.value).toEqual([]);
      /** Two honored 30 s waits: a tool call's budget would have ended this at 50 s. */
      expect((run.state.settledAt as number) - start).toBeGreaterThanOrEqual(60_000);
      expect(summaryAttempts).toBe(3);
    });
  });

  /**
   * A request with no call behind it — the mirror ingester's — gives each of its
   * three attempts 30 s; a tool call's attempts keep 10 s inside its budget. The
   * upstream answers a 200 and then holds the second half of its body.
   */
  describe('attempt timeout (#106)', () => {
    const BODY = JSON.stringify({ congress: { number: 119 } });

    beforeEach(() => useFakeClock());

    it('lets a body that pauses 20 s finish on the first attempt of a request with no call', async () => {
      mockFetch.mockImplementation((_url, init: RequestInit) =>
        Promise.resolve(halvedBodyResponse(BODY, init.signal, 20_000)),
      );
      const start = Date.now();
      const request = track(service.getCurrentCongress());
      await vi.advanceTimersByTimeAsync(CLIENT_TIMEOUT_MS);

      expect(request.state.error).toBeUndefined();
      expect(request.state.value).toEqual({ number: 119 });
      expect((request.state.settledAt as number) - start).toBe(20_000);
      expect(mockFetch).toHaveBeenCalledOnce();
    });

    it('fails a request with no call whose body stalls after three 30 s attempts, naming that deadline', async () => {
      mockFetch.mockImplementation((_url, init: RequestInit) =>
        Promise.resolve(halvedBodyResponse(BODY, init.signal)),
      );
      const start = Date.now();
      const request = track(service.getCurrentCongress());
      await vi.advanceTimersByTimeAsync(2 * CLIENT_TIMEOUT_MS);

      expect(request.state.error).toMatchObject({
        code: JsonRpcErrorCode.Timeout,
        data: { reason: 'upstream_timeout', retryable: true, retryAttempts: 3 },
      });
      expect((request.state.error as McpError).message).toBe(
        'Congress.gov did not complete the request within the 30000-millisecond deadline. (failed after 3 attempts)',
      );
      /** Three full attempts and the two backoffs between them (1 s and 2 s, ±25% jitter). */
      const elapsed = (request.state.settledAt as number) - start;
      expect(elapsed).toBeGreaterThanOrEqual(90_000 + 750 + 1_500);
      expect(elapsed).toBeLessThanOrEqual(90_000 + 1_250 + 2_500);
      expect(mockFetch).toHaveBeenCalledTimes(3);
    });

    it('fails a request with no call whose upstream never answers after three 30 s attempts, naming that deadline', async () => {
      mockFetch.mockImplementation(
        (_url, init: RequestInit) =>
          new Promise((_resolve, reject) => {
            init.signal?.addEventListener('abort', () => reject(init.signal?.reason), {
              once: true,
            });
          }),
      );
      const start = Date.now();
      const request = track(service.getCurrentCongress());
      await vi.advanceTimersByTimeAsync(2 * CLIENT_TIMEOUT_MS);

      expect(request.state.error).toMatchObject({
        code: JsonRpcErrorCode.Timeout,
        data: { reason: 'upstream_timeout', retryable: true, retryAttempts: 3 },
      });
      expect((request.state.error as McpError).message).toBe(
        'Congress.gov did not complete the request within the 30000-millisecond deadline. (failed after 3 attempts)',
      );
      const elapsed = (request.state.settledAt as number) - start;
      expect(elapsed).toBeGreaterThanOrEqual(90_000 + 750 + 1_500);
      expect(elapsed).toBeLessThanOrEqual(90_000 + 1_250 + 2_500);
      expect(mockFetch).toHaveBeenCalledTimes(3);
    });

    it('cuts each attempt of a tool call at 10 s, so the same paused body fails inside the budget', async () => {
      mockFetch.mockImplementation((_url, init: RequestInit) =>
        Promise.resolve(halvedBodyResponse(BODY, init.signal, 20_000)),
      );
      const start = Date.now();
      const call = track(service.getCurrentCongress(createMockContext()));
      await vi.advanceTimersByTimeAsync(CLIENT_TIMEOUT_MS);

      expect(call.state.error).toMatchObject({
        code: JsonRpcErrorCode.Timeout,
        data: { reason: 'upstream_timeout', retryAttempts: 3 },
      });
      expect((call.state.error as McpError).message).toBe(
        'Congress.gov did not complete the request within the 10000-millisecond deadline. (failed after 3 attempts)',
      );
      expect((call.state.settledAt as number) - start).toBeLessThan(CALL_BUDGET_MS);
      expect(mockFetch).toHaveBeenCalledTimes(3);
    });
  });
});
