/**
 * @fileoverview Tests for the shared cached member roster — `current → district → name → page`
 * pipeline, multi-page bounded-concurrency fetching, TTL/LRU count and byte eviction,
 * `WeakMap` client isolation, completeness checks, single-flight waiter-only abort,
 * per-caller call budgets, and cloned-row isolation over the real `CongressApiService`.
 * @module tests/services/congress-api/member-roster.test
 */

import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CALL_BUDGET_MS, jsonResponse, useFakeClock } from '../../helpers/budget-fixtures.js';

vi.mock('@/services/congress-api/congress-api-service.js', () => ({
  getCongressApi: vi.fn(),
  initCongressApi: vi.fn(),
}));

vi.mock('@/config/server-config.js', () => ({
  getServerConfig: vi.fn().mockReturnValue({
    apiKey: 'test-api-key',
    baseUrl: 'https://api.congress.gov/v3',
  }),
}));

import { getCongressApi } from '@/services/congress-api/congress-api-service.js';
import {
  MEMBER_ROSTER_CACHE_MAX_BYTES,
  MEMBER_ROSTER_CACHE_MAX_SCOPES,
  queryMemberRoster,
} from '@/services/congress-api/member-roster.js';

const { CongressApiService } = await vi.importActual<
  typeof import('@/services/congress-api/congress-api-service.js')
>('@/services/congress-api/congress-api-service.js');

interface ServiceSpan {
  chamber: string;
  endYear?: number | null;
  startYear?: number;
}

interface MemberRow {
  bioguideId?: string;
  depiction?: { attribution?: string; imageUrl?: string };
  district?: number | null;
  name?: string;
  partyName?: string;
  state?: string;
  terms?: { item: ServiceSpan[] } | ServiceSpan[];
  updateDate?: string;
  url?: string;
  [key: string]: unknown;
}

interface DetailTerm {
  chamber: string;
  congress: number;
  district?: number | null;
  endYear?: number;
  startYear: number;
  stateCode: string;
}

interface MockRouteOptions {
  details?: Record<string, { member: Record<string, unknown> }>;
  lists?: Record<string, MemberRow[]>;
  override?: (
    url: URL,
    init: RequestInit | undefined,
    fallback: () => Promise<Response>,
  ) => Promise<Response> | Response;
}

const HOUSE = 'House of Representatives';
const SENATE = 'Senate';
const BASE_ORIGIN = 'https://api.congress.gov';

/** Default-throwing fetch router matching Congress.gov's `/v3/member*` list and detail routes. */
function memberUpstream(options: MockRouteOptions) {
  const requests: string[] = [];
  let inFlight = 0;
  let maxInFlight = 0;

  const lists = options.lists ?? {};
  const details = options.details ?? {};

  const defaultRespond = async (parsed: URL): Promise<Response> => {
    const current = parsed.searchParams.get('currentMember');
    const listKey = current ? `${parsed.pathname}?currentMember=${current}` : parsed.pathname;
    if (Object.hasOwn(lists, listKey)) {
      const rows = lists[listKey]!;
      const offset = Number(parsed.searchParams.get('offset') ?? '0');
      const limit = Number(parsed.searchParams.get('limit') ?? '20');
      const end = offset + limit;
      return jsonResponse({
        members: structuredClone(rows.slice(offset, end)),
        pagination: {
          count: rows.length,
          ...(end < rows.length
            ? { next: `${BASE_ORIGIN}${parsed.pathname}?offset=${end}&limit=${limit}` }
            : {}),
        },
      });
    }
    const detailMatch = /^\/v3\/member\/([A-Za-z]\d{6})$/.exec(parsed.pathname);
    if (detailMatch && Object.hasOwn(details, detailMatch[1]!.toUpperCase())) {
      return jsonResponse(structuredClone(details[detailMatch[1]!.toUpperCase()]!));
    }
    throw new Error(`unmocked fetch: ${parsed.pathname}${parsed.search}`);
  };

  const fetch = vi.fn(async (input: string | URL, init?: RequestInit): Promise<Response> => {
    const parsed = new URL(String(input));
    if (parsed.origin !== BASE_ORIGIN) throw new Error(`unmocked fetch: ${parsed.origin}`);
    const current = parsed.searchParams.get('currentMember');
    const offset = parsed.searchParams.get('offset');
    const tag = `${parsed.pathname}${current ? `?currentMember=${current}` : ''}${offset !== null ? `${current ? '&' : '?'}offset=${offset}` : ''}`;
    requests.push(tag);
    inFlight++;
    if (inFlight > maxInFlight) maxInFlight = inFlight;
    try {
      if (options.override) {
        return await options.override(parsed, init, () => defaultRespond(parsed));
      }
      return await defaultRespond(parsed);
    } finally {
      inFlight--;
    }
  });

  return {
    fetch,
    requests,
    get maxInFlight() {
      return maxInFlight;
    },
  };
}

function makeRows(prefix: string, count: number, pad = ''): MemberRow[] {
  return Array.from({ length: count }, (_, i) => {
    const num = String(i + 1).padStart(6, '0');
    const bioguideId = `${prefix}${num}`;
    return {
      bioguideId,
      name: `Member${num}, Test`,
      state: 'Washington',
      district: (i % 10) + 1,
      partyName: 'Democratic',
      terms: { item: [{ chamber: HOUSE, startYear: 2021 }] },
      ...(pad ? { pad } : {}),
    };
  });
}

function idsOf(rows: readonly Record<string, unknown>[]): string[] {
  return rows.map((row) => String(row.bioguideId));
}

function namesOf(rows: readonly Record<string, unknown>[]): string[] {
  return rows.map((row) => String(row.name));
}

/** Realistic fixtures mirroring captured 2026-12-16 Congress.gov responses. */
const C118_CA_ROWS: MemberRow[] = [
  {
    bioguideId: 'F000480',
    district: 20,
    name: 'Fong, Vince',
    state: 'California',
    terms: { item: [{ chamber: HOUSE, startYear: 2024 }] },
  },
  {
    bioguideId: 'C001080',
    district: 28,
    name: 'Chu, Judy',
    state: 'California',
    terms: { item: [{ chamber: HOUSE, startYear: 2009 }] },
  },
  {
    bioguideId: 'P000197',
    district: 11,
    name: 'Pelosi, Nancy',
    state: 'California',
    terms: { item: [{ chamber: HOUSE, startYear: 1987 }] },
  },
  {
    bioguideId: 'S000344',
    district: 32,
    name: 'Sherman, Brad',
    state: 'California',
    terms: { item: [{ chamber: HOUSE, startYear: 1997 }] },
  },
  {
    bioguideId: 'S001150',
    district: null,
    name: 'Schiff, Adam B.',
    state: 'California',
    terms: {
      item: [
        { chamber: HOUSE, startYear: 2001, endYear: 2024 },
        { chamber: SENATE, startYear: 2024 },
      ],
    },
  },
  {
    bioguideId: 'P000145',
    district: null,
    name: 'Padilla, Alex',
    state: 'California',
    terms: { item: [{ chamber: SENATE, startYear: 2021 }] },
  },
  {
    bioguideId: 'M001165',
    district: 20,
    name: 'McCarthy, Kevin',
    state: 'California',
    terms: { item: [{ chamber: HOUSE, startYear: 2007, endYear: 2023 }] },
  },
  {
    bioguideId: 'L000551',
    district: 12,
    name: 'Lee, Barbara',
    state: 'California',
    terms: { item: [{ chamber: HOUSE, startYear: 1997, endYear: 2025 }] },
  },
];

const C118_CA_CURRENT = C118_CA_ROWS.filter((row) =>
  ['F000480', 'C001080', 'P000197', 'S000344', 'S001150', 'P000145'].includes(row.bioguideId!),
);

