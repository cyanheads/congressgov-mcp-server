/**
 * @fileoverview Printed hearing list, detail, GovInfo enrichment, title filter,
 * and transcript reads at the HTTP boundary.
 * @module tests/mcp-server/tools/definitions/hearings.tool.test
 */
import { z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext, getEnrichment, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetServerConfig } from '@/config/server-config.js';
import { hearingsTool } from '@/mcp-server/tools/definitions/hearings.tool.js';
import { initCongressApi } from '@/services/congress-api/congress-api-service.js';
import { initCongressDocuments } from '@/services/congress-documents/congress-documents-service.js';
import { GovInfoService, initGovInfo } from '@/services/govinfo/govinfo-service.js';
import {
  contentText,
  jsonResponse,
  stalledHeadersFetch,
  track,
  useFakeClock,
} from '../../../helpers/budget-fixtures.js';

const identity = { congress: 116, chamber: 'Senate', jacketNumber: '53974' };
const bare = 'https://congress.gov/116/chrg/CHRG-116shrg53974/generated/CHRG-116shrg53974.htm';
const canonical = bare.replace('https://', 'https://www.');

interface Counts {
  congress: number;
  documents: number;
  govinfo: number;
}

type RouteHandler = (url: URL, init?: RequestInit) => Response | Promise<Response>;

function installRouter(handlers: {
  congress?: RouteHandler;
  govinfo?: RouteHandler;
  documents?: RouteHandler;
}) {
  const counts: Counts = { congress: 0, govinfo: 0, documents: 0 };
  const calls: Array<{ url: URL; init?: RequestInit | undefined }> = [];
  const fn = vi.fn<typeof fetch>(async (input, init) => {
    const url = new URL(String(input));
    calls.push({ url, init });
    if (url.hostname === 'api.congress.gov' && handlers.congress) {
      counts.congress++;
      return handlers.congress(url, init);
    }
    if (url.hostname === 'api.govinfo.gov' && handlers.govinfo) {
      counts.govinfo++;
      return handlers.govinfo(url, init);
    }
    if (url.hostname === 'www.congress.gov' && handlers.documents) {
      counts.documents++;
      return handlers.documents(url, init);
    }
    throw new Error(`unmocked fetch: ${url.href}`);
  });
  vi.stubGlobal('fetch', fn);
  return { fn, counts, calls };
}

