/**
 * @fileoverview Tests for SenateVoteService — URL construction, ordering, client-side
 * pagination, the "200 HTML page means not found" behavior of the Senate host, and
 * which LIS failures fall back to Voteview's files and which stay the call's answer.
 * @module tests/services/senate-lis/senate-vote-service.test
 */

import { readFileSync } from 'node:fs';
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import {
  createMockContext,
  type MockContextLogger,
  runToolContract,
} from '@cyanheads/mcp-ts-core/testing';
import { logger } from '@cyanheads/mcp-ts-core/utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { rollVotesTool } from '@/mcp-server/tools/definitions/roll-votes.tool.js';
import {
  getSenateVoteService,
  initSenateVoteService,
  SenateVoteService,
} from '@/services/senate-lis/senate-vote-service.js';
import { initVoteviewSource, VoteviewSource } from '@/services/senate-lis/voteview-source.js';
import { ABORT_REASONS, abortedWith, signalAwareFetch } from '../../helpers/abort-reasons.js';
import {
  CALL_BUDGET_MS,
  CLIENT_TIMEOUT_MS,
  contentText,
  retryAfterResponse,
  stalledHeadersFetch,
  track,
  useFakeClock,
} from '../../helpers/budget-fixtures.js';
import {
  CAPTURED_SOURCE_119,
  captured2026File,
  cutOffResponse,
  heldUntilReleased,
  neverAnswers,
  type Responder,
  routeFetch,
  SENATE_FIREWALL_PAGE,
  SENATE_HOST,
  textResponse,
  VOTEVIEW_HOST,
  voteviewFileUrls,
  voteviewServing,
} from './voteview-fixtures.js';

const fixture = (name: string) =>
  readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8');
const MENU = fixture('menu.xml');
const CLOTURE = fixture('vote-cloture.xml');
/** A session whose last two votes were cast on January 1 of the following year. */
const ROLLOVER = fixture('menu-116-2-rollover.xml');

/** A 200 HTML error page — what Senate.gov serves for an unknown congress/session/vote. */
const HTML_404_PAGE =
  '<!DOCTYPE html PUBLIC "-//W3C//DTD XHTML 1.0 Transitional//EN"><html><head><title>Page Not Found</title></head><body>Not found</body></html>';

/** The page senate.gov's CDN (Akamai) serves a refused client, trimmed. */
const ACCESS_DENIED_PAGE =
  '<HTML><HEAD><TITLE>Access Denied</TITLE></HEAD><BODY><H1>Access Denied</H1>You don\'t have permission to access "http://www.senate.gov/legislative/LIS/roll_call_lists/vote_menu_119_2.xml" on this server.</BODY></HTML>';

function xmlResponse(body: string, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: status === 200 ? 'OK' : 'Error',
    headers: new Headers(),
    text: async () => body,
  };
}

