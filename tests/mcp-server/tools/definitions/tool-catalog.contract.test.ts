/**
 * @fileoverview Contract tests for the MCP-advertised tool catalog.
 * @module tests/mcp-server/tools/definitions/tool-catalog.contract
 */

import { type ChildProcessWithoutNullStreams, spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { amendmentLookupTool } from '@/mcp-server/tools/definitions/amendment-lookup.tool.js';
import { billLookupTool } from '@/mcp-server/tools/definitions/bill-lookup.tool.js';
import { committeeLookupTool } from '@/mcp-server/tools/definitions/committee-lookup.tool.js';
import { committeeReportsTool } from '@/mcp-server/tools/definitions/committee-reports.tool.js';
import { crsReportsTool } from '@/mcp-server/tools/definitions/crs-reports.tool.js';
import { dailyRecordTool } from '@/mcp-server/tools/definitions/daily-record.tool.js';
import { enactedLawsTool } from '@/mcp-server/tools/definitions/enacted-laws.tool.js';
import { hearingsTool } from '@/mcp-server/tools/definitions/hearings.tool.js';
import { memberLookupTool } from '@/mcp-server/tools/definitions/member-lookup.tool.js';
import { rollVotesTool } from '@/mcp-server/tools/definitions/roll-votes.tool.js';
import { senateNominationsTool } from '@/mcp-server/tools/definitions/senate-nominations.tool.js';

const LIST_OR_DETAIL_TOOLS = [
  billLookupTool,
  amendmentLookupTool,
  enactedLawsTool,
  hearingsTool,
  memberLookupTool,
  committeeLookupTool,
  rollVotesTool,
  senateNominationsTool,
  crsReportsTool,
  committeeReportsTool,
  dailyRecordTool,
] as const;

const EXPECTED_TITLES = {
  congressgov_bill_lookup: 'Congress.gov Bill Lookup',
  congressgov_amendment_lookup: 'Congress.gov Amendment Lookup',
  congressgov_enacted_laws: 'Congress.gov Enacted Laws',
  congressgov_hearings: 'Congress.gov Printed Hearings',
  congressgov_member_lookup: 'Congress.gov Member Lookup',
  congressgov_committee_lookup: 'Congress.gov Committee Lookup',
  congressgov_roll_votes: 'Congress.gov Roll Votes',
  congressgov_senate_nominations: 'Congress.gov Senate Nominations',
  congressgov_bill_summaries: 'Congress.gov Bill Summaries',
  congressgov_crs_reports: 'Congress.gov CRS Reports',
  congressgov_committee_reports: 'Congress.gov Committee Reports',
  congressgov_daily_record: 'Congress.gov Daily Record',
  congressgov_search_documents: 'Congress.gov Document Search',
  congressgov_search_bills: 'Congress.gov Bill Search',
} as const;

const EXPECTED_DETAIL_ROOTS = {
  congressgov_bill_lookup: ['bill', 'content'],
  congressgov_amendment_lookup: ['amendment', 'content'],
  congressgov_enacted_laws: ['law'],
  congressgov_hearings: ['hearing', 'content'],
  congressgov_member_lookup: ['member'],
  congressgov_committee_lookup: ['committee'],
  congressgov_roll_votes: ['vote'],
  congressgov_senate_nominations: ['nomination'],
  congressgov_crs_reports: ['report', 'content'],
  congressgov_committee_reports: ['report', 'text', 'content'],
  congressgov_daily_record: ['content'],
} as const;

type JsonSchema = {
  type?: string;
  anyOf?: JsonSchema[];
  pattern?: string;
  properties?: Record<string, JsonSchema>;
  required?: string[];
  items?: JsonSchema;
  additionalProperties?: unknown;
  default?: unknown;
  minimum?: number;
  maximum?: number;
  description?: string;
};

type AdvertisedTool = {
  name: string;
  title?: string;
  inputSchema?: JsonSchema;
  outputSchema?: JsonSchema;
};

type PendingRequest = {
  resolve: (value: unknown) => void;
  reject: (reason: unknown) => void;
  timeout: ReturnType<typeof setTimeout>;
};

function createStdioCatalogClient(mirrorPath: string, logsPath: string) {
  const server: ChildProcessWithoutNullStreams = spawn('bun', ['src/index.ts'], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      MCP_TRANSPORT_TYPE: 'stdio',
      LOGS_DIR: logsPath,
      CONGRESS_MIRROR_ENABLED: 'true',
      CONGRESS_MIRROR_PATH: mirrorPath,
    },
  });
  const pending = new Map<number, PendingRequest>();
  let nextId = 1;
  let stdoutBuffer = '';
  let stderr = '';

  server.stderr.setEncoding('utf8');
  server.stderr.on('data', (chunk: string) => {
    stderr += chunk;
  });
  server.stdout.setEncoding('utf8');
  server.stdout.on('data', (chunk: string) => {
    stdoutBuffer += chunk;
    const lines = stdoutBuffer.split('\n');
    stdoutBuffer = lines.pop() ?? '';
    for (const line of lines) {
      if (line.trim() === '') continue;
      const response = JSON.parse(line) as {
        id?: number;
        result?: unknown;
        error?: { code: number; message: string };
      };
      if (response.id === undefined) continue;
      const request = pending.get(response.id);
      if (!request) continue;
      clearTimeout(request.timeout);
      pending.delete(response.id);
      if (response.error) {
        request.reject(new Error(`MCP ${response.error.code}: ${response.error.message}`));
      } else {
        request.resolve(response.result);
      }
    }
  });
  server.on('exit', (code) => {
    if (code === 0 || pending.size === 0) return;
    const error = new Error(`Catalog server exited with code ${code}. ${stderr}`.trim());
    for (const request of pending.values()) {
      clearTimeout(request.timeout);
      request.reject(error);
    }
    pending.clear();
  });

  const request = <T>(method: string, params: Record<string, unknown>): Promise<T> => {
    const id = nextId++;
    return new Promise<T>((resolve, reject) => {
      const timeout = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`Timed out waiting for MCP ${method}. ${stderr}`.trim()));
      }, 10_000);
      pending.set(id, {
        resolve: (value) => resolve(value as T),
        reject,
        timeout,
      });
      server.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  };

  return {
    async listTools(): Promise<AdvertisedTool[]> {
      await request('initialize', {
        protocolVersion: '2025-11-25',
        capabilities: {},
        clientInfo: { name: 'tool-catalog-contract-test', version: '1.0.0' },
      });
      server.stdin.write(
        `${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`,
      );
      return (await request<{ tools: AdvertisedTool[] }>('tools/list', {})).tools;
    },
    async close(): Promise<void> {
      server.stdin.end();
      if (server.exitCode === null && server.signalCode === null) await once(server, 'exit');
    },
  };
}