describe('printed hearings', () => {
  beforeEach(() => {
    vi.useRealTimers();
    resetServerConfig();
    vi.stubEnv('CONGRESS_API_KEY', 'test-api-key');
    initCongressApi();
    initCongressDocuments();
    initGovInfo();
    installRouter({});
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    resetServerConfig();
  });

  it('pages every chamber, enriches with GovInfo, preserves NoChamber, and renders labeled Markdown on list and get', async () => {
    const row = { jacketNumber: 40895, chamber: 'NoChamber', congress: 116 };
    const hearing = { ...row, citation: 'J.Hrg.116-281', committees: [{ systemCode: 'jjec00' }] };
    const { counts, calls } = installRouter({
      congress: (url) => {
        if (url.pathname === '/v3/hearing/116') {
          return jsonResponse({ hearings: [row], pagination: { count: 29, next: 'next' } });
        }
        if (url.pathname === '/v3/hearing/116/nochamber/40895') {
          return jsonResponse({ hearing });
        }
        throw new Error(`unmocked congress path: ${url.pathname}`);
      },
      govinfo: () =>
        jsonResponse({
          count: 1,
          nextPage: null,
          packages: [
            {
              packageId: 'CHRG-116jhrg40895',
              title: 'Joint Economic Report',
              dateIssued: '2020-03-10',
            },
          ],
        }),
    });

    const page = await runToolContract(hearingsTool, {
      operation: 'list',
      congress: 116,
      limit: 1,
      offset: 2,
    });
    expect(page.structuredContent).toMatchObject({
      data: [{ ...row, title: 'Joint Economic Report', dateIssued: '2020-03-10' }],
      pagination: { count: 29, nextOffset: 3 },
      effectiveQuery: 'Printed hearings in Congress 116',
      totalCount: 29,
    });
    const listText = contentText(page);
    expect(listText).toContain('**29 results** | next offset: 3');
    expect(listText).toContain('### 1. Joint Economic Report');
    expect(listText).toContain('**Chamber:** NoChamber');
    expect(listText).toContain('**Jacket:** 40895');
    expect(listText).toContain('**Issued:** 2020-03-10');
    expect(listText).not.toContain('"jacketNumber"');
    expect(calls[0]?.url.pathname).toBe('/v3/hearing/116');
    expect(calls[0]?.url.searchParams.get('offset')).toBe('2');

    const detail = await runToolContract(hearingsTool, { operation: 'get', ...row });
    expect(detail.structuredContent).toMatchObject({ hearing });
    const detailText = contentText(detail);
    expect(detailText).toContain('# NoChamber hearing, jacket 40895');
    expect(detailText).toContain('**Committee:** jjec00');
    expect(detailText).not.toContain('"citation"');
    expect(counts).toEqual({ congress: 2, govinfo: 1, documents: 0 });
  });

  it('attaches title and dateIssued independently on captured 118th rows, keeps NoChamber, and leaves unmatched rows unchanged', async () => {
    const rows = [
      {
        chamber: 'Senate',
        congress: 118,
        jacketNumber: 59593,
        number: 593,
        updateDate: '2026-12-11T03:21:24Z',
        url: 'https://api.congress.gov/v3/hearing/118/senate/59593',
      },
      { chamber: 'NoChamber', congress: 118, jacketNumber: 59413, number: 583 },
      { chamber: 'NoChamber', congress: 118, jacketNumber: 56028, number: 351 },
      { chamber: 'House', congress: 118, jacketNumber: 54226 },
      { chamber: 'House', congress: 118, jacketNumber: 52186 },
      { chamber: 'House', congress: 118, jacketNumber: 99999 },
    ];
    installRouter({
      congress: () => jsonResponse({ hearings: rows, pagination: { count: rows.length } }),
      govinfo: () =>
        jsonResponse({
          count: 5,
          nextPage: null,
          packages: [
            {
              packageId: 'CHRG-118shrg59593',
              title: 'The Financial Stability Oversight Council Annual Report to Congress',
              dateIssued: '2024-02-08',
            },
            {
              packageId: 'CHRG-118shrg59413',
              title: 'Joint Filed As SHRG',
              dateIssued: '2024-06-01',
            },
            { packageId: 'CHRG-118shrg56028', title: 'Second SHRG', dateIssued: '2024-05-01' },
            { packageId: 'CHRG-118hhrg54226', title: null, dateIssued: '2023-11-30' },
            {
              packageId: 'CHRG-118hhrg52186',
              title: 'BUDGET\n PROPOSAL',
              dateIssued: '2023-05-10',
            },
          ],
        }),
    });

    const res = await runToolContract(hearingsTool, { operation: 'list', congress: 118 });
    const data = (res.structuredContent as { data: Array<Record<string, unknown>> }).data;
    expect(data[0]).toMatchObject({
      title: 'The Financial Stability Oversight Council Annual Report to Congress',
      dateIssued: '2024-02-08',
    });
    expect(data[1]).toMatchObject({ chamber: 'NoChamber', title: 'Joint Filed As SHRG' });
    expect(data[2]).toMatchObject({ chamber: 'NoChamber', title: 'Second SHRG' });
    expect(data[3]).toEqual({
      chamber: 'House',
      congress: 118,
      jacketNumber: 54226,
      dateIssued: '2023-11-30',
    });
    expect('title' in (data[3] ?? {})).toBe(false);
    expect(data[4]?.title).toBe('BUDGET\n PROPOSAL');
    expect(data[5]).toEqual({ chamber: 'House', congress: 118, jacketNumber: 99999 });

    const text = contentText(res);
    expect(text).toContain('### 5. BUDGET PROPOSAL');
    expect(text).toContain('### 4. House hearing, jacket 54226');
    expect(text).toContain('### 6. House hearing, jacket 99999');
  });

  it.each([
    ['429', () => new Response('limit', { status: 429 }), /rate-limited/i],
    [
      '403 API_KEY_INVALID',
      () => new Response(JSON.stringify({ error: { code: 'API_KEY_INVALID' } }), { status: 403 }),
      /CONGRESS_API_KEY/,
    ],
    ['malformed JSON', () => new Response('{bad', { status: 200 }), /unavailable/i],
  ])('degrades unfiltered list with a notice on GovInfo %s', async (_label, makeResp, pattern) => {
    const row = { chamber: 'Senate', congress: 118, jacketNumber: 59593 };
    installRouter({
      congress: () => jsonResponse({ hearings: [row], pagination: { count: 1 } }),
      govinfo: () => makeResp(),
    });
    const res = await runToolContract(hearingsTool, { operation: 'list', congress: 118 });
    expect(res.isError).not.toBe(true);
    expect(res.structuredContent).toMatchObject({
      data: [row],
      notice: expect.stringMatching(pattern),
    });
    expect(contentText(res)).toContain('### 1. Senate hearing, jacket 59593');
    expect(contentText(res)).toMatch(pattern);
  });

  it('degrades unfiltered list after 10s wait without aborting a concurrent filtered caller sharing a multi-page load', async () => {
    useFakeClock();
    vi.setSystemTime(new Date('2026-12-16T00:00:00Z'));
    let resolvePage1: ((res: Response) => void) | undefined;
    let resolvePage2: ((res: Response) => void) | undefined;
    let page2Signal: AbortSignal | undefined;
    const row = { chamber: 'Senate', congress: 118, jacketNumber: 59593 };
    const { counts } = installRouter({
      congress: () => jsonResponse({ hearings: [row], pagination: { count: 1 } }),
      govinfo: (url, init) => {
        const mark = url.searchParams.get('offsetMark');
        const signal = init?.signal ?? undefined;
        return new Promise<Response>((resolve, reject) => {
          signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
          if (mark === '*') {
            resolvePage1 = resolve;
          } else {
            page2Signal = signal;
            resolvePage2 = resolve;
          }
        });
      },
    });

    const unfiltered = track(runToolContract(hearingsTool, { operation: 'list', congress: 118 }));
    const filtered = track(
      runToolContract(hearingsTool, {
        operation: 'list',
        congress: 118,
        chamber: 'senate',
        filter: 'oversight',
      }),
    );

    // Page 1 returns at 6s (within the 10s attempt timeout); page 2 stays pending past 10s.
    await vi.advanceTimersByTimeAsync(6_000);
    resolvePage1?.(
      jsonResponse({
        count: 2,
        nextPage: 'https://api.govinfo.gov/collections/CHRG/1970-01-01T00:00:00Z?offsetMark=p2',
        packages: [{ packageId: 'CHRG-118shrg1', title: 'First Page' }],
      }),
    );
    await vi.advanceTimersByTimeAsync(4_000);
    await unfiltered.done;
    expect(unfiltered.state.value?.isError).not.toBe(true);
    expect(unfiltered.state.value?.structuredContent).toMatchObject({
      data: [row],
      notice: expect.stringMatching(/in time/i),
    });
    expect(page2Signal?.aborted).toBe(false);
    expect(filtered.state.settledAt).toBeUndefined();
    expect(counts.govinfo).toBe(2);

    resolvePage2?.(
      jsonResponse({
        count: 2,
        nextPage: null,
        packages: [{ packageId: 'CHRG-118shrg59593', title: 'Oversight Council' }],
      }),
    );
    await filtered.done;
    expect(filtered.state.value?.isError).not.toBe(true);
    expect(filtered.state.value?.structuredContent).toMatchObject({
      data: [{ ...row, title: 'Oversight Council' }],
      totalCount: 1,
    });
    expect(counts.govinfo).toBe(2);
  });

  it('throws RequestCancelled on caller abort during unfiltered enrichment instead of degrading', async () => {
    const ctrl = new AbortController();
    installRouter({
      congress: () =>
        jsonResponse({
          hearings: [{ chamber: 'Senate', congress: 118, jacketNumber: 59593 }],
          pagination: { count: 1 },
        }),
      govinfo: (url, init) => {
        ctrl.abort();
        return stalledHeadersFetch(url, init);
      },
    });
    const res = await runToolContract(
      hearingsTool,
      { operation: 'list', congress: 118 },
      { context: { signal: ctrl.signal } },
    );
    expect(res.isError).toBe(true);
    expect(res.structuredContent).toMatchObject({
      error: { code: JsonRpcErrorCode.RequestCancelled },
    });
  });

  it('filters by whole normalized words in any order, slices matches, echoes filter, and composes untitled/no-match notices', async () => {
    const rows = [
      { chamber: 'Senate', congress: 118, jacketNumber: 1 },
      { chamber: 'Senate', congress: 118, jacketNumber: 2 },
      { chamber: 'Senate', congress: 118, jacketNumber: 3 },
      { chamber: 'Senate', congress: 118, jacketNumber: 4 },
      { chamber: 'Senate', congress: 118, jacketNumber: 5 },
    ];
    const { counts, calls } = installRouter({
      congress: (url) => {
        expect(url.pathname).toBe('/v3/hearing/118/senate');
        return jsonResponse({ hearings: rows, pagination: { count: rows.length } });
      },
      govinfo: () =>
        jsonResponse({
          count: 4,
          nextPage: null,
          packages: [
            {
              packageId: 'CHRG-118shrg1',
              title: 'Caf\u{00e9} Tax Reform',
              dateIssued: '2024-01-01',
            },
            { packageId: 'CHRG-118shrg2', title: 'Taxation of Digital Assets' },
            { packageId: 'CHRG-118shrg3', title: 'Federal\nTax on Caf\u{00e9}s and Cafe' },
            { packageId: 'CHRG-118shrg4', title: null, dateIssued: '2024-02-01' },
            // jacket 5 unmatched
          ],
        }),
    });

    const hit = await runToolContract(hearingsTool, {
      operation: 'list',
      congress: 118,
      chamber: 'Senate',
      filter: '  tax cafe  ',
      limit: 1,
      offset: 1,
    });
    expect(hit.structuredContent).toMatchObject({
      data: [
        {
          chamber: 'Senate',
          congress: 118,
          jacketNumber: 3,
          title: 'Federal\nTax on Caf\u{00e9}s and Cafe',
        },
      ],
      pagination: { count: 2, nextOffset: null },
      totalCount: 2,
      effectiveQuery: 'Printed hearings in Congress 118 (senate, filter=tax cafe)',
      notice:
        "2 of 5 hearings in this scope have no GovInfo title and could not be checked against 'tax cafe'.",
    });
    expect(contentText(hit)).toContain('**2 results**');
    expect(contentText(hit)).toContain('### 1. Federal Tax on Caf\u{00e9}s and Cafe');
    expect(counts).toEqual({ congress: 1, govinfo: 1, documents: 0 });
    expect(calls[0]?.url.pathname).toBe('/v3/hearing/118/senate');

    // Past-end offset on filtered matches emits past-end message, not no-match notice.
    const pastEnd = await runToolContract(hearingsTool, {
      operation: 'list',
      congress: 118,
      chamber: 'senate',
      filter: 'tax cafe',
      offset: 5,
    });
    expect(pastEnd.structuredContent).toMatchObject({
      data: [],
      pagination: { count: 2, nextOffset: null },
      notice:
        "2 of 5 hearings in this scope have no GovInfo title and could not be checked against 'tax cafe'.",
    });
    expect(contentText(pastEnd)).toContain('past the end of 2 total items');

    // Zero matches composes untitled notice with no-match notice.
    const miss = await runToolContract(hearingsTool, {
      operation: 'list',
      congress: 118,
      chamber: 'senate',
      filter: 'nonexistent',
    });
    expect(miss.structuredContent).toMatchObject({
      data: [],
      pagination: { count: 0, nextOffset: null },
      totalCount: 0,
      notice:
        "2 of 5 hearings in this scope have no GovInfo title and could not be checked against 'nonexistent'. No titled hearings matched 'nonexistent'. Try fewer words, omit chamber, or omit filter to browse all hearings.",
    });
    expect(contentText(miss)).toContain('_No matching results._');
    // Roster and GovInfo were both cached from the first call.
    expect(counts).toEqual({ congress: 1, govinfo: 1, documents: 0 });
  });

  describe('distinct words matched', () => {
    /** 512 distinct words, all in one title. */
    const WORDS = Array.from({ length: 512 }, (_, i) => `t${i.toString(36)}`);
    /** The printed hearing title with the most distinct words from the 99th through 119th Congresses (167). */
    const LONGEST_TITLE =
      'Legislative Hearing on H.R. 1437, to Authorize Livestock Producers and Their Employees to Take Black Vultures in Order to Prevent Death, Injury, or Destruction to Livestock, and for Other Purposes, "Black Vulture Relief Act of 2023"; H.R. 1792, to Amend the South Pacific Tuna Act of 1988, and for Other Purposes, "South Pacific Tuna Treaty Act of 2023"; H.R. 2950, to Authorize the Secretary of the Interior, Through the Coastal Program of the United States Fish and Wildlife Service, to Work with Willing Partners and Provide Support to Efforts to Assess, Protect, Restore, and Enhance Important Coastal Landscapes that Provide Fish and Wildlife Habitat on Which Certain Federal Trust Species Depend, and for Other Purposes, "Coastal Habitat Conservation Act of 2023"; H.R. 2982, to Establish the New York-New Jersey Watershed Restoration Program, and for Other Purposes, "New York-New Jersey Watershed Protection Act"; H.R. 4051, to Direct the Secretary of Commerce to Establish a Task Force Regarding Shark Depredation, and for Other Purposes, "Supporting the Health of Aquatic Systems Through Research Knowledge and Enhanced Dialogue Act (Sharked) Act"; H.R. 4094, to Amend the Central Utah Project Completion Act to Authorize Expenditures for the Conduct of Certain Water Conservation Measures in the Great Salt Lake Basin, and for Other Purposes, "Great Salt Lake Stewardship Act"; H.R. 4587, to Provide that the Administrator of the National Oceanic and Atmospheric Administration Shall Not Issue an Interim or Final Rule that Includes an Area Closure in the South Atlantic for Species Managed Under the Snapper-Grouper Fishery Management Plan Until the South Atlantic Great Red Snapper Count Study Is Complete and the Data Related to that Study Is Integrated into the Stock Assessment, "Red Snapper Act"; and H.R. 4596, to Reauthorize the Bureau of Reclamation to Provide Cost-Shared Funding to Implement the Endangered and Threatened Fish Recovery Programs for the Upper Colorado and San Juan River Basins, "Upper Colorado and San Juan River Basins Endangered Fish Recovery Programs Reauthorization Act of 2023"';
    const bound = (left: number) =>
      `Only the first 512 distinct words of filter were matched; ${left} more ${left === 1 ? 'was' : 'were'} left out.`;

    beforeEach(() => {
      const rows = [1, 2, 3].map((jacketNumber) => ({
        chamber: 'House',
        congress: 118,
        jacketNumber,
      }));
      installRouter({
        congress: () => jsonResponse({ hearings: rows, pagination: { count: rows.length } }),
        govinfo: () =>
          jsonResponse({
            count: 3,
            nextPage: null,
            packages: [
              { packageId: 'CHRG-118hhrg1', title: WORDS.join(' ') },
              { packageId: 'CHRG-118hhrg2', title: LONGEST_TITLE },
              { packageId: 'CHRG-118hhrg3', title: 'Oversight of the Black Vulture' },
            ],
          }),
      });
    });

    async function listFiltered(filter: string) {
      const result = await runToolContract(hearingsTool, {
        operation: 'list',
        congress: 118,
        filter,
      });
      expect(result.isError).toBeFalsy();
      const sc = result.structuredContent as {
        data: Array<{ jacketNumber: number }>;
        notice?: string;
      };
      return { result, sc, jackets: sc.data.map((row) => row.jacketNumber) };
    }

    it('states the bound in the filter description', () => {
      expect(hearingsTool.input.shape.filter.description).toContain(
        'at most 512 distinct words are matched',
      );
    });

    it('matches a whole printed title with 167 distinct words', async () => {
      const { sc, jackets } = await listFiltered(LONGEST_TITLE);
      expect(jackets).toEqual([2]);
      expect(sc.notice).toBeUndefined();
    });

    it('counts the 512th distinct word against a title', async () => {
      const { result, sc, jackets } = await listFiltered(
        [...WORDS.slice(0, 511), 'zzzz'].join(' '),
      );
      expect(jackets).toEqual([]);
      expect(sc.notice).toMatch(/^No titled hearings matched '/);
      expect(contentText(result)).not.toContain('distinct words');
    });

    it('leaves out the distinct words past the first 512 and says so on both surfaces', async () => {
      const { result, sc, jackets } = await listFiltered([...WORDS, 'zzzz'].join(' '));
      expect(jackets).toEqual([1]);
      expect(sc.notice).toBe(bound(1));
      expect(contentText(result)).toContain(bound(1));
    });
  });

  it('skips GovInfo on filtered list when page 1 count is 0 and treats blank filter as unset', async () => {
    const { counts } = installRouter({
      congress: () => jsonResponse({ hearings: [], pagination: { count: 0 } }),
      govinfo: () => {
        throw new Error('GovInfo must not be called');
      },
    });
    const emptyFiltered = await runToolContract(hearingsTool, {
      operation: 'list',
      congress: 120,
      filter: 'budget',
    });
    expect(emptyFiltered.isError).not.toBe(true);
    expect(emptyFiltered.structuredContent).toMatchObject({
      data: [],
      pagination: { count: 0, nextOffset: null },
      effectiveQuery: 'Printed hearings in Congress 120 (filter=budget)',
    });
    expect(counts).toEqual({ congress: 1, govinfo: 0, documents: 0 });

    const blankFilter = await runToolContract(hearingsTool, {
      operation: 'list',
      congress: 120,
      filter: '   \t  ',
    });
    expect(blankFilter.isError).not.toBe(true);
    expect(blankFilter.structuredContent).toMatchObject({
      effectiveQuery: 'Printed hearings in Congress 120',
    });
    expect(counts).toEqual({ congress: 2, govinfo: 0, documents: 0 });
  });

  it.each([
    [
      '429',
      () => new Response('limit', { status: 429, headers: { 'retry-after': '45' } }),
      'rate_limited',
      JsonRpcErrorCode.RateLimited,
    ],
    [
      '403 API_KEY_INVALID',
      () => new Response(JSON.stringify({ error: { code: 'API_KEY_INVALID' } }), { status: 403 }),
      'api_key_rejected',
      JsonRpcErrorCode.ConfigurationError,
    ],
    [
      'malformed JSON',
      () => new Response('{bad', { status: 200 }),
      'upstream_error',
      JsonRpcErrorCode.ServiceUnavailable,
    ],
  ])(
    'fails closed on filtered list when GovInfo returns %s',
    async (_label, makeResp, reason, code) => {
      installRouter({
        congress: () =>
          jsonResponse({
            hearings: [{ chamber: 'Senate', congress: 118, jacketNumber: 59593 }],
            pagination: { count: 1 },
          }),
        govinfo: () => makeResp(),
      });
      const res = await runToolContract(hearingsTool, {
        operation: 'list',
        congress: 118,
        filter: 'oversight',
      });
      expect(res.isError).toBe(true);
      expect(res.structuredContent).toMatchObject({
        error: { code, data: { reason, ...(reason === 'rate_limited' ? { retryAfter: 45 } : {}) } },
      });
      expect(contentText(res)).toContain('GovInfo');
      expect(contentText(res)).not.toContain('59593');
      if (reason === 'rate_limited') {
        expect(contentText(res)).toContain(', Retry-After 45 s');
        expect(contentText(res)).toContain('(reason rate_limited · retryable · retry after 45 s)');
      }
    },
  );

  it('rejects punctuation-only and combining-mark-only filters with invalid_filter before fetching', async () => {
    const { counts } = installRouter({});
    for (const filter of ['---...', `!@#${String.fromCodePoint(0x0301)}`]) {
      const result = await runToolContract(hearingsTool, {
        operation: 'list',
        congress: 118,
        filter,
      });
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        error: {
          code: JsonRpcErrorCode.ValidationError,
          data: { reason: 'invalid_filter', retryable: false },
        },
      });
    }
    expect(counts).toEqual({ congress: 0, govinfo: 0, documents: 0 });
  });

  it('reports non-blank filter as ignored on get and content without calling GovInfo, and ignores blank filter silently', async () => {
    const hearing = { title: 'Test Hearing', formats: [{ type: 'Formatted Text', url: bare }] };
    const { counts } = installRouter({
      congress: () => jsonResponse({ hearing }),
      documents: () =>
        new Response('<pre>Hello transcript</pre>', { headers: { 'Content-Type': 'text/html' } }),
    });

    const getIgnored = await runToolContract(hearingsTool, {
      ...identity,
      operation: 'get',
      filter: 'budget',
    });
    expect(getIgnored.structuredContent).toMatchObject({
      notice: "'get' does not use filter, so it was ignored.",
    });

    const getBlank = await runToolContract(hearingsTool, {
      ...identity,
      operation: 'get',
      filter: '   ',
    });
    expect((getBlank.structuredContent as Record<string, unknown>).notice).toBeUndefined();

    const contentIgnored = await runToolContract(hearingsTool, {
      ...identity,
      operation: 'content',
      filter: 'budget',
    });
    expect(contentIgnored.structuredContent).toMatchObject({
      notice: "'content' does not use filter, so it was ignored.",
    });

    const getBoth = await runToolContract(hearingsTool, {
      ...identity,
      operation: 'get',
      find: 'witness',
      filter: 'budget',
    });
    expect(getBoth.structuredContent).toMatchObject({
      notice: "'get' does not use find or filter, so they were ignored.",
    });
    expect(counts).toEqual({ congress: 4, govinfo: 0, documents: 1 });
  });

  it('propagates RequestCancelled and upstream_timeout on filtered list when GovInfo stalls or is aborted', async () => {
    const ctrl = new AbortController();
    installRouter({
      congress: () =>
        jsonResponse({
          hearings: [{ chamber: 'Senate', congress: 118, jacketNumber: 59593 }],
          pagination: { count: 1 },
        }),
      govinfo: (url, init) => {
        ctrl.abort();
        return stalledHeadersFetch(url, init);
      },
    });
    const cancelled = await runToolContract(
      hearingsTool,
      { operation: 'list', congress: 118, filter: 'oversight' },
      { context: { signal: ctrl.signal } },
    );
    expect(cancelled.isError).toBe(true);
    expect(cancelled.structuredContent).toMatchObject({
      error: { code: JsonRpcErrorCode.RequestCancelled },
    });

    useFakeClock();
    vi.setSystemTime(new Date('2026-12-16T00:00:00Z'));
    installRouter({
      congress: () =>
        jsonResponse({
          hearings: [{ chamber: 'Senate', congress: 118, jacketNumber: 59593 }],
          pagination: { count: 1 },
        }),
      govinfo: stalledHeadersFetch,
    });
    const timedOut = track(
      runToolContract(hearingsTool, { operation: 'list', congress: 119, filter: 'oversight' }),
    );
    await vi.runAllTimersAsync();
    await timedOut.done;
    expect(timedOut.state.value?.isError).toBe(true);
    expect(timedOut.state.value?.structuredContent).toMatchObject({
      error: { code: JsonRpcErrorCode.Timeout, data: { reason: 'upstream_timeout' } },
    });
    expect(contentText(timedOut.state.value!)).toContain('GovInfo');
  });

  it('isolates GovInfo calls from CongressApiService DEMO_KEY rate-limit accounting', async () => {
    resetServerConfig();
    vi.stubEnv('CONGRESS_API_KEY', 'DEMO_KEY');
    initCongressApi();
    initGovInfo();
    const { counts } = installRouter({
      congress: () => jsonResponse({ hearings: [], pagination: { count: 0 } }),
      govinfo: () => jsonResponse({ count: 0, nextPage: null, packages: [] }),
    });
    // Make 31 distinct uncached GovInfo requests (exceeding Congress.gov's 30/hr DEMO_KEY cap).
    for (let c = 1; c <= 31; c++) {
      const fresh = new GovInfoService();
      await fresh.getHearingTitles(c);
    }
    const page = await runToolContract(hearingsTool, { operation: 'list', congress: 118 });
    expect(page.isError).not.toBe(true);
    expect(counts).toEqual({ congress: 1, govinfo: 31, documents: 0 });
  });

  it('reads a GPO window from the canonical host and preserves both continuations', async () => {
    const hearing = { formats: [{ type: 'Formatted Text', url: bare }] };
    const { counts, calls } = installRouter({
      congress: () => jsonResponse({ hearing }),
      documents: () =>
        new Response('<pre>First\nSecond</pre>', { headers: { 'Content-Type': 'text/html' } }),
    });
    const read = (characterOffset: number) =>
      runToolContract(hearingsTool, {
        ...identity,
        operation: 'content',
        characterLimit: 6,
        characterOffset,
      });
    const first = await read(0);
    expect(first.structuredContent).toMatchObject({
      content: {
        sourceUrl: canonical,
        text: 'First\n',
        offset: 0,
        nextOffset: 6,
        totalCharacters: 12,
      },
    });
    expect(contentText(first)).toContain('First\n');
    expect(calls[1]?.url.href).toBe(canonical);
    const second = await read(6);
    expect(second.structuredContent).toMatchObject({
      content: { text: 'Second', offset: 6, nextOffset: null },
    });
    expect(contentText(second)).toContain('Second');
    expect(counts).toEqual({ congress: 2, govinfo: 0, documents: 1 });
  });

  it('finds a witness heading and distinguishes an absent phrase on both surfaces', async () => {
    const hearing = { formats: [{ type: 'Formatted Text', url: bare }] };
    installRouter({
      congress: () => jsonResponse({ hearing }),
      documents: () =>
        new Response('<pre>INTRO\nTestimony of Green</pre>', {
          headers: { 'Content-Type': 'text/html' },
        }),
    });
    const read = (find: string) =>
      runToolContract(hearingsTool, { ...identity, operation: 'content', find, characterLimit: 9 });
    const hit = await read('testimony');
    expect(hit.structuredContent).toMatchObject({
      content: { found: true, offset: 6, text: 'Testimony', nextOffset: 15 },
    });
    expect(contentText(hit)).toContain('Testimony');
    const miss = await read('Brown');
    expect(miss.structuredContent).toMatchObject({
      content: { found: false, totalCharacters: 24 },
    });
    expect(contentText(miss)).toMatch(/no match/i);
  });

  it.each([
    [[], 'document_unavailable'],
    [[{ type: 'PDF', url: 'https://www.congress.gov/hearing.pdf' }], 'format_unavailable'],
    [[{ type: 'Formatted Text', url: 'https://example.org/hearing.htm' }], 'document_unavailable'],
  ] as const)(
    'reports the available formats without fetching unsupported documents',
    async (formats, reason) => {
      const { counts } = installRouter({
        congress: () => jsonResponse({ hearing: { formats } }),
      });
      const result = await runToolContract(hearingsTool, { ...identity, operation: 'content' });
      expect(result.structuredContent).toMatchObject({ error: { data: { reason } } });
      expect(contentText(result)).toContain("'get'");
      if (reason === 'format_unavailable')
        expect(contentText(result)).toContain('https://www.congress.gov/hearing.pdf');
      expect(counts).toEqual({ congress: 1, govinfo: 0, documents: 0 });
    },
  );

  it('rejects a jacket on list and a missing chamber on get before fetching', async () => {
    const { counts } = installRouter({});
    const list = await runToolContract(hearingsTool, { operation: 'list', ...identity });
    expect(list.structuredContent).toMatchObject({
      error: { data: { reason: 'incompatible_identity' } },
    });
    const get = await runToolContract(hearingsTool, {
      operation: 'get',
      congress: 116,
      jacketNumber: 53974,
    });
    expect(get.isError).toBe(true);
    expect(contentText(get)).toContain('chamber');
    expect(counts).toEqual({ congress: 0, govinfo: 0, documents: 0 });
  });

  it('reports a malformed hearing row as an upstream failure', async () => {
    installRouter({
      congress: () => jsonResponse({ hearings: [[]], pagination: { count: 1 } }),
    });
    const result = await runToolContract(hearingsTool, { operation: 'list', congress: 116 });
    expect(result.structuredContent).toMatchObject({
      error: { data: { reason: 'upstream_error' } },
    });
  });

  it('distinguishes an empty final page from an incomplete upstream response without calling GovInfo', async () => {
    let call = 0;
    const { counts, calls } = installRouter({
      congress: () => {
        call++;
        return call === 1
          ? jsonResponse({ hearings: [], pagination: { count: 2 } })
          : jsonResponse({ pagination: { count: 0 } });
      },
    });
    const args = { operation: 'list', congress: 116, offset: 5, limit: 500 } as const;
    const empty = await runToolContract(hearingsTool, args);
    expect(empty.structuredContent).toMatchObject({
      data: [],
      pagination: { count: 2, nextOffset: null },
    });
    expect(calls[0]?.url.searchParams.get('limit')).toBe('250');
    expect(contentText(empty)).toContain('250');
    expect(contentText(empty)).toContain('past the end of 2 total items');
    const incomplete = await runToolContract(hearingsTool, args);
    expect(incomplete.structuredContent).toMatchObject({
      error: { data: { reason: 'upstream_error' } },
    });
    expect(counts).toEqual({ congress: 2, govinfo: 0, documents: 0 });
  });

  it('advertises filter without a regex pattern and optional title/dateIssued on data rows with passthrough', () => {
    expect(hearingsTool.input.shape.filter.isOptional()).toBe(true);
    const inputSchema = z.toJSONSchema(hearingsTool.input, { unrepresentable: 'any' }) as {
      properties?: { filter?: { type?: string; pattern?: string } };
    };
    expect(inputSchema.properties?.filter?.type).toBe('string');
    expect(inputSchema.properties?.filter?.pattern).toBeUndefined();
    expect(hearingsTool.errors?.filter((e) => e.reason === 'invalid_filter')).toHaveLength(1);
    const outputSchema = z.toJSONSchema(hearingsTool.output, { unrepresentable: 'any' }) as {
      properties?: {
        data?: {
          items?: {
            additionalProperties?: unknown;
            properties?: { title?: { type?: string }; dateIssued?: { type?: string } };
          };
        };
      };
    };
    expect(outputSchema.properties?.data?.items?.additionalProperties).toEqual({});
    expect(outputSchema.properties?.data?.items?.properties?.title?.type).toBe('string');
    expect(outputSchema.properties?.data?.items?.properties?.dateIssued?.type).toBe('string');
    const parsed = hearingsTool.output.parse({
      data: [{ jacketNumber: 59593, title: 'FSOC', dateIssued: '2024-02-08', extra: true }],
      pagination: { count: 1, nextOffset: null },
    });
    expect(parsed.data?.[0]).toMatchObject({
      title: 'FSOC',
      dateIssued: '2024-02-08',
      extra: true,
    });
  });
});

