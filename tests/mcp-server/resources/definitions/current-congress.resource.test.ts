/**
 * @fileoverview Tests for congress://current resource.
 * @module tests/mcp-server/resources/definitions/current-congress.resource.test
 */

import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useFakeClock } from '../../../helpers/budget-fixtures.js';
import { resourcesReader } from '../../../helpers/resources-read.js';

vi.mock('@/services/congress-api/congress-api-service.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/congress-api/congress-api-service.js')>()),
  getCongressApi: vi.fn(),
  initCongressApi: vi.fn(),
}));

vi.mock('@/config/server-config.js', () => ({
  getServerConfig: vi.fn().mockReturnValue({
    apiKey: 'test-api-key',
    baseUrl: 'https://api.congress.gov/v3',
  }),
}));

import { currentCongressResource } from '@/mcp-server/resources/definitions/current-congress.resource.js';
import {
  CongressApiService,
  getCongressApi,
} from '@/services/congress-api/congress-api-service.js';

describe('currentCongressResource', () => {
  const mockApi = {
    getCurrentCongress: vi.fn(),
  };

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getCongressApi).mockReturnValue(mockApi as any);
  });

  it('returns current congress data', async () => {
    const ctx = createMockContext({ errors: currentCongressResource.errors });
    const congressData = {
      congress: 119,
      name: '119th Congress',
      startYear: 2025,
      endYear: 2027,
      sessions: [{ number: 1, chamber: 'Senate', type: 'R', startDate: '2025-01-03' }],
    };
    mockApi.getCurrentCongress.mockResolvedValue(congressData);
    const result = (await currentCongressResource.handler({}, ctx)) as { congress: number };
    expect(result).toEqual(congressData);
    expect(result.congress).toBe(119);
    expect(mockApi.getCurrentCongress).toHaveBeenCalledWith(ctx);
  });

  /** The congress number turns over every two years, the session dates at a session boundary. */
  it('declares an hour-long shared cache hint', () => {
    expect(currentCongressResource.cacheHint).toEqual({ ttlMs: 3_600_000, cacheScope: 'public' });
    expect(Number.isSafeInteger(currentCongressResource.cacheHint?.ttlMs)).toBe(true);
  });
});

/**
 * #150: a failed read carries the `reason` and `retryable` the tools' failures
 * carry: the declared contract's `retryable` where the throw site set none, the
 * throw site's own where it did. The real API client runs over an
 * api.congress.gov that answers every request with `status`.
 */
describe('congress://current failures over resources/read', () => {
  const resourcesRead = resourcesReader([currentCongressResource]);
  const fetchMock = vi.fn<typeof fetch>();

  beforeEach(() => {
    useFakeClock();
    fetchMock.mockReset();
    vi.stubGlobal('fetch', fetchMock);
    vi.mocked(getCongressApi).mockReturnValue(new CongressApiService());
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it.each([
    [429, JsonRpcErrorCode.RateLimited, 'rate_limited', true, 1],
    [503, JsonRpcErrorCode.ServiceUnavailable, 'upstream_error', true, 3],
    /** HTTP 501 says the route will never work: its throw site marks it not retryable, and that wins. */
    [501, JsonRpcErrorCode.ServiceUnavailable, 'upstream_error', false, 1],
  ])(
    'HTTP %i fails %i, %s, retryable %s, after %i request(s)',
    async (status, code, reason, retryable, requests) => {
      fetchMock.mockImplementation(async () => new Response('Error', { status }));
      const pending = resourcesRead('congress://current');
      await vi.runAllTimersAsync();
      const body = await pending;

      expect(body.error).toMatchObject({
        code,
        data: { reason, retryable, status, recovery: { hint: expect.any(String) } },
      });
      expect(fetchMock).toHaveBeenCalledTimes(requests);
    },
  );

  it('a read that succeeds is unchanged', async () => {
    fetchMock.mockImplementation(
      async () =>
        new Response(JSON.stringify({ congress: { number: 119, name: '119th Congress' } }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
    );
    const body = await resourcesRead('congress://current');

    expect(body.error).toBeUndefined();
    expect(JSON.parse(body.result?.contents[0]?.text ?? '{}')).toEqual({
      number: 119,
      name: '119th Congress',
    });
  });
});