describe('tool catalog contract', () => {
  const runId = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const mirrorPath = join(tmpdir(), `congressgov-catalog-${runId}.sqlite3`);
  const logsPath = join(tmpdir(), `congressgov-catalog-logs-${runId}`);
  let closeServer: () => Promise<void>;
  let tools: AdvertisedTool[];

  beforeAll(async () => {
    const client = createStdioCatalogClient(mirrorPath, logsPath);
    closeServer = client.close;
    tools = await client.listTools();
  });

  afterAll(async () => {
    await closeServer();
    for (const suffix of ['', '-wal', '-shm']) {
      const path = mirrorPath + suffix;
      if (existsSync(path)) rmSync(path, { force: true });
    }
    if (existsSync(logsPath)) rmSync(logsPath, { recursive: true, force: true });
  });

  it('retains the shared list, enrichment, and error fields in tools/list', () => {
    for (const definition of LIST_OR_DETAIL_TOOLS) {
      const advertised = tools.find(({ name }) => name === definition.name);
      const properties = advertised?.outputSchema?.properties;
      expect(properties, definition.name).toEqual(
        expect.objectContaining({
          data: expect.any(Object),
          pagination: expect.any(Object),
          effectiveQuery: expect.any(Object),
          totalCount: expect.any(Object),
          notice: expect.any(Object),
          error: expect.any(Object),
        }),
      );
    }
  });

  it('keeps dynamic list rows permissive in the advertised schema', () => {
    const advertised = tools.find(({ name }) => name === billLookupTool.name);
    const data = advertised?.outputSchema?.properties?.data as
      | { items?: { additionalProperties?: unknown } }
      | undefined;
    expect(data?.items?.additionalProperties).toEqual({});
  });

  it('advertises the complete optional non-list root inventory', () => {
    for (const [toolName, roots] of Object.entries(EXPECTED_DETAIL_ROOTS)) {
      const advertised = tools.find(({ name }) => name === toolName);
      const properties = advertised?.outputSchema?.properties ?? {};
      const required = advertised?.outputSchema?.required ?? [];
      for (const root of roots) {
        expect(properties, `${toolName}.${root}`).toHaveProperty(root);
        expect(required, `${toolName}.${root}`).not.toContain(root);
        const schema = properties[root] as {
          type?: string;
          additionalProperties?: unknown;
          items?: { additionalProperties?: unknown };
        };
        if (root === 'text') {
          expect(schema.type, `${toolName}.${root}`).toBe('array');
          expect(schema.items?.additionalProperties, `${toolName}.${root}`).toEqual({});
        } else {
          expect(schema.type, `${toolName}.${root}`).toBe('object');
          expect(schema.additionalProperties, `${toolName}.${root}`).toEqual({});
        }
      }
    }
  });

  it('advertises the summary version selector and its character window', () => {
    const advertised = tools.find(({ name }) => name === billLookupTool.name);
    const properties = advertised?.inputSchema?.properties ?? {};

    expect(properties.versionCode).toMatchObject({ type: 'string' });
    expect(properties.versionCode?.description).toContain('versionCode');
    expect(advertised?.inputSchema?.required ?? []).not.toContain('versionCode');

    /** Re-describing a defaulted field must not drop its default or its bounds. */
    expect(properties.characterOffset).toMatchObject({ default: 0, minimum: 0 });
    expect(properties.characterLimit).toMatchObject({
      type: 'integer',
      minimum: 1,
      maximum: Number.MAX_SAFE_INTEGER,
    });
    expect(properties.characterLimit).not.toHaveProperty('default');
    expect(advertised?.inputSchema?.required ?? []).not.toContain('characterLimit');
    expect(properties.characterLimit?.description).toContain("'summaries'");
    expect(properties.characterLimit?.description).toContain("'content'");
    expect(properties.characterLimit?.description).toContain('5000');
    expect(properties.characterLimit?.description).toContain('25000');
    expect(properties.characterLimit?.description).toContain('100000');

    for (const contentTool of [
      amendmentLookupTool,
      committeeReportsTool,
      crsReportsTool,
      dailyRecordTool,
      hearingsTool,
    ]) {
      const other = tools.find(({ name }) => name === contentTool.name);
      expect(other?.inputSchema?.properties?.characterLimit, contentTool.name).toMatchObject({
        default: 25_000,
        minimum: 1,
        maximum: Number.MAX_SAFE_INTEGER,
      });
    }

    for (const contentTool of [
      billLookupTool,
      amendmentLookupTool,
      committeeReportsTool,
      crsReportsTool,
      dailyRecordTool,
      hearingsTool,
    ]) {
      const findSchema = tools.find(({ name }) => name === contentTool.name)?.inputSchema
        ?.properties?.find;
      expect(findSchema, contentTool.name).toMatchObject({ type: 'string', minLength: 2 });
      expect(findSchema, contentTool.name).not.toHaveProperty('pattern');
      expect(findSchema?.description, contentTool.name).toContain('[[Page ...]]');
    }
  });

  it('advertises a law citation pattern a client can apply without flags', () => {
    const tool = tools.find(({ name }) => name === enactedLawsTool.name);
    const lawNumber = tool?.inputSchema?.properties?.lawNumber;
    expect(lawNumber?.description).toContain('Public Law 118-90');
    const pattern = lawNumber?.anyOf?.find(({ type }) => type === 'string')?.pattern;
    expect(pattern).toBeDefined();
    const citation = new RegExp(pattern ?? '');
    for (const value of ['118-090', 'pUb. L. nO. 119-1', 'pVT. l. 119-1', 'PL119-1']) {
      expect(citation.test(value), value).toBe(true);
    }
    for (const value of ['Law 119-1', 'Private Law', 'P.L. 1']) {
      expect(citation.test(value), value).toBe(false);
    }
  });

  it('advertises committee report parts: an optional part input and an optional parts output', () => {
    const advertised = tools.find(({ name }) => name === committeeReportsTool.name);
    const input = advertised?.inputSchema;
    expect(input?.properties?.part).toMatchObject({ type: 'integer', exclusiveMinimum: 0 });
    expect(input?.properties?.part).not.toHaveProperty('default');
    expect(input?.required ?? []).not.toContain('part');

    const parts = advertised?.outputSchema?.properties?.parts;
    expect(parts).toMatchObject({ type: 'array', items: { type: 'integer' } });
    expect(advertised?.outputSchema?.required ?? []).not.toContain('parts');
  });

  it('advertises the CRS content window with no format input and no reportNumber length cap', () => {
    const advertised = tools.find(({ name }) => name === crsReportsTool.name);
    const properties = advertised?.inputSchema?.properties ?? {};
    expect(properties.operation).toMatchObject({ enum: ['list', 'get', 'content'] });
    expect(properties.characterOffset).toMatchObject({ default: 0, minimum: 0 });
    expect(properties.characterLimit).toMatchObject({
      default: 25_000,
      minimum: 1,
      maximum: Number.MAX_SAFE_INTEGER,
    });
    expect(properties).not.toHaveProperty('format');
    expect(properties.reportNumber).not.toHaveProperty('maxLength');
  });

  it('advertises the Voteview source on roll votes as an optional object naming its latest vote', () => {
    const advertised = tools.find(({ name }) => name === rollVotesTool.name);
    const source = advertised?.outputSchema?.properties?.source;
    expect(source).toMatchObject({
      type: 'object',
      properties: {
        name: { const: 'Voteview' },
        url: { type: 'string' },
        congress: { type: 'integer' },
        latestVote: {
          type: 'object',
          properties: {
            session: { type: 'integer' },
            voteNumber: { type: 'integer' },
            date: { type: 'string' },
          },
        },
        citation: { type: 'string' },
      },
    });
    expect(source?.required).toEqual(
      expect.arrayContaining(['name', 'url', 'congress', 'latestVote', 'citation']),
    );
    expect(advertised?.outputSchema?.required ?? []).not.toContain('source');
  });

  it('advertises the exact explicit title inventory', () => {
    expect(Object.fromEntries(tools.map(({ name, title }) => [name, title]))).toEqual(
      EXPECTED_TITLES,
    );
  });

  it('advertises congressgov_search_documents with cursor pagination and enrichment fields', () => {
    const advertised = tools.find(({ name }) => name === 'congressgov_search_documents');
    expect(advertised?.inputSchema?.required).toContain('query');
    expect(advertised?.inputSchema?.properties?.collections).toBeDefined();
    expect(advertised?.inputSchema?.properties?.bioguideId).toBeDefined();
    expect(advertised?.inputSchema?.properties?.cursor).toBeDefined();
    expect(advertised?.outputSchema?.properties).toEqual(
      expect.objectContaining({
        data: expect.any(Object),
        pagination: expect.objectContaining({
          properties: expect.objectContaining({
            count: expect.any(Object),
            nextCursor: expect.any(Object),
          }),
        }),
        effectiveQuery: expect.any(Object),
        totalCount: expect.any(Object),
        notice: expect.any(Object),
        error: expect.any(Object),
      }),
    );
  });

  it('advertises Voteview enrichmentSource on roll votes and roster dates on committee/member tools', () => {
    const votes = tools.find(({ name }) => name === rollVotesTool.name);
    expect(votes?.outputSchema?.properties?.enrichmentSource).toMatchObject({
      type: 'object',
      properties: {
        name: { const: 'Voteview' },
        url: { type: 'string' },
        congress: { type: 'integer' },
      },
    });
    const committees = tools.find(({ name }) => name === committeeLookupTool.name);
    expect(committees?.outputSchema?.properties?.membersAsOf).toBeDefined();
    const members = tools.find(({ name }) => name === memberLookupTool.name);
    expect(members?.outputSchema?.properties?.committeesAsOf).toBeDefined();
  });

  it('describes committee filter behavior without internal fetch details', () => {
    const description = committeeLookupTool.input.shape.filter.description;
    expect(description).toContain("for 'list' only");
    expect(description).toContain('fuzzy-matched rows are labeled approximate');
    expect(description).not.toMatch(/fetch|client-side/i);
  });

  it('accepts nested dynamic records on every existing success root', () => {
    const nested = { outer: { inner: { value: 'kept' } } };
    const samples = [
      [billLookupTool, { bill: nested }, { content: nested }],
      [amendmentLookupTool, { amendment: nested }, { content: nested }],
      [enactedLawsTool, { law: nested }],
      [memberLookupTool, { member: nested }],
      [committeeLookupTool, { committee: nested }],
      [rollVotesTool, { vote: nested }],
      [senateNominationsTool, { nomination: nested }],
      [crsReportsTool, { report: nested }, { content: nested }],
      [
        committeeReportsTool,
        { report: nested },
        { text: [nested] },
        { content: nested },
        { report: nested, parts: [1, 2] },
      ],
      [dailyRecordTool, { content: nested }],
    ] as const;

    for (const [definition, ...outputs] of samples) {
      for (const output of outputs) {
        expect(definition.output.parse(output), definition.name).toEqual(output);
      }
    }
  });
});