describe('SenateVoteService', () => {
  let service: SenateVoteService;
  const mockFetch = vi.fn();

  beforeEach(() => {
    mockFetch.mockReset();
    mockFetch.mockResolvedValue(xmlResponse(MENU));
    vi.stubGlobal('fetch', mockFetch);
    service = new SenateVoteService();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  describe('list', () => {
    it('builds the session menu URL', async () => {
      await service.listVotes(
        { congress: 118, session: 2, order: 'recent', limit: 5, offset: 0 },
        createMockContext(),
      );
      expect(String(mockFetch.mock.calls[0]![0])).toBe(
        'https://www.senate.gov/legislative/LIS/roll_call_lists/vote_menu_118_2.xml',
      );
    });

    it('orders newest-first by roll number for "recent"', async () => {
      const result = await service.listVotes(
        { congress: 118, session: 2, order: 'recent', limit: 10, offset: 0 },
        createMockContext(),
      );
      expect(result.chamber).toBe('senate');
      expect(result.data.map((v) => v.voteNumber)).toEqual([339, 337, 336, 1]);
      expect(result.pagination.count).toBe(4);
    });

    it('orders ascending for "oldest"', async () => {
      const result = await service.listVotes(
        { congress: 118, session: 2, order: 'oldest', limit: 10, offset: 0 },
        createMockContext(),
      );
      expect(result.data.map((v) => v.voteNumber)).toEqual([1, 336, 337, 339]);
    });

    it('paginates client-side with an accurate nextOffset', async () => {
      const page1 = await service.listVotes(
        { congress: 118, session: 2, order: 'recent', limit: 2, offset: 0 },
        createMockContext(),
      );
      expect(page1.data.map((v) => v.voteNumber)).toEqual([339, 337]);
      expect(page1.pagination).toEqual({ count: 4, nextOffset: 2 });

      const page2 = await service.listVotes(
        { congress: 118, session: 2, order: 'recent', limit: 2, offset: 2 },
        createMockContext(),
      );
      expect(page2.data.map((v) => v.voteNumber)).toEqual([336, 1]);
      expect(page2.pagination).toEqual({ count: 4, nextOffset: null });
    });

    it('resolves the same calendar date under either order and at any offset', async () => {
      mockFetch.mockResolvedValue(xmlResponse(ROLLOVER));
      const page = (order: 'recent' | 'oldest', offset: number, limit = 4) =>
        service.listVotes({ congress: 116, session: 2, order, limit, offset }, createMockContext());

      const newest = await page('recent', 0);
      expect(newest.data.map((v) => [v.voteNumber, v.voteDateIso])).toEqual([
        [292, '2021-01-01'],
        [291, '2021-01-01'],
        [290, '2020-12-30'],
        [289, '2020-12-21'],
      ]);

      const oldest = await page('oldest', 0);
      expect(oldest.data.map((v) => [v.voteNumber, v.voteDateIso])).toEqual([
        [1, '2020-01-06'],
        [33, '2020-02-05'],
        [63, '2020-03-02'],
        [81, '2020-05-04'],
      ]);

      /** The tail of the ascending pages is the head of the descending one, reversed. */
      const lastAscending = await page('oldest', 11);
      expect(lastAscending.data.map((v) => [v.voteNumber, v.voteDateIso])).toEqual([
        [289, '2020-12-21'],
        [290, '2020-12-30'],
        [291, '2021-01-01'],
        [292, '2021-01-01'],
      ]);
      expect(lastAscending.pagination).toEqual({ count: 15, nextOffset: null });

      const middle = await page('recent', 5, 2);
      expect(middle.data.map((v) => [v.voteNumber, v.voteDateIso])).toEqual([
        [225, '2020-11-09'],
        [200, '2020-10-01'],
      ]);
    });

    it('treats a 200 HTML page as not found', async () => {
      mockFetch.mockResolvedValue(xmlResponse(HTML_404_PAGE));
      const error = (await service
        .listVotes(
          { congress: 99, session: 1, order: 'recent', limit: 5, offset: 0 },
          createMockContext(),
        )
        .catch((e: unknown) => e)) as McpError;
      expect(error.code).toBe(JsonRpcErrorCode.NotFound);
      expect(error.data?.reason).toBe('not_found');
      expect(error.message).toContain('99th Congress');
    });

    it('names the feed coverage in the not-found message', async () => {
      mockFetch.mockResolvedValue(xmlResponse(HTML_404_PAGE));
      const error = (await service
        .listVotes(
          { congress: 100, session: 2, order: 'recent', limit: 5, offset: 0 },
          createMockContext(),
        )
        .catch((e: unknown) => e)) as McpError;
      expect(error.message).toBe(
        'No Senate roll call votes found for the 100th Congress, session 2. Valid sessions are 1 and 2; the Senate publishes roll call votes from the 101st Congress (1989) onward.',
      );
    });
  });

  describe('get', () => {
    it('builds the vote URL with a zero-padded roll number', async () => {
      mockFetch.mockResolvedValue(xmlResponse(CLOTURE));
      await service.getVote({ congress: 118, session: 2, voteNumber: 1 }, createMockContext());
      expect(String(mockFetch.mock.calls[0]![0])).toBe(
        'https://www.senate.gov/legislative/LIS/roll_call_votes/vote1182/vote_118_2_00001.xml',
      );
    });

    it('returns the vote with party totals derived from the roster', async () => {
      mockFetch.mockResolvedValue(xmlResponse(CLOTURE));
      const result = await service.getVote(
        { congress: 118, session: 2, voteNumber: 1 },
        createMockContext(),
      );
      expect(result.chamber).toBe('senate');
      expect(result.vote.voteNumber).toBe(1);
      expect(result.vote.partyTotals).toEqual([
        { party: 'D', yea: 3, nay: 0, present: 0, notVoting: 0 },
        { party: 'R', yea: 0, nay: 2, present: 0, notVoting: 1 },
        { party: 'I', yea: 2, nay: 0, present: 0, notVoting: 0 },
      ]);
    });

    it('maps a missing vote (200 HTML) to a not-found error', async () => {
      mockFetch.mockResolvedValue(xmlResponse(HTML_404_PAGE));
      const error = (await service
        .getVote({ congress: 118, session: 2, voteNumber: 99999 }, createMockContext())
        .catch((e: unknown) => e)) as McpError;
      expect(error.code).toBe(JsonRpcErrorCode.NotFound);
      expect(error.message).toContain('99999');
    });
  });

  describe('members', () => {
    it('paginates the roster and carries the vote as a sibling', async () => {
      const router = routeFetch({
        [SENATE_HOST]: async () => xmlResponse(CLOTURE),
        [VOTEVIEW_HOST]: voteviewServing(),
      });
      vi.stubGlobal('fetch', router.fetch);
      const result = await service.getVoteMembers(
        { congress: 118, session: 2, voteNumber: 1, limit: 3, offset: 0 },
        createMockContext(),
      );
      expect(result.data).toHaveLength(3);
      expect(result.pagination).toEqual({ count: 8, nextOffset: 3 });
      expect(result.vote.voteNumber).toBe(1);
      /** The roster lives in `data[]`; the vote sibling omits the derived party totals. */
      expect(result.vote.partyTotals).toBeUndefined();
      expect(result.data[0]).toMatchObject({
        lastName: 'Baldwin',
        bioguideId: 'B001230',
        nominateDim1: -0.484,
        nominateDim2: -0.123,
      });
    });
  });

  /**
   * When the LIS feed can't answer, Voteview's files answer the call instead
   * (issue #90). Each case stubs what senate.gov and voteview.com answer and
   * checks the outcome and every request each host received.
   */
  describe('falling back to Voteview', () => {
    let router: ReturnType<typeof routeFetch>;

    function serve(lis: Responder, voteview: Responder = voteviewServing()): void {
      router = routeFetch({ [SENATE_HOST]: lis, [VOTEVIEW_HOST]: voteview });
      vi.stubGlobal('fetch', router.fetch);
    }
    const voteviewRequests = () =>
      router.requests
        .filter((url) => url.hostname === VOTEVIEW_HOST)
        .map(String)
        .sort();
    const ALL_119_FILES = voteviewFileUrls(119).sort();

    /** Settle `promise` with fake time run out, so backoff and deadlines elapse without waiting. */
    async function settle<T>(promise: Promise<T>): Promise<{ value?: T; error?: McpError }> {
      const outcome = promise.then(
        (value) => ({ value }),
        (error: unknown) => ({ error: error as McpError }),
      );
      await vi.runAllTimersAsync();
      return outcome;
    }

    const LIST_119_2 = {
      congress: 119,
      session: 2,
      order: 'recent',
      limit: 5,
      offset: 0,
    } as const;
    const VOTE_119_2_256 = { congress: 119, session: 2, voteNumber: 256 } as const;
    const refused = async () => textResponse(SENATE_FIREWALL_PAGE, 403);

    beforeEach(() => {
      vi.useFakeTimers();
      /** Whether a congress has ended is read from the clock: hold it at the capture date. */
      vi.setSystemTime(new Date('2026-11-04T12:00:00Z'));
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    describe('the feed answering', () => {
      it('lists from one senate.gov request, asks Voteview nothing, and carries no source', async () => {
        serve(async () => xmlResponse(MENU));
        const { value } = await settle(
          service.listVotes(
            { congress: 118, session: 2, order: 'recent', limit: 2, offset: 0 },
            createMockContext(),
          ),
        );
        expect(Object.keys(value ?? {})).toEqual(['chamber', 'data', 'pagination']);
        expect(value?.pagination).toEqual({ count: 4, nextOffset: 2 });
        expect(router.hits(SENATE_HOST)).toBe(1);
        expect(router.hits(VOTEVIEW_HOST)).toBe(0);
      });

      it('gets without Voteview and fetches only S{congress}_members.csv on members, carrying no source', async () => {
        serve(async () => xmlResponse(CLOTURE));
        const vote = await settle(
          service.getVote({ congress: 118, session: 2, voteNumber: 1 }, createMockContext()),
        );
        expect(Object.keys(vote.value ?? {})).toEqual(['chamber', 'vote']);
        expect(router.hits(VOTEVIEW_HOST)).toBe(0);
        /** Past-end unfiltered members call skips Voteview entirely when slice is empty. */
        const pastEnd = await settle(
          service.getVoteMembers(
            { congress: 118, session: 2, voteNumber: 1, limit: 3, offset: 500 },
            createMockContext(),
          ),
        );
        expect(pastEnd.value?.data).toEqual([]);
        expect(router.hits(VOTEVIEW_HOST)).toBe(0);

        const members = await settle(
          service.getVoteMembers(
            { congress: 118, session: 2, voteNumber: 1, limit: 3, offset: 0 },
            createMockContext(),
          ),
        );
        expect(Object.keys(members.value ?? {})).toEqual(['chamber', 'data', 'vote', 'pagination']);
        expect(router.hits(SENATE_HOST)).toBe(3);
        expect(voteviewRequests()).toEqual([
          'https://voteview.com/static/data/out/members/S118_members.csv',
        ]);

        /** Repeat members call reads from the 1-hour members cache (0 additional requests). */
        await settle(
          service.getVoteMembers(
            { congress: 118, session: 2, voteNumber: 1, limit: 3, offset: 3 },
            createMockContext(),
          ),
        );
        expect(router.hits(VOTEVIEW_HOST)).toBe(1);
      });
    });

    describe('LIS member enrichment (issues #134, #145)', () => {
      const EMPTY_ROSTER_XML = CLOTURE.replace(/<members>[\s\S]*<\/members>/, '<members/>');
      const MEMBERS_118_URL = 'https://voteview.com/static/data/out/members/S118_members.csv';

      const singleMemberXml = (
        congress: number,
        session: number,
        voteNumber: number,
        first: string,
        last: string,
        party: string,
        state: string,
        cast: string,
      ) => `<?xml version="1.0" encoding="UTF-8"?>
<roll_call_vote>
  <congress>${congress}</congress>
  <session>${session}</session>
  <vote_number>${voteNumber}</vote_number>
  <count><yeas>1</yeas><nays>0</nays><present>0</present><absent>0</absent></count>
  <members>
    <member>
      <member_full>${last} (${party}-${state})</member_full>
      <last_name>${last}</last_name>
      <first_name>${first}</first_name>
      <party>${party}</party>
      <state>${state}</state>
      <vote_cast>${cast}</vote_cast>
      <lis_member_id>S001</lis_member_id>
    </member>
  </members>
</roll_call_vote>`;

      it('skips Voteview on not_found, empty roster, and pre-101st congresses', async () => {
        serve(async (url) => {
          if (url.pathname.includes('vote1001')) {
            return xmlResponse(singleMemberXml(100, 1, 1, 'Ted', 'Kennedy', 'D', 'MA', 'Yea'));
          }
          if (url.pathname.includes('00999')) return xmlResponse(HTML_404_PAGE);
          return xmlResponse(EMPTY_ROSTER_XML);
        });

        const missing = await settle(
          service.getVoteMembers(
            { congress: 118, session: 2, voteNumber: 999, limit: 5, offset: 0 },
            createMockContext(),
          ),
        );
        expect(missing.error?.code).toBe(JsonRpcErrorCode.NotFound);

        const empty = await settle(
          service.getVoteMembers(
            { congress: 118, session: 2, voteNumber: 1, limit: 5, offset: 0 },
            createMockContext(),
          ),
        );
        expect(empty.value?.data).toEqual([]);
        expect(empty.value).not.toHaveProperty('memberEnrichmentUnavailable');

        const pre101 = await settle(
          service.getVoteMembers(
            { congress: 100, session: 1, voteNumber: 1, limit: 5, offset: 0 },
            createMockContext(),
          ),
        );
        expect(pre101.value?.data).toHaveLength(1);
        expect(pre101.value?.data[0]).not.toHaveProperty('bioguideId');
        expect(pre101.value).not.toHaveProperty('memberEnrichmentUnavailable');
        expect(router.hits(VOTEVIEW_HOST)).toBe(0);
      });

      it('isolates returned rows from cached Voteview data on both LIS and Voteview paths', async () => {
        serve(async () => xmlResponse(CLOTURE));
        const first = await settle(
          service.getVoteMembers(
            { congress: 118, session: 2, voteNumber: 1, limit: 2, offset: 0 },
            createMockContext(),
          ),
        );
        first.value!.data[0]!.bioguideId = 'MUTATED';
        first.value!.data[0]!.nominateDim1 = 999;
        first.value!.data.push({ chamber: 'senate' });

        const second = await settle(
          service.getVoteMembers(
            { congress: 118, session: 2, voteNumber: 1, limit: 2, offset: 0 },
            createMockContext(),
          ),
        );
        expect(second.value?.data).toHaveLength(2);
        expect(second.value?.data[0]).toMatchObject({
          bioguideId: 'B001230',
          nominateDim1: -0.484,
        });

        /** Voteview fallback path: mutating a returned row never alters the next read. */
        const fallbackService = new SenateVoteService();
        serve(refused);
        const vv1 = await settle(
          fallbackService.getVoteMembers(
            { ...VOTE_119_2_256, limit: 1, offset: 0 },
            createMockContext(),
          ),
        );
        vv1.value!.data[0]!.bioguideId = 'MUTATED';
        const vv2 = await settle(
          fallbackService.getVoteMembers(
            { ...VOTE_119_2_256, limit: 1, offset: 0 },
            createMockContext(),
          ),
        );
        expect(vv2.value?.data[0]?.bioguideId).toBe('A000382');
      });

      it('attaches party-switcher tenure scores for Jeffords (107th) and Manchin (118th)', async () => {
        const csv107 = [
          'congress,chamber,icpsr,state_abbrev,party_code,bioname,bioguide_id,nominate_dim1,nominate_dim2',
          '107,Senate,14240,VT,200,"JEFFORDS, James Merrill",J000072,0.014,-0.687',
          '107,Senate,94240,VT,328,"JEFFORDS, James Merrill",J000072,-0.277,-0.603',
        ].join('\n');
        serve(
          async (url) => {
            if (url.pathname.includes('vote_107_1_00165')) {
              return xmlResponse(
                singleMemberXml(107, 1, 165, 'James', 'Jeffords', 'R', 'VT', 'Yea'),
              );
            }
            if (url.pathname.includes('vote_107_1_00175')) {
              return xmlResponse(
                singleMemberXml(107, 1, 175, 'James', 'Jeffords', 'I', 'VT', 'Yea'),
              );
            }
            if (url.pathname.includes('vote_118_1_00172')) {
              return xmlResponse(
                singleMemberXml(118, 1, 172, 'Joseph', 'Manchin', 'D', 'WV', 'Yea'),
              );
            }
            return xmlResponse(
              singleMemberXml(118, 2, 339, 'Joseph', 'Manchin', 'I', 'WV', 'Not Voting'),
            );
          },
          voteviewServing({ 'S107_members.csv': csv107 }),
        );

        const j165 = await settle(
          service.getVoteMembers(
            { congress: 107, session: 1, voteNumber: 165, limit: 5, offset: 0 },
            createMockContext(),
          ),
        );
        const j175 = await settle(
          service.getVoteMembers(
            { congress: 107, session: 1, voteNumber: 175, limit: 5, offset: 0 },
            createMockContext(),
          ),
        );
        const m172 = await settle(
          service.getVoteMembers(
            { congress: 118, session: 1, voteNumber: 172, limit: 5, offset: 0 },
            createMockContext(),
          ),
        );
        const m339 = await settle(
          service.getVoteMembers(
            { congress: 118, session: 2, voteNumber: 339, limit: 5, offset: 0 },
            createMockContext(),
          ),
        );

        expect(j165.value?.data[0]).toMatchObject({
          bioguideId: 'J000072',
          nominateDim1: 0.014,
          nominateDim2: -0.687,
        });
        expect(j175.value?.data[0]).toMatchObject({
          bioguideId: 'J000072',
          nominateDim1: -0.277,
          nominateDim2: -0.603,
        });
        expect(m172.value?.data[0]).toMatchObject({
          bioguideId: 'M001183',
          nominateDim1: -0.057,
          nominateDim2: 0.4,
        });
        expect(m339.value?.data[0]).toMatchObject({
          bioguideId: 'M001183',
          nominateDim1: -0.06,
          nominateDim2: -0.805,
        });
        expect(voteviewRequests()).toEqual([
          'https://voteview.com/static/data/out/members/S107_members.csv',
          MEMBERS_118_URL,
        ]);
      });

      it.each([
        ['503', async () => textResponse('Service Unavailable', 503)],
        ['429', async () => retryAfterResponse(429, 30)],
        ['404', async () => textResponse('Not Found', 404)],
        ['malformed CSV', async () => textResponse(SENATE_FIREWALL_PAGE)],
        ['timeout past 5 s', neverAnswers],
      ] as const)('degrades unfiltered LIS members on %s', async (_label, voteview) => {
        serve(async () => xmlResponse(CLOTURE), voteview);
        const { value, error } = await settle(
          service.getVoteMembers(
            { congress: 118, session: 2, voteNumber: 1, limit: 2, offset: 0 },
            createMockContext(),
          ),
        );
        expect(error).toBeUndefined();
        expect(value?.memberEnrichmentUnavailable).toBe(true);
        expect(value).not.toHaveProperty('source');
        expect(value?.data).toHaveLength(2);
        expect(value?.data[0]).not.toHaveProperty('bioguideId');
        expect(value?.data[0]).not.toHaveProperty('nominateDim1');
      });

      it('degrades unfiltered LIS members without fetching when 0 ms remain', async () => {
        const ctx = createMockContext();
        const startedAt = Date.now();
        serve(async () => {
          vi.setSystemTime(startedAt + CALL_BUDGET_MS);
          return xmlResponse(CLOTURE);
        });
        const { value, error } = await settle(
          service.getVoteMembers(
            { congress: 118, session: 2, voteNumber: 1, limit: 2, offset: 0 },
            ctx,
          ),
        );
        expect(error).toBeUndefined();
        expect(value?.memberEnrichmentUnavailable).toBe(true);
        expect(router.hits(VOTEVIEW_HOST)).toBe(0);
      });

      it('rethrows RequestCancelled when unfiltered LIS members is cancelled during enrichment', async () => {
        const controller = new AbortController();
        serve(
          async () => xmlResponse(CLOTURE),
          (_url, init) => {
            queueMicrotask(() => controller.abort());
            return neverAnswers(_url, init);
          },
        );
        const { error } = await settle(
          service.getVoteMembers(
            { congress: 118, session: 2, voteNumber: 1, limit: 2, offset: 0 },
            createMockContext({ signal: controller.signal }),
          ),
        );
        expect(error?.code).toBe(JsonRpcErrorCode.RequestCancelled);
      });

      it('degrades the 5 s unfiltered waiter without aborting a concurrent filtered caller', async () => {
        const held = heldUntilReleased(voteviewServing());
        serve(async () => xmlResponse(CLOTURE), held.responder);

        const unfiltered = service.getVoteMembers(
          { congress: 118, session: 2, voteNumber: 1, limit: 2, offset: 0 },
          createMockContext(),
        );
        const filtered = service.getVoteMembers(
          {
            congress: 118,
            session: 2,
            voteNumber: 1,
            limit: 100,
            offset: 0,
            requireBioguideId: true,
          },
          createMockContext(),
        );

        await vi.advanceTimersByTimeAsync(5_000);
        const degraded = await unfiltered;
        expect(degraded.memberEnrichmentUnavailable).toBe(true);
        expect(degraded.data[0]).not.toHaveProperty('bioguideId');
        expect(held.signals[0]?.aborted).toBe(false);

        await vi.advanceTimersByTimeAsync(4_000);
        held.release();
        const enriched = await filtered;
        expect(enriched).not.toHaveProperty('memberEnrichmentUnavailable');
        expect(enriched.data.find((m) => m.bioguideId === 'S000033')?.lastName).toBe('Sanders');
        expect(voteviewRequests()).toEqual([MEMBERS_118_URL]);
      });

      it.each([
        [
          '429',
          async () => retryAfterResponse(429, 30),
          JsonRpcErrorCode.RateLimited,
          { reason: 'rate_limited', retryAfter: 30 },
        ],
        [
          '404',
          async () => textResponse('Not Found', 404),
          JsonRpcErrorCode.ServiceUnavailable,
          { reason: 'upstream_error', retryable: false },
        ],
        [
          '503',
          async () => textResponse('Service Unavailable', 503),
          JsonRpcErrorCode.ServiceUnavailable,
          { reason: 'upstream_error' },
        ],
        [
          'malformed CSV',
          async () => textResponse(SENATE_FIREWALL_PAGE),
          JsonRpcErrorCode.ServiceUnavailable,
          { reason: 'upstream_error', retryable: false },
        ],
      ] as const)(
        'fails closed when requireBioguideId is true on %s',
        async (_label, voteview, code, data) => {
          serve(async () => xmlResponse(CLOTURE), voteview);
          const { error } = await settle(
            service.getVoteMembers(
              {
                congress: 118,
                session: 2,
                voteNumber: 1,
                limit: 100,
                offset: 0,
                requireBioguideId: true,
              },
              createMockContext(),
            ),
          );
          expect(error?.code).toBe(code);
          expect(error?.data).toMatchObject(data);
          expect((error?.data?.recovery as { hint: string } | undefined)?.hint).toContain(
            'stateCode',
          );
        },
      );

      it('fails closed with upstream_timeout when requireBioguideId exceeds the remaining call budget', async () => {
        serve(async () => xmlResponse(CLOTURE), neverAnswers);
        const ctx = createMockContext();
        await vi.advanceTimersByTimeAsync(CALL_BUDGET_MS - 4_000);
        const { error } = await settle(
          service.getVoteMembers(
            {
              congress: 118,
              session: 2,
              voteNumber: 1,
              limit: 100,
              offset: 0,
              requireBioguideId: true,
            },
            ctx,
          ),
        );
        expect(error?.code).toBe(JsonRpcErrorCode.Timeout);
        expect(error?.data).toMatchObject({ reason: 'upstream_timeout', budgetMs: CALL_BUDGET_MS });
      });
    });

    describe('the feed unable to answer', () => {
      /** What the feed answers, and how many attempts it gets before the call falls back. */
      const CANNOT_ANSWER: ReadonlyArray<readonly [string, Responder, number]> = [
        ['its firewall page with HTTP 200', async () => textResponse(SENATE_FIREWALL_PAGE), 1],
        ['its firewall page with HTTP 403', refused, 1],
        [
          "its CDN's Access Denied page with HTTP 200",
          async () => textResponse(ACCESS_DENIED_PAGE),
          1,
        ],
        [
          "its CDN's Access Denied page with HTTP 403",
          async () => textResponse(ACCESS_DENIED_PAGE, 403),
          1,
        ],
        ['HTTP 404', async () => textResponse('Not Found', 404), 3],
        ['HTTP 400', async () => textResponse('Bad Request', 400), 3],
        ['HTTP 503', async () => textResponse('Service Unavailable', 503), 3],
        ['HTTP 501, declared not retryable', async () => textResponse('Not Implemented', 501), 1],
        ['attempt timeouts', neverAnswers, 3],
        [
          'a network error',
          async () => {
            throw new TypeError('fetch failed');
          },
          3,
        ],
        ['an empty body', async () => textResponse(''), 1],
      ];

      it.each(CANNOT_ANSWER)('lists from Voteview after %s', async (_label, lis, attempts) => {
        serve(lis);
        const { value, error } = await settle(service.listVotes(LIST_119_2, createMockContext()));
        expect(error).toBeUndefined();
        expect(value?.data.map((row) => row.voteNumber)).toEqual([256, 255, 254]);
        expect(value?.data[0]).toEqual({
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
        expect(value?.pagination).toEqual({ count: 3, nextOffset: null });
        expect(value?.source).toEqual(CAPTURED_SOURCE_119);
        expect(router.hits(SENATE_HOST)).toBe(attempts);
        expect(voteviewRequests()).toEqual(ALL_119_FILES);
      });

      it("gets a vote from Voteview, its party totals derived from Voteview's roster", async () => {
        serve(refused);
        const { value } = await settle(service.getVote(VOTE_119_2_256, createMockContext()));
        expect(value).toEqual({
          chamber: 'senate',
          vote: {
            chamber: 'senate',
            congress: 119,
            session: 2,
            voteNumber: 256,
            count: { yeas: 47, nays: 41, present: 0, absent: 12 },
            voteDateIso: '2026-09-30',
            question: 'On the Nomination',
            voteResult: 'Nomination Confirmed',
            voteDocumentText: 'Keith Sonderling, of Florida, to be Secretary of Labor',
            majorityRequirement: '1/2',
            issue: 'PN1129',
            partyTotals: [
              { party: 'R', yea: 47, nay: 0, present: 0, notVoting: 6 },
              { party: 'D', yea: 0, nay: 39, present: 0, notVoting: 6 },
              { party: 'I', yea: 0, nay: 2, present: 0, notVoting: 0 },
            ],
          },
          source: CAPTURED_SOURCE_119,
        });
        expect(router.hits(SENATE_HOST)).toBe(1);
        expect(voteviewRequests()).toEqual(ALL_119_FILES);
      });

      it('pages members from Voteview, each keyed by bioguide ID', async () => {
        serve(refused);
        const { value } = await settle(
          service.getVoteMembers({ ...VOTE_119_2_256, limit: 3, offset: 0 }, createMockContext()),
        );
        expect(value?.data).toEqual([
          {
            chamber: 'senate',
            name: 'ALSOBROOKS, Angela Deneece',
            party: 'D',
            state: 'MD',
            voteCast: 'Nay',
            bioguideId: 'A000382',
            nominateDim1: -0.455,
            nominateDim2: 0.059,
          },
          {
            chamber: 'senate',
            name: 'ARMSTRONG, Alan',
            party: 'R',
            state: 'OK',
            voteCast: 'Yea',
            bioguideId: 'A000383',
            nominateDim1: 0.647,
            nominateDim2: -0.23,
          },
          {
            chamber: 'senate',
            name: 'BALDWIN, Tammy',
            party: 'D',
            state: 'WI',
            voteCast: 'Nay',
            bioguideId: 'B001230',
            nominateDim1: -0.484,
            nominateDim2: -0.123,
          },
        ]);
        expect(value?.pagination).toEqual({ count: 100, nextOffset: 3 });
        expect(value?.vote).toMatchObject({ voteNumber: 256, count: { yeas: 47, nays: 41 } });
        expect(value?.vote.partyTotals).toBeUndefined();
        expect(value?.source).toEqual(CAPTURED_SOURCE_119);
      });

      it('reads the congress from Voteview once for list, get, and members in turn', async () => {
        serve(refused);
        const ctx = () => createMockContext();
        await settle(service.listVotes(LIST_119_2, ctx()));
        await settle(service.getVote(VOTE_119_2_256, ctx()));
        await settle(service.getVoteMembers({ ...VOTE_119_2_256, limit: 5, offset: 0 }, ctx()));
        expect(router.hits(SENATE_HOST)).toBe(3);
        expect(voteviewRequests()).toEqual(ALL_119_FILES);
      });

      it("answers a vote Voteview lacks with Voteview's not-found, naming its latest vote", async () => {
        serve(refused);
        const { error } = await settle(
          service.getVote({ congress: 119, session: 2, voteNumber: 257 }, createMockContext()),
        );
        expect(error?.code).toBe(JsonRpcErrorCode.NotFound);
        expect(error?.message).toBe(
          "Senate roll call vote 257 of the 119th Congress, session 2 is not in Voteview, which serves Senate votes while the Senate LIS feed can't be read. Its latest Senate vote for the 119th Congress is session 2 vote 256 (2026-09-30); it adds votes after the Senate takes them.",
        );
        expect(error?.data).toMatchObject({
          latestVote: { session: 2, voteNumber: 256, date: '2026-09-30' },
          reason: 'not_found',
        });
      });
    });

    describe('answers and ends that never fall back', () => {
      it("keeps the feed's not-found page as not found, asking Voteview nothing", async () => {
        serve(async () => xmlResponse(HTML_404_PAGE));
        const { error } = await settle(
          service.getVote({ congress: 119, session: 2, voteNumber: 999 }, createMockContext()),
        );
        expect(error?.code).toBe(JsonRpcErrorCode.NotFound);
        expect(error?.message).toBe(
          'Senate roll call vote 999 was not found in the 119th Congress, session 2.',
        );
        expect(router.hits(SENATE_HOST)).toBe(1);
        expect(router.hits(VOTEVIEW_HOST)).toBe(0);
      });

      it('keeps a caller cancellation as cancelled, asking Voteview nothing', async () => {
        const controller = new AbortController();
        serve((_url, init) => {
          queueMicrotask(() => controller.abort());
          return neverAnswers(_url, init);
        });
        const { error } = await settle(
          service.getVote(VOTE_119_2_256, createMockContext({ signal: controller.signal })),
        );
        expect(error?.code).toBe(JsonRpcErrorCode.RequestCancelled);
        expect(router.hits(SENATE_HOST)).toBe(1);
        expect(router.hits(VOTEVIEW_HOST)).toBe(0);
      });

      it("keeps a spent call budget as the budget's timeout, asking Voteview nothing", async () => {
        serve(neverAnswers);
        const ctx = createMockContext();
        /** Earlier requests in the same call spent 45 s; the one feed attempt left is clamped to 5 s. */
        await vi.advanceTimersByTimeAsync(45_000);
        const { error } = await settle(service.getVote(VOTE_119_2_256, ctx));
        expect(error).toMatchObject({
          code: JsonRpcErrorCode.Timeout,
          data: { reason: 'upstream_timeout', budgetMs: CALL_BUDGET_MS },
        });
        expect(router.hits(SENATE_HOST)).toBe(1);
        expect(router.hits(VOTEVIEW_HOST)).toBe(0);
      });

      /**
       * Voteview is consulted only for congresses the feed publishes, so a congress
       * before the 101st keeps the feed's own failure, refusal and outage alike.
       */
      describe('a congress before the feed publishes votes', () => {
        const REFUSED_MESSAGE =
          'senate.gov refused the request for the Senate LIS feed (HTTP 403).';
        const REFUSED_HINT =
          "Senate roll call votes cannot be retrieved while senate.gov refuses automated requests; House votes (chamber 'house') are unaffected.";
        /** The retry loop appends the attempt count once it gives up. */
        const UNAVAILABLE_MESSAGE =
          'The Senate.gov LIS feed is temporarily unavailable. (failed after 3 attempts)';
        const UNAVAILABLE_HINT =
          'Retry after a short delay; the Senate.gov LIS feed may be temporarily unavailable.';
        const listMenu100 = () =>
          service.listVotes(
            { congress: 100, session: 2, order: 'recent', limit: 5, offset: 0 },
            createMockContext(),
          );

        it('keeps a 403 refusal: one attempt, not retryable, without the URL', async () => {
          serve(refused);
          const { error } = await settle(listMenu100());
          expect(router.hits(SENATE_HOST)).toBe(1);
          expect(router.hits(VOTEVIEW_HOST)).toBe(0);
          expect(error?.message).toBe(REFUSED_MESSAGE);
          expect(error).toMatchObject({
            code: JsonRpcErrorCode.ServiceUnavailable,
            data: { reason: 'upstream_error', retryable: false, recovery: { hint: REFUSED_HINT } },
          });
          for (const text of [error?.message, JSON.stringify(error?.data)]) {
            expect(text).not.toContain('legislative/LIS');
            expect(text).not.toContain('vote_menu');
          }
        });

        it.each([
          ['a 503', async () => textResponse('Service Unavailable', 503)],
          ['a request timeout', neverAnswers],
        ] as const)(
          'retries %s and keeps the temporarily-unavailable wording',
          async (_label, lis) => {
            serve(lis);
            const { error } = await settle(listMenu100());
            expect(router.hits(SENATE_HOST)).toBe(3);
            expect(router.hits(VOTEVIEW_HOST)).toBe(0);
            expect(error?.message).toBe(UNAVAILABLE_MESSAGE);
            expect(error).toMatchObject({
              code: JsonRpcErrorCode.ServiceUnavailable,
              data: { reason: 'upstream_error', recovery: { hint: UNAVAILABLE_HINT } },
            });
            expect(error?.data?.retryable).toBeUndefined();
          },
        );
      });
    });

    /**
     * #155: every reason a caller's signal can abort with ends the call as
     * cancelled, at each place the service hands the signal on — the feed
     * request, the Voteview fallback, and the member enrichment after the vote.
     */
    describe('caller cancellation', () => {
      it.each(ABORT_REASONS)(
        'a signal aborted with %s rejects RequestCancelled after one feed request, asking Voteview nothing',
        async (_label, reason) => {
          serve(signalAwareFetch(() => xmlResponse(MENU)));
          const { value, error } = await settle(
            service.listVotes(LIST_119_2, createMockContext({ signal: abortedWith(reason()) })),
          );
          expect(value).toBeUndefined();
          expect(error?.code).toBe(JsonRpcErrorCode.RequestCancelled);
          expect(router.hits(SENATE_HOST)).toBe(1);
          expect(router.hits(VOTEVIEW_HOST)).toBe(0);
        },
      );

      it('a TypeError abort after the vote is read ends member enrichment as cancelled, not as a success', async () => {
        const controller = new AbortController();
        serve(async () => ({
          ...xmlResponse(CLOTURE),
          /** The caller leaves as the vote's body arrives, before enrichment asks Voteview. */
          text: async () => {
            controller.abort(new TypeError('boom'));
            return CLOTURE;
          },
        }));
        const { value, error } = await settle(
          service.getVoteMembers(
            { congress: 118, session: 2, voteNumber: 1, limit: 2, offset: 0 },
            createMockContext({ signal: controller.signal }),
          ),
        );
        expect(value).toBeUndefined();
        expect(error?.code).toBe(JsonRpcErrorCode.RequestCancelled);
        expect(router.hits(VOTEVIEW_HOST)).toBe(0);
      });

      type Call = (ctx: ReturnType<typeof createMockContext>) => Promise<unknown>;
      it.each([
        ['listVotes', (ctx) => service.listVotes(LIST_119_2, ctx)],
        ['getVote', (ctx) => service.getVote(VOTE_119_2_256, ctx)],
      ] as Array<[string, Call]>)(
        '%s: a TypeError abort as the call falls back to Voteview ends it as cancelled, not as a Voteview answer',
        async (_label, call) => {
          const controller = new AbortController();
          serve(refused);
          const ctx = createMockContext({ signal: controller.signal });
          /** The caller leaves between the feed's refusal and the fallback's first wait. */
          vi.spyOn(ctx.log, 'notice').mockImplementation(() => {
            controller.abort(new TypeError('boom'));
          });
          const { value, error } = await settle(call(ctx));
          expect(value).toBeUndefined();
          expect(error?.code).toBe(JsonRpcErrorCode.RequestCancelled);
        },
      );
    });

    /**
     * While senate.gov refuses automated clients, every Senate call meets a 403.
     * One the call falls back from is expected, not an error to page anyone over.
     */
    describe('logging a refusal', () => {
      const spies: Array<{ mockRestore: () => void }> = [];
      afterEach(() => {
        for (const spy of spies.splice(0)) spy.mockRestore();
      });
      function spyOnLogger(level: 'debug' | 'error') {
        const spy = vi.spyOn(logger, level);
        spies.push(spy);
        return spy;
      }
      /** `fetchWithTimeout`'s line for a non-2xx, its body under `extra.responseBody`. */
      const FETCH_LINE = 'Fetch failed for https://www.senate.gov/… with status 403.';
      const FETCH_FIELDS = expect.objectContaining({
        extra: expect.objectContaining({ statusCode: 403, responseBody: ACCESS_DENIED_PAGE }),
      });

      it('logs a refusal it falls back from at notice, with no error line and no page body', async () => {
        const error = spyOnLogger('error');
        const debug = spyOnLogger('debug');
        serve(async () => textResponse(ACCESS_DENIED_PAGE, 403));
        const ctx = createMockContext();
        const { value } = await settle(service.listVotes(LIST_119_2, ctx));
        expect(value?.source).toEqual(CAPTURED_SOURCE_119);

        expect(error).not.toHaveBeenCalled();
        expect(debug).toHaveBeenCalledWith(FETCH_LINE, FETCH_FIELDS);
        const calls = (ctx.log as MockContextLogger).calls;
        expect(calls).toEqual([
          {
            level: 'notice',
            msg: 'Senate LIS feed could not be read; serving the call from Voteview.',
            data: {
              congress: 119,
              url: 'https://www.senate.gov/legislative/LIS/roll_call_lists/vote_menu_119_2.xml',
              status: 403,
              lisError: 'senate.gov refused the request for the Senate LIS feed (HTTP 403).',
            },
          },
        ]);
      });

      it('keeps a refusal it does not fall back from at error', async () => {
        const error = spyOnLogger('error');
        serve(async () => textResponse(ACCESS_DENIED_PAGE, 403));
        const ctx = createMockContext();
        await settle(
          service.listVotes(
            { congress: 100, session: 2, order: 'recent', limit: 5, offset: 0 },
            ctx,
          ),
        );
        expect(error).toHaveBeenCalledWith(FETCH_LINE, FETCH_FIELDS);
        expect((ctx.log as MockContextLogger).calls).toEqual([]);
      });
    });

    describe('the feed and Voteview both failing', () => {
      const BOTH_MESSAGE =
        'The Senate LIS feed could not be read, and Voteview, the source this server falls back to, is unavailable too.';
      const BOTH_HINT = "Retry after a short delay; House votes (chamber 'house') are unaffected.";

      it.each([
        ['unavailable', async () => textResponse('Service Unavailable', 503), undefined],
        [
          'serving files in another format',
          voteviewServing({ 'S119_votes.csv': SENATE_FIREWALL_PAGE }),
          false,
        ],
        [
          'breaking its files off mid-body',
          async () => cutOffResponse('congress,chamber,rollnumber\n119,Senate,1\n'),
          undefined,
        ],
      ] as const)('reports both when Voteview is %s', async (_label, voteview, retryable) => {
        serve(refused, voteview);
        const { error } = await settle(service.listVotes(LIST_119_2, createMockContext()));
        expect(error?.message).toBe(BOTH_MESSAGE);
        expect(error).toMatchObject({
          code: JsonRpcErrorCode.ServiceUnavailable,
          data: { reason: 'upstream_error', recovery: { hint: BOTH_HINT } },
        });
        expect(error?.data?.retryable).toBe(retryable);
        expect(router.hits(SENATE_HOST)).toBe(1);
        expect(router.hits(VOTEVIEW_HOST)).toBeGreaterThanOrEqual(3);
      });

      it("reports Voteview's own timeouts inside the budget as both failing, not as the budget's end", async () => {
        /** The refusal arrives after 300 ms; Voteview never answers. */
        serve(
          () =>
            new Promise((resolve) =>
              setTimeout(() => resolve(textResponse(SENATE_FIREWALL_PAGE, 403)), 300),
            ),
          neverAnswers,
        );
        const ctx = createMockContext();
        const start = Date.now();
        const call = track(service.listVotes(LIST_119_2, ctx));
        await vi.advanceTimersByTimeAsync(CLIENT_TIMEOUT_MS);

        expect((call.state.settledAt as number) - start).toBeLessThan(CALL_BUDGET_MS);
        expect((call.state.error as McpError).message).toBe(BOTH_MESSAGE);
        expect(call.state.error).toMatchObject({ code: JsonRpcErrorCode.ServiceUnavailable });
        /** Two 20 s attempts at each of the three files. */
        expect(router.hits(VOTEVIEW_HOST)).toBe(6);
      });

      it('reports both on both surfaces of congressgov_roll_votes', async () => {
        initSenateVoteService();
        serve(refused, async () => textResponse('Service Unavailable', 503));
        const pending = runToolContract(rollVotesTool, {
          operation: 'list',
          chamber: 'senate',
          congress: 119,
          session: 2,
        });
        await vi.runAllTimersAsync();
        const result = await pending;

        expect(result.isError).toBe(true);
        expect(result.structuredContent).toMatchObject({
          error: {
            code: JsonRpcErrorCode.ServiceUnavailable,
            message: BOTH_MESSAGE,
            data: { reason: 'upstream_error', recovery: { hint: BOTH_HINT } },
          },
        });
        const content = contentText(result);
        expect(content).toContain(BOTH_MESSAGE);
        expect(content).toContain(BOTH_HINT);
        expect(content).not.toContain('legislative/LIS');
        expect(content).not.toContain('static/data/out');
      });
    });

    /** A 429 is never retried: it surfaces as Voteview's rate limit, not as Voteview being unavailable. */
    describe('Voteview rate-limiting the fallback', () => {
      const RATE_LIMITED_MESSAGE =
        "Voteview, which serves Senate votes while the Senate LIS feed can't be read, is rate-limiting this server (HTTP 429, Retry-After 30 s).";
      const RATE_LIMITED_DATA = {
        reason: 'rate_limited',
        retryAfter: 30,
        recovery: {
          hint: "Follow Retry-After when supplied, otherwise wait before retrying; House votes (chamber 'house') are unaffected.",
        },
      };
      const rateLimiting = async () => retryAfterResponse(429, 30);

      it('fails as rate-limited after one request per file, Retry-After intact', async () => {
        serve(refused, rateLimiting);
        const { error } = await settle(service.getVote(VOTE_119_2_256, createMockContext()));
        expect(error).toBeInstanceOf(McpError);
        expect(error?.code).toBe(JsonRpcErrorCode.RateLimited);
        expect(error?.message).toBe(RATE_LIMITED_MESSAGE);
        expect(error?.data).toEqual(RATE_LIMITED_DATA);
        expect(router.hits(SENATE_HOST)).toBe(1);
        expect(voteviewRequests()).toEqual(ALL_119_FILES);
      });

      it('returns the rate limit on both surfaces of congressgov_roll_votes', async () => {
        initSenateVoteService();
        serve(refused, rateLimiting);
        const pending = runToolContract(rollVotesTool, {
          operation: 'list',
          chamber: 'senate',
          congress: 119,
          session: 2,
        });
        await vi.runAllTimersAsync();
        const result = await pending;

        expect(result.isError).toBe(true);
        expect(result.structuredContent).toEqual({
          error: {
            code: JsonRpcErrorCode.RateLimited,
            message: RATE_LIMITED_MESSAGE,
            data: { ...RATE_LIMITED_DATA, retryable: true },
          },
        });
        const content = contentText(result);
        expect(content).toContain(RATE_LIMITED_MESSAGE);
        expect(content).toContain('(reason rate_limited · retryable · retry after 30 s)');
        expect(content).toContain(RATE_LIMITED_DATA.recovery.hint);
        expect(content).not.toContain('static/data/out');
      });
    });
  });

  /**
   * Every request a call makes spends one budget counted from the call's start.
   * The mechanism is tabled in tests/services/call-budget.test.ts; these cases
   * prove this service's wiring, its unbudgeted path, and where the fallback to
   * Voteview lands inside the budget.
   */
  describe('call budget', () => {
    const getVote = (ctx?: ReturnType<typeof createMockContext>) =>
      service.getVote({ congress: 119, session: 2, voteNumber: 256 }, ctx);

    /** senate.gov never answers; Voteview answers as `voteview` does, noting when it is first asked. */
    function serve(voteview: Responder) {
      const asked: { at?: number } = {};
      const router = routeFetch({
        [SENATE_HOST]: neverAnswers,
        [VOTEVIEW_HOST]: (url, init) => {
          asked.at ??= Date.now();
          return voteview(url, init);
        },
      });
      vi.stubGlobal('fetch', router.fetch);
      return { router, asked };
    }

    beforeEach(() => {
      useFakeClock();
      mockFetch.mockImplementation(stalledHeadersFetch);
    });
    afterEach(() => vi.useRealTimers());

    it('clamps the attempt to what the call has left and settles at the budget', async () => {
      const ctx = createMockContext();
      const start = Date.now();
      /** Earlier requests in the same call spent 45 s. */
      await vi.advanceTimersByTimeAsync(45_000);
      const call = track(getVote(ctx));
      await vi.advanceTimersByTimeAsync(CLIENT_TIMEOUT_MS);

      expect(call.state.settledAt).toBe(start + CALL_BUDGET_MS);
      expect(call.state.error).toMatchObject({
        code: JsonRpcErrorCode.Timeout,
        data: {
          reason: 'upstream_timeout',
          budgetMs: CALL_BUDGET_MS,
          retryAttempts: 1,
          recovery: {
            hint: 'Retry after a short delay; the Senate.gov LIS feed may be temporarily unavailable.',
          },
        },
      });
      expect((call.state.error as McpError).message).toBe(
        "senate.gov did not deliver the Senate LIS feed within this call's 50-second budget for upstream requests (1 attempt).",
      );
      expect(mockFetch).toHaveBeenCalledOnce();
      expect(new URL(String(mockFetch.mock.calls[0]![0])).hostname).toBe(SENATE_HOST);
    });

    it('falls back after three timed-out feed attempts with over 10 s of the budget left', async () => {
      const { router, asked } = serve(voteviewServing());
      const ctx = createMockContext();
      const start = Date.now();
      const call = track(getVote(ctx));
      await vi.advanceTimersByTimeAsync(CLIENT_TIMEOUT_MS);

      expect(call.state.value?.source).toEqual(CAPTURED_SOURCE_119);
      expect(router.hits(SENATE_HOST)).toBe(3);
      /** 3 × 12 s attempts and backoffs of 1 s and 2 s, each ±25% jitter. */
      const spent = (asked.at as number) - start;
      expect(spent).toBeGreaterThanOrEqual(36_000 + 2_250);
      expect(spent).toBeLessThanOrEqual(36_000 + 3_750);
      expect(CALL_BUDGET_MS - spent).toBeGreaterThanOrEqual(10_250);
      expect(call.state.settledAt).toBe(asked.at);
    });

    it('ends the call at its budget when Voteview is slow too, naming Voteview', async () => {
      const { router } = serve(neverAnswers);
      const ctx = createMockContext();
      const start = Date.now();
      const call = track(getVote(ctx));
      await vi.advanceTimersByTimeAsync(CLIENT_TIMEOUT_MS);

      expect(call.state.settledAt).toBe(start + CALL_BUDGET_MS);
      expect(call.state.error).toMatchObject({
        code: JsonRpcErrorCode.Timeout,
        data: { reason: 'upstream_timeout', budgetMs: CALL_BUDGET_MS, retryAttempts: 1 },
      });
      expect((call.state.error as McpError).message).toBe(
        "Voteview did not deliver the Senate vote files for the 119th Congress within this call's 50-second budget for upstream requests (1 attempt).",
      );
      expect(router.hits(SENATE_HOST)).toBe(3);
      expect(router.hits(VOTEVIEW_HOST)).toBe(3);
    });

    it('runs three full 12 s feed attempts when no call stands behind the request, then reads Voteview', async () => {
      const { router, asked } = serve(voteviewServing());
      const start = Date.now();
      const call = track(getVote());
      await vi.advanceTimersByTimeAsync(CLIENT_TIMEOUT_MS);

      expect(call.state.value).toMatchObject({
        vote: { voteNumber: 256, count: { yeas: 47, nays: 41 } },
        source: CAPTURED_SOURCE_119,
      });
      /** 3 × 12 s plus two backoffs of 1 s and 2 s, each ±25% jitter. */
      const elapsed = (asked.at as number) - start;
      expect(elapsed).toBeGreaterThanOrEqual(36_000 + 2_250);
      expect(elapsed).toBeLessThanOrEqual(36_000 + 3_750);
      expect(router.hits(SENATE_HOST)).toBe(3);
      expect(router.hits(VOTEVIEW_HOST)).toBe(3);
    });

    it('honors Retry-After on a transient 503 from the Senate LIS feed before retrying, and fails fast past remaining budget', async () => {
      mockFetch
        .mockResolvedValueOnce(retryAfterResponse(503, 10))
        .mockResolvedValueOnce(
          new Response(CLOTURE, { status: 200, headers: { 'content-type': 'application/xml' } }),
        );
      const start = Date.now();
      const call = track(getVote(createMockContext()));
      await vi.advanceTimersByTimeAsync(CLIENT_TIMEOUT_MS);

      expect(call.state.error).toBeUndefined();
      expect(call.state.value?.vote.voteNumber).toBe(1);
      expect(mockFetch).toHaveBeenCalledTimes(2);
      expect((call.state.settledAt as number) - start).toBe(10_000);

      // On congress 100 (before Voteview fallback), a 503 Retry-After exceeding remaining budget fails fast with retryAfter intact.
      mockFetch.mockReset();
      mockFetch.mockResolvedValueOnce(retryAfterResponse(503, 30));
      const pre101Ctx = createMockContext();
      const pre101Start = Date.now();
      await vi.advanceTimersByTimeAsync(25_000);
      const pre101 = track(
        service.getVote({ congress: 100, session: 1, voteNumber: 1 }, pre101Ctx),
      );
      await vi.advanceTimersByTimeAsync(0);
      expect(pre101.state.settledAt).toBe(pre101Start + 25_000);
      expect(pre101.state.error).toMatchObject({
        code: JsonRpcErrorCode.ServiceUnavailable,
        data: { reason: 'upstream_error', retryAfter: 30 },
      });
      expect(mockFetch).toHaveBeenCalledOnce();

      // On congress 119, a LIS 503 Retry-After exceeding remaining budget fails fast after 1 LIS hit and falls back to Voteview immediately.
      const asked: { at?: number } = {};
      const baseVoteview = voteviewServing();
      const router = routeFetch({
        [SENATE_HOST]: async () => retryAfterResponse(503, 30),
        [VOTEVIEW_HOST]: (url, init) => {
          asked.at ??= Date.now();
          return baseVoteview(url, init);
        },
      });
      vi.stubGlobal('fetch', router.fetch);
      const fallbackCtx = createMockContext();
      const fallbackStart = Date.now();
      await vi.advanceTimersByTimeAsync(25_000);
      const fallback = track(getVote(fallbackCtx));
      await vi.advanceTimersByTimeAsync(CLIENT_TIMEOUT_MS);
      expect(fallback.state.error).toBeUndefined();
      expect(fallback.state.value?.source).toEqual(CAPTURED_SOURCE_119);
      expect(router.hits(SENATE_HOST)).toBe(1);
      expect(asked.at).toBe(fallbackStart + 25_000);
    });
  });

  describe('singleton', () => {
    it('initializes and returns the service', () => {
      expect(() => initSenateVoteService()).not.toThrow();
      expect(() => getSenateVoteService()).not.toThrow();
    });
  });

  describe('Senate list bioguideId & againstParty enrichment (issue #165)', () => {
    const s119Files = {
      'S119_rollcalls.csv': captured2026File('S119_rollcalls.csv'),
      'S119_members.csv': captured2026File('S119_members.csv'),
      'S119_votes.csv': captured2026File('S119_votes.csv'),
    };
    const MENU_119_2 = `<?xml version="1.0" encoding="UTF-8"?>
<vote_summary>
  <congress>119</congress>
  <session>2</session>
  <congress_year>2026</congress_year>
  <votes>
    <vote><vote_number>00341</vote_number><vote_date>21-Dec</vote_date><issue>S. 4785</issue><question>On Passage</question><result>Passed</result><vote_tally><yeas>60</yeas><nays>40</nays></vote_tally><title>Lag roll past Voteview latest</title></vote>
    <vote><vote_number>00340</vote_number><vote_date>20-Dec</vote_date><issue>S. 4784</issue><question>On Cloture</question><result>Rejected</result><vote_tally><yeas>56</yeas><nays>42</nays></vote_tally><title>NDAA Cloture</title></vote>
    <vote><vote_number>00005</vote_number><vote_date>08-Jan</vote_date><issue>S.J.Res. 98</issue><question>On the Motion to Discharge</question><result>Agreed to</result><vote_tally><yeas>52</yeas><nays>47</nays></vote_tally><title>Venezuela War Powers</title></vote>
    <vote><vote_number>00002</vote_number><vote_date>06-Jan</vote_date><issue>PN49911</issue><question>On the Nomination</question><result>Confirmed</result><vote_tally><yeas>53</yeas><nays>47</nays></vote_tally><title>Simmons</title></vote>
    <vote><vote_number>00001</vote_number><vote_date>05-Jan</vote_date><issue>PN121</issue><question>On the Nomination</question><result>Confirmed</result><vote_tally><yeas>50</yeas><nays>35</nays></vote_tally><title>Bass</title></vote>
  </votes>
</vote_summary>`;

    afterEach(() => {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    });

    it('enriches LIS-answered list rows with voteCast/partyYeas/partyNays, emits enrichmentSource, and filters againstParty before paging', async () => {
      const router = routeFetch({
        [SENATE_HOST]: async () => textResponse(MENU_119_2),
        [VOTEVIEW_HOST]: voteviewServing(s119Files),
      });
      vi.stubGlobal('fetch', router.fetch);
      const svc = new SenateVoteService();

      const all = await svc.listVotes(
        {
          congress: 119,
          session: 2,
          order: 'recent',
          limit: 10,
          offset: 0,
          bioguideId: 'M001153',
        },
        createMockContext(),
      );
      expect(all.source).toBeUndefined();
      expect(all.enrichmentSource).toMatchObject({
        name: 'Voteview',
        congress: 119,
        latestVote: { session: 2, voteNumber: 340, date: '2026-12-20' },
      });
      expect(all.memberListSummary).toMatchObject({
        memberFound: true,
        sessionPositionCount: 4,
        lagCount: 1,
        unfilteredCount: 5,
      });
      expect(all.data[0]).not.toHaveProperty('voteCast'); // roll 341 lag
      expect(all.data.find((r) => r.voteNumber === 5)).toMatchObject({
        voteCast: 'Yea',
        partyYeas: 5,
        partyNays: 47,
      });
      expect(all.data.find((r) => r.voteNumber === 1)).toMatchObject({
        voteCast: 'Not Voting',
        partyYeas: 43,
        partyNays: 1,
      });

      /** againstParty: true filters before slicing and reuses the cached Voteview congress (0 extra Voteview calls). */
      const breaks = await svc.listVotes(
        {
          congress: 119,
          session: 2,
          order: 'recent',
          limit: 1,
          offset: 0,
          bioguideId: 'M001153',
          againstParty: true,
        },
        createMockContext(),
      );
      expect(breaks.data.map((r) => r.voteNumber)).toEqual([5]);
      expect(breaks.pagination).toEqual({ count: 1, nextOffset: null });
      expect(breaks.memberListSummary?.lagCount).toBe(1);
      expect(router.hits(VOTEVIEW_HOST)).toBe(3);

      /** Past-end offset on againstParty: true returns count = filtered match count (1), not unfiltered (5). */
      const pastEnd = await svc.listVotes(
        {
          congress: 119,
          session: 2,
          order: 'recent',
          limit: 5,
          offset: 10,
          bioguideId: 'M001153',
          againstParty: true,
        },
        createMockContext(),
      );
      expect(pastEnd.data).toEqual([]);
      expect(pastEnd.pagination).toEqual({ count: 1, nextOffset: null });
      expect(pastEnd.enrichmentSource).toBeUndefined();
    });

    it('reuses VoteviewCongress on LIS fallback with 0 duplicate fetches and omits enrichmentSource when source is present', async () => {
      const router = routeFetch({
        [SENATE_HOST]: async () => textResponse(SENATE_FIREWALL_PAGE, 403),
        [VOTEVIEW_HOST]: voteviewServing(s119Files),
      });
      vi.stubGlobal('fetch', router.fetch);
      const svc = new SenateVoteService();

      const breaks = await svc.listVotes(
        {
          congress: 119,
          session: 2,
          order: 'recent',
          limit: 10,
          offset: 0,
          bioguideId: 'M001153',
          againstParty: true,
        },
        createMockContext(),
      );
      expect(breaks.data.map((r) => r.voteNumber)).toEqual([5]);
      expect(breaks.pagination).toEqual({ count: 1, nextOffset: null });
      expect(breaks.source).toMatchObject({
        name: 'Voteview',
        congress: 119,
        latestVote: { session: 2, voteNumber: 340, date: '2026-12-20' },
      });
      expect(breaks.enrichmentSource).toBeUndefined();
      expect(router.hits(VOTEVIEW_HOST)).toBe(3);
    });

    it('makes 0 Voteview requests on an empty LIS session and fails closed on Voteview 429', async () => {
      const emptyXml =
        '<?xml version="1.0" encoding="UTF-8"?><vote_summary><congress>119</congress><session>2</session><votes></votes></vote_summary>';
      const emptyRouter = routeFetch({
        [SENATE_HOST]: async () => textResponse(emptyXml),
        [VOTEVIEW_HOST]: voteviewServing(s119Files),
      });
      vi.stubGlobal('fetch', emptyRouter.fetch);
      const emptyRes = await new SenateVoteService().listVotes(
        {
          congress: 119,
          session: 2,
          order: 'recent',
          limit: 10,
          offset: 0,
          bioguideId: 'M001153',
        },
        createMockContext(),
      );
      expect(emptyRes.data).toEqual([]);
      expect(emptyRouter.hits(VOTEVIEW_HOST)).toBe(0);

      const rateLimitedRouter = routeFetch({
        [SENATE_HOST]: async () => textResponse(MENU_119_2),
        [VOTEVIEW_HOST]: async () => retryAfterResponse(429, 20),
      });
      vi.stubGlobal('fetch', rateLimitedRouter.fetch);
      await expect(
        new SenateVoteService().listVotes(
          {
            congress: 119,
            session: 2,
            order: 'recent',
            limit: 10,
            offset: 0,
            bioguideId: 'M001153',
          },
          createMockContext(),
        ),
      ).rejects.toMatchObject({
        code: JsonRpcErrorCode.RateLimited,
        data: { reason: 'rate_limited', retryAfter: 20 },
      });
    });

    it('shares the VoteviewSource singleton when initVoteviewSource() and initSenateVoteService() are both initialized', async () => {
      const router = routeFetch({
        [SENATE_HOST]: async () => textResponse(MENU_119_2),
        [VOTEVIEW_HOST]: voteviewServing(s119Files),
      });
      vi.stubGlobal('fetch', router.fetch);
      initVoteviewSource();
      initSenateVoteService();

      await getSenateVoteService().listVotes(
        {
          congress: 119,
          session: 2,
          order: 'recent',
          limit: 5,
          offset: 0,
          bioguideId: 'M001153',
        },
        createMockContext(),
      );
      expect(router.hits(VOTEVIEW_HOST)).toBe(3);

      /** A second call via a custom injected VoteviewSource stays isolated. */
      const custom = new VoteviewSource();
      await new SenateVoteService(undefined, custom).listVotes(
        {
          congress: 119,
          session: 2,
          order: 'recent',
          limit: 5,
          offset: 0,
          bioguideId: 'M001153',
        },
        createMockContext(),
      );
      expect(router.hits(VOTEVIEW_HOST)).toBe(6);
    });
  });
});
