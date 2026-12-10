/**
 * @fileoverview Printed hearing list, detail, and transcript reads at the HTTP boundary.
 * @module tests/mcp-server/tools/definitions/hearings.tool.test
 */
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { hearingsTool } from '@/mcp-server/tools/definitions/hearings.tool.js';
import { initCongressApi } from '@/services/congress-api/congress-api-service.js';
import { initCongressDocuments } from '@/services/congress-documents/congress-documents-service.js';
import { contentText } from '../../../helpers/budget-fixtures.js';

const identity = { congress: 116, chamber: 'Senate', jacketNumber: '53974' };
const bare = 'https://congress.gov/116/chrg/CHRG-116shrg53974/generated/CHRG-116shrg53974.htm';
const canonical = bare.replace('https://', 'https://www.');
const request = vi.fn<typeof fetch>();

describe('printed hearings', () => {
  beforeEach(() => {
    request.mockReset();
    vi.stubGlobal('fetch', request);
    initCongressApi();
    initCongressDocuments();
  });
  afterEach(() => vi.unstubAllGlobals());

  it('pages every chamber and carries a sparse NoChamber row into detail', async () => {
    const row = { jacketNumber: 40895, chamber: 'NoChamber', congress: 116 };
    const hearing = { ...row, citation: 'J.Hrg.116-281', committees: [{ systemCode: 'jjec00' }] };
    request
      .mockResolvedValueOnce(
        Response.json({ hearings: [row], pagination: { count: 29, next: 'next' } }),
      )
      .mockResolvedValueOnce(Response.json({ hearing }));
    const page = await runToolContract(hearingsTool, {
      operation: 'list',
      congress: 116,
      limit: 1,
      offset: 2,
    });
    expect(page.structuredContent).toMatchObject({
      data: [row],
      pagination: { count: 29, nextOffset: 3 },
    });
    expect(contentText(page)).toContain('40895');
    const first = new URL(String(request.mock.calls[0]?.[0]));
    expect(first.pathname).toBe('/v3/hearing/116');
    expect(first.searchParams.get('offset')).toBe('2');
    const detail = await runToolContract(hearingsTool, { operation: 'get', ...row });
    expect(detail.structuredContent).toMatchObject({ hearing });
    expect(contentText(detail)).toContain('jjec00');
    expect(new URL(String(request.mock.calls[1]?.[0])).pathname).toBe(
      '/v3/hearing/116/nochamber/40895',
    );
  });

  it('reads a GPO window from the canonical host and preserves both continuations', async () => {
    const hearing = { formats: [{ type: 'Formatted Text', url: bare }] };
    request
      .mockResolvedValueOnce(Response.json({ hearing }))
      .mockResolvedValueOnce(
        new Response('<pre>First\nSecond</pre>', { headers: { 'Content-Type': 'text/html' } }),
      )
      .mockResolvedValueOnce(Response.json({ hearing }));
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
    expect(String(request.mock.calls[1]?.[0])).toBe(canonical);
    const second = await read(6);
    expect(second.structuredContent).toMatchObject({
      content: { text: 'Second', offset: 6, nextOffset: null },
    });
    expect(contentText(second)).toContain('Second');
    expect(request).toHaveBeenCalledTimes(3);
  });

  it('finds a witness heading and distinguishes an absent phrase on both surfaces', async () => {
    const hearing = { formats: [{ type: 'Formatted Text', url: bare }] };
    request
      .mockResolvedValueOnce(Response.json({ hearing }))
      .mockResolvedValueOnce(
        new Response('<pre>INTRO\nTestimony of Green</pre>', {
          headers: { 'Content-Type': 'text/html' },
        }),
      )
      .mockResolvedValueOnce(Response.json({ hearing }));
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
      request.mockResolvedValueOnce(Response.json({ hearing: { formats } }));
      const result = await runToolContract(hearingsTool, { ...identity, operation: 'content' });
      expect(result.structuredContent).toMatchObject({ error: { data: { reason } } });
      expect(contentText(result)).toContain("'get'");
      if (reason === 'format_unavailable')
        expect(contentText(result)).toContain('https://www.congress.gov/hearing.pdf');
      expect(request).toHaveBeenCalledTimes(1);
    },
  );

  it('rejects a jacket on list and a missing chamber on get before fetching', async () => {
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
    expect(request).not.toHaveBeenCalled();
  });

  it('reports a malformed hearing row as an upstream failure', async () => {
    request.mockResolvedValueOnce(Response.json({ hearings: [[]], pagination: { count: 1 } }));
    const result = await runToolContract(hearingsTool, { operation: 'list', congress: 116 });
    expect(result.structuredContent).toMatchObject({
      error: { data: { reason: 'upstream_error' } },
    });
  });

  it('distinguishes an empty final page from an incomplete upstream response', async () => {
    request
      .mockResolvedValueOnce(Response.json({ hearings: [], pagination: { count: 2 } }))
      .mockResolvedValueOnce(Response.json({ pagination: { count: 0 } }));
    const args = { operation: 'list', congress: 116, offset: 5, limit: 500 } as const;
    const empty = await runToolContract(hearingsTool, args);
    expect(empty.structuredContent).toMatchObject({
      data: [],
      pagination: { count: 2, nextOffset: null },
    });
    expect(new URL(String(request.mock.calls[0]?.[0])).searchParams.get('limit')).toBe('250');
    expect(contentText(empty)).toContain('250');
    const incomplete = await runToolContract(hearingsTool, args);
    expect(incomplete.structuredContent).toMatchObject({
      error: { data: { reason: 'upstream_error' } },
    });
  });
});