describe('hearing title matching up to the default request body limit', () => {
  /** The framework's default MCP_HTTP_MAX_BODY_BYTES: no larger request reaches the HTTP transport at its default settings. */
  const BODY_LIMIT_CHARS = 1024 * 1024;
  const BASELINE_CHARS = 4096;
  /** About as many printed hearings as one congress publishes, every title holding the word 'the'. */
  const ROWS = Array.from({ length: 1500 }, (_, i) => ({
    chamber: 'Senate',
    congress: 118,
    jacketNumber: i + 1,
  }));
  const TITLES = ROWS.map(
    (row, i) =>
      `Oversight of the ${['budget', 'agency', 'program', 'nomination', 'treaty'][i % 5]} request, hearing ${row.jacketNumber}`,
  );

  beforeEach(() => {
    vi.useRealTimers();
    resetServerConfig();
    vi.stubEnv('CONGRESS_API_KEY', 'test-api-key');
    initCongressApi();
    initCongressDocuments();
    initGovInfo();
    installRouter({
      congress: (url) => {
        const offset = Number(url.searchParams.get('offset') ?? '0');
        const limit = Number(url.searchParams.get('limit') ?? '20');
        const next = offset + limit;
        return jsonResponse({
          hearings: ROWS.slice(offset, next),
          pagination: {
            count: ROWS.length,
            ...(next < ROWS.length ? { next: `${url.origin}${url.pathname}?offset=${next}` } : {}),
          },
        });
      },
      govinfo: () =>
        jsonResponse({
          count: ROWS.length,
          nextPage: null,
          packages: ROWS.map((row, i) => ({
            packageId: `CHRG-118shrg${row.jacketNumber}`,
            title: TITLES[i],
          })),
        }),
    });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    resetServerConfig();
  });

  /** `chars` characters of distinct words, none of them in a title. */
  function distinctWords(chars: number): string {
    const words: string[] = [];
    let length = 0;
    for (let i = 0; length < chars; i++) {
      const word = `q${i.toString(36)}`;
      words.push(word);
      length += word.length + 1;
    }
    return words.join(' ').slice(0, chars);
  }

  /** Lists Senate hearings by `filter`, returning the result and its notice. */
  async function list(filter: string) {
    const ctx = createMockContext({ errors: hearingsTool.errors });
    const result = await hearingsTool.handler(
      hearingsTool.input.parse({ operation: 'list', congress: 118, chamber: 'Senate', filter }),
      ctx,
    );
    return { result, notice: getEnrichment(ctx).notice };
  }

  /** Least thread CPU microseconds of `rounds` handler calls. */
  async function leastCpuMicros(filter: string, rounds: number): Promise<number> {
    let least = Number.POSITIVE_INFINITY;
    for (let round = 0; round < rounds; round++) {
      const start = process.threadCpuUsage();
      await list(filter);
      const used = process.threadCpuUsage(start);
      least = Math.min(least, used.user + used.system);
    }
    return least;
  }

  /** A fixed part for the roster pass and a per-character part for reading the value. */
  const boundFor = (chars: number) => 100_000 + chars * 0.25;

  /**
   * Doubles the value from 4,096 characters to `maxChars`, timing the baseline again
   * beside each size and checking the absolute bound before the next doubling.
   * Returns the least size/baseline ratio of three pairs at the largest size.
   */
  async function growthTo(build: (chars: number) => string, maxChars: number): Promise<number> {
    const baseline = build(BASELINE_CHARS);
    let growth = Number.POSITIVE_INFINITY;
    for (let chars = BASELINE_CHARS * 2; chars <= maxChars; chars *= 2) {
      const value = build(chars);
      growth = Number.POSITIVE_INFINITY;
      for (let pair = 0; pair < 3; pair++) {
        const base = await leastCpuMicros(baseline, 3);
        expect(base, `${BASELINE_CHARS} chars`).toBeLessThan(boundFor(BASELINE_CHARS));
        const micros = await leastCpuMicros(value, 2);
        expect(micros, `${chars} chars`).toBeLessThan(boundFor(chars));
        growth = Math.min(growth, micros / base);
      }
    }
    return growth;
  }

  it('lists by distinct words up to the body limit in linear time', { timeout: 0 }, async () => {
    const listed = await list(distinctWords(BODY_LIMIT_CHARS));
    expect(listed.result.data).toEqual([]);
    expect(listed.notice).toMatch(/^Only the first 512 distinct words of filter were matched/);
    expect(await growthTo(distinctWords, BODY_LIMIT_CHARS)).toBeLessThan(256);
  });

  it('lists by a repeated word up to the body limit in linear time', { timeout: 0 }, async () => {
    /** A word every title holds. */
    const repeated = (chars: number) => 'the '.repeat(Math.floor(chars / 4));
    const listed = await list(repeated(BODY_LIMIT_CHARS));
    expect(listed.result.pagination).toMatchObject({ count: ROWS.length });
    expect(listed.notice).toBeUndefined();
    expect(await growthTo(repeated, BODY_LIMIT_CHARS)).toBeLessThan(256);
  });

  it('lists with one long line ending in a break in linear time', { timeout: 0 }, async () => {
    const line = (chars: number) => `${'§1 x'.repeat(chars / 4)}\ny`;
    const listed = await list(line(65_536));
    expect(listed.result.data).toEqual([]);
    expect(listed.notice).toMatch(/^No titled hearings matched '/);
    expect(await growthTo(line, 80_000)).toBeLessThan(64);
  });

  it('lists with breaks throughout in linear time', { timeout: 0 }, async () => {
    const breaks = (chars: number) => `x${'  \r\n'.repeat(chars / 4)}y`;
    const listed = await list(breaks(65_536));
    expect(listed.result.data).toEqual([]);
    expect(listed.notice).toMatch(/^No titled hearings matched '/);
    expect(await growthTo(breaks, 80_000)).toBeLessThan(64);
  });
});
