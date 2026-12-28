/**
 * @fileoverview Tests for congressgov_roll_votes tool.
 * @module tests/mcp-server/tools/definitions/roll-votes.tool.test
 */

import { existsSync, readFileSync } from 'node:fs';
import { z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext, getEnrichment, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CALL_BUDGET_MS,
  CLIENT_TIMEOUT_MS,
  expectBudgetTimeout,
  jsonResponse,
  retryAfterResponse,
  scriptedCongressApi,
  track,
  useFakeClock,
} from '../../../helpers/budget-fixtures.js';

vi.mock('@/services/congress-api/congress-api-service.js', () => ({
  getCongressApi: vi.fn(),
  initCongressApi: vi.fn(),
}));

vi.mock('@/services/senate-lis/senate-vote-service.js', () => ({
  getSenateVoteService: vi.fn(),
  initSenateVoteService: vi.fn(),
}));

vi.mock('@/services/senate-lis/voteview-source.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/senate-lis/voteview-source.js')>();
  return {
    ...actual,
    getVoteviewSource: vi.fn(),
  };
});

vi.mock('@/config/server-config.js', () => ({
  getServerConfig: vi.fn().mockReturnValue({
    apiKey: 'test-api-key',
    baseUrl: 'https://api.congress.gov/v3',
  }),
}));

import { rollVotesTool } from '@/mcp-server/tools/definitions/roll-votes.tool.js';
import { getCongressApi } from '@/services/congress-api/congress-api-service.js';
import { getSenateVoteService } from '@/services/senate-lis/senate-vote-service.js';
import { getVoteviewSource, VoteviewSource } from '@/services/senate-lis/voteview-source.js';

/**
 * The real clients, for the cases where a whole request path is under test: the call
 * budget across chained requests, and member filters applied to the roster each
 * service fetches and normalizes.
 */
const { CongressApiService } = await vi.importActual<
  typeof import('@/services/congress-api/congress-api-service.js')
>('@/services/congress-api/congress-api-service.js');
const { SenateVoteService } = await vi.importActual<
  typeof import('@/services/senate-lis/senate-vote-service.js')
>('@/services/senate-lis/senate-vote-service.js');

/** Stub VoteviewSource for unit tests that mock CongressApiService without stubbing fetch. */
const stubRollcallsVoteview = () =>
  ({
    fetchRollcalls: vi.fn().mockResolvedValue({
      chamber: 'house',
      congress: 117,
      rollCalls: [
        {
          session: 1,
          voteNumber: 1,
          date: '2021-01-03',
          yeas: 216,
          nays: 209,
          question: 'On Passage',
        },
      ],
      retainedBytes: 0,
    }),
    fetchCongressData: vi.fn(),
  }) as unknown as VoteviewSource;

describe('rollVotesTool', () => {
  const mockApi = {
    listVotes: vi.fn(),
    getVote: vi.fn(),
    getVoteMembers: vi.fn(),
  };

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getCongressApi).mockReturnValue(mockApi as any);
    vi.mocked(getVoteviewSource).mockReturnValue(stubRollcallsVoteview());
  });

  it('lists votes by congress and session', async () => {
    const ctx = createMockContext({ errors: rollVotesTool.errors });
    mockApi.listVotes.mockResolvedValue({
      data: [{ voteNumber: 1 }],
      pagination: { count: 1, nextOffset: null },
    });
    const input = rollVotesTool.input.parse({
      operation: 'list',
      congress: 118,
      session: 1,
    });
    const result = await rollVotesTool.handler(input, ctx);
    expect(result.data).toHaveLength(1);
  });

  it('gets a specific vote', async () => {
    const ctx = createMockContext({ errors: rollVotesTool.errors });
    mockApi.getVote.mockResolvedValue({ vote: { question: 'On Passage' } });
    const input = rollVotesTool.input.parse({
      operation: 'get',
      congress: 118,
      session: 1,
      voteNumber: 42,
    });
    const result = await rollVotesTool.handler(input, ctx);
    expect(result.vote).toEqual({ question: 'On Passage' });
  });

  it('returns member positions as a roster in data[] with the vote as a sibling (issue #36)', async () => {
    const ctx = createMockContext({ errors: rollVotesTool.errors });
    mockApi.getVoteMembers.mockResolvedValue({
      data: [{ bioguideId: 'S000148', lastName: 'Smith', voteCast: 'Yea' }],
      vote: { rollCallNumber: 42, voteQuestion: 'On Passage', result: 'Passed' },
      pagination: { count: 1, nextOffset: null },
    });
    const input = rollVotesTool.input.parse({
      operation: 'members',
      congress: 118,
      session: 1,
      voteNumber: 42,
    });
    const result = await rollVotesTool.handler(input, ctx);
    expect(result.data).toHaveLength(1);
    expect((result.vote as { results?: unknown }).results).toBeUndefined();
  });

  it('throws when get/members is missing voteNumber', async () => {
    const ctx = createMockContext({ errors: rollVotesTool.errors });
    const input = rollVotesTool.input.parse({
      operation: 'get',
      congress: 118,
      session: 1,
    });
    await expect(rollVotesTool.handler(input, ctx)).rejects.toThrow(/voteNumber/);
  });

  it("defaults chamber to 'house' and routes to the Congress.gov API", async () => {
    const ctx = createMockContext({ errors: rollVotesTool.errors });
    mockApi.listVotes.mockResolvedValue({ data: [], pagination: { count: 0, nextOffset: null } });
    const input = rollVotesTool.input.parse({ operation: 'list', congress: 118, session: 1 });
    expect(input.chamber).toBe('house');
    await rollVotesTool.handler(input, ctx);
    expect(mockApi.listVotes).toHaveBeenCalledTimes(1);
  });
});

describe('rollVotesTool — Senate chamber', () => {
  const mockSenate = {
    listVotes: vi.fn(),
    getVote: vi.fn(),
    getVoteMembers: vi.fn(),
  };
  const mockApi = { listVotes: vi.fn(), getVote: vi.fn(), getVoteMembers: vi.fn() };

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getSenateVoteService).mockReturnValue(mockSenate as any);
    vi.mocked(getCongressApi).mockReturnValue(mockApi as any);
  });

  it('routes list to the Senate service, not the Congress.gov API', async () => {
    const ctx = createMockContext({ errors: rollVotesTool.errors });
    mockSenate.listVotes.mockResolvedValue({
      chamber: 'senate',
      data: [{ chamber: 'senate', voteNumber: 339 }],
      pagination: { count: 339, nextOffset: 20 },
    });
    const input = rollVotesTool.input.parse({
      operation: 'list',
      chamber: 'senate',
      congress: 118,
      session: 2,
    });
    const result = await rollVotesTool.handler(input, ctx);
    expect(mockSenate.listVotes).toHaveBeenCalledTimes(1);
    expect(mockApi.listVotes).not.toHaveBeenCalled();
    expect(result.data).toHaveLength(1);
    expect(result.pagination?.count).toBe(339);
  });

  it('gets a specific Senate vote', async () => {
    const ctx = createMockContext({ errors: rollVotesTool.errors });
    mockSenate.getVote.mockResolvedValue({
      chamber: 'senate',
      vote: { chamber: 'senate', voteNumber: 1, voteResult: 'Cloture Motion Agreed to' },
    });
    const input = rollVotesTool.input.parse({
      operation: 'get',
      chamber: 'senate',
      congress: 118,
      session: 2,
      voteNumber: 1,
    });
    const result = await rollVotesTool.handler(input, ctx);
    expect(mockSenate.getVote).toHaveBeenCalledWith(
      { congress: 118, session: 2, voteNumber: 1 },
      ctx,
    );
    expect((result.vote as { voteNumber: number }).voteNumber).toBe(1);
  });

  it('returns the Senate roster for members', async () => {
    const ctx = createMockContext({ errors: rollVotesTool.errors });
    mockSenate.getVoteMembers.mockResolvedValue({
      chamber: 'senate',
      data: [{ chamber: 'senate', memberFull: 'Baldwin (D-WI)', voteCast: 'Yea' }],
      vote: { chamber: 'senate', voteNumber: 1 },
      pagination: { count: 100, nextOffset: 20 },
    });
    const input = rollVotesTool.input.parse({
      operation: 'members',
      chamber: 'senate',
      congress: 118,
      session: 2,
      voteNumber: 1,
    });
    const result = await rollVotesTool.handler(input, ctx);
    expect(result.data).toHaveLength(1);
    expect(result.vote).toBeDefined();
  });

  it('throws when get/members is missing voteNumber', async () => {
    const ctx = createMockContext({ errors: rollVotesTool.errors });
    const input = rollVotesTool.input.parse({
      operation: 'members',
      chamber: 'senate',
      congress: 118,
      session: 2,
    });
    await expect(rollVotesTool.handler(input, ctx)).rejects.toThrow(/voteNumber/);
    expect(mockSenate.getVoteMembers).not.toHaveBeenCalled();
  });
});

/**
 * House `list` in either order chains a first page and then a parallel stage
 * for the rest of the session. Both stages spend the call's one budget.
 */
