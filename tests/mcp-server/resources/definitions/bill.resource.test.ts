/**
 * @fileoverview Tests for congress://bill/{congress}/{billType}/{billNumber} resource.
 * @module tests/mcp-server/resources/definitions/bill.resource.test
 */

import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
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

import { billResource } from '@/mcp-server/resources/definitions/bill.resource.js';
import {
  CongressApiService,
  getCongressApi,
} from '@/services/congress-api/congress-api-service.js';

describe('billResource', () => {
  const mockApi = {
    getBill: vi.fn(),
  };

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getCongressApi).mockReturnValue(mockApi as any);
  });

  it('returns bill detail for valid params', async () => {
    const ctx = createMockContext({ errors: billResource.errors });
    const billData = { title: 'Test Act', sponsor: 'Smith' };
    mockApi.getBill.mockResolvedValue({ bill: billData });
    const params = billResource.params!.parse({
      congress: '118',
      billType: 'hr',
      billNumber: '3076',
    });
    const result = await billResource.handler(params, ctx);
    expect(result).toEqual(billData);
    expect(mockApi.getBill).toHaveBeenCalledWith(
      {
        congress: 118,
        billType: 'hr',
        billNumber: 3076,
      },
      ctx,
    );
  });

  it('converts string params to numbers for API call', async () => {
    const ctx = createMockContext({ errors: billResource.errors });
    mockApi.getBill.mockResolvedValue({ bill: {} });
    const params = billResource.params!.parse({
      congress: '119',
      billType: 's',
      billNumber: '1',
    });
    await billResource.handler(params, ctx);
    expect(mockApi.getBill).toHaveBeenCalledWith(
      {
        congress: 119,
        billType: 's',
        billNumber: 1,
      },
      ctx,
    );
  });
});

/**
 * #122: bill rows carry `type` upper-cased (`HR`, `HJRES`), so a URI built from a
 * row reads like the lower-case code the template names.
 */
describe('congress://bill/{congress}/{billType}/{billNumber} over resources/read', () => {
  const resourcesRead = resourcesReader([billResource]);
  const mockApi = { getBill: vi.fn() };

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getCongressApi).mockReturnValue(mockApi as any);
    mockApi.getBill.mockResolvedValue({ bill: { title: 'Test Act' } });
  });

  it.each([
    ['congress://bill/118/hr/3076', 'hr', 3076],
    ['congress://bill/118/HR/3076', 'hr', 3076],
    ['congress://bill/118/Hr/3076', 'hr', 3076],
    ['congress://bill/118/HJRES/12', 'hjres', 12],
  ])('%s reads the %s bill', async (uri, billType, billNumber) => {
    const body = await resourcesRead(uri);

    expect(body.error).toBeUndefined();
    expect(mockApi.getBill).toHaveBeenCalledWith(
      { congress: 118, billType, billNumber },
      expect.anything(),
    );
    expect(JSON.parse(body.result?.contents[0]?.text ?? '{}')).toEqual({ title: 'Test Act' });
  });

  it.each(['congress://bill/118/XYZ/3076', 'congress://bill/118/hrx/3076'])(
    '%s fails the param schema with -32007 before any request',
    async (uri) => {
      const body = await resourcesRead(uri);

      expect(body.error?.code).toBe(JsonRpcErrorCode.ValidationError);
      expect(JSON.stringify(body.error?.data)).toContain('billType');
      expect(mockApi.getBill).not.toHaveBeenCalled();
    },
  );
});

/**
 * #150: a failed read carries the `reason`, `retryable`, and recovery hint the
 * tools' failures carry. The real API client runs over an api.congress.gov
 * that answers every request with `status`.
 */
describe('congress://bill/{congress}/{billType}/{billNumber} failures over resources/read', () => {
  const resourcesRead = resourcesReader([billResource]);

  beforeEach(() => {
    vi.mocked(getCongressApi).mockReturnValue(new CongressApiService());
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it.each([
    [404, JsonRpcErrorCode.NotFound, 'not_found', false],
    [429, JsonRpcErrorCode.RateLimited, 'rate_limited', true],
  ])('HTTP %i fails %i, %s, retryable %s', async (status, code, reason, retryable) => {
    vi.stubGlobal('fetch', async () => new Response('{}', { status }));
    const body = await resourcesRead('congress://bill/118/hr/99999');

    expect(body.error).toMatchObject({
      code,
      data: { reason, retryable, recovery: { hint: expect.any(String) } },
    });
  });

  it('a missing bill keeps its identifiers and the list hint', async () => {
    vi.stubGlobal('fetch', async () => new Response('{}', { status: 404 }));
    const body = await resourcesRead('congress://bill/118/hr/99999');

    expect(body.error).toMatchObject({
      data: {
        congress: 118,
        billType: 'hr',
        billNumber: 99999,
        recovery: {
          hint: 'Use the list or browse operation to find valid identifiers, then retry.',
        },
      },
    });
  });
});