const C118_NJ_ROWS: MemberRow[] = [
  {
    bioguideId: 'P000034',
    district: 6,
    name: 'Pallone, Frank',
    state: 'New Jersey',
    terms: { item: [{ chamber: HOUSE, startYear: 1987 }] },
  },
  {
    bioguideId: 'K000394',
    district: null,
    name: 'Kim, Andy',
    state: 'New Jersey',
    terms: {
      item: [
        { chamber: HOUSE, startYear: 2019, endYear: 2024 },
        { chamber: SENATE, startYear: 2024 },
      ],
    },
  },
  {
    bioguideId: 'B001288',
    district: null,
    name: 'Booker, Cory A.',
    state: 'New Jersey',
    terms: { item: [{ chamber: SENATE, startYear: 2013 }] },
  },
  {
    bioguideId: 'M000639',
    district: null,
    name: 'Menendez, Robert',
    state: 'New Jersey',
    terms: {
      item: [
        { chamber: HOUSE, startYear: 1993, endYear: 2006 },
        { chamber: SENATE, startYear: 2006, endYear: 2024 },
      ],
    },
  },
];

const DETAIL_SCHIFF_UPSTREAM: { member: { terms: DetailTerm[] } } = {
  member: {
    terms: [
      {
        chamber: HOUSE,
        congress: 117,
        district: 28,
        startYear: 2021,
        endYear: 2023,
        stateCode: 'CA',
      },
      {
        chamber: HOUSE,
        congress: 118,
        district: 28,
        startYear: 2023,
        endYear: 2024,
        stateCode: 'CA',
      },
      { chamber: SENATE, congress: 118, startYear: 2024, endYear: 2025, stateCode: 'CA' },
    ],
  },
};

const DETAIL_KIM: { member: { terms: DetailTerm[] } } = {
  member: {
    terms: [
      {
        chamber: HOUSE,
        congress: 117,
        district: 3,
        startYear: 2021,
        endYear: 2023,
        stateCode: 'NJ',
      },
      {
        chamber: HOUSE,
        congress: 118,
        district: 3,
        startYear: 2023,
        endYear: 2024,
        stateCode: 'NJ',
      },
      { chamber: SENATE, congress: 118, startYear: 2024, endYear: 2025, stateCode: 'NJ' },
    ],
  },
};

const CA_12_HISTORICAL: MemberRow[] = [
  { bioguideId: 'S001231', district: 12, name: 'Simon, Lateefah', state: 'California' },
  { bioguideId: 'P000197', district: 11, name: 'Pelosi, Nancy', state: 'California' },
  { bioguideId: 'S001175', district: 14, name: 'Speier, Jackie', state: 'California' },
  { bioguideId: 'L000551', district: 12, name: 'Lee, Barbara', state: 'California' },
  { bioguideId: 'M000343', district: 12, name: 'McCloskey, Paul N., Jr.', state: 'California' },
  { bioguideId: 'Z000014', district: 12, name: 'Zschau, Edwin V. W.', state: 'California' },
  { bioguideId: 'T000022', district: 16, name: 'Talcott, Burt L.', state: 'California' },
  { bioguideId: 'S000454', district: 15, name: 'Sisk, B. F.', state: 'California' },
  { bioguideId: 'C000100', district: 15, name: 'Campbell, Tom', state: 'California' },
  { bioguideId: 'L000090', district: 12, name: 'Lantos, Tom', state: 'California' },
  { bioguideId: 'K000309', district: 12, name: 'Konnyu, Ernest L.', state: 'California' },
];

const NAME_FIXTURE_ROWS: MemberRow[] = [
  {
    bioguideId: 'S001216',
    name: 'Schrier, Kim',
    state: 'Washington',
    district: 8,
    terms: { item: [{ chamber: HOUSE, startYear: 2019 }] },
  },
  {
    bioguideId: 'O000172',
    name: 'Ocasio-Cortez, Alexandria',
    state: 'New York',
    district: 14,
    terms: { item: [{ chamber: HOUSE, startYear: 2019 }] },
  },
  {
    bioguideId: 'K000404',
    name: 'King-Hinds, Kimberlyn',
    state: 'Northern Mariana Islands',
    terms: { item: [{ chamber: HOUSE, startYear: 2025 }] },
  },
  {
    bioguideId: 'G000586',
    name: `Garc${String.fromCodePoint(0x00ed)}a, Jes${String.fromCodePoint(0x00fa)}s G. "Chuy"`,
    state: 'Illinois',
    district: 4,
    terms: { item: [{ chamber: HOUSE, startYear: 2019 }] },
  },
  {
    bioguideId: 'K000397',
    name: 'Kim, Young',
    state: 'California',
    district: 40,
    terms: { item: [{ chamber: HOUSE, startYear: 2021 }] },
  },
  {
    bioguideId: 'M001242',
    name: 'Moreno, Bernie',
    state: 'Ohio',
    terms: { item: [{ chamber: SENATE, startYear: 2025 }] },
  },
  {
    bioguideId: 'K000394',
    name: 'Kim, Andy',
    state: 'New Jersey',
    terms: { item: [{ chamber: SENATE, startYear: 2024 }] },
  },
  {
    bioguideId: 'S000033',
    name: 'Sanders, Bernard',
    state: 'Vermont',
    terms: { item: [{ chamber: SENATE, startYear: 2007 }] },
  },
  {
    bioguideId: 'L000570',
    name: `Luj${String.fromCodePoint(0x00e1)}n, Ben Ray`,
    state: 'New Mexico',
    terms: { item: [{ chamber: SENATE, startYear: 2021 }] },
  },
  {
    bioguideId: 'K000383',
    name: 'King, Angus S., Jr.',
    state: 'Maine',
    terms: { item: [{ chamber: SENATE, startYear: 2013 }] },
  },
  {
    bioguideId: 'C001047',
    name: 'Capito, Shelley Moore',
    state: 'West Virginia',
    terms: { item: [{ chamber: SENATE, startYear: 2015 }] },
  },
  {
    bioguideId: 'O000010',
    name: "O'Brien, George M.",
    state: 'Illinois',
    district: 4,
    terms: { item: [{ chamber: HOUSE, startYear: 1973, endYear: 1987 }] },
  },
  {
    bioguideId: 'N000003',
    name: 'Nagle, Dave R,',
    state: 'Iowa',
    district: 3,
    terms: { item: [{ chamber: HOUSE, startYear: 1987, endYear: 1993 }] },
  },
  {
    bioguideId: 'R000460',
    name: 'Roth Jr., William V.',
    state: 'Delaware',
    terms: { item: [{ chamber: SENATE, startYear: 1969, endYear: 2001 }] },
  },
  {
    bioguideId: 'K000181',
    name: 'Kim, Jay',
    state: 'California',
    district: 41,
    terms: { item: [{ chamber: HOUSE, startYear: 1993, endYear: 1999 }] },
  },
];