describe('rollVotesTool — call budget across the House list stages', () => {
  const upstream = scriptedCongressApi({
    /** The first page answers on its third attempt, after two full 10 s stalls. */
    '/v3/house-vote/118/1?offset=0': {
      stalls: 2,
      body: {
        houseRollCallVotes: [{ rollCallNumber: 1, updateDate: '2024-01-02T00:00:00Z' }],
        pagination: { count: 500, next: 'https://api.congress.gov/v3/house-vote/118/1' },
      },
    },
    /** The parallel stage never answers. */
    '/v3/house-vote/118/1?offset=250': { stalls: 0 },
  });

  beforeEach(() => {
    useFakeClock();
    vi.stubGlobal('fetch', upstream.fetch);
    vi.mocked(getCongressApi).mockReturnValue(new CongressApiService());
    vi.mocked(getVoteviewSource).mockReturnValue(new VoteviewSource());
    for (const key of Object.keys(upstream.hits)) delete upstream.hits[key];
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it.each(['recent', 'oldest'] as const)(
    "settles inside the budget when the parallel stage stalls after a slow first page ('%s')",
    async (order) => {
      const start = Date.now();
      const call = track(
        runToolContract(rollVotesTool, { operation: 'list', congress: 118, session: 1, order }),
      );
      await vi.advanceTimersByTimeAsync(CLIENT_TIMEOUT_MS);

      expectBudgetTimeout(call, start);
      /** The first page took ~22 s; the parallel page got two full attempts and a clamped third. */
      expect(upstream.hits).toEqual({
        '/v3/house-vote/118/1?offset=0': 3,
        '/v3/house-vote/118/1?offset=250': 3,
      });
    },
  );
});

// ── House list order (issue #117) ────────────────────────────────────────────

/**
 * A session's vote list as Congress.gov serves it: rows in neither roll, date,
 * nor update order. Odd rolls run down, then even rolls up, so the newest and the
 * oldest roll sit on different 250-row pages once a session passes 250 votes.
 * Rolls 186–199 carry the latest update date, as a batch re-touch leaves them.
 */
function shuffledSession(size: number): Array<Record<string, unknown>> {
  const topOdd = size % 2 === 0 ? size - 1 : size;
  const odd = Array.from({ length: Math.ceil(size / 2) }, (_, i) => topOdd - 2 * i);
  const even = Array.from({ length: Math.floor(size / 2) }, (_, i) => 2 * (i + 1));
  return [...odd, ...even].map((roll) => ({
    rollCallNumber: roll,
    updateDate:
      roll >= 186 && roll <= 199
        ? `2026-04-16T12:00:${String(roll - 186).padStart(2, '0')}-04:00`
        : '2025-12-19T09:53:45-05:00',
  }));
}

/**
 * api.congress.gov serving one House session's vote list from `rows`, honoring
 * `offset` and `limit` and recording the offset of every request. A request at
 * `failing.offset` gets `failing.respond()` instead, on every attempt.
 */
function houseSessionFetch(
  congress: number,
  session: number,
  rows: Array<Record<string, unknown>>,
  failing?: { offset: number; respond: () => Response },
) {
  const path = `/v3/house-vote/${congress}/${session}`;
  const offsets: number[] = [];
  const fetch = vi.fn(async (url: string | URL) => {
    const parsed = new URL(String(url));
    if (parsed.hostname === 'voteview.com') {
      return new Response('Not Found', { status: 404, headers: { 'content-type': 'text/plain' } });
    }
    if (parsed.origin !== 'https://api.congress.gov' || parsed.pathname !== path) {
      throw new Error(`unrouted request ${parsed.hostname}${parsed.pathname}`);
    }
    const offset = Number(parsed.searchParams.get('offset'));
    const limit = Number(parsed.searchParams.get('limit'));
    offsets.push(offset);
    if (offset === failing?.offset) return failing.respond();
    const end = offset + limit;
    return jsonResponse({
      houseRollCallVotes: rows.slice(offset, end),
      pagination: {
        count: rows.length,
        ...(end < rows.length
          ? { next: `https://api.congress.gov${path}?offset=${end}&limit=${limit}&format=json` }
          : {}),
      },
    });
  });
  return { fetch, offsets };
}

describe('rollVotesTool — House list in roll call order (issue #117)', () => {
  let upstream: ReturnType<typeof houseSessionFetch>;
  const serve = (size: number) => {
    upstream = houseSessionFetch(119, 1, shuffledSession(size));
    vi.stubGlobal('fetch', upstream.fetch);
  };
  const list = (args: Record<string, unknown>) =>
    runToolContract(rollVotesTool, { operation: 'list', congress: 119, session: 1, ...args });
  const rollsOf = (result: ContractResult) =>
    structuredOf(result).data.map((row) => row.rollCallNumber);
  const range = (from: number, to: number) =>
    Array.from({ length: Math.abs(to - from) + 1 }, (_, i) => (from <= to ? from + i : from - i));

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getCongressApi).mockReturnValue(new CongressApiService());
    vi.mocked(getVoteviewSource).mockReturnValue(new VoteviewSource());
    serve(362);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("'recent' opens on the session's last roll call, though its update date is older", async () => {
    const result = await list({ order: 'recent' });
    expect(rollsOf(result)).toEqual(range(362, 343));
    expect(structuredOf(result).pagination).toEqual({ count: 362, nextOffset: 20 });
    const text = contentOf(result);
    expect(text).toContain('**362 results** | next offset: 20');
    expect(text.indexOf('### 1. Roll 362')).toBeGreaterThan(-1);
    expect(text.indexOf('### 1. Roll 362')).toBeLessThan(text.indexOf('### 20. Roll 343'));
  });

  it("'recent' continues at roll 342 from nextOffset 20", async () => {
    const result = await list({ order: 'recent', offset: 20 });
    expect(rollsOf(result)).toEqual(range(342, 323));
    expect(structuredOf(result).pagination).toEqual({ count: 362, nextOffset: 40 });
  });

  it("'oldest' opens on roll 1, though Congress.gov serves it last", async () => {
    const result = await list({ order: 'oldest' });
    expect(rollsOf(result)).toEqual(range(1, 20));
    expect(structuredOf(result).pagination).toEqual({ count: 362, nextOffset: 20 });
    const text = contentOf(result);
    expect(text.indexOf('### 1. Roll 1\n')).toBeGreaterThan(-1);
    expect(text.indexOf('### 1. Roll 1\n')).toBeLessThan(text.indexOf('### 20. Roll 20\n'));
  });

  it.each([
    ['oldest', range(1, 362)],
    ['recent', range(362, 1)],
  ] as const)(
    "walking '%s' by nextOffset visits every roll once, in order",
    async (order, expected) => {
      const visited: unknown[] = [];
      let offset: number | null = 0;
      while (offset !== null) {
        const result = await list({ order, offset, limit: 100 });
        visited.push(...rollsOf(result));
        offset = structuredOf(result).pagination.nextOffset;
      }
      expect(visited).toEqual(expected);
    },
  );

  it.each(['recent', 'oldest'] as const)(
    "'%s' past the end is an empty page carrying the session's count",
    async (order) => {
      const result = await list({ order, offset: 362 });
      expect(structuredOf(result).data).toEqual([]);
      expect(structuredOf(result).pagination).toEqual({ count: 362, nextOffset: null });
      expect(contentOf(result)).toContain('offset is past the end of 362 total items');
    },
  );

  it.each([
    [1, [0]],
    [250, [0]],
    [251, [0, 250]],
    [724, [0, 250, 500]],
  ])(
    'reads a %i-vote session in 250-row requests at offsets %j, in either order',
    async (size, offsets) => {
      serve(size);
      for (const order of ['recent', 'oldest'] as const) {
        upstream.offsets.length = 0;
        const result = await list({ order, limit: 5 });
        expect([...upstream.offsets].sort((a, b) => a - b)).toEqual(offsets);
        expect(rollsOf(result)).toEqual(
          order === 'recent' ? range(size, Math.max(size - 4, 1)) : range(1, Math.min(size, 5)),
        );
      }
    },
  );
});

/**
 * Either order reads the whole session — the first page, then the rest in
 * parallel — so one page that fails fails the call, though its siblings answered:
 * no slice of a session missing rows is served as the session.
 */
describe('rollVotesTool — a House session read with a failing page (issue #117)', () => {
  /** A 724-vote session — pages at offsets 0, 250, and 500 — whose page at 250 fails. */
  const failAt250 = (respond: () => Response) => {
    const upstream = houseSessionFetch(119, 1, shuffledSession(724), { offset: 250, respond });
    vi.stubGlobal('fetch', upstream.fetch);
    return upstream;
  };
  const attemptsAt = (offsets: readonly number[], offset: number) =>
    offsets.filter((requested) => requested === offset).length;
  const textResponse = (status: number, text: string) =>
    new Response(text, { status, headers: { 'content-type': 'text/plain' } });

  /** Run a `list` call to its end on the fake clock, recording when it settled. */
  async function list(order: 'recent' | 'oldest') {
    const start = Date.now();
    const call = track(
      runToolContract(rollVotesTool, { operation: 'list', congress: 119, session: 1, order }),
    );
    await vi.advanceTimersByTimeAsync(CLIENT_TIMEOUT_MS);
    return {
      elapsedMs: (call.state.settledAt as number) - start,
      result: call.state.value as ContractResult,
    };
  }

  /** The call failed on both surfaces and handed back no vote row on either. */
  function expectNoRows(result: ContractResult) {
    expect(result.isError).toBe(true);
    expect(result.structuredContent).not.toHaveProperty('data');
    expect(result.structuredContent).not.toHaveProperty('pagination');
    expect(contentOf(result)).not.toMatch(/Roll \d+/);
  }

  beforeEach(() => {
    useFakeClock();
    vi.mocked(getCongressApi).mockReturnValue(new CongressApiService());
    vi.mocked(getVoteviewSource).mockReturnValue(new VoteviewSource());
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it.each(['recent', 'oldest'] as const)(
    "fails upstream_error when a later page answers 503 on all three attempts ('%s')",
    async (order) => {
      const upstream = failAt250(() => textResponse(503, 'Service Unavailable'));
      const { elapsedMs, result } = await list(order);

      expectNoRows(result);
      const error = (result.structuredContent as { error: Record<string, any> }).error;
      expect(error).toMatchObject({
        code: JsonRpcErrorCode.ServiceUnavailable,
        data: { reason: 'upstream_error', retryAttempts: 3 },
      });
      expect(error.message).toContain('HTTP 503');
      expect(contentOf(result)).toContain(error.message);
      /** The failing page is tried three times; its siblings answered once each. */
      expect(attemptsAt(upstream.offsets, 250)).toBe(3);
      expect(attemptsAt(upstream.offsets, 0)).toBe(1);
      expect(attemptsAt(upstream.offsets, 500)).toBe(1);
      /** Two backoffs — 1 s and 2 s, each less up to a quarter of jitter — then the failure, inside the budget. */
      expect(elapsedMs).toBeGreaterThanOrEqual(2_250);
      expect(elapsedMs).toBeLessThan(CALL_BUDGET_MS);
    },
  );

  it.each(['recent', 'oldest'] as const)(
    "fails rate_limited at once when a later page answers 429, retrying nothing ('%s')",
    async (order) => {
      const upstream = failAt250(() => textResponse(429, 'Too Many Requests'));
      const { elapsedMs, result } = await list(order);

      expectNoRows(result);
      const error = (result.structuredContent as { error: Record<string, any> }).error;
      expect(error).toMatchObject({
        code: JsonRpcErrorCode.RateLimited,
        data: { reason: 'rate_limited' },
      });
      expect(contentOf(result)).toContain(error.message);
      expect(attemptsAt(upstream.offsets, 250)).toBe(1);
      expect(attemptsAt(upstream.offsets, 0)).toBe(1);
      expect(elapsedMs).toBe(0);
    },
  );
});

// ── Member filters (issue #102) ──────────────────────────────────────────────

/** A roster row as Congress.gov serves it — `bioguideID`, which the service normalizes. */
const houseRow = (
  bioguideID: string,
  firstName: string,
  lastName: string,
  voteParty: string,
  voteState: string,
  voteCast: string,
) => ({ bioguideID, firstName, lastName, voteCast, voteParty, voteState });

/**
 * /house-vote/117/1/369/members (2026-11-03): H.R. 3684 final passage, trimmed to the
 * whole Washington delegation in roster order with three other members around it.
 */
const HOUSE_369_MEMBERS = {
  houseRollCallVoteMemberVotes: {
    congress: 117,
    identifier: 11712021369,
    legislationNumber: '3684',
    legislationType: 'HR',
    legislationUrl: 'https://www.congress.gov/bill/117/house-bill/3684',
    result: 'Passed',
    rollCallNumber: 369,
    sessionNumber: 1,
    sourceDataURL: 'https://clerk.house.gov/evs/2021/roll369.xml',
    startDate: '2021-11-05T23:24:00-04:00',
    updateDate: '2026-03-13T23:46:04-04:00',
    voteQuestion: 'On Motion to Concur in the Senate Amendment',
    voteType: 'Yea-and-Nay',
    results: [
      houseRow('S000168', 'Maria', 'Salazar', 'R', 'FL', 'Nay'),
      houseRow('S001216', 'Kim', 'Schrier', 'D', 'WA', 'Yea'),
      houseRow('N000189', 'Dan', 'Newhouse', 'R', 'WA', 'Nay'),
      houseRow('S001185', 'Terri', 'Sewell', 'D', 'AL', 'Yea'),
      houseRow('M001159', 'Cathy', 'Rodgers', 'R', 'WA', 'Nay'),
      houseRow('S001159', 'Marilyn', 'Strickland', 'D', 'WA', 'Yea'),
      houseRow('S000510', 'Adam', 'Smith', 'D', 'WA', 'Yea'),
      houseRow('J000298', 'Pramila', 'Jayapal', 'D', 'WA', 'Yea'),
      houseRow('L000560', 'Rick', 'Larsen', 'D', 'WA', 'Yea'),
      houseRow('D000617', 'Suzan', 'DelBene', 'D', 'WA', 'Yea'),
      houseRow('H001056', 'Jaime', 'Herrera Beutler', 'R', 'WA', 'Nay'),
      houseRow('K000381', 'Derek', 'Kilmer', 'D', 'WA', 'Yea'),
      houseRow('Z000017', 'Lee', 'Zeldin', 'R', 'NY', 'Nay'),
    ],
  },
};
const HOUSE_369_ROSTER = HOUSE_369_MEMBERS.houseRollCallVoteMemberVotes.results.length;

/** /house-vote/116/2/106/members (2026-11-03), trimmed: Amash sat as the House's one Libertarian. */
const HOUSE_106_MEMBERS = {
  houseRollCallVoteMemberVotes: {
    congress: 116,
    rollCallNumber: 106,
    sessionNumber: 2,
    result: 'Passed',
    voteQuestion: 'On Agreeing to the Resolution',
    results: [
      houseRow('T000467', 'Glenn', 'Thompson', 'R', 'PA', 'Nay'),
      houseRow('A000367', 'Justin', 'Amash', 'L', 'MI', 'Nay'),
      houseRow('D000624', 'Debbie', 'Dingell', 'D', 'MI', 'Yea'),
    ],
  },
};

/** The Senate LIS fixture for 118th Congress, session 2, vote 1: eight senators, two Independents. */
const SENATE_CLOTURE = readFileSync(
  new URL('../../../services/senate-lis/fixtures/vote-cloture.xml', import.meta.url),
  'utf8',
);

/**
 * One fetch for both upstreams, routed by host: api.congress.gov by path, the
 * Senate LIS feed with the cloture fixture. Anything else fails the request.
 */
function upstreamFetch() {
  return vi.fn(async (url: string | URL) => {
    const parsed = new URL(String(url));
    if (parsed.hostname === 'api.congress.gov') {
      const body = {
        '/v3/house-vote/117/1/369/members': HOUSE_369_MEMBERS,
        '/v3/house-vote/116/2/106/members': HOUSE_106_MEMBERS,
      }[parsed.pathname];
      if (body) return jsonResponse(body);
    }
    if (parsed.hostname === 'www.senate.gov') {
      return new Response(SENATE_CLOTURE, {
        status: 200,
        headers: { 'content-type': 'text/xml' },
      });
    }
    throw new Error(`unrouted request ${parsed.hostname}${parsed.pathname}`);
  });
}

type ContractResult = Awaited<ReturnType<typeof runToolContract>>;
type RosterOutput = {
  data: Array<Record<string, unknown>>;
  pagination: { count: number; nextOffset: number | null };
  memberFilter?: Record<string, unknown>;
  effectiveQuery: string;
  totalCount: number;
  notice?: string;
};

const structuredOf = (result: ContractResult) => {
  expect(result.isError).toBeFalsy();
  return result.structuredContent as RosterOutput;
};
const contentOf = (result: ContractResult) =>
  (result.content as Array<{ type: string; text?: string }>).map((b) => b.text ?? '').join('\n');
const lastNames = (output: RosterOutput) => output.data.map((row) => row.lastName);

describe('rollVotesTool — member filters on the House roster (issue #102)', () => {
  let fetchMock: ReturnType<typeof upstreamFetch>;

  beforeEach(() => {
    vi.clearAllMocks();
    fetchMock = upstreamFetch();
    vi.stubGlobal('fetch', fetchMock);
    vi.mocked(getCongressApi).mockReturnValue(new CongressApiService());
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const members369 = { operation: 'members', congress: 117, session: 1, voteNumber: 369 } as const;

  it('pages an unfiltered roster as before, with no filter on the output', async () => {
    const result = await runToolContract(rollVotesTool, { ...members369, limit: 3, offset: 3 });
    const output = structuredOf(result);
    expect(lastNames(output)).toEqual(['Sewell', 'Rodgers', 'Strickland']);
    expect(output.pagination).toEqual({ count: HOUSE_369_ROSTER, nextOffset: 6 });
    expect(output.memberFilter).toBeUndefined();
    expect(output.effectiveQuery).toBe(
      'member votes for roll 369 in the 117th Congress, session 1',
    );
    expect(contentOf(result)).not.toContain('**Filter:**');
  });

  it("returns one member's position by bioguideId", async () => {
    const result = await runToolContract(rollVotesTool, { ...members369, bioguideId: 'J000298' });
    const output = structuredOf(result);
    expect(output.data).toEqual([
      {
        bioguideId: 'J000298',
        firstName: 'Pramila',
        lastName: 'Jayapal',
        voteCast: 'Yea',
        voteParty: 'D',
        voteState: 'WA',
      },
    ]);
    expect(output.pagination).toEqual({ count: 1, nextOffset: null });
    expect(output.memberFilter).toEqual({ bioguideId: 'J000298', rosterCount: HOUSE_369_ROSTER });
    expect(output.totalCount).toBe(1);
    expect(output.effectiveQuery).toBe(
      'member votes for roll 369 in the 117th Congress, session 1 (bioguideId=J000298)',
    );
    expect(output.notice).toBeUndefined();

    const content = contentOf(result);
    expect(content).toContain(
      `**Filter:** bioguideId=J000298 — matches 1 of ${HOUSE_369_ROSTER} member positions`,
    );
    expect(content).toContain('- Pramila Jayapal (D-WA) → Yea');
  });

  it('matches every filter in any letter case', async () => {
    const result = await runToolContract(rollVotesTool, { ...members369, bioguideId: 'j000298' });
    expect(lastNames(structuredOf(result))).toEqual(['Jayapal']);
    expect(structuredOf(result).memberFilter).toEqual({
      bioguideId: 'J000298',
      rosterCount: HOUSE_369_ROSTER,
    });
  });

  it("returns a state's whole delegation by stateCode", async () => {
    const output = structuredOf(
      await runToolContract(rollVotesTool, { ...members369, stateCode: 'wa' }),
    );
    expect(output.data).toHaveLength(10);
    expect(output.data.every((row) => row.voteState === 'WA')).toBe(true);
    expect(output.pagination).toEqual({ count: 10, nextOffset: null });
    expect(output.effectiveQuery).toContain('(stateCode=WA)');
  });

  it('filters before paging: offset and limit walk the matching rows', async () => {
    const output = structuredOf(
      await runToolContract(rollVotesTool, { ...members369, stateCode: 'WA', limit: 3, offset: 3 }),
    );
    expect(lastNames(output)).toEqual(['Strickland', 'Smith', 'Jayapal']);
    expect(output.pagination).toEqual({ count: 10, nextOffset: 6 });
  });

  it('ends the walk on the last matching row', async () => {
    const output = structuredOf(
      await runToolContract(rollVotesTool, { ...members369, stateCode: 'WA', limit: 3, offset: 9 }),
    );
    expect(lastNames(output)).toEqual(['Kilmer']);
    expect(output.pagination).toEqual({ count: 10, nextOffset: null });
  });

  it('pages past the matching rows as an empty page, not a no-match', async () => {
    const result = await runToolContract(rollVotesTool, {
      ...members369,
      stateCode: 'WA',
      offset: 10,
    });
    const output = structuredOf(result);
    expect(output.data).toEqual([]);
    expect(output.pagination).toEqual({ count: 10, nextOffset: null });
    expect(output.notice).toBeUndefined();
    expect(contentOf(result)).toContain(
      '_Page is empty — offset is past the end of 10 matching member positions._',
    );
  });

  it('combines filters: every one must match', async () => {
    const output = structuredOf(
      await runToolContract(rollVotesTool, { ...members369, stateCode: 'WA', party: 'r' }),
    );
    expect(lastNames(output)).toEqual(['Newhouse', 'Rodgers', 'Herrera Beutler']);
    expect(output.memberFilter).toEqual({
      stateCode: 'WA',
      party: 'R',
      rosterCount: HOUSE_369_ROSTER,
    });
    expect(output.effectiveQuery).toContain('(stateCode=WA, party=R)');
  });

  it('matches a party code beyond D and R', async () => {
    const output = structuredOf(
      await runToolContract(rollVotesTool, {
        operation: 'members',
        congress: 116,
        session: 2,
        voteNumber: 106,
        party: 'l',
      }),
    );
    expect(output.data).toEqual([
      {
        bioguideId: 'A000367',
        firstName: 'Justin',
        lastName: 'Amash',
        voteCast: 'Nay',
        voteParty: 'L',
        voteState: 'MI',
      },
    ]);
    expect(output.effectiveQuery).toContain('116th Congress, session 2 (party=L)');
  });

  it('answers a filter that matches nothing with an empty page that does not claim no positions were recorded', async () => {
    const result = await runToolContract(rollVotesTool, { ...members369, stateCode: 'ZZ' });
    const output = structuredOf(result);
    expect(output.data).toEqual([]);
    expect(output.pagination).toEqual({ count: 0, nextOffset: null });
    expect(output.totalCount).toBe(0);
    expect(output.memberFilter).toEqual({ stateCode: 'ZZ', rosterCount: HOUSE_369_ROSTER });
    expect(output.notice).toBe(
      `No member position among the ${HOUSE_369_ROSTER} recorded for roll 369 matches stateCode=ZZ. Check the filter values, or drop a filter to widen the match.`,
    );

    const content = contentOf(result);
    expect(content).toContain('_No member position on this roll call matches the filter._');
    expect(content).not.toContain('No member positions recorded');
    expect(content).not.toContain('No member vote records found');
  });

  it('treats blank filters from form-based clients as omitted', async () => {
    const output = structuredOf(
      await runToolContract(rollVotesTool, {
        ...members369,
        bioguideId: '',
        stateCode: '',
        party: '',
        limit: 2,
      }),
    );
    expect(lastNames(output)).toEqual(['Salazar', 'Schrier']);
    expect(output.pagination).toEqual({ count: HOUSE_369_ROSTER, nextOffset: 2 });
    expect(output.memberFilter).toBeUndefined();
    expect(output.notice).toBeUndefined();
  });

  it('fetches the roster once whatever the filter', async () => {
    await runToolContract(rollVotesTool, { ...members369, stateCode: 'WA', limit: 1, offset: 4 });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('filters the whole roster, rows past the first 250 included', async () => {
    const results = Array.from({ length: 434 }, (_, i) =>
      houseRow(
        `M${String(i).padStart(6, '0')}`,
        'Member',
        `Row ${i}`,
        'D',
        i === 300 ? 'WA' : 'TX',
        'Yea',
      ),
    );
    fetchMock.mockImplementation(async () =>
      jsonResponse({
        houseRollCallVoteMemberVotes: {
          ...HOUSE_369_MEMBERS.houseRollCallVoteMemberVotes,
          results,
        },
      }),
    );
    const output = structuredOf(
      await runToolContract(rollVotesTool, { ...members369, stateCode: 'WA' }),
    );
    expect(lastNames(output)).toEqual(['Row 300']);
    expect(output.pagination).toEqual({ count: 1, nextOffset: null });
    expect(output.memberFilter).toEqual({ stateCode: 'WA', rosterCount: 434 });
  });
});

describe('rollVotesTool — member filters on the Senate roster (issue #102)', () => {
  let upstream: ReturnType<typeof senateSourcesFetch>;

  beforeEach(() => {
    vi.clearAllMocks();
    upstream = senateSourcesFetch(lisAnswering);
    vi.stubGlobal('fetch', upstream.fetch);
    vi.mocked(getSenateVoteService).mockReturnValue(new SenateVoteService());
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const senateMembers = {
    operation: 'members',
    chamber: 'senate',
    congress: 118,
    session: 2,
    voteNumber: 1,
  } as const;

  it("returns a state's senators by stateCode", async () => {
    const result = await runToolContract(rollVotesTool, { ...senateMembers, stateCode: 'me' });
    const output = structuredOf(result);
    expect(lastNames(output)).toEqual(['King']);
    expect(output.pagination).toEqual({ count: 1, nextOffset: null });
    expect(output.memberFilter).toEqual({ stateCode: 'ME', rosterCount: 8 });
    expect(output.effectiveQuery).toBe(
      'member votes for Senate roll 1 in the 118th Congress, session 2 (stateCode=ME)',
    );
    expect(contentOf(result)).toContain(
      '**Filter:** stateCode=ME — matches 1 of 8 member positions',
    );
    expect(contentOf(result)).toContain('- King (I-ME) → Yea');
  });

  it('returns a party by its code, paged after filtering', async () => {
    const output = structuredOf(
      await runToolContract(rollVotesTool, { ...senateMembers, party: 'I', limit: 1, offset: 1 }),
    );
    expect(lastNames(output)).toEqual(['Sanders']);
    expect(output.pagination).toEqual({ count: 2, nextOffset: null });
  });

  it('answers a filter that matches nothing with an empty page and a notice', async () => {
    const result = await runToolContract(rollVotesTool, { ...senateMembers, stateCode: 'ZZ' });
    const output = structuredOf(result);
    expect(output.data).toEqual([]);
    expect(output.pagination).toEqual({ count: 0, nextOffset: null });
    expect(output.notice).toBe(
      'No member position among the 8 recorded for Senate roll 1 matches stateCode=ZZ. Check the filter values, or drop a filter to widen the match.',
    );
    expect(contentOf(result)).not.toContain('No member positions recorded');
  });

  it('filters a Senate LIS roster by bioguideId case-insensitively and drops unsupported_filter', async () => {
    expect((rollVotesTool.errors ?? []).map((entry) => entry.reason)).not.toContain(
      'unsupported_filter',
    );
    const result = await runToolContract(rollVotesTool, {
      ...senateMembers,
      bioguideId: 's000033',
    });
    const output = structuredOf(result);
    expect(lastNames(output)).toEqual(['Sanders']);
    expect(output.data[0]).toMatchObject({
      bioguideId: 'S000033',
      nominateDim1: -0.546,
      nominateDim2: -0.429,
    });
    expect(output.pagination).toEqual({ count: 1, nextOffset: null });
    expect(output.memberFilter).toEqual({ bioguideId: 'S000033', rosterCount: 8 });
    expect(output).not.toHaveProperty('source');
    expect(output).toMatchObject({
      scoreSource: { name: 'Voteview', url: 'https://voteview.com/', citation: VOTEVIEW_CITATION },
    });
    expect(contentOf(result)).toContain('**Filter:** bioguideId=S000033 — matches 1 of 8');
    expect(contentOf(result)).toContain('bioguideId: S000033');
    expect(contentOf(result)).toContain('**Score source:** DW-NOMINATE scores from Voteview');
    expect(upstream.hosts).toEqual({ 'www.senate.gov': 1, 'voteview.com': 1 });
  });

  it('treats a blank bioguideId from a form-based client as omitted', async () => {
    const output = structuredOf(
      await runToolContract(rollVotesTool, { ...senateMembers, bioguideId: '', limit: 2 }),
    );
    expect(lastNames(output)).toEqual(['Baldwin', 'Barrasso']);
    expect(output.pagination).toEqual({ count: 8, nextOffset: 2 });
  });
});

describe('rollVotesTool — filters on list and get (issue #102)', () => {
  const mockApi = { listVotes: vi.fn(), getVote: vi.fn(), getVoteMembers: vi.fn() };
  const mockSenate = { listVotes: vi.fn(), getVote: vi.fn(), getVoteMembers: vi.fn() };

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getCongressApi).mockReturnValue(mockApi as any);
    vi.mocked(getSenateVoteService).mockReturnValue(mockSenate as any);
    vi.mocked(getVoteviewSource).mockReturnValue(stubRollcallsVoteview());
  });

  it("serves 'list' and names the filter it ignored", async () => {
    mockApi.listVotes.mockResolvedValue({
      data: [{ rollCallNumber: 1 }],
      pagination: { count: 1, nextOffset: null },
    });
    const ctx = createMockContext({ errors: rollVotesTool.errors });
    const input = rollVotesTool.input.parse({
      operation: 'list',
      congress: 117,
      session: 1,
      order: 'oldest',
      stateCode: 'WA',
    });
    const result = await rollVotesTool.handler(input, ctx);
    expect(result.data).toHaveLength(1);
    expect(getEnrichment(ctx).notice).toBe("'list' does not use stateCode, so it was ignored.");
  });

  it("serves 'get' and names every filter it ignored", async () => {
    mockApi.getVote.mockResolvedValue({ vote: { rollCallNumber: 369 } });
    const ctx = createMockContext({ errors: rollVotesTool.errors });
    const input = rollVotesTool.input.parse({
      operation: 'get',
      congress: 117,
      session: 1,
      voteNumber: 369,
      bioguideId: 'J000298',
      party: 'D',
    });
    await rollVotesTool.handler(input, ctx);
    expect(mockApi.getVote).toHaveBeenCalledWith(
      { congress: 117, session: 1, voteNumber: 369 },
      ctx,
    );
    expect(getEnrichment(ctx).notice).toBe(
      "'get' does not use bioguideId or party, so they were ignored.",
    );
  });

  it("serves a Senate 'get' carrying bioguideId rather than rejecting it", async () => {
    mockSenate.getVote.mockResolvedValue({ chamber: 'senate', vote: { voteNumber: 1 } });
    const ctx = createMockContext({ errors: rollVotesTool.errors });
    const input = rollVotesTool.input.parse({
      operation: 'get',
      chamber: 'senate',
      congress: 118,
      session: 2,
      voteNumber: 1,
      bioguideId: 'S000033',
    });
    await rollVotesTool.handler(input, ctx);
    expect(getEnrichment(ctx).notice).toBe("'get' does not use bioguideId, so it was ignored.");
  });

  it('composes the ignored-filter notice with the no-votes notice', async () => {
    mockApi.listVotes.mockResolvedValue({ data: [], pagination: { count: 0, nextOffset: null } });
    const ctx = createMockContext({ errors: rollVotesTool.errors });
    const input = rollVotesTool.input.parse({
      operation: 'list',
      congress: 108,
      session: 1,
      order: 'oldest',
      party: 'D',
    });
    await rollVotesTool.handler(input, ctx);
    const notice = getEnrichment(ctx).notice;
    expect(notice).toMatch(/^'list' does not use party, so it was ignored\. No votes found\./);
  });
});

describe('rollVotesTool — input validation (issue #102)', () => {
  const members = { operation: 'members', congress: 117, session: 1, voteNumber: 369 } as const;

  it.each([
    ['House', 'house'],
    ['HOUSE', 'house'],
    ['Senate', 'senate'],
    ['sEnAtE', 'senate'],
  ])('accepts chamber %s in any letter case', (chamber, expected) => {
    expect(rollVotesTool.input.parse({ ...members, chamber }).chamber).toBe(expected);
  });

  it('still rejects a chamber that names neither', () => {
    expect(rollVotesTool.input.safeParse({ ...members, chamber: 'Hous' }).success).toBe(false);
  });

  it('advertises the lowercase chamber values and the house default', () => {
    const json = z.toJSONSchema(rollVotesTool.input, { io: 'input' }) as {
      properties: Record<string, { enum?: string[]; default?: unknown; description?: string }>;
    };
    expect(json.properties.chamber).toMatchObject({ enum: ['house', 'senate'], default: 'house' });
    expect(json.properties.chamber?.description).toContain("'house'");
  });

  it.each([
    ['bioguideId', 'J00029'],
    ['bioguideId', 'JJ00298'],
    ['bioguideId', '0000298'],
    ['bioguideId', ' J000298'],
    ['stateCode', 'WAS'],
    ['stateCode', 'W1'],
    ['stateCode', 'W'],
    ['party', 'DEM'],
    ['party', '1'],
    ['party', 'D '],
  ])('rejects malformed %s %j', (field, value) => {
    expect(rollVotesTool.input.safeParse({ ...members, [field]: value }).success).toBe(false);
  });

  it('rejects a malformed filter as invalid arguments, naming the field', async () => {
    const result = await runToolContract(rollVotesTool, { ...members, stateCode: 'Washington' });
    expect(result.isError).toBe(true);
    const error = (result.structuredContent as { error: { code: number; message: string } }).error;
    expect(error.code).toBe(JsonRpcErrorCode.InvalidParams);
    expect(error.message).toContain('stateCode');
  });

  it.each([
    ['bioguideId', 'J000298'],
    ['stateCode', 'WA'],
    ['party', 'D'],
    ['party', 'ID'],
  ])('accepts %s %j', (field, value) => {
    expect(rollVotesTool.input.safeParse({ ...members, [field]: value }).success).toBe(true);
  });

  it('characterizes memberFilter, chamber, and order transformations through runToolContract', async () => {
    const mockApi = {
      listVotes: vi
        .fn()
        .mockResolvedValue({ data: [], pagination: { count: 0, nextOffset: null } }),
      getVote: vi.fn(),
      getVoteMembers: vi.fn().mockResolvedValue({
        data: [{ bioguideId: 'P000197', voteState: 'CA', voteParty: 'D', voteCast: 'Yea' }],
        vote: { rollCallNumber: 369 },
        pagination: { count: 1, nextOffset: null },
      }),
    };
    vi.mocked(getCongressApi).mockReturnValue(mockApi as never);

    const runRaw = (input: Record<string, unknown>) =>
      runToolContract(rollVotesTool, input as never);

    // Blank values read as unset/default.
    const blankMembers = await runRaw({
      ...members,
      bioguideId: '',
      stateCode: '',
      party: '',
      chamber: '',
      order: '',
    });
    expect(blankMembers.isError).not.toBe(true);
    expect(mockApi.getVoteMembers).toHaveBeenCalledWith(
      { congress: 117, session: 1, voteNumber: 369, limit: 20, offset: 0 },
      expect.anything(),
    );
    expect(structuredOf(blankMembers).memberFilter).toBeUndefined();

    // Valid values normalize case and apply member filtering.
    mockApi.getVoteMembers.mockClear();
    const validMembers = await runRaw({
      ...members,
      chamber: 'HOUSE',
      bioguideId: 'p000197',
      stateCode: 'ca',
      party: 'd',
    });
    expect(validMembers.isError).not.toBe(true);
    expect(structuredOf(validMembers).memberFilter).toEqual({
      bioguideId: 'P000197',
      stateCode: 'CA',
      party: 'D',
      rosterCount: 1,
    });

    // Whitespace-only and nonblank invalid values fail invalid_arguments without hitting the service.
    mockApi.getVoteMembers.mockClear();
    for (const [field, value] of [
      ['bioguideId', '   '],
      ['bioguideId', 'BAD'],
      ['stateCode', '   '],
      ['stateCode', 'CAL'],
      ['party', '   '],
      ['party', 'DEM'],
      ['chamber', '   '],
      ['chamber', 'joint'],
      ['order', '   '],
      ['order', 'newest'],
    ] as const) {
      const rejected = await runRaw({ ...members, [field]: value });
      expect(rejected.isError, `${field}=${JSON.stringify(value)}`).toBe(true);
      expect(rejected.structuredContent, `${field}=${JSON.stringify(value)}`).toMatchObject({
        error: {
          code: JsonRpcErrorCode.InvalidParams,
          data: { reason: 'invalid_arguments' },
        },
      });
    }
    expect(mockApi.getVoteMembers).not.toHaveBeenCalled();
  });

  it('advertises clean regex string patterns for bioguideId, stateCode, and party without a blank literal union (#139)', () => {
    const json = z.toJSONSchema(rollVotesTool.input, { io: 'input' }) as {
      properties: Record<string, Record<string, unknown>>;
    };
    expect(json.properties.bioguideId).toMatchObject({
      type: 'string',
      pattern: '^[A-Za-z]\\d{6}$',
    });
    expect(json.properties.bioguideId).not.toHaveProperty('anyOf');
    expect(json.properties.stateCode).toMatchObject({
      type: 'string',
      pattern: '^[A-Za-z]{2}$',
    });
    expect(json.properties.stateCode).not.toHaveProperty('anyOf');
    expect(json.properties.party).toMatchObject({
      type: 'string',
      pattern: '^[A-Za-z]{1,2}$',
    });
    expect(json.properties.party).not.toHaveProperty('anyOf');
  });
});

describe('rollVotesTool — House coverage (issue #102)', () => {
  const mockApi = { listVotes: vi.fn(), getVote: vi.fn(), getVoteMembers: vi.fn() };

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getCongressApi).mockReturnValue(mockApi as any);
    mockApi.listVotes.mockResolvedValue({ data: [], pagination: { count: 0, nextOffset: null } });
  });

  it.each(['recent', 'oldest'] as const)(
    "names the 109th Congress floor when a House 'list' (%s) finds no votes",
    async (order) => {
      const ctx = createMockContext({ errors: rollVotesTool.errors });
      const input = rollVotesTool.input.parse({
        operation: 'list',
        congress: 108,
        session: 1,
        order,
      });
      await rollVotesTool.handler(input, ctx);
      expect(getEnrichment(ctx).notice).toBe(
        'No votes found. Verify the congress and session numbers — Congress.gov publishes House roll call votes from the 109th Congress (2005) onward.',
      );
    },
  );

  it('names the chain from bill actions and both coverage floors in the description', () => {
    expect(rollVotesTool.description).toContain('congressgov_bill_lookup');
    expect(rollVotesTool.description).toContain('rollVote');
    expect(rollVotesTool.description).toContain('109th Congress');
    expect(rollVotesTool.description).toContain('101st');
  });
});

describe('rollVotesTool — congress ordinals in the echo (issue #94)', () => {
  const mockApi = { listVotes: vi.fn(), getVote: vi.fn(), getVoteMembers: vi.fn() };
  const mockSenate = { listVotes: vi.fn(), getVote: vi.fn(), getVoteMembers: vi.fn() };

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getCongressApi).mockReturnValue(mockApi as any);
    vi.mocked(getSenateVoteService).mockReturnValue(mockSenate as any);
    const roster = { data: [{}], vote: {}, pagination: { count: 1, nextOffset: null } };
    mockApi.getVoteMembers.mockResolvedValue(roster);
    mockApi.getVote.mockResolvedValue({ vote: {} });
    mockSenate.getVoteMembers.mockResolvedValue({ chamber: 'senate', ...roster });
    mockSenate.getVote.mockResolvedValue({ chamber: 'senate', vote: {} });
  });

  it.each([
    ['house', 'members', 121, 'member votes for roll 7 in the 121st Congress, session 1'],
    ['house', 'get', 122, 'roll call 7 in the 122nd Congress, session 1'],
    ['senate', 'members', 101, 'member votes for Senate roll 7 in the 101st Congress, session 1'],
    ['senate', 'get', 103, 'Senate roll call 7 in the 103rd Congress, session 1'],
  ] as const)('%s %s in congress %i', async (chamber, operation, congress, echo) => {
    const ctx = createMockContext({ errors: rollVotesTool.errors });
    const input = rollVotesTool.input.parse({
      operation,
      chamber,
      congress,
      session: 1,
      voteNumber: 7,
    });
    await rollVotesTool.handler(input, ctx);
    expect(getEnrichment(ctx).effectiveQuery).toBe(echo);
  });
});

// ── Senate votes from Voteview (issue #90) ───────────────────────────────────

const VOTEVIEW_FIXTURES = new URL(
  '../../../services/senate-lis/fixtures/voteview-2026-11-04/',
  import.meta.url,
);
const voteviewFixture = (name: string) => readFileSync(new URL(name, VOTEVIEW_FIXTURES), 'utf8');
const LIS_MENU = readFileSync(
  new URL('../../../services/senate-lis/fixtures/menu.xml', import.meta.url),
  'utf8',
);
const VOTEVIEW_FILE_RE =
  /^\/static\/data\/out\/(?:rollcalls|votes|members)\/(S\d+_(?:rollcalls|votes|members)\.csv)$/;

/** senate.gov answering the LIS feed with its firewall page and HTTP 403, as it answers automated clients. */
const lisRefused = () =>
  new Response(voteviewFixture('lis-403-firewall-2026-11-04.html.txt'), {
    status: 403,
    headers: { 'content-type': 'text/html' },
  });

/** The LIS feed answering: the 118th Congress, session 2 menu and its vote 1. */
const lisAnswering = (url: URL) =>
  new Response(url.pathname.includes('/roll_call_lists/') ? LIS_MENU : SENATE_CLOTURE, {
    status: 200,
    headers: { 'content-type': 'text/xml' },
  });

/**
 * One fetch for the Senate's two sources, counting requests per host: www.senate.gov
 * answers through `lis` (refusing by default), and voteview.com through `voteview`
 * when given, else with the files captured 2026-11-04 (its 404 page for any other).
 * Anything else fails the request.
 */
function senateSourcesFetch(lis: (url: URL) => Response = lisRefused, voteview?: () => Response) {
  const hosts: Record<string, number> = {};
  const fetch = vi.fn(async (url: string | URL) => {
    const parsed = new URL(String(url));
    hosts[parsed.hostname] = (hosts[parsed.hostname] ?? 0) + 1;
    if (parsed.hostname === 'www.senate.gov') return lis(parsed);
    if (parsed.hostname === 'voteview.com') {
      if (voteview) return voteview();
      const file = VOTEVIEW_FILE_RE.exec(parsed.pathname)?.[1];
      if (file && existsSync(new URL(file, VOTEVIEW_FIXTURES))) {
        return new Response(voteviewFixture(file), {
          status: 200,
          headers: { 'content-type': 'text/csv' },
        });
      }
      return new Response(voteviewFixture('voteview-404-2026-11-04.html.txt'), {
        status: 404,
        headers: { 'content-type': 'text/html' },
      });
    }
    throw new Error(`unrouted request ${parsed.hostname}${parsed.pathname}`);
  });
  return { fetch, hosts };
}

/** The citation Voteview's data page asks for (voteview.com/data, 2026-11-04). */
const VOTEVIEW_CITATION =
  'Lewis, Jeffrey B., Keith Poole, Howard Rosenthal, Adam Boche, Aaron Rudkin, and Luke Sonnet (2026). Voteview: Congressional Roll-Call Votes Database. https://voteview.com/';

/** The fixture's 119th Congress runs through session 2 vote 256, taken 2026-09-30. */
const SOURCE_119 = {
  name: 'Voteview',
  url: 'https://voteview.com/',
  congress: 119,
  latestVote: { session: 2, voteNumber: 256, date: '2026-09-30' },
  citation: VOTEVIEW_CITATION,
};
const SOURCE_LINE_119 = `**Source:** Voteview (https://voteview.com/) answered for the Senate's LIS feed, which could not be read. Its latest Senate vote for the 119th Congress is session 2 vote 256 (2026-09-30); later votes are not in it yet. Cite as: ${VOTEVIEW_CITATION}`;

type VoteOutput = {
  data?: Array<Record<string, unknown>>;
  vote?: Record<string, unknown>;
  pagination?: { count: number; nextOffset: number | null };
  memberFilter?: Record<string, unknown>;
  source?: unknown;
  scoreSource?: unknown;
  effectiveQuery: string;
  totalCount: number;
  notice?: string;
};
type ErrorOutput = { code: number; message: string; data: Record<string, unknown> };

const outputOf = (result: ContractResult) => {
  expect(result.isError).toBeFalsy();
  return result.structuredContent as VoteOutput;
};
const errorOf = (result: ContractResult) => {
  expect(result.isError).toBe(true);
  return (result.structuredContent as { error: ErrorOutput }).error;
};
const hintOf = (error: ErrorOutput) => (error.data.recovery as { hint: string }).hint;