describe('queryMemberRoster', () => {
  beforeEach(() => {
    vi.mocked(getCongressApi).mockReturnValue(new CongressApiService());
    vi.stubGlobal(
      'fetch',
      vi.fn(() => Promise.reject(new Error('unmocked fetch'))),
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  describe('#131 currentMember: false', () => {
    it('loads unfiltered and current scopes concurrently, subtracts current members preserving order, and reuses cached scopes', async () => {
      const waAll = makeRows('W', 49);
      const waCur = waAll.filter((_, i) => i % 4 === 0).slice(0, 12);
      const release = Promise.withResolvers<void>();
      let bothStarted = 0;
      const bothReady = Promise.withResolvers<void>();

      const upstream = memberUpstream({
        lists: {
          '/v3/member/WA': waAll,
          '/v3/member/WA?currentMember=true': waCur,
        },
        override: async (_url, _init, fallback) => {
          bothStarted++;
          if (bothStarted === 2) bothReady.resolve();
          await release.promise;
          return fallback();
        },
      });
      vi.stubGlobal('fetch', upstream.fetch);

      const pending = queryMemberRoster(
        { stateCode: 'WA', currentMember: false, limit: 250, offset: 0 },
        createMockContext(),
      );
      await bothReady.promise;
      expect(upstream.requests).toHaveLength(2);
      release.resolve();

      const result = await pending;
      const curIds = new Set(idsOf(waCur));
      const expectedIds = idsOf(waAll).filter((id) => !curIds.has(id));
      expect(result.pagination).toEqual({ count: 37, nextOffset: null });
      expect(idsOf(result.data)).toEqual(expectedIds);
      expect(idsOf(result.data).some((id) => curIds.has(id))).toBe(false);
      expect(result.historicalDistrict).toBe(false);

      /** Warm repeat and filter/current combinations make 0 extra requests. */
      await queryMemberRoster(
        { stateCode: 'WA', currentMember: false, limit: 20, offset: 0 },
        createMockContext(),
      );
      await queryMemberRoster(
        { stateCode: 'WA', filter: 'member000001', limit: 20, offset: 0 },
        createMockContext(),
      );
      await queryMemberRoster(
        { stateCode: 'WA', currentMember: true, filter: 'member000001', limit: 20, offset: 0 },
        createMockContext(),
      );
      expect(upstream.requests).toHaveLength(2);
    });

    it('matches exact multi-page cold/warm request counts for congress 117 and unscoped rosters with bounded concurrency', async () => {
      const c117All = makeRows('A', 557);
      const c117Cur = c117All.slice(0, 377);
      const all = makeRows('B', 2697);
      const allCur = all.slice(0, 538);

      const c117Upstream = memberUpstream({
        lists: {
          '/v3/member/congress/117': c117All,
          '/v3/member/congress/117?currentMember=true': c117Cur,
        },
      });
      vi.stubGlobal('fetch', c117Upstream.fetch);

      const c117 = await queryMemberRoster(
        { congress: 117, currentMember: false, limit: 20, offset: 0 },
        createMockContext(),
      );
      expect(c117.pagination).toEqual({ count: 180, nextOffset: 20 });
      expect(c117Upstream.requests).toHaveLength(5);
      await queryMemberRoster(
        { congress: 117, currentMember: false, limit: 20, offset: 20 },
        createMockContext(),
      );
      expect(c117Upstream.requests).toHaveLength(5);

      let pageConcurrency = 0;
      let maxAllPageConcurrency = 0;
      const unscopedUpstream = memberUpstream({
        lists: {
          '/v3/member': all,
          '/v3/member?currentMember=true': allCur,
        },
        override: async (url, _init, fallback) => {
          const isAll = url.pathname === '/v3/member' && !url.searchParams.has('currentMember');
          if (isAll) {
            pageConcurrency++;
            if (pageConcurrency > maxAllPageConcurrency) maxAllPageConcurrency = pageConcurrency;
          }
          await Promise.resolve();
          try {
            return await fallback();
          } finally {
            if (isAll) pageConcurrency--;
          }
        },
      });
      vi.stubGlobal('fetch', unscopedUpstream.fetch);

      const unscoped = await queryMemberRoster(
        { currentMember: false, limit: 20, offset: 0 },
        createMockContext(),
      );
      expect(unscoped.pagination).toEqual({ count: 2159, nextOffset: 20 });
      expect(unscopedUpstream.requests).toHaveLength(14);
      expect(maxAllPageConcurrency).toBeLessThanOrEqual(4);
      expect(maxAllPageConcurrency).toBeGreaterThan(1);

      /** Offset 0 of /v3/member is issued before any remaining page offset. */
      const allOffsets = unscopedUpstream.requests
        .filter((req) => req.startsWith('/v3/member?offset='))
        .map((req) => Number(req.split('=')[1]));
      expect(allOffsets[0]).toBe(0);
      expect(allOffsets.slice(1).toSorted((a, b) => a - b)).toEqual([
        250, 500, 750, 1000, 1250, 1500, 1750, 2000, 2250, 2500,
      ]);

      await queryMemberRoster({ currentMember: false, limit: 20, offset: 40 }, createMockContext());
      expect(unscopedUpstream.requests).toHaveLength(14);
    });

    it('subtracts current members from historical CA-12 and drops sitting members before detail fetches when congress is set', async () => {
      const upstream = memberUpstream({
        lists: {
          '/v3/member/CA/12': CA_12_HISTORICAL,
          '/v3/member/CA/12?currentMember=true': CA_12_HISTORICAL.slice(0, 2),
          '/v3/member/congress/118/CA': C118_CA_ROWS,
          '/v3/member/congress/118/CA?currentMember=true': C118_CA_CURRENT,
        },
        details: { S001150: DETAIL_SCHIFF_UPSTREAM },
      });
      vi.stubGlobal('fetch', upstream.fetch);

      const historical = await queryMemberRoster(
        { stateCode: 'CA', district: 12, currentMember: false, limit: 20, offset: 0 },
        createMockContext(),
      );
      expect(historical.historicalDistrict).toBe(true);
      expect(historical.pagination).toEqual({ count: 9, nextOffset: null });
      expect(idsOf(historical.data)).not.toContain('S001231');
      expect(idsOf(historical.data)).not.toContain('P000197');
      expect(idsOf(historical.data)).toContain('S001175');

      const c118Former = await queryMemberRoster(
        {
          congress: 118,
          stateCode: 'CA',
          district: 12,
          currentMember: false,
          limit: 20,
          offset: 0,
        },
        createMockContext(),
      );
      expect(c118Former.historicalDistrict).toBe(false);
      expect(idsOf(c118Former.data)).toEqual(['L000551']);
      expect(upstream.requests.filter((req) => req.includes('/S001150'))).toHaveLength(0);
    });

    it('aborts the sibling scope wait when one half of currentMember: false fails with no other waiter', async () => {
      let currentSignal: AbortSignal | undefined;
      const currentStarted = Promise.withResolvers<void>();
      const upstream = memberUpstream({
        override: (url, init) => {
          if (url.searchParams.get('currentMember') === 'true') {
            currentSignal = init?.signal ?? undefined;
            currentStarted.resolve();
            return new Promise((_resolve, reject) => {
              init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), {
                once: true,
              });
            });
          }
          return Promise.resolve(
            new Response('Rate limited', {
              status: 429,
              headers: { 'content-type': 'text/plain' },
            }),
          );
        },
      });
      vi.stubGlobal('fetch', upstream.fetch);

      await expect(
        queryMemberRoster(
          { stateCode: 'WA', currentMember: false, limit: 20, offset: 0 },
          createMockContext(),
        ),
      ).rejects.toMatchObject({ code: JsonRpcErrorCode.RateLimited });
      await currentStarted.promise;
      expect(currentSignal?.aborted).toBe(true);
    });
  });

  describe('#137 district accuracy', () => {
    it('filters 118th CA districts, fetches detail only for overlapping null-district House spans, and respects upstream S001150 data', async () => {
      const upstream = memberUpstream({
        lists: {
          '/v3/member/congress/118/CA': C118_CA_ROWS,
          '/v3/member/congress/118/CA?currentMember=true': C118_CA_CURRENT,
        },
        details: { S001150: DETAIL_SCHIFF_UPSTREAM },
      });
      vi.stubGlobal('fetch', upstream.fetch);

      const ca12 = await queryMemberRoster(
        { congress: 118, stateCode: 'CA', district: 12, limit: 20, offset: 0 },
        createMockContext(),
      );
      expect(idsOf(ca12.data)).toEqual(['L000551']);
      expect(ca12.pagination).toEqual({ count: 1, nextOffset: null });
      expect(ca12.historicalDistrict).toBe(false);
      expect(upstream.requests).toEqual([
        '/v3/member/congress/118/CA?offset=0',
        '/v3/member/S001150',
      ]);

      /** Repeat district calls in the same state-congress reuse both list and detail caches (0 extra requests), including lowercase stateCode. */
      const ca20 = await queryMemberRoster(
        { congress: 118, stateCode: 'ca', district: 20, limit: 20, offset: 0 },
        createMockContext(),
      );
      expect(idsOf(ca20.data)).toEqual(['F000480', 'M001165']);

      const ca30 = await queryMemberRoster(
        { congress: 118, stateCode: 'CA', district: 30, limit: 20, offset: 0 },
        createMockContext(),
      );
      expect(ca30.data).toEqual([]);
      expect(ca30.pagination).toEqual({ count: 0, nextOffset: null });

      const ca28 = await queryMemberRoster(
        { congress: 118, stateCode: 'CA', district: 28, limit: 20, offset: 0 },
        createMockContext(),
      );
      expect(idsOf(ca28.data)).toEqual(['C001080', 'S001150']);
      expect(upstream.requests).toHaveLength(2);

      const ca12Current = await queryMemberRoster(
        {
          congress: 118,
          stateCode: 'CA',
          district: 12,
          currentMember: true,
          limit: 20,
          offset: 0,
        },
        createMockContext(),
      );
      expect(ca12Current.data).toEqual([]);
      expect(upstream.requests).toHaveLength(3);
    });

    it('returns Schiff for CA-30 when detail records congress 118 district 30', async () => {
      const upstream = memberUpstream({
        lists: { '/v3/member/congress/118/CA': C118_CA_ROWS },
        details: {
          S001150: {
            member: {
              terms: [
                {
                  chamber: HOUSE,
                  congress: 118,
                  district: 30,
                  startYear: 2023,
                  endYear: 2024,
                  stateCode: 'CA',
                },
              ],
            },
          },
        },
      });
      vi.stubGlobal('fetch', upstream.fetch);

      const ca30 = await queryMemberRoster(
        { congress: 118, stateCode: 'CA', district: 30, limit: 20, offset: 0 },
        createMockContext(),
      );
      expect(idsOf(ca30.data)).toEqual(['S001150']);
    });

    it('resolves NJ-3 (including with currentMember: true and lowercase term.stateCode) and MI-8 with zero unneeded detail fetches', async () => {
      const upstream = memberUpstream({
        lists: {
          '/v3/member/congress/118/NJ': C118_NJ_ROWS,
          '/v3/member/congress/118/NJ?currentMember=true': C118_NJ_ROWS.slice(0, 3),
          '/v3/member/congress/118/MI': [
            {
              bioguideId: 'S001208',
              district: 7,
              name: 'Slotkin, Elissa',
              terms: { item: [{ chamber: HOUSE, startYear: 2019, endYear: 2025 }] },
            },
            {
              bioguideId: 'K000380',
              district: 8,
              name: 'Kildee, Daniel T.',
              terms: { item: [{ chamber: HOUSE, startYear: 2013, endYear: 2025 }] },
            },
            {
              bioguideId: 'S000770',
              district: null,
              name: 'Stabenow, Debbie',
              terms: {
                item: [
                  { chamber: HOUSE, startYear: 1997, endYear: 2001 },
                  { chamber: SENATE, startYear: 2001, endYear: 2025 },
                ],
              },
            },
          ],
        },
        details: {
          K000394: {
            member: {
              terms: DETAIL_KIM.member.terms.map((term) => ({ ...term, stateCode: 'nj' })),
            },
          },
        },
      });
      vi.stubGlobal('fetch', upstream.fetch);

      const nj3 = await queryMemberRoster(
        { congress: 118, stateCode: 'NJ', district: 3, limit: 20, offset: 0 },
        createMockContext(),
      );
      expect(idsOf(nj3.data)).toEqual(['K000394']);
      expect(upstream.requests).toEqual([
        '/v3/member/congress/118/NJ?offset=0',
        '/v3/member/K000394',
      ]);

      const nj3Current = await queryMemberRoster(
        {
          congress: 118,
          stateCode: 'NJ',
          district: 3,
          currentMember: true,
          limit: 20,
          offset: 0,
        },
        createMockContext(),
      );
      expect(idsOf(nj3Current.data)).toEqual(['K000394']);
      expect(upstream.requests).toHaveLength(3);

      const mi8 = await queryMemberRoster(
        { congress: 118, stateCode: 'MI', district: 8, limit: 20, offset: 0 },
        createMockContext(),
      );
      expect(idsOf(mi8.data)).toEqual(['K000380']);
      expect(upstream.requests).toHaveLength(4);
    });

    it('checks inclusive odd-year overlap boundary, wrapped detail terms, state mismatch, and omitted at-large detail district', async () => {
      const upstream = memberUpstream({
        lists: {
          '/v3/member/congress/113/MA': [
            {
              bioguideId: 'M000133',
              district: null,
              name: 'Markey, Edward J.',
              terms: {
                item: [
                  { chamber: HOUSE, startYear: 1977, endYear: 2013 },
                  { chamber: SENATE, startYear: 2013 },
                ],
              },
            },
            {
              bioguideId: 'E000001',
              district: null,
              name: 'EndedBefore, Test',
              terms: { item: [{ chamber: HOUSE, startYear: 2005, endYear: 2012 }] },
            },
            {
              bioguideId: 'S000002',
              district: null,
              name: 'StartedAfter, Test',
              terms: { item: [{ chamber: HOUSE, startYear: 2015 }] },
            },
            {
              bioguideId: 'O000003',
              district: null,
              name: 'OtherState, Test',
              terms: { item: [{ chamber: HOUSE, startYear: 2011, endYear: 2014 }] },
            },
          ],
          '/v3/member/congress/118/WY': [
            {
              bioguideId: 'A000004',
              district: null,
              name: 'AtLargeMover, Test',
              terms: { item: [{ chamber: HOUSE, startYear: 2023, endYear: 2024 }] },
            },
          ],
        },
        details: {
          M000133: {
            member: {
              terms: {
                item: [
                  {
                    chamber: HOUSE,
                    congress: 113,
                    district: 5,
                    startYear: 2013,
                    endYear: 2013,
                    stateCode: 'MA',
                  },
                ],
              },
            },
          },
          O000003: {
            member: {
              terms: [
                {
                  chamber: HOUSE,
                  congress: 113,
                  district: 5,
                  startYear: 2013,
                  endYear: 2014,
                  stateCode: 'NY',
                },
              ],
            },
          },
          A000004: {
            member: {
              terms: [
                { chamber: HOUSE, congress: 118, startYear: 2023, endYear: 2024, stateCode: 'WY' },
              ],
            },
          },
        },
      });
      vi.stubGlobal('fetch', upstream.fetch);

      const ma5 = await queryMemberRoster(
        { congress: 113, stateCode: 'MA', district: 5, limit: 20, offset: 0 },
        createMockContext(),
      );
      expect(idsOf(ma5.data)).toEqual(['M000133']);
      expect(upstream.requests.filter((req) => req.includes('/E000001'))).toHaveLength(0);
      expect(upstream.requests.filter((req) => req.includes('/S000002'))).toHaveLength(0);

      const wy0 = await queryMemberRoster(
        { congress: 118, stateCode: 'WY', district: 0, limit: 20, offset: 0 },
        createMockContext(),
      );
      expect(idsOf(wy0.data)).toEqual(['A000004']);
    });

    it('rejects incomplete detail responses without caching them', async () => {
      const upstream = memberUpstream({
        lists: {
          '/v3/member/congress/118/NJ': [C118_NJ_ROWS[1]!],
        },
        details: {
          K000394: { member: { bioguideId: 'K000394' } },
        },
      });
      vi.stubGlobal('fetch', upstream.fetch);

      await expect(
        queryMemberRoster(
          { congress: 118, stateCode: 'NJ', district: 3, limit: 20, offset: 0 },
          createMockContext(),
        ),
      ).rejects.toMatchObject({ code: JsonRpcErrorCode.ServiceUnavailable });

      /** Second call retries detail fetch instead of reading a cached empty array. */
      await expect(
        queryMemberRoster(
          { congress: 118, stateCode: 'NJ', district: 3, limit: 20, offset: 0 },
          createMockContext(),
        ),
      ).rejects.toMatchObject({ code: JsonRpcErrorCode.ServiceUnavailable });
      expect(upstream.requests.filter((req) => req === '/v3/member/K000394')).toHaveLength(2);
    });

    it('translates a secondary member-detail 404 into upstream_error without caching it', async () => {
      const upstream = memberUpstream({
        lists: {
          '/v3/member/congress/118/NJ': [C118_NJ_ROWS[1]!],
        },
        override: (url, _init, fallback) =>
          url.pathname === '/v3/member/K000394'
            ? new Response('not found', { status: 404 })
            : fallback(),
      });
      vi.stubGlobal('fetch', upstream.fetch);

      await expect(
        queryMemberRoster(
          { congress: 118, stateCode: 'NJ', district: 3, limit: 20, offset: 0 },
          createMockContext(),
        ),
      ).rejects.toMatchObject({
        code: JsonRpcErrorCode.ServiceUnavailable,
        data: expect.objectContaining({ bioguideId: 'K000394', reason: 'upstream_error' }),
      });
    });

    it('bounds concurrent detail fetches across multiple overlapping candidates', async () => {
      const candidates: MemberRow[] = Array.from({ length: 6 }, (_, i) => ({
        bioguideId: `C00000${i + 1}`,
        district: null,
        name: `Candidate${i + 1}, Test`,
        terms: { item: [{ chamber: HOUSE, startYear: 2023, endYear: 2024 }] },
      }));
      const details: Record<string, { member: Record<string, unknown> }> = {};
      for (let i = 0; i < 6; i++) {
        details[`C00000${i + 1}`] = {
          member: {
            terms: [
              { chamber: HOUSE, congress: 118, district: i + 1, startYear: 2023, stateCode: 'TX' },
            ],
          },
        };
      }
      let activeDetails = 0;
      let maxDetails = 0;
      const upstream = memberUpstream({
        lists: { '/v3/member/congress/118/TX': candidates },
        details,
        override: async (url, _init, fallback) => {
          const isDetail = /^\/v3\/member\/C\d{6}$/.test(url.pathname);
          if (isDetail) {
            activeDetails++;
            if (activeDetails > maxDetails) maxDetails = activeDetails;
          }
          await Promise.resolve();
          try {
            return await fallback();
          } finally {
            if (isDetail) activeDetails--;
          }
        },
      });
      vi.stubGlobal('fetch', upstream.fetch);

      const res = await queryMemberRoster(
        { congress: 118, stateCode: 'TX', district: 5, limit: 20, offset: 0 },
        createMockContext(),
      );
      expect(idsOf(res.data)).toEqual(['C000005']);
      expect(maxDetails).toBeLessThanOrEqual(4);
      expect(maxDetails).toBeGreaterThan(1);
    });

    it('handles currentMember: true district filtering for CA-12, all 6 at-large states, all 6 territories, and multi-open spans', async () => {
      const atLargeCodes = ['AK', 'DE', 'ND', 'SD', 'VT', 'WY', 'AS', 'DC', 'GU', 'MP', 'PR', 'VI'];
      const lists: Record<string, MemberRow[]> = {
        '/v3/member/CA?currentMember=true': [
          {
            bioguideId: 'S001231',
            district: 12,
            name: 'Simon, Lateefah',
            terms: { item: [{ chamber: HOUSE, startYear: 2025 }] },
          },
          {
            bioguideId: 'P000197',
            district: 11,
            name: 'Pelosi, Nancy',
            terms: { item: [{ chamber: HOUSE, startYear: 1987 }] },
          },
        ],
      };
      for (const code of atLargeCodes) {
        lists[`/v3/member/${code}?currentMember=true`] = [
          {
            bioguideId: `H0000${String(atLargeCodes.indexOf(code)).padStart(2, '0')}`,
            name: `Rep, ${code}`,
            terms: { item: [{ chamber: HOUSE, startYear: 2023 }] },
          },
          {
            bioguideId: `S0000${String(atLargeCodes.indexOf(code)).padStart(2, '0')}`,
            name: `Sen, ${code}`,
            terms: {
              item: [
                { chamber: SENATE, startYear: 2024 },
                { chamber: HOUSE, startYear: 2019 },
              ],
            },
          },
        ];
      }
      const upstream = memberUpstream({ lists });
      vi.stubGlobal('fetch', upstream.fetch);

      const ca12 = await queryMemberRoster(
        { stateCode: 'CA', district: 12, currentMember: true, limit: 20, offset: 0 },
        createMockContext(),
      );
      expect(idsOf(ca12.data)).toEqual(['S001231']);
      expect(upstream.requests).toEqual(['/v3/member/CA?currentMember=true&offset=0']);

      for (const code of atLargeCodes) {
        const res0 = await queryMemberRoster(
          { stateCode: code, district: 0, currentMember: true, limit: 20, offset: 0 },
          createMockContext(),
        );
        expect(namesOf(res0.data), code).toEqual([`Rep, ${code}`]);
        const res1 = await queryMemberRoster(
          { stateCode: code, district: 1, currentMember: true, limit: 20, offset: 0 },
          createMockContext(),
        );
        expect(res1.data, `${code}-1`).toEqual([]);
      }
    });

    it('keeps historical district scope and handles empty negative controls', async () => {
      const upstream = memberUpstream({
        lists: {
          '/v3/member/CA/12': CA_12_HISTORICAL,
          '/v3/member/ZZ/99': [],
        },
      });
      vi.stubGlobal('fetch', upstream.fetch);

      const pelosi = await queryMemberRoster(
        { stateCode: 'CA', district: 12, filter: 'pelosi', limit: 20, offset: 0 },
        createMockContext(),
      );
      expect(pelosi.historicalDistrict).toBe(true);
      expect(idsOf(pelosi.data)).toEqual(['P000197']);
      expect(upstream.requests).toEqual(['/v3/member/CA/12?offset=0']);

      const empty = await queryMemberRoster(
        { stateCode: 'ZZ', district: 99, filter: 'anyone', limit: 20, offset: 0 },
        createMockContext(),
      );
      expect(empty.data).toEqual([]);
      expect(empty.pagination).toEqual({ count: 0, nextOffset: null });
    });
  });

  describe('#142 name filter and surname fallback', () => {
    it.each([
      ['ben ray lujan', ['L000570']],
      [`luja${String.fromCodePoint(0x0301)}n`, ['L000570']],
      ['ocasio cortez', ['O000172']],
      [`ocasio${String.fromCodePoint(0x2013)}cortez`, ['O000172']],
      ['obrien', ['O000010']],
      [`o${String.fromCodePoint(0x2019)}brien`, ['O000010']],
      ['shelley moore capito', ['C001047']],
      ['chuy garcia', ['G000586']],
      ['angus king jr', ['K000383']],
      ['roth jr', ['R000460']],
      ['dave nagle', ['N000003']],
      ['kim', ['S001216', 'K000397', 'K000394', 'K000181']],
    ])('primary matches %o -> %j', async (filter, expected) => {
      const upstream = memberUpstream({ lists: { '/v3/member': NAME_FIXTURE_ROWS } });
      vi.stubGlobal('fetch', upstream.fetch);

      const res = await queryMemberRoster({ filter, limit: 20, offset: 0 }, createMockContext());
      expect(res.surnameFallback).toBe(false);
      expect(idsOf(res.data)).toEqual(expected);
      expect(res.pagination.count).toBe(expected.length);
    });

    it('falls back to surname matches on zero primary hits, strips generational suffixes, and excludes Kimberlyn/Moreno', async () => {
      const rows: MemberRow[] = [
        ...NAME_FIXTURE_ROWS,
        { bioguideId: 'T000001', name: 'Doe Sr., John' },
        { bioguideId: 'T000002', name: 'Doe II, Jane' },
        { bioguideId: 'T000003', name: 'Doe III, Jim' },
        { bioguideId: 'T000004', name: 'Doe IV, Jill' },
        { bioguideId: 'T000005', name: 'Doe V, Jack' },
      ];
      const upstream = memberUpstream({ lists: { '/v3/member': rows } });
      vi.stubGlobal('fetch', upstream.fetch);

      const bernie = await queryMemberRoster(
        { filter: 'bernie sanders', limit: 20, offset: 0 },
        createMockContext(),
      );
      expect(bernie.surnameFallback).toBe(true);
      expect(idsOf(bernie.data)).toEqual(['S000033']);

      const bobJr = await queryMemberRoster(
        { filter: 'bob jr', limit: 20, offset: 0 },
        createMockContext(),
      );
      expect(bobJr.data).toEqual([]);
      expect(bobJr.surnameFallback).toBe(false);

      for (const suffix of ['sr', 'ii', 'iii', 'iv', 'v']) {
        const suffixHit = await queryMemberRoster(
          { filter: `unknown ${suffix}`, limit: 20, offset: 0 },
          createMockContext(),
        );
        expect(suffixHit.data, suffix).toEqual([]);
        expect(suffixHit.surnameFallback, suffix).toBe(false);
      }

      const nagleFallback = await queryMemberRoster(
        { filter: 'david nagle', limit: 20, offset: 0 },
        createMockContext(),
      );
      expect(nagleFallback.surnameFallback).toBe(true);
      expect(idsOf(nagleFallback.data)).toEqual(['N000003']);
    });

    it('runs district before name so out-of-district full matches do not suppress surname fallback', async () => {
      const upstream = memberUpstream({
        lists: {
          '/v3/member/congress/118/CA': [
            { bioguideId: 'B000001', district: 5, name: 'Sanders, Bernie' },
            { bioguideId: 'B000002', district: 12, name: 'Sanders, Bernard' },
          ],
        },
      });
      vi.stubGlobal('fetch', upstream.fetch);

      const res = await queryMemberRoster(
        {
          congress: 118,
          stateCode: 'CA',
          district: 12,
          filter: 'bernie sanders',
          limit: 20,
          offset: 0,
        },
        createMockContext(),
      );
      expect(res.surnameFallback).toBe(true);
      expect(idsOf(res.data)).toEqual(['B000002']);
    });

    it('slices filtered rows accurately including exact page end and offset past end', async () => {
      const upstream = memberUpstream({ lists: { '/v3/member': NAME_FIXTURE_ROWS } });
      vi.stubGlobal('fetch', upstream.fetch);

      const p1 = await queryMemberRoster(
        { filter: 'kim', limit: 2, offset: 0 },
        createMockContext(),
      );
      expect(idsOf(p1.data)).toEqual(['S001216', 'K000397']);
      expect(p1.pagination).toEqual({ count: 4, nextOffset: 2 });

      const p2 = await queryMemberRoster(
        { filter: 'kim', limit: 2, offset: 2 },
        createMockContext(),
      );
      expect(idsOf(p2.data)).toEqual(['K000394', 'K000181']);
      expect(p2.pagination).toEqual({ count: 4, nextOffset: null });

      const past = await queryMemberRoster(
        { filter: 'kim', limit: 2, offset: 10 },
        createMockContext(),
      );
      expect(past.data).toEqual([]);
      expect(past.pagination).toEqual({ count: 4, nextOffset: null });
    });
  });

  describe('cache, completeness, cloning, single-flight, and budgets', () => {
    it('isolates caches per CongressApiService instance (WeakMap)', async () => {
      const upstream = memberUpstream({ lists: { '/v3/member/WA': [NAME_FIXTURE_ROWS[0]!] } });
      vi.stubGlobal('fetch', upstream.fetch);

      vi.mocked(getCongressApi).mockReturnValue(new CongressApiService());
      await queryMemberRoster(
        { stateCode: 'WA', filter: 'schrier', limit: 20, offset: 0 },
        createMockContext(),
      );
      vi.mocked(getCongressApi).mockReturnValue(new CongressApiService());
      await queryMemberRoster(
        { stateCode: 'WA', filter: 'schrier', limit: 20, offset: 0 },
        createMockContext(),
      );
      expect(upstream.requests).toHaveLength(2);
    });

    it('expires cached scopes and details after 5 minutes', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      const upstream = memberUpstream({
        lists: { '/v3/member/congress/118/NJ': C118_NJ_ROWS },
        details: { K000394: DETAIL_KIM },
      });
      vi.stubGlobal('fetch', upstream.fetch);

      await queryMemberRoster(
        { congress: 118, stateCode: 'NJ', district: 3, limit: 20, offset: 0 },
        createMockContext(),
      );
      vi.setSystemTime(Date.now() + 5 * 60 * 1000 - 1);
      await queryMemberRoster(
        { congress: 118, stateCode: 'NJ', district: 3, limit: 20, offset: 0 },
        createMockContext(),
      );
      expect(upstream.requests).toHaveLength(2);

      vi.setSystemTime(Date.now() + 1);
      await queryMemberRoster(
        { congress: 118, stateCode: 'NJ', district: 3, limit: 20, offset: 0 },
        createMockContext(),
      );
      expect(upstream.requests).toHaveLength(4);
    });

    it('evicts the least-recently-used scope past 32 entries and respects read-hit refresh', async () => {
      const lists: Record<string, MemberRow[]> = {};
      for (let i = 1; i <= MEMBER_ROSTER_CACHE_MAX_SCOPES + 1; i++) {
        lists[`/v3/member/congress/${i}`] = [NAME_FIXTURE_ROWS[0]!];
      }
      const upstream = memberUpstream({ lists });
      vi.stubGlobal('fetch', upstream.fetch);

      for (let i = 1; i <= MEMBER_ROSTER_CACHE_MAX_SCOPES; i++) {
        await queryMemberRoster(
          { congress: i, filter: 'schrier', limit: 5, offset: 0 },
          createMockContext(),
        );
      }
      expect(upstream.requests).toHaveLength(32);

      /** Touch congress 1 so congress 2 becomes LRU. */
      await queryMemberRoster(
        { congress: 1, filter: 'schrier', limit: 5, offset: 0 },
        createMockContext(),
      );
      expect(upstream.requests).toHaveLength(32);

      /** Insert congress 33 -> evicts congress 2. */
      await queryMemberRoster(
        { congress: 33, filter: 'schrier', limit: 5, offset: 0 },
        createMockContext(),
      );
      expect(upstream.requests).toHaveLength(33);

      await queryMemberRoster(
        { congress: 1, filter: 'schrier', limit: 5, offset: 0 },
        createMockContext(),
      );
      expect(upstream.requests).toHaveLength(33);

      await queryMemberRoster(
        { congress: 2, filter: 'schrier', limit: 5, offset: 0 },
        createMockContext(),
      );
      expect(upstream.requests).toHaveLength(34);
    });

    it('evicts oldest scopes past the 16 MiB cap and skips caching an oversized scope without evicting existing ones', async () => {
      /** 10 rows × 65,000 UTF-16 code units ≈ 1.3 MiB estimated per scope. */
      const chunk = 'x'.repeat(65_000);
      const lists: Record<string, MemberRow[]> = {};
      for (let i = 1; i <= 15; i++) {
        lists[`/v3/member/congress/${i}`] = makeRows('M', 10, chunk);
      }
      /** Single scope well past 16 MiB (~18 MiB). */
      const hugeChunk = 'y'.repeat(900_000);
      lists['/v3/member/congress/99'] = makeRows('H', 10, hugeChunk);
      const upstream = memberUpstream({ lists });
      vi.stubGlobal('fetch', upstream.fetch);

      expect(MEMBER_ROSTER_CACHE_MAX_BYTES).toBe(16 * 1024 * 1024);

      for (let i = 1; i <= 15; i++) {
        await queryMemberRoster(
          { congress: i, filter: 'member000001', limit: 1, offset: 0 },
          createMockContext(),
        );
      }
      expect(upstream.requests).toHaveLength(15);

      /** Congress 1 was evicted by byte cap; congress 15 remains warm. */
      await queryMemberRoster(
        { congress: 15, filter: 'member000001', limit: 1, offset: 0 },
        createMockContext(),
      );
      expect(upstream.requests).toHaveLength(15);
      await queryMemberRoster(
        { congress: 1, filter: 'member000001', limit: 1, offset: 0 },
        createMockContext(),
      );
      expect(upstream.requests).toHaveLength(16);

      /** Oversized scope is returned, not cached, and does not evict congress 15. */
      const huge = await queryMemberRoster(
        { congress: 99, filter: 'member000001', limit: 1, offset: 0 },
        createMockContext(),
      );
      expect(huge.data).toHaveLength(1);
      await queryMemberRoster(
        { congress: 15, filter: 'member000001', limit: 1, offset: 0 },
        createMockContext(),
      );
      expect(upstream.requests).toHaveLength(17);
      await queryMemberRoster(
        { congress: 99, filter: 'member000001', limit: 1, offset: 0 },
        createMockContext(),
      );
      expect(upstream.requests).toHaveLength(18);
    });

    it('never caches incomplete scopes (count drift, short page, duplicate id, missing id, missing next)', async () => {
      const page0 = makeRows('D', 250);
      const cases: Array<{ name: string; respond: (url: URL) => Response }> = [
        {
          name: 'count drift',
          respond: (url) => {
            const offset = Number(url.searchParams.get('offset'));
            return offset === 0
              ? jsonResponse({
                  members: page0,
                  pagination: { count: 251, next: `${BASE_ORIGIN}/v3/member/WA?offset=250` },
                })
              : jsonResponse({ members: [makeRows('E', 1)[0]], pagination: { count: 252 } });
          },
        },
        {
          name: 'short page',
          respond: () => jsonResponse({ members: [page0[0]], pagination: { count: 5 } }),
        },
        {
          name: 'duplicate bioguideId',
          respond: () =>
            jsonResponse({
              members: [
                { bioguideId: 'D000001', name: 'Member000001, Test' },
                { bioguideId: 'd000001', name: 'Member000001, Test' },
              ],
              pagination: { count: 2 },
            }),
        },
        {
          name: 'missing bioguideId',
          respond: () =>
            jsonResponse({
              members: [{ name: 'Member000001, Test' }],
              pagination: { count: 1 },
            }),
        },
        {
          name: 'count past 250 with missing next',
          respond: () => jsonResponse({ members: page0, pagination: { count: 260 } }),
        },
      ];

      for (const testCase of cases) {
        vi.mocked(getCongressApi).mockReturnValue(new CongressApiService());
        const upstream = memberUpstream({
          override: (url) => testCase.respond(url),
        });
        vi.stubGlobal('fetch', upstream.fetch);

        await queryMemberRoster(
          { stateCode: 'WA', filter: 'member000001', limit: 5, offset: 0 },
          createMockContext(),
        );
        const firstCount = upstream.requests.length;
        await queryMemberRoster(
          { stateCode: 'WA', filter: 'member000001', limit: 5, offset: 0 },
          createMockContext(),
        );
        expect(upstream.requests.length, testCase.name).toBe(firstCount * 2);
      }

      /** Short page 0 with count > 250 and next still fetches remaining pages, without caching. */
      vi.mocked(getCongressApi).mockReturnValue(new CongressApiService());
      const page1Row = { bioguideId: 'Z000001', name: 'Tailmatch, Zara' };
      const shortUpstream = memberUpstream({
        override: (url) => {
          const offset = Number(url.searchParams.get('offset'));
          return offset === 0
            ? jsonResponse({
                members: page0.slice(0, 249),
                pagination: { count: 251, next: `${BASE_ORIGIN}/v3/member/WA?offset=250` },
              })
            : jsonResponse({ members: [page1Row], pagination: { count: 251 } });
        },
      });
      vi.stubGlobal('fetch', shortUpstream.fetch);
      const shortRes = await queryMemberRoster(
        { stateCode: 'WA', filter: 'tailmatch', limit: 5, offset: 0 },
        createMockContext(),
      );
      expect(shortRes.data).toEqual([page1Row]);
      expect(shortUpstream.requests).toHaveLength(2);
      await queryMemberRoster(
        { stateCode: 'WA', filter: 'tailmatch', limit: 5, offset: 0 },
        createMockContext(),
      );
      expect(shortUpstream.requests).toHaveLength(4);
    });

    it('aborts sibling pages and avoids caching when a remaining page fails with 429', async () => {
      const page0 = makeRows('F', 250);
      let page500Signal: AbortSignal | undefined;
      const upstream = memberUpstream({
        override: (url, init) => {
          const offset = Number(url.searchParams.get('offset'));
          if (offset === 0) {
            return jsonResponse({
              members: page0,
              pagination: { count: 750, next: `${BASE_ORIGIN}/v3/member/WA?offset=250` },
            });
          }
          if (offset === 250) {
            return new Response('Too Many Requests', {
              status: 429,
              headers: { 'content-type': 'text/plain' },
            });
          }
          page500Signal = init?.signal ?? undefined;
          return new Promise((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), {
              once: true,
            });
          });
        },
      });
      vi.stubGlobal('fetch', upstream.fetch);

      await expect(
        queryMemberRoster(
          { stateCode: 'WA', filter: 'member000001', limit: 5, offset: 0 },
          createMockContext(),
        ),
      ).rejects.toMatchObject({ code: JsonRpcErrorCode.RateLimited });
      expect(page500Signal?.aborted).toBe(true);
    });

    it('returns cloned rows so mutating nested objects/arrays cannot corrupt the cache or sibling callers', async () => {
      const row: MemberRow = {
        bioguideId: 'P000197',
        name: 'Pelosi, Nancy',
        depiction: { imageUrl: 'https://example.test/orig.jpg' },
        terms: { item: [{ chamber: HOUSE, startYear: 1987 }] },
      };
      const release = Promise.withResolvers<void>();
      const upstream = memberUpstream({
        lists: { '/v3/member/CA': [row] },
        override: async (_url, _init, fallback) => {
          await release.promise;
          return fallback();
        },
      });
      vi.stubGlobal('fetch', upstream.fetch);

      const p1 = queryMemberRoster(
        { stateCode: 'CA', filter: 'pelosi', limit: 5, offset: 0 },
        createMockContext(),
      );
      const p2 = queryMemberRoster(
        { stateCode: 'CA', filter: 'pelosi', limit: 5, offset: 0 },
        createMockContext(),
      );
      release.resolve();
      const [r1, r2] = await Promise.all([p1, p2]);

      const first = r1.data[0] as MemberRow;
      (first.terms as { item: ServiceSpan[] }).item[0]!.chamber = 'Mutated';
      first.depiction!.imageUrl = 'https://example.test/mutated.jpg';
      r1.data.push({ bioguideId: 'X000001', name: 'Injected' });

      expect(r2.data).toHaveLength(1);
      expect(((r2.data[0] as MemberRow).terms as { item: ServiceSpan[] }).item[0]!.chamber).toBe(
        HOUSE,
      );
      const r3 = await queryMemberRoster(
        { stateCode: 'CA', filter: 'pelosi', limit: 5, offset: 0 },
        createMockContext(),
      );
      expect(r3.data).toHaveLength(1);
      expect((r3.data[0] as MemberRow).depiction!.imageUrl).toBe('https://example.test/orig.jpg');
      expect(upstream.requests).toHaveLength(1);
    });

    it('shares one load with waiter-only abort (scope and detail) and aborts the load when the last waiter leaves without caching', async () => {
      const started = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      let sharedSignal: AbortSignal | undefined;
      const upstream = memberUpstream({
        lists: { '/v3/member/WA': [NAME_FIXTURE_ROWS[0]!] },
        override: async (_url, init, fallback) => {
          sharedSignal = init?.signal ?? undefined;
          started.resolve();
          await release.promise;
          return fallback();
        },
      });
      vi.stubGlobal('fetch', upstream.fetch);

      const acA = new AbortController();
      const callA = queryMemberRoster(
        { stateCode: 'WA', filter: 'schrier', limit: 5, offset: 0 },
        createMockContext({ signal: acA.signal }),
      );
      const callB = queryMemberRoster(
        { stateCode: 'WA', filter: 'schrier', limit: 5, offset: 0 },
        createMockContext(),
      );
      await started.promise;
      acA.abort();
      await expect(callA).rejects.toMatchObject({ code: JsonRpcErrorCode.RequestCancelled });
      expect(sharedSignal?.aborted).toBe(false);

      release.resolve();
      const resB = await callB;
      expect(idsOf(resB.data)).toEqual(['S001216']);
      expect(upstream.requests).toHaveLength(1);

      /** Pre-aborted caller on a warm cache hit still rejects as cancelled. */
      await expect(
        queryMemberRoster(
          { stateCode: 'WA', filter: 'schrier', limit: 5, offset: 0 },
          createMockContext({ signal: AbortSignal.abort() }),
        ),
      ).rejects.toMatchObject({ code: JsonRpcErrorCode.RequestCancelled });
      expect(upstream.requests).toHaveLength(1);

      /** Single waiter aborting aborts the underlying fetch and prevents caching even if fetch resolves. */
      const loneStarted = Promise.withResolvers<void>();
      const loneRelease = Promise.withResolvers<void>();
      let loneSignal: AbortSignal | undefined;
      const upstream2 = memberUpstream({
        lists: { '/v3/member/OR': [NAME_FIXTURE_ROWS[0]!] },
        override: async (_url, init, fallback) => {
          if (upstream2.requests.length === 1) {
            loneSignal = init?.signal ?? undefined;
            loneStarted.resolve();
            await loneRelease.promise;
          }
          return fallback();
        },
      });
      vi.stubGlobal('fetch', upstream2.fetch);

      const acLone = new AbortController();
      const loneCall = queryMemberRoster(
        { stateCode: 'OR', filter: 'schrier', limit: 5, offset: 0 },
        createMockContext({ signal: acLone.signal }),
      );
      await loneStarted.promise;
      acLone.abort();
      await expect(loneCall).rejects.toMatchObject({ code: JsonRpcErrorCode.RequestCancelled });
      expect(loneSignal?.aborted).toBe(true);
      loneRelease.resolve();
      await Promise.resolve();

      await queryMemberRoster(
        { stateCode: 'OR', filter: 'schrier', limit: 5, offset: 0 },
        createMockContext(),
      );
      expect(upstream2.requests).toHaveLength(2);

      /** Concurrent detail callers share one getMember request; aborting one keeps the other alive. */
      const detailStarted = Promise.withResolvers<void>();
      const detailRelease = Promise.withResolvers<void>();
      let detailSignal: AbortSignal | undefined;
      const upstream3 = memberUpstream({
        lists: { '/v3/member/congress/118/NJ': C118_NJ_ROWS },
        details: { K000394: DETAIL_KIM },
        override: async (url, init, fallback) => {
          if (url.pathname === '/v3/member/K000394') {
            detailSignal = init?.signal ?? undefined;
            detailStarted.resolve();
            await detailRelease.promise;
          }
          return fallback();
        },
      });
      vi.stubGlobal('fetch', upstream3.fetch);

      const acDetailA = new AbortController();
      const dA = queryMemberRoster(
        { congress: 118, stateCode: 'NJ', district: 3, limit: 5, offset: 0 },
        createMockContext({ signal: acDetailA.signal }),
      );
      const dB = queryMemberRoster(
        { congress: 118, stateCode: 'NJ', district: 3, limit: 5, offset: 0 },
        createMockContext(),
      );
      await detailStarted.promise;
      acDetailA.abort();
      await expect(dA).rejects.toMatchObject({ code: JsonRpcErrorCode.RequestCancelled });
      expect(detailSignal?.aborted).toBe(false);
      detailRelease.resolve();
      expect(idsOf((await dB).data)).toEqual(['K000394']);
      expect(upstream3.requests.filter((req) => req === '/v3/member/K000394')).toHaveLength(1);
    });

    it('isolates per-caller call budgets on a shared load and rejects spent budgets before fetching', async () => {
      useFakeClock();
      const now = Date.now();
      const release = Promise.withResolvers<void>();
      let sharedSignal: AbortSignal | undefined;
      const upstream = memberUpstream({
        lists: { '/v3/member/WA': [NAME_FIXTURE_ROWS[0]!] },
        override: async (_url, init, fallback) => {
          sharedSignal = init?.signal ?? undefined;
          await release.promise;
          return fallback();
        },
      });
      vi.stubGlobal('fetch', upstream.fetch);

      const expiredCtx = {
        ...createMockContext(),
        timestamp: new Date(now - CALL_BUDGET_MS).toISOString(),
      };
      await expect(
        queryMemberRoster({ stateCode: 'WA', filter: 'schrier', limit: 5, offset: 0 }, expiredCtx),
      ).rejects.toMatchObject({
        code: JsonRpcErrorCode.Timeout,
        data: expect.objectContaining({
          reason: 'upstream_timeout',
          budgetMs: CALL_BUDGET_MS,
          retryAttempts: 0,
        }),
      });
      expect(upstream.requests).toHaveLength(0);

      const shortCtx = {
        ...createMockContext(),
        timestamp: new Date(now - (CALL_BUDGET_MS - 2_000)).toISOString(),
      };
      const freshCtx = createMockContext();
      const shortCall = queryMemberRoster(
        { stateCode: 'WA', filter: 'schrier', limit: 5, offset: 0 },
        shortCtx,
      );
      const freshCall = queryMemberRoster(
        { stateCode: 'WA', filter: 'schrier', limit: 5, offset: 0 },
        freshCtx,
      );
      const shortExpectation = expect(shortCall).rejects.toMatchObject({
        code: JsonRpcErrorCode.Timeout,
        data: expect.objectContaining({ reason: 'upstream_timeout', budgetMs: CALL_BUDGET_MS }),
      });

      await vi.advanceTimersByTimeAsync(2_000);
      await shortExpectation;
      expect(sharedSignal?.aborted).toBe(false);

      release.resolve();
      expect(idsOf((await freshCall).data)).toEqual(['S001216']);
      expect(upstream.requests).toHaveLength(1);
    });
  });
});