describe('rollVotesTool — Senate votes from Voteview when the LIS feed is refused (issue #90)', () => {
  let upstream: ReturnType<typeof senateSourcesFetch>;

  beforeEach(() => {
    vi.clearAllMocks();
    /** Whether a congress has ended is read from the clock: hold it at the capture date. */
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-11-04T12:00:00Z'));
    upstream = senateSourcesFetch();
    vi.stubGlobal('fetch', upstream.fetch);
    vi.mocked(getSenateVoteService).mockReturnValue(new SenateVoteService());
    vi.mocked(getCongressApi).mockReturnValue(new CongressApiService());
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  const vote256 = { chamber: 'senate', congress: 119, session: 2, voteNumber: 256 } as const;

  it('gets the vote from Voteview and names the source, its latest vote, and its citation on both surfaces', async () => {
    const result = await runToolContract(rollVotesTool, { operation: 'get', ...vote256 });
    const output = outputOf(result);
    expect(output.vote).toEqual({
      chamber: 'senate',
      congress: 119,
      session: 2,
      voteNumber: 256,
      voteDateIso: '2026-09-30',
      question: 'On the Nomination',
      voteResult: 'Nomination Confirmed',
      voteDocumentText: 'Keith Sonderling, of Florida, to be Secretary of Labor',
      majorityRequirement: '1/2',
      issue: 'PN1129',
      count: { yeas: 47, nays: 41, present: 0, absent: 12 },
      partyTotals: [
        { party: 'R', yea: 47, nay: 0, present: 0, notVoting: 6 },
        { party: 'D', yea: 0, nay: 39, present: 0, notVoting: 6 },
        { party: 'I', yea: 0, nay: 2, present: 0, notVoting: 0 },
      ],
    });
    expect(output.source).toEqual(SOURCE_119);
    expect(output.totalCount).toBe(1);
    expect(output.effectiveQuery).toBe('Senate roll call 256 in the 119th Congress, session 2');

    const content = contentOf(result);
    expect(content).toContain('# Senate Vote 256 — Nomination Confirmed');
    expect(content).toContain('**Question:** On the Nomination');
    expect(content).toContain(
      '**Congress:** 119 | **Session:** 2 | **Date:** 2026-09-30 | **Majority Required:** 1/2 | **Issue:** PN1129',
    );
    expect(content).toContain('**Tally:** Yea 47 · Nay 41 · Present 0 · Not Voting 12');
    expect(content).toContain('- **I:** Yea 0, Nay 2, Present 0, Not Voting 0');
    expect(content).toContain('\n\nKeith Sonderling, of Florida, to be Secretary of Labor');
    expect(content).toContain(SOURCE_LINE_119);
    /** One refused LIS request, never retried, then each of the congress's three files once. */
    expect(upstream.hosts).toEqual({ 'www.senate.gov': 1, 'voteview.com': 3 });
  });

  it("returns a state's senators from Voteview with their bioguide IDs, on both surfaces", async () => {
    const result = await runToolContract(rollVotesTool, {
      operation: 'members',
      ...vote256,
      stateCode: 'wa',
    });
    const output = outputOf(result);
    expect(output.data).toEqual([
      {
        chamber: 'senate',
        name: 'CANTWELL, Maria E.',
        party: 'D',
        state: 'WA',
        voteCast: 'Nay',
        bioguideId: 'C000127',
        nominateDim1: -0.308,
        nominateDim2: -0.402,
      },
      {
        chamber: 'senate',
        name: 'MURRAY, Patty',
        party: 'D',
        state: 'WA',
        voteCast: 'Nay',
        bioguideId: 'M001111',
        nominateDim1: -0.357,
        nominateDim2: -0.311,
      },
    ]);
    expect(output.pagination).toEqual({ count: 2, nextOffset: null });
    expect(output.memberFilter).toEqual({ stateCode: 'WA', rosterCount: 100 });
    expect(output.source).toEqual(SOURCE_119);
    expect(output.effectiveQuery).toBe(
      'member votes for Senate roll 256 in the 119th Congress, session 2 (stateCode=WA)',
    );

    const content = contentOf(result);
    expect(content).toContain('# Senate Vote 256 — 119th Congress, session 2');
    expect(content).toContain('**On the Nomination** — Nomination Confirmed');
    expect(content).toContain('**Filter:** stateCode=WA — matches 2 of 100 member positions');
    expect(content).toContain('- CANTWELL, Maria E. (D-WA) → Nay — bioguideId: C000127');
    expect(content).toContain('- MURRAY, Patty (D-WA) → Nay — bioguideId: M001111');
    expect(content).toContain(SOURCE_LINE_119);
  });

  it('pages the unfiltered Voteview roster with the source on every page, past the end included', async () => {
    const first = await runToolContract(rollVotesTool, {
      operation: 'members',
      ...vote256,
      limit: 2,
    });
    const output = outputOf(first);
    expect(
      output.data?.map((row) => [row.name, row.party, row.state, row.voteCast, row.bioguideId]),
    ).toEqual([
      ['ALSOBROOKS, Angela Deneece', 'D', 'MD', 'Nay', 'A000382'],
      ['ARMSTRONG, Alan', 'R', 'OK', 'Yea', 'A000383'],
    ]);
    expect(output.pagination).toEqual({ count: 100, nextOffset: 2 });
    expect(output.memberFilter).toBeUndefined();
    expect(output.source).toEqual(SOURCE_119);
    expect(contentOf(first)).toContain('**Members 1–2 of 100** · next offset: 2');
    expect(contentOf(first)).toContain(SOURCE_LINE_119);

    const pastEnd = await runToolContract(rollVotesTool, {
      operation: 'members',
      ...vote256,
      offset: 100,
    });
    const empty = outputOf(pastEnd);
    expect(empty.data).toEqual([]);
    expect(empty.pagination).toEqual({ count: 100, nextOffset: null });
    expect(empty.notice).toBeUndefined();
    expect(empty.source).toEqual(SOURCE_119);
    expect(contentOf(pastEnd)).toContain(
      '_Page is empty — offset is past the end of 100 member positions._',
    );
    expect(contentOf(pastEnd)).toContain(SOURCE_LINE_119);
    expect(empty).not.toHaveProperty('scoreSource');
    expect(contentOf(pastEnd)).not.toContain('**Score source:**');
    /** The second call reads the congress from the cache; only the LIS feed is asked again. */
    expect(upstream.hosts).toEqual({ 'www.senate.gov': 2, 'voteview.com': 3 });
  });

  it("lists a session's votes from Voteview newest first, paged as the feed pages them", async () => {
    const list = { operation: 'list', chamber: 'senate', congress: 119, session: 2 } as const;
    const result = await runToolContract(rollVotesTool, list);
    const output = outputOf(result);
    expect(output.data?.map((row) => row.voteNumber)).toEqual([256, 255, 254]);
    expect(output.data?.[0]).toEqual({
      chamber: 'senate',
      voteNumber: 256,
      yeas: 47,
      nays: 41,
      voteDateIso: '2026-09-30',
      issue: 'PN1129',
      question: 'On the Nomination',
      result: 'Nomination Confirmed',
      title: 'Keith Sonderling, of Florida, to be Secretary of Labor',
    });
    expect(output.pagination).toEqual({ count: 3, nextOffset: null });
    expect(output.source).toEqual(SOURCE_119);
    expect(output.effectiveQuery).toBe('Senate roll call votes (congress=119, session=2)');
    const content = contentOf(result);
    expect(content).toContain('### 1. Vote 256: PN1129 — Nomination Confirmed');
    expect(content).toContain('**Date:** 2026-09-30 | **Yeas:** 47 | **Nays:** 41');
    expect(content).toContain(SOURCE_LINE_119);

    const oldest = outputOf(
      await runToolContract(rollVotesTool, { ...list, order: 'oldest', limit: 2 }),
    );
    expect(oldest.data?.map((row) => row.voteNumber)).toEqual([254, 255]);
    expect(oldest.pagination).toEqual({ count: 3, nextOffset: 2 });

    const empty = outputOf(await runToolContract(rollVotesTool, { ...list, offset: 3 }));
    expect(empty.data).toEqual([]);
    expect(empty.pagination).toEqual({ count: 3, nextOffset: null });
    expect(empty.notice).toBeUndefined();
    expect(empty.source).toEqual(SOURCE_119);
  });

  it.each(['get', 'members'] as const)(
    "answers %s for a vote after Voteview's latest as not found naming that vote, and its recovery lists it",
    async (operation) => {
      const result = await runToolContract(rollVotesTool, {
        operation,
        ...vote256,
        voteNumber: 257,
      });
      const error = errorOf(result);
      expect(error.code).toBe(JsonRpcErrorCode.NotFound);
      expect(error.message).toContain(
        'Senate roll call vote 257 of the 119th Congress, session 2 is not in Voteview',
      );
      expect(error.message).toContain(
        'Its latest Senate vote for the 119th Congress is session 2 vote 256 (2026-09-30)',
      );
      expect(error.data).toMatchObject({
        reason: 'not_found',
        congress: 119,
        session: 2,
        voteNumber: 257,
        latestVote: { session: 2, voteNumber: 256, date: '2026-09-30' },
      });
      const hint = hintOf(error);
      expect(hint).toContain("operation 'list' with chamber 'senate'");
      const content = contentOf(result);
      expect(content).toContain('session 2 vote 256 (2026-09-30)');
      expect(content).toContain(hint);

      /** Following the hint: the session's list leads with the latest vote the error named. */
      const listed = outputOf(
        await runToolContract(rollVotesTool, {
          operation: 'list',
          chamber: 'senate',
          congress: 119,
          session: 2,
        }),
      );
      expect(listed.data?.[0]?.voteNumber).toBe(256);
    },
  );

  it('names the last vote of a congress that has ended without saying more will come', async () => {
    const result = await runToolContract(rollVotesTool, {
      operation: 'get',
      chamber: 'senate',
      congress: 118,
      session: 2,
      voteNumber: 336,
    });
    expect(outputOf(result).source).toEqual({
      ...SOURCE_119,
      congress: 118,
      latestVote: { session: 2, voteNumber: 336, date: '2024-12-20' },
    });
    const content = contentOf(result);
    expect(content).toContain(
      `**Source:** Voteview (https://voteview.com/) answered for the Senate's LIS feed, which could not be read. Its latest Senate vote for the 118th Congress is session 2 vote 336 (2024-12-20). Cite as: ${VOTEVIEW_CITATION}`,
    );
    expect(content).not.toContain('not in it yet');
  });

  it('names where a session ends in Voteview for a vote past it that precedes the latest', async () => {
    const result = await runToolContract(rollVotesTool, {
      operation: 'get',
      chamber: 'senate',
      congress: 119,
      session: 1,
      voteNumber: 14,
    });
    const error = errorOf(result);
    expect(error.code).toBe(JsonRpcErrorCode.NotFound);
    expect(error.message).toContain('session 1 runs through vote 13');
    expect(contentOf(result)).toContain('session 1 runs through vote 13');
  });

  it('filters a Voteview-served Senate roster by bioguideId case-insensitively', async () => {
    const result = await runToolContract(rollVotesTool, {
      operation: 'members',
      ...vote256,
      bioguideId: 'c000127',
    });
    const output = outputOf(result);
    expect(output.data).toEqual([
      {
        chamber: 'senate',
        name: 'CANTWELL, Maria E.',
        party: 'D',
        state: 'WA',
        voteCast: 'Nay',
        bioguideId: 'C000127',
        nominateDim1: -0.308,
        nominateDim2: -0.402,
      },
    ]);
    expect(output.pagination).toEqual({ count: 1, nextOffset: null });
    expect(output.memberFilter).toEqual({ bioguideId: 'C000127', rosterCount: 100 });
    expect(output.source).toEqual(SOURCE_119);
    expect(output).toMatchObject({
      scoreSource: { name: 'Voteview', url: 'https://voteview.com/', citation: VOTEVIEW_CITATION },
    });
    expect(contentOf(result)).toContain(SOURCE_LINE_119);
    expect(contentOf(result)).toContain('**Score source:** DW-NOMINATE scores from Voteview');
    expect(upstream.hosts).toEqual({ 'www.senate.gov': 1, 'voteview.com': 3 });
  });

  it('fails as upstream_error on both surfaces when Voteview cannot be read either', async () => {
    useFakeClock();
    try {
      upstream = senateSourcesFetch(
        lisRefused,
        () =>
          new Response('Service Unavailable', {
            status: 503,
            headers: { 'content-type': 'text/plain' },
          }),
      );
      vi.stubGlobal('fetch', upstream.fetch);
      const call = track(runToolContract(rollVotesTool, { operation: 'get', ...vote256 }));
      await vi.advanceTimersByTimeAsync(CLIENT_TIMEOUT_MS);

      const result = call.state.value as ContractResult;
      const error = errorOf(result);
      expect(error.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
      expect(error.data).toMatchObject({ reason: 'upstream_error' });
      expect(error.message).toContain('Voteview');
      expect(hintOf(error)).toContain("House votes (chamber 'house') are unaffected");
      expect(contentOf(result)).toContain(error.message);
      expect(contentOf(result)).toContain(hintOf(error));
      expect(upstream.hosts['www.senate.gov']).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('rollVotesTool — Senate votes while the LIS feed answers (issue #90)', () => {
  let upstream: ReturnType<typeof senateSourcesFetch>;

  beforeEach(() => {
    vi.clearAllMocks();
    upstream = senateSourcesFetch(lisAnswering);
    vi.stubGlobal('fetch', upstream.fetch);
    vi.mocked(getSenateVoteService).mockReturnValue(new SenateVoteService());
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it.each([
    ['get', { voteNumber: 1 }],
    ['list', {}],
  ] as const)('%s %o carries no source and asks Voteview nothing', async (operation, extra) => {
    const result = await runToolContract(rollVotesTool, {
      operation,
      chamber: 'senate',
      congress: 118,
      session: 2,
      ...extra,
    });
    expect(outputOf(result)).not.toHaveProperty('source');
    expect(outputOf(result)).not.toHaveProperty('scoreSource');
    expect(contentOf(result)).not.toContain('Voteview');
    expect(contentOf(result)).not.toContain('**Source:**');
    expect(upstream.hosts).toEqual({ 'www.senate.gov': 1 });
  });

  it.each([
    ['members', { voteNumber: 1 }],
    ['members', { voteNumber: 1, stateCode: 'ME' }],
  ] as const)(
    '%s %o carries scoreSource without source and fetches only the Voteview members file',
    async (operation, extra) => {
      const result = await runToolContract(rollVotesTool, {
        operation,
        chamber: 'senate',
        congress: 118,
        session: 2,
        ...extra,
      });
      const output = outputOf(result);
      expect(output).not.toHaveProperty('source');
      expect(output).toMatchObject({
        scoreSource: {
          name: 'Voteview',
          url: 'https://voteview.com/',
          citation: VOTEVIEW_CITATION,
        },
      });
      expect(contentOf(result)).not.toContain('**Source:**');
      expect(contentOf(result)).toContain('**Score source:** DW-NOMINATE scores from Voteview');
      expect(upstream.hosts).toEqual({ 'www.senate.gov': 1, 'voteview.com': 1 });
    },
  );

  it('renders an LIS vote with its timestamp and document and no Voteview-only lines', async () => {
    const result = await runToolContract(rollVotesTool, {
      operation: 'get',
      chamber: 'senate',
      congress: 118,
      session: 2,
      voteNumber: 1,
    });
    const vote = outputOf(result).vote;
    expect(vote).not.toHaveProperty('voteDateIso');
    expect(vote).not.toHaveProperty('issue');
    const content = contentOf(result);
    expect(content).toMatch(
      /\*\*Congress:\*\* 118 \| \*\*Session:\*\* 2 \| \*\*Date:\*\* January 8, 2024,\s+05:27 PM \| \*\*Majority Required:\*\* 1\/2\n/,
    );
    expect(content).not.toContain('**Issue:**');
    expect(content).toContain('**Document:** PN1020 — ');
  });
});

// ── House votes 109th–114th and post-404 coverage hint (issues #109, #136) ───

const HOUSE_COVERAGE =
  'Congress.gov publishes House roll call votes from the 109th Congress (2005) onward';

/** Trimmed from live Congress.gov captures (2026-12-16). */
const HOUSE_109_1_100 = {
  congress: 109,
  identifier: 10912005100,
  legislationNumber: '202',
  legislationType: 'HRES',
  result: 'Passed',
  rollCallNumber: 100,
  sessionNumber: 1,
  startDate: '2005-04-13T14:18:00-04:00',
  voteQuestion: 'On Ordering the Previous Question',
};
const HOUSE_114_1_705 = {
  congress: 114,
  identifier: 11412015705,
  legislationNumber: '2029',
  legislationType: 'HR',
  result: 'Passed',
  rollCallNumber: 705,
  sessionNumber: 1,
  startDate: '2015-12-18T09:49:00-05:00',
  voteQuestion: 'On Concurring in Senate Amdt with Amdt Specified in Section 3(a) of H.Res. 566',
};
const HOUSE_114_MEMBER = {
  bioguideID: 'P000373',
  firstName: 'JOSEPH',
  lastName: 'PITTS',
  voteCast: 'Yea',
  voteParty: 'R',
  voteState: 'PA',
};
const HOUSE_109_MEMBER = {
  bioguideID: 'A000014',
  firstName: 'NEIL',
  lastName: 'ABERCROMBIE',
  voteCast: 'Nay',
  voteParty: 'D',
  voteState: 'HI',
};

const notFoundResponse = (congress: string) =>
  new Response(
    JSON.stringify({
      error: 'No Vote matches the given query.',
      request: { congress, contentType: 'application/json', format: 'json', session: '1' },
    }),
    { status: 404, headers: { 'content-type': 'application/json' } },
  );

function houseCoverageFetch(
  override?: (
    pathname: string,
    init: RequestInit | undefined,
  ) => Response | Promise<Response> | undefined,
) {
  return vi.fn(async (url: string | URL, init?: RequestInit) => {
    const parsed = new URL(String(url));
    if (parsed.hostname !== 'api.congress.gov') {
      throw new Error(`unmocked fetch ${parsed.hostname}${parsed.pathname}`);
    }
    const custom = override ? await override(parsed.pathname, init) : undefined;
    if (custom) return custom;
    if (
      parsed.pathname === '/v3/house-vote/108/1/1' ||
      parsed.pathname === '/v3/house-vote/108/1/1/members'
    ) {
      return notFoundResponse('108');
    }
    if (
      parsed.pathname === '/v3/house-vote/119/1/9999' ||
      parsed.pathname === '/v3/house-vote/109/1/9999'
    ) {
      return notFoundResponse(parsed.pathname.split('/')[3] ?? '119');
    }
    if (parsed.pathname === '/v3/house-vote/109/1/100') {
      return jsonResponse({ houseRollCallVote: HOUSE_109_1_100 });
    }
    if (parsed.pathname === '/v3/house-vote/109/1/100/members') {
      return jsonResponse({
        houseRollCallVoteMemberVotes: { ...HOUSE_109_1_100, results: [HOUSE_109_MEMBER] },
      });
    }
    if (parsed.pathname === '/v3/house-vote/114/1/705') {
      return jsonResponse({ houseRollCallVote: HOUSE_114_1_705 });
    }
    if (parsed.pathname === '/v3/house-vote/114/1/705/members') {
      return jsonResponse({
        houseRollCallVoteMemberVotes: { ...HOUSE_114_1_705, results: [HOUSE_114_MEMBER] },
      });
    }
    throw new Error(`unmocked fetch ${parsed.hostname}${parsed.pathname}`);
  });
}

describe('rollVotesTool — House coverage and post-404 hint (issues #109, #136)', () => {
  let fetchMock: ReturnType<typeof houseCoverageFetch>;

  beforeEach(() => {
    vi.clearAllMocks();
    fetchMock = houseCoverageFetch();
    vi.stubGlobal('fetch', fetchMock);
    vi.mocked(getCongressApi).mockReturnValue(new CongressApiService());
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  const roll108 = { congress: 108, session: 1, voteNumber: 1 } as const;

  it.each([
    ['get', {}, '/v3/house-vote/108/1/1'],
    ['members', {}, '/v3/house-vote/108/1/1/members'],
    ['members', { stateCode: 'WA', limit: 5 }, '/v3/house-vote/108/1/1/members'],
  ] as const)(
    '%s %o for 108/1/1 asks Congress.gov once and rewraps 404 with coverage and Clerk XML hint',
    async (operation, extra, path) => {
      const result = await runToolContract(rollVotesTool, { operation, ...roll108, ...extra });
      const error = errorOf(result);
      expect(error.code).toBe(JsonRpcErrorCode.NotFound);
      expect(error.message).toBe(
        `House roll call vote 1 of the 108th Congress, session 1 is not on Congress.gov: ${HOUSE_COVERAGE}. A bill action that records the vote carries the House Clerk's vote XML in its recordedVotes entry.`,
      );
      expect(error.data).toMatchObject({ reason: 'not_found', ...roll108 });
      expect(error.data).not.toHaveProperty('cause');
      const hint = hintOf(error);
      expect(hint).toContain("congressgov_bill_lookup 'actions'");
      expect(hint).toContain('recordedVotes');
      expect(hint).toContain('clerk.house.gov/evs/{year}/roll{number}.xml');
      expect(hint).not.toMatch(/\blist\b/);

      const content = contentOf(result);
      expect(content).toContain(HOUSE_COVERAGE);
      expect(content).toContain('recordedVotes');
      expect(content).toContain(hint);
      expect(content).not.toContain('list or browse');
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(new URL(String(fetchMock.mock.calls[0]?.[0])).pathname).toBe(path);
    },
  );

  it('preserves the upstream NotFound error as cause when rewrapping 108/1/1', async () => {
    const ctx = createMockContext({ errors: rollVotesTool.errors });
    const input = rollVotesTool.input.parse({ operation: 'get', ...roll108 });
    let thrown: unknown;
    try {
      await rollVotesTool.handler(input, ctx);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(McpError);
    const mcpError = thrown as McpError;
    expect(mcpError.cause).toBeInstanceOf(McpError);
    expect((mcpError.cause as McpError).code).toBe(JsonRpcErrorCode.NotFound);
    expect(mcpError.data).not.toHaveProperty('cause');
  });

  it.each(['get', 'members'] as const)(
    'passes through HTTP 200 for 108/1/1 %s without intercepting',
    async (operation) => {
      const vote108 = { congress: 108, sessionNumber: 1, rollCallNumber: 1, result: 'Passed' };
      fetchMock = houseCoverageFetch((pathname) => {
        if (pathname === '/v3/house-vote/108/1/1')
          return jsonResponse({ houseRollCallVote: vote108 });
        if (pathname === '/v3/house-vote/108/1/1/members') {
          return jsonResponse({
            houseRollCallVoteMemberVotes: { ...vote108, results: [HOUSE_109_MEMBER] },
          });
        }
        return;
      });
      vi.stubGlobal('fetch', fetchMock);
      const result = await runToolContract(rollVotesTool, { operation, ...roll108 });
      const output = outputOf(result);
      expect(output.vote).toMatchObject({ congress: 108, rollCallNumber: 1, result: 'Passed' });
      expect(fetchMock).toHaveBeenCalledTimes(1);
    },
  );

  it('propagates HTTP 429 on 108/1/1 unchanged', async () => {
    fetchMock = houseCoverageFetch(
      () =>
        new Response(JSON.stringify({ error: { code: 'OVER_RATE_LIMIT' } }), {
          status: 429,
          headers: { 'content-type': 'application/json', 'retry-after': '12' },
        }),
    );
    vi.stubGlobal('fetch', fetchMock);
    const error = errorOf(await runToolContract(rollVotesTool, { operation: 'get', ...roll108 }));
    expect(error.code).toBe(JsonRpcErrorCode.RateLimited);
    expect(error.data).toMatchObject({ reason: 'rate_limited' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('propagates HTTP 503 on 108/1/1 unchanged', async () => {
    useFakeClock();
    fetchMock = houseCoverageFetch(() => new Response('Service Unavailable', { status: 503 }));
    vi.stubGlobal('fetch', fetchMock);
    const call = track(runToolContract(rollVotesTool, { operation: 'get', ...roll108 }));
    await vi.advanceTimersByTimeAsync(CLIENT_TIMEOUT_MS);
    const error = errorOf(call.state.value as ContractResult);
    expect(error.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
    expect(error.data).toMatchObject({ reason: 'upstream_error' });
  });

  it('propagates caller timeout on 108/1/1 unchanged', async () => {
    useFakeClock();
    fetchMock = houseCoverageFetch(
      (_pathname, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), {
            once: true,
          });
        }),
    );
    vi.stubGlobal('fetch', fetchMock);
    const call = track(runToolContract(rollVotesTool, { operation: 'members', ...roll108 }));
    await vi.advanceTimersByTimeAsync(CLIENT_TIMEOUT_MS);
    const error = errorOf(call.state.value as ContractResult);
    expect(error.code).toBe(JsonRpcErrorCode.Timeout);
    expect(error.data).toMatchObject({ reason: 'upstream_timeout' });
  });

  it('propagates caller cancellation on 108/1/1 unchanged', async () => {
    const controller = new AbortController();
    fetchMock = houseCoverageFetch(
      (_pathname, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), {
            once: true,
          });
          controller.abort(new DOMException('cancelled', 'AbortError'));
        }),
    );
    vi.stubGlobal('fetch', fetchMock);
    const ctx = createMockContext({ errors: rollVotesTool.errors, signal: controller.signal });
    const input = rollVotesTool.input.parse({ operation: 'get', ...roll108 });
    let thrown: unknown;
    try {
      await rollVotesTool.handler(input, ctx);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(McpError);
    expect((thrown as McpError).code).toBe(JsonRpcErrorCode.RequestCancelled);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['get', 109, 100, '/v3/house-vote/109/1/100', '202'],
    ['members', 109, 100, '/v3/house-vote/109/1/100/members', '202'],
    ['get', 114, 705, '/v3/house-vote/114/1/705', '2029'],
    ['members', 114, 705, '/v3/house-vote/114/1/705/members', '2029'],
  ] as const)(
    'retrieves %s for %i/1/%i directly in one upstream request',
    async (operation, congress, voteNumber, path, legislationNumber) => {
      const result = await runToolContract(rollVotesTool, {
        operation,
        congress,
        session: 1,
        voteNumber,
      });
      const output = outputOf(result);
      expect(output.vote).toMatchObject({
        congress,
        rollCallNumber: voteNumber,
        legislationNumber,
      });
      if (operation === 'members') expect(output.data).toHaveLength(1);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(new URL(String(fetchMock.mock.calls[0]?.[0])).pathname).toBe(path);
    },
  );

  it.each([
    [119, 'House roll call vote 9999 not found in the 119th Congress, session 1.'],
    [109, 'House roll call vote 9999 not found in the 109th Congress, session 1.'],
  ] as const)(
    'keeps the standard not_found message and list hint for %i/1/9999',
    async (congress, message) => {
      const error = errorOf(
        await runToolContract(rollVotesTool, {
          operation: 'get',
          congress,
          session: 1,
          voteNumber: 9999,
        }),
      );
      expect(error.code).toBe(JsonRpcErrorCode.NotFound);
      expect(error.message).toBe(message);
      expect(hintOf(error)).toMatch(/\blist\b/);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    },
  );
});

describe('rollVotesTool — parsed Senate identifiers on both surfaces (issue #133)', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const SENATE_AMENDMENT = readFileSync(
    new URL('../../../services/senate-lis/fixtures/vote-amendment.xml', import.meta.url),
    'utf8',
  );

  it('surfaces parsed identifiers on LIS list, get, and members without extra upstream requests', async () => {
    const upstream = senateSourcesFetch((url) => {
      const body = url.pathname.includes('/roll_call_lists/') ? LIS_MENU : SENATE_AMENDMENT;
      return new Response(body, { status: 200, headers: { 'content-type': 'text/xml' } });
    });
    vi.stubGlobal('fetch', upstream.fetch);
    vi.mocked(getSenateVoteService).mockReturnValue(new SenateVoteService());

    const listed = await runToolContract(rollVotesTool, {
      operation: 'list',
      chamber: 'senate',
      congress: 118,
      session: 2,
    });
    const rows = outputOf(listed).data ?? [];
    expect(rows.find((r) => r.voteNumber === 339)).toMatchObject({
      billType: 'hr',
      billNumber: 10545,
    });
    expect(rows.find((r) => r.voteNumber === 336)).toMatchObject({
      billType: 'hr',
      billNumber: 82,
      amendmentType: 'samdt',
      amendmentNumber: 3331,
    });
    expect(rows.find((r) => r.voteNumber === 1)).toMatchObject({ nominationNumber: 'PN1020' });
    const listText = contentOf(listed);
    expect(listText).toContain('**amendmentType:** samdt');
    expect(listText).toContain('**amendmentNumber:** 3331');
    expect(listText).toContain('**nominationNumber:** PN1020');

    const detail = await runToolContract(rollVotesTool, {
      operation: 'get',
      chamber: 'senate',
      congress: 118,
      session: 2,
      voteNumber: 336,
    });
    expect(outputOf(detail).vote).toMatchObject({
      billType: 'hr',
      billNumber: 82,
      amendmentType: 'samdt',
      amendmentNumber: 3331,
    });
    expect(contentOf(detail)).toContain('**amendmentType:** samdt');
    expect(contentOf(detail)).toContain('**billNumber:** 82');

    const members = await runToolContract(rollVotesTool, {
      operation: 'members',
      chamber: 'senate',
      congress: 118,
      session: 2,
      voteNumber: 336,
      limit: 2,
    });
    expect(outputOf(members).vote).toMatchObject({
      billType: 'hr',
      billNumber: 82,
      amendmentType: 'samdt',
      amendmentNumber: 3331,
    });
    expect(contentOf(members)).toContain('**amendmentNumber:** 3331');
    expect(upstream.hosts).toEqual({ 'www.senate.gov': 3, 'voteview.com': 1 });
  });

  it('surfaces billType/billNumber only on Voteview fallback and omits amendment/nomination IDs', async () => {
    const upstream = senateSourcesFetch();
    vi.stubGlobal('fetch', upstream.fetch);
    vi.mocked(getSenateVoteService).mockReturnValue(new SenateVoteService());

    const listed = await runToolContract(rollVotesTool, {
      operation: 'list',
      chamber: 'senate',
      congress: 119,
      session: 2,
    });
    const billRow = outputOf(listed).data?.find((r) => r.voteNumber === 254);
    expect(billRow).toMatchObject({ issue: 'HR9340', billType: 'hr', billNumber: 9340 });
    expect(contentOf(listed)).toContain('**billType:** hr');
    expect(contentOf(listed)).toContain('**billNumber:** 9340');

    const nomRow = outputOf(listed).data?.find((r) => r.voteNumber === 256);
    expect(nomRow).toMatchObject({ issue: 'PN1129' });
    expect(nomRow).not.toHaveProperty('nominationNumber');
    expect(upstream.hosts).toEqual({ 'www.senate.gov': 1, 'voteview.com': 3 });

    const detail = await runToolContract(rollVotesTool, {
      operation: 'get',
      chamber: 'senate',
      congress: 118,
      session: 2,
      voteNumber: 336,
    });
    expect(outputOf(detail).vote).toMatchObject({ issue: 'HR82', billType: 'hr', billNumber: 82 });
    expect(outputOf(detail).vote).not.toHaveProperty('amendmentType');
    expect(outputOf(detail).vote).not.toHaveProperty('amendmentNumber');
    expect(contentOf(detail)).toContain('**billType:** hr');
    expect(contentOf(detail)).toContain('**billNumber:** 82');

    const members = await runToolContract(rollVotesTool, {
      operation: 'members',
      chamber: 'senate',
      congress: 118,
      session: 2,
      voteNumber: 336,
      limit: 1,
    });
    expect(outputOf(members).vote).toMatchObject({ issue: 'HR82', billType: 'hr', billNumber: 82 });
    expect(outputOf(members).vote).not.toHaveProperty('amendmentType');
    expect(contentOf(members)).toContain('**billNumber:** 82');
    expect(upstream.hosts).toEqual({ 'www.senate.gov': 3, 'voteview.com': 6 });
  });
});

describe('rollVotesTool — matters of Senate votes on several at once (issue #149)', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  /** Trimmed captures: 116/1 vote 179 (20 joint resolutions en bloc) and 106/2 vote 199 (two amendments). */
  const LIS_FILES = new Map([
    ['vote_menu_116_1.xml', 'menu-116-1-en-bloc.xml'],
    ['vote_116_1_00179.xml', 'vote-116-1-en-bloc.xml'],
    ['vote_menu_106_2.xml', 'menu-106-2-measures.xml'],
    ['vote_106_2_00199.xml', 'vote-106-2-measures.xml'],
  ]);
  const lisServing = (url: URL) =>
    new Response(
      readFileSync(
        new URL(
          `../../../services/senate-lis/fixtures/${LIS_FILES.get(url.pathname.split('/').at(-1)!)}`,
          import.meta.url,
        ),
        'utf8',
      ),
      { status: 200, headers: { 'content-type': 'text/xml' } },
    );
  const SJRES = [27, 28, 29, 30, 31, 32, 33, 34, 35, 37, 39, 40, 41, 42, 43, 44, 45, 46, 47, 48];
  const IDENTIFIER_KEYS = [
    'billType',
    'billNumber',
    'amendmentType',
    'amendmentNumber',
    'nominationNumber',
  ];
  const senate = (args: {
    operation: 'list' | 'get' | 'members';
    congress: number;
    session: number;
    voteNumber?: number;
    limit?: number;
  }) => runToolContract(rollVotesTool, { chamber: 'senate', ...args });
  type RecordMatter = {
    document?: { name: string; title: string };
    amendment?: { number: string };
    billNumber?: number;
  };

  beforeEach(() => {
    vi.stubGlobal('fetch', senateSourcesFetch(lisServing).fetch);
    vi.mocked(getSenateVoteService).mockReturnValue(new SenateVoteService());
  });

  it('lists the twenty matters of 116/1 vote 179 on both surfaces of list, get, and members', async () => {
    const listed = await senate({ operation: 'list', congress: 116, session: 1 });
    const row = outputOf(listed).data!.find((r) => r.voteNumber === 179)!;
    expect(row).toMatchObject({ question: 'On the Joint Resolution', result: 'Passed' });
    const rowMatters = row.matters as Array<Record<string, unknown>>;
    expect(rowMatters.map((m) => [m.issue, m.billType, m.billNumber])).toEqual(
      SJRES.map((n) => [`S.J.Res. ${n}`, 'sjres', n]),
    );
    for (const key of IDENTIFIER_KEYS) expect(row).not.toHaveProperty(key);
    for (const other of outputOf(listed).data!.filter((r) => r.voteNumber !== 179)) {
      expect(other).not.toHaveProperty('matters');
    }
    const listText = contentOf(listed);
    expect(listText).toContain('### 2. Vote 179 — Passed\n**Question:** On the Joint Resolution\n');
    for (const n of SJRES) {
      expect(listText).toContain(`\n- S.J.Res. ${n} — billType: sjres, billNumber: ${n}\n`);
    }

    const detail = await senate({ operation: 'get', congress: 116, session: 1, voteNumber: 179 });
    const vote = outputOf(detail).vote!;
    const voteMatters = vote.matters as RecordMatter[];
    expect(voteMatters.map((m) => m.billNumber)).toEqual(SJRES.toReversed());
    for (const key of [...IDENTIFIER_KEYS, 'document', 'amendment']) {
      expect(vote).not.toHaveProperty(key);
    }
    const detailText = contentOf(detail);
    expect(detailText).toContain('\n**Matters** (20):\n');
    for (const matter of voteMatters) {
      expect(detailText).toContain(
        `\n- ${matter.document?.name} — ${matter.document?.title} — billType: sjres, billNumber: ${matter.billNumber}`,
      );
    }

    const members = await senate({
      operation: 'members',
      congress: 116,
      session: 1,
      voteNumber: 179,
      limit: 2,
    });
    expect(outputOf(members).vote!.matters).toEqual(voteMatters);
    const membersText = contentOf(members);
    expect(membersText.match(/\*\*Matters\*\* \(20\):/g)).toHaveLength(1);
    expect(membersText).not.toContain('**matters**');
  });

  it('lists the measures of 106/2 vote 199 on list and its amendments and bill on get', async () => {
    const listed = await senate({ operation: 'list', congress: 106, session: 2 });
    const row = outputOf(listed).data!.find((r) => r.voteNumber === 199)!;
    expect(row).toMatchObject({
      issue: 'H.R. 4810',
      question: 'On the Motion',
      result: 'Rejected',
    });
    expect(row.matters).toEqual([
      {
        measure: 'S.Amdt. 3864',
        billType: 'hr',
        billNumber: 4810,
        amendmentType: 'samdt',
        amendmentNumber: 3864,
      },
      {
        measure: 'S.Amdt. 3865',
        billType: 'hr',
        billNumber: 4810,
        amendmentType: 'samdt',
        amendmentNumber: 3865,
      },
    ]);
    expect(contentOf(listed)).toContain(
      '- S.Amdt. 3865 — billType: hr, billNumber: 4810, amendmentType: samdt, amendmentNumber: 3865',
    );

    const detail = await senate({ operation: 'get', congress: 106, session: 2, voteNumber: 199 });
    const matters = outputOf(detail).vote!.matters as RecordMatter[];
    expect(matters.map((m) => m.amendment?.number ?? m.document?.name)).toEqual([
      'S.Amdt. 3864',
      'S.Amdt. 3865',
      'H.R. 4810',
    ]);
    const detailText = contentOf(detail);
    expect(detailText).toContain('**Matters** (3):');
    expect(detailText).toContain('purpose: To strike sunset provision.');
    expect(detailText).toContain('- H.R. 4810 — A bill to provide for reconciliation');
  });

  it('carries no matters on votes Voteview serves', async () => {
    vi.stubGlobal('fetch', senateSourcesFetch().fetch);
    const results = [
      await senate({ operation: 'list', congress: 119, session: 2 }),
      await senate({ operation: 'get', congress: 118, session: 2, voteNumber: 336 }),
      await senate({ operation: 'members', congress: 118, session: 2, voteNumber: 336, limit: 1 }),
    ];
    for (const result of results) {
      const output = outputOf(result);
      expect(output.source).toMatchObject({ name: 'Voteview' });
      for (const record of [...(output.data ?? []), ...(output.vote ? [output.vote] : [])]) {
        expect(record).not.toHaveProperty('matters');
      }
      expect(contentOf(result)).not.toContain('**Matters**');
    }
  });

  it('names matters and what their absence on Voteview-served votes means in the description', () => {
    expect(rollVotesTool.description).toContain(
      "lists each in 'matters' with that matter's own identifiers",
    );
    expect(rollVotesTool.description).toContain(
      "a Voteview-served vote never carries 'matters' (its absence there does not mean the vote decided one matter)",
    );
    expect(rollVotesTool.description).not.toContain('en bloc votes omit all five');
  });
});

describe('rollVotesTool — the vote that broke a Senate tie', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  beforeEach(() => {
    /** 115/2 vote 274, a tie the Vice President broke (trimmed capture). */
    const lisServing = () =>
      new Response(
        readFileSync(
          new URL(
            '../../../services/senate-lis/fixtures/vote-115-2-tie-breaker.xml',
            import.meta.url,
          ),
          'utf8',
        ),
        { status: 200, headers: { 'content-type': 'text/xml' } },
      );
    vi.stubGlobal('fetch', senateSourcesFetch(lisServing).fetch);
    vi.mocked(getSenateVoteService).mockReturnValue(new SenateVoteService());
  });

  it('names who broke the tie on both surfaces of get and members', async () => {
    const vote = { chamber: 'senate', congress: 115, session: 2, voteNumber: 274 } as const;
    const detail = await runToolContract(rollVotesTool, { operation: 'get', ...vote });
    expect(outputOf(detail).vote!.tieBreaker).toEqual({ byWhom: 'Vice President', vote: 'Yea' });
    expect(contentOf(detail)).toContain('**Tie Breaker:** Vice President → Yea');

    const members = await runToolContract(rollVotesTool, {
      operation: 'members',
      ...vote,
      limit: 1,
    });
    expect(outputOf(members).vote!.tieBreaker).toEqual({ byWhom: 'Vice President', vote: 'Yea' });
    expect(contentOf(members).match(/Vice President → Yea/g)).toHaveLength(1);
  });
});

describe('rollVotesTool — description', () => {
  it('names the Voteview fallback and the hand-off to congressgov_amendment_lookup', () => {
    expect(rollVotesTool.description).toContain("answered from Voteview's published vote files");
    expect(rollVotesTool.description).toContain(
      "A House vote on an amendment carries amendmentType and amendmentNumber; pass them, with congress, to congressgov_amendment_lookup for the amendment's sponsor, actions, cosponsors, and text.",
    );
    for (const token of [
      'billType',
      'billNumber',
      'amendmentType',
      'amendmentNumber',
      'nominationNumber',
      'congressgov_senate_nominations',
      'Voteview',
      'nominateDim1',
      'nominateDim2',
      'liberal (negative)',
      'conservative (positive)',
      'career-wide',
      'party tenure',
      'shift as votes are added',
    ]) {
      expect(rollVotesTool.description).toContain(token);
    }
    expect((rollVotesTool.errors ?? []).map((entry) => entry.reason)).not.toContain(
      'unsupported_filter',
    );
  });

  it('says which Senate votes carry none of the parsed identifiers', () => {
    /** A motion on a measure ("On the Motion to Table" on S.Res. 66) carries its identifiers. */
    expect(rollVotesTool.description).toContain(
      'treaties and votes that name no measure (such as a motion to adjourn) omit all five',
    );
    expect(rollVotesTool.description).not.toContain('treaties and motions omit all five');
  });
});

describe('rollVotesTool — Senate bioguideId enrichment, filtering, and scoreSource (issues #134, #145)', () => {
  const HEADER =
    'congress,chamber,icpsr,state_abbrev,party_code,bioname,bioguide_id,nominate_dim1,nominate_dim2';
  const SCORE_SOURCE = {
    name: 'Voteview',
    url: 'https://voteview.com/',
    citation: VOTEVIEW_CITATION,
  };
  const VOTE_XML = (membersXml: string, congress = 119, session = 1, voteNumber = 363) =>
    `<?xml version="1.0" encoding="UTF-8"?><roll_call_vote><congress>${congress}</congress><session>${session}</session><vote_number>${voteNumber}</vote_number><count><yeas>1</yeas><nays>1</nays><present>0</present><absent>0</absent></count><members>${membersXml}</members></roll_call_vote>`;
  const MEMBER_XML = (
    first: string,
    last: string,
    party: string,
    state: string,
    cast: string,
    id: string,
  ) =>
    `<member><member_full>${last} (${party}-${state})</member_full><last_name>${last}</last_name><first_name>${first}</first_name><party>${party}</party><state>${state}</state><vote_cast>${cast}</vote_cast><lis_member_id>${id}</lis_member_id></member>`;

  function setup(lisBody: string, membersCsv: string | (() => Response)) {
    const hosts: Record<string, number> = {};
    const fetch = vi.fn(async (url: string | URL) => {
      const parsed = new URL(String(url));
      hosts[parsed.hostname] = (hosts[parsed.hostname] ?? 0) + 1;
      if (parsed.hostname === 'www.senate.gov') {
        return new Response(lisBody, { status: 200, headers: { 'content-type': 'text/xml' } });
      }
      if (parsed.hostname === 'voteview.com' && parsed.pathname.includes('/members/')) {
        return typeof membersCsv === 'string'
          ? new Response(membersCsv, { status: 200, headers: { 'content-type': 'text/csv' } })
          : membersCsv();
      }
      throw new Error(`unrouted request ${parsed.hostname}${parsed.pathname}`);
    });
    vi.stubGlobal('fetch', fetch);
    vi.mocked(getSenateVoteService).mockReturnValue(new SenateVoteService());
    return { fetch, hosts };
  }

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('rejects malformed bioguideId before calling any upstream, and ignores bioguideId on Senate get with 0 Voteview requests', async () => {
    const { fetch, hosts } = setup(LIS_MENU, HEADER);
    const bad = await runToolContract(rollVotesTool, {
      operation: 'members',
      chamber: 'senate',
      congress: 119,
      session: 1,
      voteNumber: 363,
      bioguideId: 'BAD',
    });
    expect(bad.isError).toBe(true);
    expect(fetch).not.toHaveBeenCalled();

    const run = setup(SENATE_CLOTURE, HEADER);
    const res = await runToolContract(rollVotesTool, {
      operation: 'get',
      chamber: 'senate',
      congress: 118,
      session: 2,
      bioguideId: 'T000476',
      voteNumber: 1,
    });
    expect(outputOf(res).notice).toBe("'get' does not use bioguideId, so it was ignored.");
    expect(outputOf(res)).not.toHaveProperty('scoreSource');
    expect(run.hosts).toEqual({ 'www.senate.gov': 1 });
    expect(hosts).toEqual({});
  });

  it('emits exactly one combined notice and omits scoreSource on unfiltered LIS unavailability (including blank bioguideId)', async () => {
    useFakeClock();
    const xml = VOTE_XML(MEMBER_XML('Thomas', 'Tillis', 'R', 'NC', 'Nay', 'S384'));
    setup(xml, () => new Response('Service Unavailable', { status: 503 }));

    const pending = runToolContract(rollVotesTool, {
      operation: 'members',
      chamber: 'senate',
      congress: 119,
      session: 1,
      voteNumber: 363,
      bioguideId: '',
    });
    await vi.runAllTimersAsync();
    const result = await pending;
    const output = outputOf(result);
    expect(output.data).toHaveLength(1);
    expect(output.data?.[0]).not.toHaveProperty('bioguideId');
    expect(output).not.toHaveProperty('memberEnrichmentUnavailable');
    expect(output).not.toHaveProperty('source');
    expect(output).not.toHaveProperty('scoreSource');
    expect(output.notice).toContain('bioguideId');
    expect(output.notice).toContain('DW-NOMINATE scores');
    expect(output.notice?.split('. ').filter(Boolean)).toHaveLength(1);
    expect(contentOf(result)).toContain('bioguideId');
    expect(contentOf(result)).toContain('DW-NOMINATE scores');
    expect(contentOf(result)).not.toContain('**Score source:**');
  });

  it('degrades stateCode-only LIS members (without bioguideId) instead of failing closed', async () => {
    useFakeClock();
    const xml = VOTE_XML(MEMBER_XML('Thomas', 'Tillis', 'R', 'NC', 'Nay', 'S384'));
    setup(xml, () => new Response('Service Unavailable', { status: 503 }));
    const pending = runToolContract(rollVotesTool, {
      operation: 'members',
      chamber: 'senate',
      congress: 119,
      session: 1,
      voteNumber: 363,
      stateCode: 'NC',
    });
    await vi.runAllTimersAsync();
    const output = outputOf(await pending);
    expect(output.data).toHaveLength(1);
    expect(output.data?.[0]?.lastName).toBe('Tillis');
    expect(output.notice).toContain('DW-NOMINATE scores');
    expect(output).not.toHaveProperty('scoreSource');
  });

  it('fails closed on filtered bioguideId LIS unavailability without leaking static/data/out', async () => {
    const xml = VOTE_XML(MEMBER_XML('Thomas', 'Tillis', 'R', 'NC', 'Nay', 'S384'));
    setup(xml, () => new Response('Not Found', { status: 404 }));

    const result404 = await runToolContract(rollVotesTool, {
      operation: 'members',
      chamber: 'senate',
      congress: 120,
      session: 1,
      voteNumber: 1,
      bioguideId: 'T000476',
    });
    const error404 = errorOf(result404);
    expect(error404.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
    expect(error404.data).toMatchObject({ reason: 'upstream_error', retryable: false });
    expect(error404.message).toContain("Voteview's members file");
    expect(hintOf(error404)).toContain('stateCode');
    expect(contentOf(result404)).toContain('stateCode');
    expect(contentOf(result404)).not.toContain('static/data/out');

    setup(xml, () => retryAfterResponse(429, 25));
    const result429 = await runToolContract(rollVotesTool, {
      operation: 'members',
      chamber: 'senate',
      congress: 119,
      session: 1,
      voteNumber: 363,
      bioguideId: 'T000476',
    });
    const error429 = errorOf(result429);
    expect(error429.code).toBe(JsonRpcErrorCode.RateLimited);
    expect(error429.message).toContain(', Retry-After 25 s');
    expect(error429.data).toMatchObject({ reason: 'rate_limited', retryAfter: 25 });
    expect(hintOf(error429)).toContain('stateCode');
    expect(contentOf(result429)).toContain('(reason rate_limited · retryable · retry after 25 s)');
  });

  it.each([
    [
      1,
      '1 position on this roll call could not be matched to a bioguideId; try filtering by stateCode instead.',
    ],
    [
      2,
      '2 positions on this roll call could not be matched to a bioguideId; try filtering by stateCode instead.',
    ],
  ] as const)(
    'appends unmatchedCount (%i) hint when bioguideId matches 0 rows and unfiltered rows lack bioguideId',
    async (unmatched, expectedSentence) => {
      const extras = Array.from({ length: unmatched }, (_, i) =>
        MEMBER_XML(`Jane${i}`, `Mystery${i}`, 'D', 'CA', 'Yea', `S90${i}`),
      ).join('');
      const xml = VOTE_XML(MEMBER_XML('Thomas', 'Tillis', 'R', 'NC', 'Nay', 'S384') + extras);
      const csv = [
        HEADER,
        '119,Senate,41504,NC,200,"TILLIS, Thomas Roland (Thom)",T000476,0.388,-0.118',
      ].join('\n');
      setup(xml, csv);

      const zero = await runToolContract(rollVotesTool, {
        operation: 'members',
        chamber: 'senate',
        congress: 119,
        session: 1,
        voteNumber: 363,
        bioguideId: 'Z000000',
      });
      const zeroOut = outputOf(zero);
      expect(zeroOut.data).toEqual([]);
      expect(zeroOut.pagination).toEqual({ count: 0, nextOffset: null });
      expect(zeroOut).not.toHaveProperty('scoreSource');
      expect(zeroOut.notice).toContain(expectedSentence);

      /** When bioguideId matches a row, no notice is emitted despite other unmatched rows. */
      const hit = await runToolContract(rollVotesTool, {
        operation: 'members',
        chamber: 'senate',
        congress: 119,
        session: 1,
        voteNumber: 363,
        bioguideId: 't000476',
      });
      const hitOut = outputOf(hit);
      expect(hitOut.data).toHaveLength(1);
      expect(hitOut.data?.[0]).toMatchObject({
        lastName: 'Tillis',
        voteCast: 'Nay',
        bioguideId: 'T000476',
      });
      expect(hitOut.notice).toBeUndefined();
      expect(hitOut.scoreSource).toEqual(SCORE_SOURCE);
    },
  );

  it('omits the unmatchedCount sentence when all rows have bioguideId and emits scoreSource only when a returned row has a score', async () => {
    const xml = VOTE_XML(
      MEMBER_XML('Dean', 'Barkley', 'I', 'MN', 'Yea', 'S280') +
        MEMBER_XML('Zero', 'Center', 'I', 'ME', 'Nay', 'S281'),
      107,
      2,
      250,
    );
    const csv = [
      HEADER,
      '107,Senate,40106,MN,328,"BARKLEY, Dean",B001237,,',
      '107,Senate,40107,ME,328,"CENTER, Zero",C000001,0,',
    ].join('\n');
    setup(xml, csv);

    /** Unscored-only filtered result omits scoreSource and emits no unavailable notice. */
    const unscored = await runToolContract(rollVotesTool, {
      operation: 'members',
      chamber: 'senate',
      congress: 107,
      session: 2,
      voteNumber: 250,
      bioguideId: 'B001237',
    });
    const unscoredOut = outputOf(unscored);
    expect(unscoredOut.data?.[0]).toMatchObject({ bioguideId: 'B001237' });
    expect(unscoredOut.data?.[0]).not.toHaveProperty('nominateDim1');
    expect(unscoredOut).not.toHaveProperty('scoreSource');
    expect(unscoredOut.notice).toBeUndefined();
    expect(contentOf(unscored)).not.toContain('**Score source:**');
    expect(contentOf(unscored)).not.toContain('undefined');

    /** Zero is a valid score and triggers scoreSource. */
    const zeroScore = await runToolContract(rollVotesTool, {
      operation: 'members',
      chamber: 'senate',
      congress: 107,
      session: 2,
      voteNumber: 250,
      bioguideId: 'C000001',
    });
    const zeroOut = outputOf(zeroScore);
    expect(zeroOut.data?.[0]).toMatchObject({ bioguideId: 'C000001', nominateDim1: 0 });
    expect(zeroOut.scoreSource).toEqual(SCORE_SOURCE);
    expect(contentOf(zeroScore)).toContain('nominateDim1: 0');
    expect(contentOf(zeroScore)).toContain('**Score source:** DW-NOMINATE scores from Voteview');

    /** Zero-match with 0 unmatched rows emits the standard no-match notice only. */
    const miss = await runToolContract(rollVotesTool, {
      operation: 'members',
      chamber: 'senate',
      congress: 107,
      session: 2,
      voteNumber: 250,
      bioguideId: 'Z999999',
    });
    expect(outputOf(miss).notice).not.toContain('could not be matched');
    expect(outputOf(miss)).not.toHaveProperty('scoreSource');

    /** Past-end page omits scoreSource even though the roster contains a scored row. */
    const pastEnd = await runToolContract(rollVotesTool, {
      operation: 'members',
      chamber: 'senate',
      congress: 107,
      session: 2,
      voteNumber: 250,
      offset: 5,
    });
    expect(outputOf(pastEnd).data).toEqual([]);
    expect(outputOf(pastEnd)).not.toHaveProperty('scoreSource');
  });

  it('finds Carol Moseley-Braun by bioguideId on an LIS-served roster, though Voteview spells her surname without the hyphen (issue #156)', async () => {
    /** Her row and Paul Simon's, trimmed from live senate.gov vote_103_1_00020.xml and Voteview's S103_members.csv (2026-12-17). */
    const xml = VOTE_XML(
      MEMBER_XML('Carol', 'Moseley-Braun', 'D', 'IL', 'Yea', 'S226') +
        MEMBER_XML('Paul', 'Simon', 'D', 'IL', 'Yea', 'S175'),
      103,
      1,
      20,
    );
    const csv = [
      'congress,chamber,icpsr,state_icpsr,district_code,state_abbrev,party_code,occupancy,last_means,bioname,bioguide_id,born,died,nominate_dim1,nominate_dim2,nominate_log_likelihood,nominate_geo_mean_probability,nominate_number_of_votes,nominate_number_of_errors,conditional,nokken_poole_dim1,nokken_poole_dim2',
      '103,Senate,14275,21,0.0,IL,100,0,0,"SIMON, Paul Martin",S000423,1928,2003.0,-0.397,-0.224,-146.21394,0.795,638,62,,-0.436,-0.573',
      '103,Senate,49303,21,0.0,IL,100,0,0,"MOSELEY BRAUN, Carol",M001025,1947,,-0.335,-0.504,-124.41004,0.823,637,48,,-0.382,-0.392',
    ].join('\n');
    const { hosts } = setup(xml, csv);

    const result = await runToolContract(rollVotesTool, {
      operation: 'members',
      chamber: 'senate',
      congress: 103,
      session: 1,
      voteNumber: 20,
      bioguideId: 'M001025',
    });
    const output = outputOf(result);
    expect(output.pagination).toEqual({ count: 1, nextOffset: null });
    expect(output.data).toEqual([
      expect.objectContaining({
        lastName: 'Moseley-Braun',
        lisMemberId: 'S226',
        voteCast: 'Yea',
        bioguideId: 'M001025',
        nominateDim1: -0.335,
        nominateDim2: -0.504,
      }),
    ]);
    expect(output.notice).toBeUndefined();
    expect(output.scoreSource).toEqual(SCORE_SOURCE);
    expect(output).not.toHaveProperty('source');
    const content = contentOf(result);
    expect(content).toContain(
      '- Moseley-Braun (D-IL) → Yea — firstName: Carol, lisMemberId: S226, bioguideId: M001025, nominateDim1: -0.335, nominateDim2: -0.504',
    );
    expect(content).toContain('**Score source:** DW-NOMINATE scores from Voteview');
    expect(hosts).toEqual({ 'www.senate.gov': 1, 'voteview.com': 1 });
  });
});

describe('rollVotesTool — rollCallNumber and rollNumber aliases (issue #162)', () => {
  const mockApi = { listVotes: vi.fn(), getVote: vi.fn(), getVoteMembers: vi.fn() };
  const mockSenate = { listVotes: vi.fn(), getVote: vi.fn(), getVoteMembers: vi.fn() };

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getCongressApi).mockReturnValue(mockApi as never);
    vi.mocked(getSenateVoteService).mockReturnValue(mockSenate as never);
    mockApi.getVote.mockResolvedValue({ vote: { rollCallNumber: 145, result: 'Passed' } });
    mockApi.getVoteMembers.mockResolvedValue({
      data: [{ bioguideId: 'J000298', voteCast: 'Nay' }],
      vote: { rollCallNumber: 145 },
      pagination: { count: 1, nextOffset: null },
    });
    mockSenate.getVote.mockResolvedValue({
      chamber: 'senate',
      vote: { chamber: 'senate', voteNumber: 5, voteResult: 'Agreed to' },
    });
    mockSenate.getVoteMembers.mockResolvedValue({
      chamber: 'senate',
      data: [{ chamber: 'senate', memberFull: 'Murkowski (R-AK)', voteCast: 'Yea' }],
      vote: { chamber: 'senate', voteNumber: 5 },
      pagination: { count: 1, nextOffset: null },
    });
  });

  it.each([
    ['house', 'get', 'rollCallNumber', 145],
    ['house', 'get', 'rollNumber', 145],
    ['house', 'get', 'roll_call_number', 145],
    ['house', 'get', 'roll_number', 145],
    ['house', 'members', 'rollCallNumber', 145],
    ['house', 'members', 'rollNumber', 145],
    ['house', 'members', 'roll_call_number', 145],
    ['house', 'members', 'roll_number', 145],
    ['senate', 'get', 'rollCallNumber', 5],
    ['senate', 'get', 'rollNumber', 5],
    ['senate', 'get', 'roll_call_number', 5],
    ['senate', 'get', 'roll_number', 5],
    ['senate', 'members', 'rollCallNumber', 5],
    ['senate', 'members', 'rollNumber', 5],
    ['senate', 'members', 'roll_call_number', 5],
    ['senate', 'members', 'roll_number', 5],
  ] as const)('%s %s accepts %s=%i', async (chamber, operation, alias, num) => {
    const result = await runToolContract(rollVotesTool, {
      operation,
      chamber,
      congress: 119,
      session: 1,
      [alias]: num,
    } as never);
    expect(result.isError).toBeFalsy();
    if (chamber === 'house') {
      const fn = operation === 'get' ? mockApi.getVote : mockApi.getVoteMembers;
      expect(fn).toHaveBeenCalledWith(
        expect.objectContaining({ congress: 119, session: 1, voteNumber: num }),
        expect.anything(),
      );
    } else {
      const fn = operation === 'get' ? mockSenate.getVote : mockSenate.getVoteMembers;
      expect(fn).toHaveBeenCalledWith(
        expect.objectContaining({ congress: 119, session: 1, voteNumber: num }),
        expect.anything(),
      );
    }
  });

  it.each([
    ['house', 'rollCallNumber'],
    ['house', 'rollNumber'],
    ['house', 'roll_call_number'],
    ['house', 'roll_number'],
    ['senate', 'rollCallNumber'],
    ['senate', 'rollNumber'],
  ] as const)(
    '%s list rejects %s as incompatible_identity (field: voteNumber) before any upstream call',
    async (chamber, alias) => {
      const result = await runToolContract(rollVotesTool, {
        operation: 'list',
        chamber,
        congress: 119,
        session: 1,
        [alias]: 145,
      } as never);
      const err = errorOf(result);
      expect(err.code).toBe(JsonRpcErrorCode.ValidationError);
      expect(err.data).toMatchObject({
        reason: 'incompatible_identity',
        field: 'voteNumber',
        operation: 'list',
      });
      expect(mockApi.listVotes).not.toHaveBeenCalled();
      expect(mockSenate.listVotes).not.toHaveBeenCalled();
    },
  );

  it.each([
    ['rollCallNumber beside voteNumber', { voteNumber: 145, rollCallNumber: 145 }],
    ['rollNumber beside voteNumber', { voteNumber: 145, rollNumber: 145 }],
    ['rollCallNumber beside rollNumber', { rollCallNumber: 145, rollNumber: 145 }],
  ] as const)('rejects collision (%s) with -32602 and alias hint', async (_label, extra) => {
    const result = await runToolContract(rollVotesTool, {
      operation: 'get',
      chamber: 'house',
      congress: 119,
      session: 1,
      ...extra,
    } as never);
    const err = errorOf(result);
    expect(err.code).toBe(JsonRpcErrorCode.InvalidParams);
    expect(err.message + JSON.stringify(err.data)).toMatch(/alias|voteNumber|one of them/i);
    expect(mockApi.getVote).not.toHaveBeenCalled();
  });

  it('keeps advertised inputSchema free of rollCallNumber and rollNumber', () => {
    const json = z.toJSONSchema(rollVotesTool.input, { io: 'input' }) as {
      properties: Record<string, unknown>;
    };
    expect(json.properties).toHaveProperty('voteNumber');
    expect(json.properties).not.toHaveProperty('rollCallNumber');
    expect(json.properties).not.toHaveProperty('rollNumber');
  });
});

describe('rollVotesTool — House list question/title enrichment (issue #166)', () => {
  const FIXTURE_DIR_2026 = new URL(
    '../../../services/senate-lis/fixtures/voteview-2026-12-28/',
    import.meta.url,
  );
  const fixture2026 = (name: string) => readFileSync(new URL(name, FIXTURE_DIR_2026), 'utf8');
  const H119_ROLLCALLS = fixture2026('H119_rollcalls.csv');

  const SESSION1_ROWS = [
    {
      congress: 119,
      identifier: 119120251,
      result: 'Passed',
      rollCallNumber: 1,
      sessionNumber: 1,
      startDate: '2025-01-03T12:00:00-05:00',
      voteType: 'Quorum',
    },
    {
      congress: 119,
      identifier: 119120252,
      result: 'Elected Speaker Name',
      rollCallNumber: 2,
      sessionNumber: 1,
      startDate: '2025-01-03T14:33:00-05:00',
      voteType: 'Yea-and-Nay',
    },
    {
      congress: 119,
      identifier: 11912025141,
      legislationNumber: '436',
      legislationType: 'HRES',
      result: 'Passed',
      rollCallNumber: 141,
      sessionNumber: 1,
      voteType: 'Yea-and-Nay',
    },
    {
      congress: 119,
      identifier: 11912025142,
      legislationNumber: '436',
      legislationType: 'HRES',
      result: 'Passed',
      rollCallNumber: 142,
      sessionNumber: 1,
      voteType: 'Recorded Vote',
    },
    {
      congress: 119,
      identifier: 11912025144,
      legislationNumber: '1',
      legislationType: 'HR',
      result: 'Failed',
      rollCallNumber: 144,
      sessionNumber: 1,
      voteType: 'Yea-and-Nay',
    },
    {
      congress: 119,
      identifier: 11912025145,
      legislationNumber: '1',
      legislationType: 'HR',
      result: 'Passed',
      rollCallNumber: 145,
      sessionNumber: 1,
      voteType: 'Yea-and-Nay',
    },
  ];

  const SESSION2_ROWS = [
    {
      congress: 119,
      rollCallNumber: 1,
      sessionNumber: 2,
      result: 'Passed',
      voteType: 'Quorum',
    },
    {
      congress: 119,
      rollCallNumber: 95,
      sessionNumber: 2,
      legislationType: 'HJRES',
      legislationNumber: '139',
      result: 'Failed',
      voteType: '2/3 Yea-And-Nay',
    },
    {
      congress: 119,
      rollCallNumber: 96,
      sessionNumber: 2,
      legislationType: 'HR',
      legislationNumber: '4638',
      result: 'Passed',
      voteType: 'Yea-and-Nay',
    },
    {
      congress: 119,
      rollCallNumber: 144,
      sessionNumber: 2,
      amendmentNumber: '181',
      amendmentType: 'HAMDT',
      result: 'Failed',
      voteType: 'Recorded Vote',
    },
    {
      congress: 119,
      rollCallNumber: 383,
      sessionNumber: 2,
      legislationType: 'HR',
      legislationNumber: '6504',
      result: 'Failed',
      voteType: '2/3 Yea-And-Nay',
    },
  ];

  function setupHouse(
    rows: Array<Record<string, unknown>>,
    voteviewResponder: (url: URL, init?: RequestInit) => Promise<Response> | Response,
  ) {
    const requests: URL[] = [];
    const fetch = vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      requests.push(url);
      if (url.hostname === 'api.congress.gov') {
        const offset = Number(url.searchParams.get('offset') ?? 0);
        const limit = Number(url.searchParams.get('limit') ?? 250);
        return jsonResponse({
          houseRollCallVotes: rows.slice(offset, offset + limit),
          pagination: {
            count: rows.length,
            ...(offset + limit < rows.length
              ? { next: `${url.origin}${url.pathname}?offset=${offset + limit}&limit=${limit}` }
              : {}),
          },
        });
      }
      if (url.hostname === 'voteview.com') {
        return voteviewResponder(url, init);
      }
      throw new Error(`unrouted request ${url.href}`);
    });
    vi.stubGlobal('fetch', fetch);
    vi.mocked(getCongressApi).mockReturnValue(new CongressApiService());
    const source = new VoteviewSource();
    vi.mocked(getVoteviewSource).mockReturnValue(source);
    return {
      fetch,
      requests,
      source,
      voteviewUrls: () =>
        requests.filter((u) => u.hostname === 'voteview.com').map((u) => u.pathname),
    };
  }

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('enriches House list with question/title from H{congress}_rollcalls.csv only, omitting blanks and quorum lag notices', async () => {
    const { voteviewUrls } = setupHouse(
      SESSION1_ROWS,
      () => new Response(H119_ROLLCALLS, { status: 200 }),
    );

    const res = await runToolContract(rollVotesTool, {
      operation: 'list',
      chamber: 'house',
      congress: 119,
      session: 1,
      order: 'recent',
      limit: 10,
    });
    const out = outputOf(res) as VoteOutput & { enrichmentSource?: unknown };
    expect(voteviewUrls()).toEqual(['/static/data/out/rollcalls/H119_rollcalls.csv']);

    const byRoll = new Map(out.data?.map((r) => [r.rollCallNumber, r]));
    expect(byRoll.get(145)).toMatchObject({
      question: 'On Passage',
      title: 'One Big Beautiful Act',
    });
    expect(byRoll.get(144)).toMatchObject({
      question: 'On Motion to Recommit',
      title: 'One Big Beautiful Act',
    });
    expect(byRoll.get(142)?.question).toBe('On Agreeing to the Resolution');
    expect(byRoll.get(141)?.question).toBe('On Ordering the Previous Question');
    /** Speaker election (roll 2) has question and omits blank vote_desc. */
    expect(byRoll.get(2)?.question).toBe('Election of the Speaker');
    expect(byRoll.get(2)).not.toHaveProperty('title');
    /** Quorum call (roll 1) omits question/title with NO lag notice. */
    expect(byRoll.get(1)).not.toHaveProperty('question');
    expect(byRoll.get(1)).not.toHaveProperty('title');
    expect(out.notice).toBeUndefined();
    expect(out).not.toHaveProperty('source');
    expect(out.enrichmentSource).toMatchObject({
      name: 'Voteview',
      congress: 119,
      latestVote: { session: 2, voteNumber: 383, date: '2026-12-21' },
    });

    const text = contentOf(res);
    expect(text).toContain('**Question:** On Motion to Recommit');
    expect(text).toContain('**Question:** On Passage');
    expect(text).toContain('One Big Beautiful Act');
    expect(text).toContain('**Enrichment source:** Voteview');
    expect(text).not.toContain('**question:**');
    expect(text).not.toContain('**title:**');
  });

  it('omits blank vote_desc (119/2 roll 144), emits lag notice only for non-quorum rolls after latestVote, and skips enrichmentSource on quorum-only pages', async () => {
    const withLagAndLateQuorum = [
      ...SESSION2_ROWS,
      {
        congress: 119,
        rollCallNumber: 384,
        sessionNumber: 2,
        result: 'Passed',
        voteType: 'Quorum',
      },
      {
        congress: 119,
        rollCallNumber: 385,
        sessionNumber: 2,
        result: 'Passed',
        voteType: 'Yea-and-Nay',
      },
    ];
    setupHouse(withLagAndLateQuorum, () => new Response(H119_ROLLCALLS, { status: 200 }));

    const res = await runToolContract(rollVotesTool, {
      operation: 'list',
      chamber: 'house',
      congress: 119,
      session: 2,
      order: 'recent',
      limit: 10,
    });
    const out = outputOf(res) as VoteOutput & { enrichmentSource?: unknown };
    const byRoll = new Map(out.data?.map((r) => [r.rollCallNumber, r]));
    expect(byRoll.get(144)?.question).toBe('On Agreeing to the Amendment');
    expect(byRoll.get(144)).not.toHaveProperty('title');
    /** Only roll 385 (non-Quorum strictly after 2/383) triggers the lag notice; Quorum rolls 1 and 384 do not. */
    expect(out.notice).toContain('1 returned roll postdates');
    expect(out.notice).toContain('session 2 vote 383, 2026-12-21');
    expect(out.enrichmentSource).toBeDefined();

    /** Quorum-only page (roll 1 alone): no row enriched -> omit enrichmentSource and emit no lag notice. */
    const quorumOnly = await runToolContract(rollVotesTool, {
      operation: 'list',
      chamber: 'house',
      congress: 119,
      session: 2,
      order: 'oldest',
      limit: 1,
    });
    const qOut = outputOf(quorumOnly) as VoteOutput & { enrichmentSource?: unknown };
    expect(qOut.data).toHaveLength(1);
    expect(qOut.data?.[0]?.rollCallNumber).toBe(1);
    expect(qOut.enrichmentSource).toBeUndefined();
    expect(qOut.notice).toBeUndefined();
    expect(contentOf(quorumOnly)).not.toContain('**Enrichment source:**');
  });

  it('makes 0 Voteview requests on empty sessions (including House < 109) and past-end pages', async () => {
    const empty = setupHouse([], () => new Response(H119_ROLLCALLS, { status: 200 }));
    await runToolContract(rollVotesTool, {
      operation: 'list',
      chamber: 'house',
      congress: 108,
      session: 1,
    });
    expect(empty.voteviewUrls()).toEqual([]);

    const pastEnd = setupHouse(SESSION1_ROWS, () => new Response(H119_ROLLCALLS, { status: 200 }));
    const pastRes = await runToolContract(rollVotesTool, {
      operation: 'list',
      chamber: 'house',
      congress: 119,
      session: 1,
      offset: 100,
    });
    expect(outputOf(pastRes).data).toEqual([]);
    expect(outputOf(pastRes).pagination).toEqual({ count: SESSION1_ROWS.length, nextOffset: null });
    expect(pastEnd.voteviewUrls()).toEqual([]);
  });

  it.each([
    ['404', () => new Response('Not Found', { status: 404 }), 'unavailable'],
    ['429', () => retryAfterResponse(429, 30), 'rate-limited'],
    ['503', () => new Response('Service Unavailable', { status: 503 }), 'unavailable'],
    ['malformed CSV', () => new Response('<html>not csv</html>', { status: 200 }), 'unavailable'],
  ] as const)(
    'degrades with one clear notice and omits enrichmentSource on Voteview %s',
    async (_label, respond, noticeWord) => {
      useFakeClock();
      setupHouse(SESSION1_ROWS.slice(-2), () => respond());
      const pending = runToolContract(rollVotesTool, {
        operation: 'list',
        chamber: 'house',
        congress: 119,
        session: 1,
      });
      await vi.runAllTimersAsync();
      const res = await pending;
      const out = outputOf(res) as VoteOutput & { enrichmentSource?: unknown };
      expect(out.data).toHaveLength(2);
      expect(out.enrichmentSource).toBeUndefined();
      expect(out.notice).toContain(noticeWord);
      expect(out.notice?.split('. ').filter(Boolean)).toHaveLength(1);
    },
  );

  it('caps optional wait at 5 s and degrades on timeout, while rethrowing caller RequestCancelled', async () => {
    useFakeClock();
    setupHouse(
      SESSION1_ROWS.slice(-2),
      (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), {
            once: true,
          });
        }),
    );

    const start = Date.now();
    const timed = track(
      runToolContract(rollVotesTool, {
        operation: 'list',
        chamber: 'house',
        congress: 119,
        session: 1,
      }),
    );
    await vi.advanceTimersByTimeAsync(5_000);
    expect((timed.state.settledAt as number) - start).toBe(5_000);
    const out = outputOf(timed.state.value as ContractResult) as VoteOutput & {
      enrichmentSource?: unknown;
    };
    expect(out.data).toHaveLength(2);
    expect(out.enrichmentSource).toBeUndefined();
    expect(out.notice).toContain('did not arrive in time');

    /** Caller cancellation during optional Voteview wait rethrows RequestCancelled instead of degrading. */
    const controller = new AbortController();
    const cancelled = runToolContract(
      rollVotesTool,
      { operation: 'list', chamber: 'house', congress: 119, session: 1 },
      { context: { signal: controller.signal } },
    );
    await vi.advanceTimersByTimeAsync(1_000);
    controller.abort();
    const err = errorOf(await cancelled);
    expect(err.code).toBe(JsonRpcErrorCode.RequestCancelled);
  });
});

describe('rollVotesTool — list member positions and againstParty in both chambers (issue #165)', () => {
  const FIXTURE_DIR_2026 = new URL(
    '../../../services/senate-lis/fixtures/voteview-2026-12-28/',
    import.meta.url,
  );
  const fixture2026 = (name: string) => readFileSync(new URL(name, FIXTURE_DIR_2026), 'utf8');
  const FILES_2026: Record<string, string> = {
    'H119_rollcalls.csv': fixture2026('H119_rollcalls.csv'),
    'H119_members.csv': fixture2026('H119_members.csv'),
    'H119_votes.csv': fixture2026('H119_votes.csv'),
    'S119_rollcalls.csv': fixture2026('S119_rollcalls.csv'),
    'S119_members.csv': fixture2026('S119_members.csv'),
    'S119_votes.csv': fixture2026('S119_votes.csv'),
  };

  const HOUSE_S2_ROWS = [
    { congress: 119, rollCallNumber: 1, sessionNumber: 2, result: 'Passed', voteType: 'Quorum' },
    {
      congress: 119,
      rollCallNumber: 95,
      sessionNumber: 2,
      legislationType: 'HJRES',
      legislationNumber: '139',
      result: 'Failed',
      voteType: '2/3 Yea-And-Nay',
    },
    {
      congress: 119,
      rollCallNumber: 96,
      sessionNumber: 2,
      legislationType: 'HR',
      legislationNumber: '4638',
      result: 'Passed',
      voteType: 'Yea-and-Nay',
    },
    {
      congress: 119,
      rollCallNumber: 144,
      sessionNumber: 2,
      amendmentType: 'HAMDT',
      amendmentNumber: '181',
      result: 'Failed',
      voteType: 'Recorded Vote',
    },
    {
      congress: 119,
      rollCallNumber: 383,
      sessionNumber: 2,
      legislationType: 'HR',
      legislationNumber: '6504',
      result: 'Failed',
      voteType: '2/3 Yea-And-Nay',
    },
  ];

  const HOUSE_S1_ROWS = [
    { congress: 119, rollCallNumber: 1, sessionNumber: 1, result: 'Passed', voteType: 'Quorum' },
    {
      congress: 119,
      rollCallNumber: 2,
      sessionNumber: 1,
      result: 'Elected Speaker Name',
      voteType: 'Yea-and-Nay',
    },
    {
      congress: 119,
      rollCallNumber: 141,
      sessionNumber: 1,
      legislationType: 'HRES',
      legislationNumber: '436',
      result: 'Passed',
      voteType: 'Yea-and-Nay',
    },
    {
      congress: 119,
      rollCallNumber: 142,
      sessionNumber: 1,
      legislationType: 'HRES',
      legislationNumber: '436',
      result: 'Passed',
      voteType: 'Recorded Vote',
    },
    {
      congress: 119,
      rollCallNumber: 144,
      sessionNumber: 1,
      legislationType: 'HR',
      legislationNumber: '1',
      result: 'Failed',
      voteType: 'Yea-and-Nay',
    },
    {
      congress: 119,
      rollCallNumber: 145,
      sessionNumber: 1,
      legislationType: 'HR',
      legislationNumber: '1',
      result: 'Passed',
      voteType: 'Yea-and-Nay',
    },
  ];

  const SENATE_S2_XML = `<?xml version="1.0" encoding="UTF-8"?>
<vote_summary>
  <congress>119</congress>
  <session>2</session>
  <congress_year>2026</congress_year>
  <votes>
    <vote><vote_number>00340</vote_number><vote_date>20-Dec</vote_date><issue>S. 4784</issue><question>On Cloture</question><result>Rejected</result><vote_tally><yeas>56</yeas><nays>42</nays></vote_tally><title>NDAA Cloture</title></vote>
    <vote><vote_number>00005</vote_number><vote_date>08-Jan</vote_date><issue>S.J.Res. 98</issue><question>On the Motion to Discharge</question><result>Agreed to</result><vote_tally><yeas>52</yeas><nays>47</nays></vote_tally><title>Venezuela War Powers</title></vote>
    <vote><vote_number>00002</vote_number><vote_date>06-Jan</vote_date><issue>PN49911</issue><question>On the Nomination</question><result>Confirmed</result><vote_tally><yeas>53</yeas><nays>47</nays></vote_tally><title>Simmons</title></vote>
    <vote><vote_number>00001</vote_number><vote_date>05-Jan</vote_date><issue>PN121</issue><question>On the Nomination</question><result>Confirmed</result><vote_tally><yeas>50</yeas><nays>35</nays></vote_tally><title>Bass</title></vote>
  </votes>
</vote_summary>`;

  const SENATE_S1_TIE_XML = `<?xml version="1.0" encoding="UTF-8"?>
<vote_summary>
  <congress>119</congress>
  <session>1</session>
  <congress_year>2025</congress_year>
  <votes>
    <vote><vote_number>00498</vote_number><vote_date>02-Aug</vote_date><issue>PN5543</issue><question>On the Nomination</question><result>Confirmed</result><vote_tally><yeas>72</yeas><nays>22</nays></vote_tally><title>Adam Telle</title></vote>
  </votes>
</vote_summary>`;

  function setupBoth(opts: {
    houseRows?: Array<Record<string, unknown>>;
    senateXml?: string | (() => Response);
    voteview?: (url: URL) => Response;
  }) {
    const requests: URL[] = [];
    const fetch = vi.fn(async (input: string | URL) => {
      const url = new URL(String(input));
      requests.push(url);
      if (url.hostname === 'api.congress.gov') {
        const rows = opts.houseRows ?? HOUSE_S2_ROWS;
        const offset = Number(url.searchParams.get('offset') ?? 0);
        const limit = Number(url.searchParams.get('limit') ?? 250);
        return jsonResponse({
          houseRollCallVotes: rows.slice(offset, offset + limit),
          pagination: {
            count: rows.length,
            ...(offset + limit < rows.length
              ? { next: `${url.origin}${url.pathname}?offset=${offset + limit}&limit=${limit}` }
              : {}),
          },
        });
      }
      if (url.hostname === 'www.senate.gov') {
        if (typeof opts.senateXml === 'function') return opts.senateXml();
        return new Response(opts.senateXml ?? SENATE_S2_XML, {
          status: 200,
          headers: { 'content-type': 'text/xml' },
        });
      }
      if (url.hostname === 'voteview.com') {
        if (opts.voteview) return opts.voteview(url);
        const name = url.pathname.split('/').at(-1)!;
        if (Object.hasOwn(FILES_2026, name)) {
          return new Response(FILES_2026[name], {
            status: 200,
            headers: { 'content-type': 'text/csv' },
          });
        }
        return new Response('Not Found', { status: 404 });
      }
      throw new Error(`unrouted request ${url.href}`);
    });
    vi.stubGlobal('fetch', fetch);
    const sharedVoteview = new VoteviewSource();
    vi.mocked(getCongressApi).mockReturnValue(new CongressApiService());
    vi.mocked(getVoteviewSource).mockReturnValue(sharedVoteview);
    vi.mocked(getSenateVoteService).mockReturnValue(
      new SenateVoteService(undefined, sharedVoteview),
    );
    return {
      fetch,
      requests,
      voteviewFiles: () =>
        requests
          .filter((u) => u.hostname === 'voteview.com')
          .map((u) => u.pathname.split('/').at(-1)!),
    };
  }

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('declares missing_scope in errors[], fails fast without bioguideId (omitted or blank), and ignores againstParty on get/members', async () => {
    expect((rollVotesTool.errors ?? []).map((e) => e.reason)).toContain('missing_scope');
    const mockApi = {
      listVotes: vi.fn(),
      getVote: vi.fn().mockResolvedValue({ vote: { rollCallNumber: 145 } }),
      getVoteMembers: vi.fn().mockResolvedValue({
        data: [{ bioguideId: 'K000401', voteCast: 'Yea' }],
        vote: { rollCallNumber: 145 },
        pagination: { count: 1, nextOffset: null },
      }),
    };
    const mockSenate = {
      listVotes: vi.fn(),
      getVote: vi
        .fn()
        .mockResolvedValue({ chamber: 'senate', vote: { chamber: 'senate', voteNumber: 5 } }),
      getVoteMembers: vi.fn().mockResolvedValue({
        chamber: 'senate',
        data: [{ chamber: 'senate', memberFull: 'Murkowski (R-AK)', voteCast: 'Yea' }],
        vote: { chamber: 'senate', voteNumber: 5 },
        pagination: { count: 1, nextOffset: null },
      }),
    };
    vi.mocked(getCongressApi).mockReturnValue(mockApi as never);
    vi.mocked(getSenateVoteService).mockReturnValue(mockSenate as never);

    for (const chamber of ['house', 'senate'] as const) {
      for (const extra of [{}, { bioguideId: '' }]) {
        const res = await runToolContract(rollVotesTool, {
          operation: 'list',
          chamber,
          congress: 119,
          session: 1,
          againstParty: true,
          ...extra,
        } as never);
        const err = errorOf(res);
        expect(err.code).toBe(JsonRpcErrorCode.ValidationError);
        expect(err.data).toMatchObject({ reason: 'missing_scope', field: 'againstParty' });
      }
    }
    expect(mockApi.listVotes).not.toHaveBeenCalled();
    expect(mockSenate.listVotes).not.toHaveBeenCalled();

    /** get and members ignore againstParty with a notice in both chambers. */
    for (const chamber of ['house', 'senate'] as const) {
      for (const operation of ['get', 'members'] as const) {
        const res = await runToolContract(rollVotesTool, {
          operation,
          chamber,
          congress: 119,
          session: 1,
          voteNumber: 5,
          againstParty: true,
        });
        expect(outputOf(res).notice).toBe(
          `'${operation}' does not use againstParty, so it was ignored.`,
        );
      }
    }
  });

  it('composes House #165 and #166 with 0 duplicate fetches, switcher K000401 tallies, and Speaker election omission', async () => {
    const { voteviewFiles } = setupBoth({ houseRows: HOUSE_S2_ROWS });

    /** First call: #166 unfiltered list fetches only H119_rollcalls.csv. */
    await runToolContract(rollVotesTool, {
      operation: 'list',
      chamber: 'house',
      congress: 119,
      session: 2,
    });
    expect(voteviewFiles()).toEqual(['H119_rollcalls.csv']);

    /** Second call: #165 list with K000401 reuses cached H119_rollcalls.csv -> fetches ONLY members + votes! */
    const res = await runToolContract(rollVotesTool, {
      operation: 'list',
      chamber: 'house',
      congress: 119,
      session: 2,
      bioguideId: 'k000401',
      order: 'oldest',
    });
    expect(voteviewFiles().sort()).toEqual([
      'H119_members.csv',
      'H119_rollcalls.csv',
      'H119_votes.csv',
    ]);
    const out = outputOf(res) as VoteOutput & { enrichmentSource?: unknown };
    expect(out.effectiveQuery).toBe(
      'roll call votes (congress=119, session=2, bioguideId=K000401)',
    );
    expect(out.enrichmentSource).toMatchObject({
      name: 'Voteview',
      congress: 119,
      latestVote: { session: 2, voteNumber: 383, date: '2026-12-21' },
    });
    const byRoll = new Map(out.data?.map((r) => [r.rollCallNumber, r]));
    /** Roll 95: Kiley as Republican (200). */
    expect(byRoll.get(95)).toMatchObject({
      question: 'On Motion to Suspend the Rules and Pass',
      voteCast: 'Yea',
      partyYeas: 210,
      partyNays: 0,
    });
    /** Roll 96: Kiley after switching to Independent (328). */
    expect(byRoll.get(96)).toMatchObject({
      question: 'On Passage',
      title: 'BOWOW Act',
      voteCast: 'Yea',
      partyYeas: 1,
      partyNays: 0,
    });
    /** Roll 144: blank vote_desc omitted, position still attached. */
    expect(byRoll.get(144)).toMatchObject({
      question: 'On Agreeing to the Amendment',
      voteCast: 'Yea',
      partyYeas: 1,
      partyNays: 0,
    });
    expect(byRoll.get(144)).not.toHaveProperty('title');
    /** Roll 383: Not Voting as sole Independent. */
    expect(byRoll.get(383)).toMatchObject({
      voteCast: 'Not Voting',
      partyYeas: 0,
      partyNays: 0,
    });
    /** Quorum roll 1: no position, no lag notice. */
    expect(byRoll.get(1)).not.toHaveProperty('voteCast');
    expect(out.notice).toBeUndefined();

    const text = contentOf(res);
    expect(text).toContain('**Vote Cast:** Yea | **Party Tally:** 210 Yea, 0 Nay');
    expect(text).toContain('**Vote Cast:** Not Voting | **Party Tally:** 0 Yea, 0 Nay');
    expect(text).toContain('**Enrichment source:** Voteview');

    /** Third call: #166 after #165 makes 0 Voteview fetches. */
    await runToolContract(rollVotesTool, {
      operation: 'list',
      chamber: 'house',
      congress: 119,
      session: 2,
    });
    expect(voteviewFiles()).toHaveLength(3);
  });

  it('omits positions on House Election of the Speaker and filters House againstParty before paging (including offset >= total)', async () => {
    /** Massie M001184 voted Nay on H.R. 1 passage (roll 145) against Republican majority (215 Yea, 2 Nay). */
    setupBoth({ houseRows: HOUSE_S1_ROWS });

    const allRes = await runToolContract(rollVotesTool, {
      operation: 'list',
      chamber: 'house',
      congress: 119,
      session: 1,
      bioguideId: 'M001184',
      order: 'oldest',
    });
    const allOut = outputOf(allRes);
    const byRoll = new Map(allOut.data?.map((r) => [r.rollCallNumber, r]));
    /** Speaker election (roll 2): has question, NO voteCast/partyYeas/partyNays. */
    expect(byRoll.get(2)?.question).toBe('Election of the Speaker');
    expect(byRoll.get(2)).not.toHaveProperty('voteCast');
    expect(byRoll.get(2)).not.toHaveProperty('partyYeas');
    expect(byRoll.get(2)).not.toHaveProperty('partyNays');

    /** Roll 145: Massie Nay vs R 215-2. */
    expect(byRoll.get(145)).toMatchObject({
      question: 'On Passage',
      title: 'One Big Beautiful Act',
      voteCast: 'Nay',
      partyYeas: 215,
      partyNays: 2,
    });

    /** againstParty: true filters whole session before slicing. */
    const breaks = await runToolContract(rollVotesTool, {
      operation: 'list',
      chamber: 'house',
      congress: 119,
      session: 1,
      bioguideId: 'M001184',
      againstParty: true,
      order: 'recent',
    });
    const breaksOut = outputOf(breaks);
    expect(breaksOut.data?.some((r) => r.rollCallNumber === 145)).toBe(true);
    expect(breaksOut.data?.some((r) => r.rollCallNumber === 2)).toBe(false);
    expect(breaksOut.data?.some((r) => r.rollCallNumber === 1)).toBe(false);
    expect(breaksOut.effectiveQuery).toContain('againstParty=true');
    const filteredTotal = breaksOut.pagination!.count;
    expect(filteredTotal).toBeGreaterThanOrEqual(1);
    expect(filteredTotal).toBeLessThan(HOUSE_S1_ROWS.length);

    /** offset >= total (6) must NOT short-circuit with unfiltered count=6 — returns filteredTotal! */
    const pastEnd = await runToolContract(rollVotesTool, {
      operation: 'list',
      chamber: 'house',
      congress: 119,
      session: 1,
      bioguideId: 'M001184',
      againstParty: true,
      offset: 50,
    });
    const pastOut = outputOf(pastEnd) as VoteOutput & { enrichmentSource?: unknown };
    expect(pastOut.data).toEqual([]);
    expect(pastOut.pagination).toEqual({ count: filteredTotal, nextOffset: null });
    expect(pastOut.totalCount).toBe(filteredTotal);
    expect(pastOut.enrichmentSource).toBeUndefined();
  });

  it('serves Senate list with bioguideId & againstParty on LIS and Voteview fallback, excluding 21-21 ties', async () => {
    setupBoth({ senateXml: SENATE_S2_XML });
    const res = await runToolContract(rollVotesTool, {
      operation: 'list',
      chamber: 'senate',
      congress: 119,
      session: 2,
      bioguideId: 'm001153',
      againstParty: true,
    });
    const out = outputOf(res) as VoteOutput & { enrichmentSource?: unknown };
    expect(out.data?.map((r) => r.voteNumber)).toEqual([5]);
    expect(out.data?.[0]).toMatchObject({ voteCast: 'Yea', partyYeas: 5, partyNays: 47 });
    expect(out.pagination).toEqual({ count: 1, nextOffset: null });
    expect(out.source).toBeUndefined();
    expect(out.enrichmentSource).toMatchObject({
      name: 'Voteview',
      congress: 119,
      latestVote: { session: 2, voteNumber: 340, date: '2026-12-20' },
    });
    const text = contentOf(res);
    expect(text).toContain('**Vote Cast:** Yea | **Party Tally:** 5 Yea, 47 Nay');
    expect(text).toContain('**Enrichment source:** Voteview');

    /** Exact party tie (Senate 119/1 roll 498, D 21-21) produces 0 breaks with distinct 0-breaks notice. */
    setupBoth({ senateXml: SENATE_S1_TIE_XML });
    const tieBreaks = await runToolContract(rollVotesTool, {
      operation: 'list',
      chamber: 'senate',
      congress: 119,
      session: 1,
      bioguideId: 'D000563',
      againstParty: true,
    });
    const tieOut = outputOf(tieBreaks) as VoteOutput & { enrichmentSource?: unknown };
    expect(tieOut.data).toEqual([]);
    expect(tieOut.pagination).toEqual({ count: 0, nextOffset: null });
    expect(tieOut.enrichmentSource).toBeUndefined();
    expect(tieOut.notice).toContain(
      'had 0 Senate votes against their party majority across 1 recorded position',
    );

    /** Voteview fallback on Senate 403 emits source and omits enrichmentSource with 0 duplicate fetches. */
    const fb = setupBoth({ senateXml: lisRefused });
    const fbRes = await runToolContract(rollVotesTool, {
      operation: 'list',
      chamber: 'senate',
      congress: 119,
      session: 2,
      bioguideId: 'M001153',
      againstParty: true,
    });
    const fbOut = outputOf(fbRes) as VoteOutput & { enrichmentSource?: unknown };
    expect(fbOut.data?.map((r) => r.voteNumber)).toEqual([5]);
    expect(fbOut.source).toBeDefined();
    expect(fbOut.enrichmentSource).toBeUndefined();
    expect(fb.voteviewFiles()).toHaveLength(3);
  });

  it('emits distinct notices for unknown/wrong-chamber bioguideId, 0 session positions, 0 breaks, and lag, and fails closed on Voteview errors', async () => {
    /** Wrong-chamber bioguideId (Senator M001153 on House list) never claims "0 votes". */
    setupBoth({ houseRows: HOUSE_S2_ROWS });
    const wrongChamber = await runToolContract(rollVotesTool, {
      operation: 'list',
      chamber: 'house',
      congress: 119,
      session: 2,
      bioguideId: 'M001153',
      againstParty: true,
    });
    const wcOut = outputOf(wrongChamber);
    expect(wcOut.data).toEqual([]);
    expect(wcOut.notice).toContain("does not appear in Voteview's House roster");
    expect(wcOut.notice).not.toContain('had 0 House votes');

    /** Member in roster with 0 recorded positions in session 2 (Grijalva G000551 died in 2025 -> 0 session 2 votes). */
    const noPos = await runToolContract(rollVotesTool, {
      operation: 'list',
      chamber: 'house',
      congress: 119,
      session: 2,
      bioguideId: 'G000551',
    });
    expect(outputOf(noPos).notice).toContain(
      'has no recorded House positions in Voteview for the 119th Congress, session 2',
    );

    /** Member with recorded positions and 0 breaks (K000401 in session 2 fixture). */
    const zeroBreaks = await runToolContract(rollVotesTool, {
      operation: 'list',
      chamber: 'house',
      congress: 119,
      session: 2,
      bioguideId: 'K000401',
      againstParty: true,
    });
    expect(outputOf(zeroBreaks).notice).toContain(
      'had 0 House votes against their party majority across 4 recorded positions',
    );

    /** Lag rows after latestVote emit lag notice naming latestVote alongside againstParty: true. */
    setupBoth({
      houseRows: [
        ...HOUSE_S2_ROWS,
        {
          congress: 119,
          rollCallNumber: 384,
          sessionNumber: 2,
          result: 'Passed',
          voteType: 'Yea-and-Nay',
        },
      ],
    });
    const lagged = await runToolContract(rollVotesTool, {
      operation: 'list',
      chamber: 'house',
      congress: 119,
      session: 2,
      bioguideId: 'K000401',
      againstParty: true,
    });
    expect(outputOf(lagged).notice).toContain('1 session roll postdates');
    expect(outputOf(lagged).notice).toContain('session 2 vote 383, 2026-12-21');

    /** Empty House session (< 109) with bioguideId makes 0 Voteview requests. */
    const emptyHouse = setupBoth({ houseRows: [] });
    await runToolContract(rollVotesTool, {
      operation: 'list',
      chamber: 'house',
      congress: 108,
      session: 1,
      bioguideId: 'K000401',
    });
    expect(emptyHouse.voteviewFiles()).toEqual([]);

    /** House list + bioguideId fails closed on Voteview 429 (with numeric retryAfter). */
    setupBoth({ houseRows: HOUSE_S2_ROWS, voteview: () => retryAfterResponse(429, 18) });
    const rl = await runToolContract(rollVotesTool, {
      operation: 'list',
      chamber: 'house',
      congress: 119,
      session: 2,
      bioguideId: 'K000401',
    });
    const rlErr = errorOf(rl);
    expect(rlErr.code).toBe(JsonRpcErrorCode.RateLimited);
    expect(rlErr.data).toMatchObject({ reason: 'rate_limited', retryAfter: 18 });
    expect(rlErr.message).toContain(', Retry-After 18 s');
    expect(contentOf(rl)).toContain('retry after 18 s');
  });
});
