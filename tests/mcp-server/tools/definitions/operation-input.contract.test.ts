/**
 * @fileoverview Input normalization and explicit-operation contracts across Congress.gov tools.
 * @module tests/mcp-server/tools/definitions/operation-input.contract
 */

import { z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { runToolContract as runTypedToolContract } from '@cyanheads/mcp-ts-core/testing';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/services/congress-api/congress-api-service.js', () => ({ getCongressApi: vi.fn() }));
vi.mock('@/services/senate-lis/senate-vote-service.js', () => ({ getSenateVoteService: vi.fn() }));

import { amendmentLookupTool } from '@/mcp-server/tools/definitions/amendment-lookup.tool.js';
import { billLookupTool } from '@/mcp-server/tools/definitions/bill-lookup.tool.js';
import { billSummariesTool } from '@/mcp-server/tools/definitions/bill-summaries.tool.js';
import { committeeLookupTool } from '@/mcp-server/tools/definitions/committee-lookup.tool.js';
import { committeeReportsTool } from '@/mcp-server/tools/definitions/committee-reports.tool.js';
import { crsReportsTool } from '@/mcp-server/tools/definitions/crs-reports.tool.js';
import { dailyRecordTool } from '@/mcp-server/tools/definitions/daily-record.tool.js';
import { enactedLawsTool } from '@/mcp-server/tools/definitions/enacted-laws.tool.js';
import { hearingsTool } from '@/mcp-server/tools/definitions/hearings.tool.js';
import { memberLookupTool } from '@/mcp-server/tools/definitions/member-lookup.tool.js';
import { rollVotesTool } from '@/mcp-server/tools/definitions/roll-votes.tool.js';
import { senateNominationsTool } from '@/mcp-server/tools/definitions/senate-nominations.tool.js';
import { getCongressApi } from '@/services/congress-api/congress-api-service.js';
import { getSenateVoteService } from '@/services/senate-lis/senate-vote-service.js';

const emptyPage = { data: [], pagination: { count: 0, nextOffset: null } };
const api = {
  listBills: vi.fn(),
  listSummaries: vi.fn(),
  getBill: vi.fn(),
  getBillSubResource: vi.fn(),
  listAmendments: vi.fn(),
  getAmendment: vi.fn(),
  getAmendmentSubResource: vi.fn(),
  listVotes: vi.fn(),
  getVote: vi.fn(),
  listNominations: vi.fn(),
  getNomination: vi.fn(),
  listCrsReports: vi.fn(),
  getCrsReport: vi.fn(),
  listCommitteeReports: vi.fn(),
  getCommitteeReport: vi.fn(),
  listDailyRecord: vi.fn(),
  getDailyIssues: vi.fn(),
  getDailyIssuesByDate: vi.fn(),
  listMembers: vi.fn(),
  getMember: vi.fn(),
  getMemberLegislation: vi.fn(),
  listLaws: vi.fn(),
  getLaw: vi.fn(),
  listCommittees: vi.fn(),
  getCommittee: vi.fn(),
  getCommitteeSubResource: vi.fn(),
};

beforeEach(() => {
  vi.resetAllMocks();
  for (const mock of Object.values(api)) mock.mockResolvedValue(emptyPage);
  api.getBill.mockResolvedValue({ bill: { title: 'Test bill', number: '27', type: 'HR' } });
  api.getAmendment.mockResolvedValue({
    amendment: { type: 'HAMDT', number: '255', purpose: 'Test amendment' },
  });
  api.getCrsReport.mockResolvedValue({ report: { id: 'IF13328', title: 'Test CRS report' } });
  api.getCommitteeReport.mockResolvedValue({ reports: [{ title: 'Test committee report' }] });
  api.getNomination.mockResolvedValue({ nomination: { number: '1000' } });
  api.getVote.mockResolvedValue({ vote: { rollCallNumber: 1 } });
  vi.mocked(getCongressApi).mockReturnValue(api as never);
  vi.mocked(getSenateVoteService).mockReturnValue(api as never);
});

/** Raw caller arguments deliberately include undeclared alias and invalid keys. */
function runToolContract(
  definition: Parameters<typeof runTypedToolContract>[0],
  input: Record<string, unknown>,
) {
  return runTypedToolContract(definition, input);
}

function rendered(result: Awaited<ReturnType<typeof runToolContract>>): string {
  return result.content
    .filter((block) => block.type === 'text')
    .map((block) => block.text)
    .join('\n');
}

describe('existing operation behavior', () => {
  it('retains bill detail with pagination and content defaults', async () => {
    const result = await runToolContract(billLookupTool, {
      operation: 'get',
      congress: 119,
      billType: 'hr',
      billNumber: '27',
      limit: 2,
      offset: 9,
    });
    expect(result.isError).not.toBe(true);
    expect(api.getBill).toHaveBeenCalledWith(
      { congress: 119, billType: 'hr', billNumber: 27 },
      expect.anything(),
    );
    expect(result.structuredContent).toMatchObject({ bill: { title: 'Test bill' } });
    expect(rendered(result)).toContain('Test bill');
  });

  it('keeps canonical CRS key case folding and upper-cases the report ID', async () => {
    const result = await runToolContract(crsReportsTool, {
      operation: 'get',
      report_number: 'r40097',
    });
    expect(result.isError).not.toBe(true);
    expect(api.getCrsReport).toHaveBeenCalledWith({ reportNumber: 'R40097' }, expect.anything());
    expect(rendered(result)).toContain('Test CRS report');
  });

  it('keeps blank optional string identities unset on list', async () => {
    const page = {
      data: [{ title: 'Browse row' }],
      pagination: { count: 3, nextOffset: 1 },
    };
    api.listCrsReports.mockResolvedValue(page);
    api.listNominations.mockResolvedValue(page);
    for (const reportNumber of ['', '   ']) {
      const result = await runToolContract(crsReportsTool, { operation: 'list', reportNumber });
      expect(result.isError).not.toBe(true);
      expect(result.structuredContent).toMatchObject(page);
      expect(rendered(result)).toContain('Browse row');
    }
    for (const nominationNumber of ['', '   ']) {
      const result = await runToolContract(senateNominationsTool, {
        operation: 'list',
        congress: 119,
        nominationNumber,
      });
      expect(result.isError).not.toBe(true);
      expect(result.structuredContent).toMatchObject(page);
      expect(rendered(result)).toContain('Browse row');
    }
  });

  it('keeps declared bill schema enum, optionality, bounds, and defaults', () => {
    const schema = z.toJSONSchema(billLookupTool.input, { io: 'input' });
    expect(schema.properties?.operation).toMatchObject({
      enum: [
        'list',
        'get',
        'actions',
        'amendments',
        'cosponsors',
        'committees',
        'subjects',
        'summaries',
        'text',
        'titles',
        'related',
        'content',
      ],
      description: 'Which data to retrieve.',
    });
    expect(schema.properties?.billType).toMatchObject({
      enum: ['hr', 's', 'hjres', 'sjres', 'hconres', 'sconres', 'hres', 'sres'],
      description: 'Bill type code. Required for get and sub-resource operations.',
    });
    expect(schema.required).toEqual(['operation', 'congress']);
    expect(schema.properties?.limit).toMatchObject({
      default: 20,
      minimum: 1,
      maximum: Number.MAX_SAFE_INTEGER,
      description: expect.stringContaining('250'),
    });
    expect(schema.properties).not.toHaveProperty('type');
    expect(schema.properties).not.toHaveProperty('number');
  });

  it('keeps declared amendment schema enum, optionality, bounds, and defaults', () => {
    const schema = z.toJSONSchema(amendmentLookupTool.input, { io: 'input' });
    expect(schema.properties?.operation).toMatchObject({
      enum: ['list', 'get', 'actions', 'cosponsors', 'amendments', 'text', 'content'],
      description: 'Which data to retrieve.',
    });
    /** Rows emit `HAMDT`; the schema accepts any case but advertises the path form. */
    expect(schema.properties?.amendmentType).toMatchObject({
      type: 'string',
      enum: ['hamdt', 'samdt', 'suamdt'],
    });
    expect(schema.properties?.amendmentNumber).toMatchObject({
      anyOf: [{ type: 'integer' }, { type: 'string', pattern: '^0*[1-9]\\d*$' }],
    });
    expect(schema.required).toEqual(['operation', 'congress']);
    expect(schema.properties?.limit).toMatchObject({
      default: 20,
      minimum: 1,
      maximum: Number.MAX_SAFE_INTEGER,
      description: expect.stringContaining('250'),
    });
    expect(schema.properties?.textVersionIndex).toMatchObject({ default: 0, minimum: 0 });
    expect(schema.properties).not.toHaveProperty('type');
    expect(schema.properties).not.toHaveProperty('number');
  });
});

describe('explicit list operations', () => {
  const cases = [
    [
      billLookupTool,
      { operation: 'list', congress: 119, billNumber: '999999' },
      'billNumber',
      'get',
    ],
    [
      amendmentLookupTool,
      { operation: 'list', congress: 118, amendmentType: 'HAMDT', amendmentNumber: '255' },
      'amendmentNumber',
      'get',
    ],
    [
      rollVotesTool,
      { operation: 'list', congress: 119, session: 1, voteNumber: 9999 },
      'voteNumber',
      'get',
    ],
    [
      rollVotesTool,
      { operation: 'list', chamber: 'senate', congress: 119, session: 1, voteNumber: 9999 },
      'voteNumber',
      'get',
    ],
    [
      senateNominationsTool,
      { operation: 'list', congress: 119, nominationNumber: '9999' },
      'nominationNumber',
      'get',
    ],
    [
      senateNominationsTool,
      { operation: 'list', congress: 118, ordinal: 1 },
      'ordinal',
      'nominees',
    ],
    [crsReportsTool, { operation: 'list', reportNumber: 'R40097' }, 'reportNumber', 'get'],
    [
      committeeReportsTool,
      { operation: 'list', congress: 119, reportType: 'hrpt', reportNumber: 106 },
      'reportNumber',
      'get',
    ],
    [committeeReportsTool, { operation: 'list', congress: 119, part: 2 }, 'part', 'get'],
    [dailyRecordTool, { operation: 'list', volumeNumber: '172' }, 'volumeNumber', 'issues'],
    [dailyRecordTool, { operation: 'list', date: '2023-12-14' }, 'date', 'issues'],
    [dailyRecordTool, { operation: 'list', issueNumber: '206' }, 'issueNumber', 'articles'],
    [memberLookupTool, { operation: 'list', bioguideId: 'J000298' }, 'bioguideId', 'get'],
    [
      enactedLawsTool,
      { operation: 'list', congress: 118, lawType: 'pub', lawNumber: '118-2' },
      'lawNumber',
      'get',
    ],
    [committeeLookupTool, { operation: 'list', committeeCode: 'ssju00' }, 'committeeCode', 'get'],
    [
      committeeLookupTool,
      { operation: 'list', committeeCode: 'Judiciary' },
      'committeeCode',
      'filter',
    ],
  ] as const;

  for (const [definition, input, field, compatibleOperation] of cases) {
    it(`${definition.name} rejects ${field} on list (${JSON.stringify(input)})`, async () => {
      const result = await runToolContract(definition, input);
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        error: {
          code: JsonRpcErrorCode.ValidationError,
          data: {
            reason: 'incompatible_identity',
            field,
            operation: 'list',
            retryable: false,
            recovery: { hint: expect.stringContaining('Remove') },
          },
        },
      });
      expect(rendered(result)).toContain(field);
      expect(rendered(result)).toContain(compatibleOperation);
      expect(Object.values(api).every((mock) => mock.mock.calls.length === 0)).toBe(true);
    });
  }
});

describe('Congress.gov identifier aliases', () => {
  it.each(['relatedbills', 'RELATEDBILLS', 'RelatedBills'])(
    'normalizes bill keys and %s without changing the explicit operation',
    async (operation) => {
      const result = await runToolContract(billLookupTool, {
        operation,
        congress: 119,
        type: 'HR',
        number: '27',
      });
      expect(result.isError).not.toBe(true);
      expect(api.getBillSubResource).toHaveBeenCalledWith(
        expect.objectContaining({ billType: 'hr', billNumber: 27, subResource: 'relatedbills' }),
        expect.anything(),
      );
      expect(result.structuredContent).toMatchObject(emptyPage);
      expect(rendered(result)).toContain('No matching results');
    },
  );

  it.each(['id', 'reportId', 'report_id'])('normalizes CRS %s', async (alias) => {
    const result = await runToolContract(crsReportsTool, { operation: 'get', [alias]: 'IF13328' });
    expect(result.isError).not.toBe(true);
    expect(api.getCrsReport).toHaveBeenCalledWith({ reportNumber: 'IF13328' }, expect.anything());
    expect(result.structuredContent).toMatchObject({ report: { id: 'IF13328' } });
    expect(rendered(result)).toContain('IF13328');
  });

  it.each(['HR', 'hr', 'Hr', 'hR', 'SRES', 'sReS'])('accepts bill type %s', async (billType) => {
    const result = await runToolContract(billLookupTool, {
      operation: 'get',
      congress: 119,
      billType,
      billNumber: 27,
    });
    expect(result.isError).not.toBe(true);
    expect(api.getBill).toHaveBeenCalledWith(
      { congress: 119, billType: billType.toLowerCase(), billNumber: 27 },
      expect.anything(),
    );
    expect(rendered(result)).toContain('Test bill');
  });

  it('keeps bill_type and bill_number aliases', async () => {
    const result = await runToolContract(billLookupTool, {
      operation: 'get',
      congress: 119,
      bill_type: 'HR',
      bill_number: '27',
    });
    expect(result.isError).not.toBe(true);
    expect(api.getBill).toHaveBeenCalledWith(
      { congress: 119, billType: 'hr', billNumber: 27 },
      expect.anything(),
    );
  });

  it.each([
    { operation: 'get', congress: 119, billType: 'hr', type: 's', billNumber: 27 },
    { operation: 'get', congress: 119, billType: 'hr', billNumber: 27, number: 28 },
    { operation: 'relatedbills', congress: 119, type: 'not-a-type', number: 27 },
    { operation: 'not-an-operation', congress: 119, type: 'hr', number: 27 },
    { congress: 119, type: 'hr', number: 27 },
  ])('rejects invalid or colliding bill inputs %j', async (input) => {
    const result = await runToolContract(billLookupTool, input);
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      error: { code: JsonRpcErrorCode.InvalidParams },
    });
    expect(api.getBill).not.toHaveBeenCalled();
    expect(api.getBillSubResource).not.toHaveBeenCalled();
  });

  it.each(['HAMDT', 'hamdt', 'Hamdt', 'SAMDT', 'sAmDt', 'SUAMDT'])(
    'accepts amendment type %s with the digit-string number rows carry',
    async (amendmentType) => {
      const result = await runToolContract(amendmentLookupTool, {
        operation: 'get',
        congress: 118,
        amendmentType,
        amendmentNumber: '255',
      });
      expect(result.isError).not.toBe(true);
      expect(api.getAmendment).toHaveBeenCalledWith(
        { congress: 118, amendmentType: amendmentType.toLowerCase(), amendmentNumber: 255 },
        expect.anything(),
      );
      expect(rendered(result)).toContain('Test amendment');
    },
  );

  it.each([
    {
      operation: 'get',
      congress: 118,
      amendmentType: 'hamdt',
      type: 'samdt',
      amendmentNumber: 255,
    },
    { operation: 'get', congress: 118, amendmentType: 'hamdt', amendmentNumber: 255, number: 256 },
    { operation: 'get', congress: 118, amendmentType: 'hres', amendmentNumber: 255 },
    { operation: 'get', congress: 118, amendmentType: 'hamdt', amendmentNumber: 'A040' },
    { operation: 'get', congress: 118, amendmentType: 'hamdt', amendmentNumber: 0 },
    { operation: 'votes', congress: 118, amendmentType: 'hamdt', amendmentNumber: 255 },
    { congress: 118, amendmentType: 'hamdt', amendmentNumber: 255 },
  ])('rejects invalid or colliding amendment inputs %j', async (input) => {
    const result = await runToolContract(amendmentLookupTool, input);
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      error: { code: JsonRpcErrorCode.InvalidParams },
    });
    expect(api.getAmendment).not.toHaveBeenCalled();
    expect(api.getAmendmentSubResource).not.toHaveBeenCalled();
  });

  it.each([
    { operation: 'get', reportNumber: 'IF13328', id: 'R40097' },
    { operation: 'get', id: 'IF13328', reportId: 'R40097' },
    { operation: 'get', reportId: 'IF13328', report_id: 'R40097' },
    { operation: 'get', reportNumber: 'IF13328', unexpected: 'R40097' },
  ])('rejects colliding or unknown CRS keys %j', async (input) => {
    const result = await runToolContract(crsReportsTool, input);
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      error: { code: JsonRpcErrorCode.InvalidParams },
    });
    expect(api.getCrsReport).not.toHaveBeenCalled();
  });

  it.each(['id', 'reportId', 'report_id'])(
    'refuses a numeric CRS %s, which no report ID is, before any request',
    async (alias) => {
      const result = await runToolContract(crsReportsTool, { operation: 'get', [alias]: 40097 });
      expect(result.structuredContent).toMatchObject({
        error: { code: JsonRpcErrorCode.InvalidParams },
      });
      expect(rendered(result)).toContain('reportNumber');
      expect(api.getCrsReport).not.toHaveBeenCalled();
    },
  );

  it('checks bill alias identity against the explicit list operation', async () => {
    const result = await runToolContract(billLookupTool, {
      operation: 'list',
      congress: 119,
      type: 'HR',
      number: '27',
    });
    expect(result.structuredContent).toMatchObject({
      error: {
        code: JsonRpcErrorCode.ValidationError,
        data: { reason: 'incompatible_identity', field: 'billNumber' },
      },
    });
    expect(api.listBills).not.toHaveBeenCalled();
    expect(api.getBill).not.toHaveBeenCalled();
  });

  it.each(['id', 'reportId', 'report_id'])(
    'checks CRS %s against the explicit list operation',
    async (alias) => {
      const result = await runToolContract(crsReportsTool, {
        operation: 'list',
        [alias]: 'IF13328',
      });
      expect(result.structuredContent).toMatchObject({
        error: {
          code: JsonRpcErrorCode.ValidationError,
          data: { reason: 'incompatible_identity', field: 'reportNumber' },
        },
      });
      expect(api.listCrsReports).not.toHaveBeenCalled();
      expect(api.getCrsReport).not.toHaveBeenCalled();
    },
  );
});

describe('allowed browse and detail inputs', () => {
  it('preserves bill and committee report browse filters', async () => {
    expect(
      (
        await runToolContract(billLookupTool, {
          operation: 'list',
          congress: 119,
          type: 'HR',
          limit: 250,
          offset: 250,
        })
      ).isError,
    ).not.toBe(true);
    expect(api.listBills).toHaveBeenCalledWith(
      expect.objectContaining({ billType: 'hr', limit: 250, offset: 250 }),
      expect.anything(),
    );
    expect(
      (
        await runToolContract(committeeReportsTool, {
          operation: 'list',
          congress: 119,
          reportType: 'hrpt',
        })
      ).isError,
    ).not.toBe(true);
    expect(api.listCommitteeReports).toHaveBeenCalledWith(
      expect.objectContaining({ reportType: 'hrpt' }),
      expect.anything(),
    );
    expect(
      (
        await runToolContract(amendmentLookupTool, {
          operation: 'list',
          congress: 118,
          type: 'HAMDT',
          limit: 250,
          offset: 250,
        })
      ).isError,
    ).not.toBe(true);
    expect(api.listAmendments).toHaveBeenCalledWith(
      expect.objectContaining({ congress: 118, amendmentType: 'hamdt', limit: 250, offset: 250 }),
      expect.anything(),
    );
  });

  it('keeps detail operations with harmless pagination and selectors', async () => {
    const calls = [
      [
        amendmentLookupTool,
        {
          operation: 'get',
          congress: 118,
          amendmentType: 'hamdt',
          amendmentNumber: 255,
          limit: 2,
          offset: 9,
        },
        { amendment: { type: 'HAMDT', number: '255' } },
      ],
      [
        rollVotesTool,
        { operation: 'get', congress: 119, session: 1, voteNumber: 1, limit: 2, offset: 9 },
        { vote: { rollCallNumber: 1 } },
      ],
      [
        senateNominationsTool,
        { operation: 'get', congress: 119, nominationNumber: '1000', limit: 2, offset: 9 },
        { nomination: { number: '1000' } },
      ],
      [
        crsReportsTool,
        { operation: 'get', reportNumber: 'IF13328', limit: 2, offset: 9 },
        { report: { id: 'IF13328', title: 'Test CRS report' } },
      ],
      [
        committeeReportsTool,
        {
          operation: 'get',
          congress: 119,
          reportType: 'hrpt',
          reportNumber: 1,
          limit: 2,
          offset: 9,
        },
        { report: { title: 'Test committee report' } },
      ],
      [
        dailyRecordTool,
        { operation: 'issues', volumeNumber: '172', limit: 2, offset: 9 },
        emptyPage,
      ],
    ] as const;
    for (const [definition, input, expected] of calls) {
      const result = await runToolContract(definition, input);
      expect(result.isError, definition.name).not.toBe(true);
      expect(result.structuredContent, definition.name).toMatchObject(expected);
    }
    expect(api.getDailyIssues).toHaveBeenCalledWith(
      { volumeNumber: 172, limit: 2, offset: 9 },
      expect.anything(),
    );
  });
});

describe('declared argument-refusal contracts (#146)', () => {
  const cases = [
    {
      label: 'bill_lookup missing billType/billNumber',
      tool: billLookupTool,
      input: { operation: 'get', congress: 119 },
      reason: 'missing_identity',
      message:
        "The 'get' operation requires congress, billType, and billNumber. Use 'list' first to find the bill, then request its get.",
      data: { operation: 'get' },
    },
    {
      label: 'amendment_lookup missing amendmentType/amendmentNumber',
      tool: amendmentLookupTool,
      input: { operation: 'get', congress: 119 },
      reason: 'missing_identity',
      message:
        "The 'get' operation requires congress, amendmentType, and amendmentNumber. Use 'list' first to find the amendment, then request its get.",
      data: { operation: 'get' },
    },
    {
      label: 'enacted_laws missing lawType/lawNumber',
      tool: enactedLawsTool,
      input: { operation: 'get', congress: 119 },
      reason: 'missing_identity',
      message:
        "The 'get' operation requires lawType ('pub' or 'priv') and lawNumber. Use 'list' to browse laws by congress.",
      data: {},
    },
    {
      label: 'enacted_laws conflicting lawType citation (toLawNumber)',
      tool: enactedLawsTool,
      input: { operation: 'get', congress: 117, lawType: 'pub', lawNumber: 'Pvt. L. No. 119-1' },
      reason: 'conflicting_identity',
      message:
        "Law citation 'Pvt. L. No. 119-1' names law type priv in congress 119, but lawType=pub and congress=117 were supplied. Pass lawType=priv and congress=119 to retrieve the cited law.",
      data: {
        field: 'lawNumber',
        lawNumber: 'Pvt. L. No. 119-1',
        lawType: 'pub',
        congress: 117,
        citedLawType: 'priv',
        citedCongress: 119,
      },
    },
    {
      label: 'enacted_laws conflicting congress citation (toLawNumber)',
      tool: enactedLawsTool,
      input: { operation: 'get', congress: 117, lawType: 'pub', lawNumber: '118-31' },
      reason: 'conflicting_identity',
      message:
        "Law citation '118-31' is from congress 118, but congress=117 was supplied. Pass congress=118, or drop the prefix and pass lawNumber=31.",
      data: { field: 'lawNumber', lawNumber: '118-31', congress: 117 },
    },
    {
      label: 'member_lookup district without stateCode',
      tool: memberLookupTool,
      input: { operation: 'list', district: 12 },
      reason: 'missing_scope',
      message:
        "The 'district' parameter requires 'stateCode'. Provide both to look up a specific House representative.",
      data: { field: 'stateCode', district: 12 },
    },
    {
      label: 'member_lookup missing bioguideId',
      tool: memberLookupTool,
      input: { operation: 'get' },
      reason: 'missing_identity',
      message:
        "The 'get' operation requires bioguideId. Use 'list' with stateCode or congress to discover members.",
      data: { field: 'bioguideId', operation: 'get' },
    },
    {
      label: 'committee_lookup missing committeeCode',
      tool: committeeLookupTool,
      input: { operation: 'get' },
      reason: 'missing_identity',
      message:
        "The 'get' operation requires committeeCode. Use 'list' to discover available committees.",
      data: { operation: 'get' },
    },
    {
      label: 'committee_lookup uninferrable chamber prefix',
      tool: committeeLookupTool,
      input: { operation: 'get', committeeCode: 'zzjd00' },
      reason: 'missing_scope',
      message:
        "Could not infer chamber from committeeCode 'zzjd00'. Pass chamber explicitly ('house', 'senate', or 'joint').",
      data: { field: 'committeeCode', committeeCode: 'zzjd00' },
    },
    {
      label: 'committee_lookup nominations on non-Senate committee',
      tool: committeeLookupTool,
      input: { operation: 'nominations', committeeCode: 'hsju00', chamber: 'house' },
      reason: 'incompatible_chamber',
      message:
        "Nominations are only referred to Senate committees. Use chamber='senate' or a Senate committee code.",
      data: { field: 'chamber', chamber: 'house' },
    },
    {
      label: 'roll_votes House missing voteNumber',
      tool: rollVotesTool,
      input: { operation: 'get', chamber: 'house', congress: 119, session: 1 },
      reason: 'missing_identity',
      message: "The 'get' operation requires voteNumber. Use 'list' to browse available votes.",
      data: { field: 'voteNumber', operation: 'get' },
    },
    {
      label: 'roll_votes Senate missing voteNumber (handleSenateVotes)',
      tool: rollVotesTool,
      input: { operation: 'get', chamber: 'senate', congress: 119, session: 1 },
      reason: 'missing_identity',
      message: "The 'get' operation requires voteNumber. Use 'list' to browse available votes.",
      data: { field: 'voteNumber', operation: 'get' },
    },
    {
      label: 'senate_nominations missing nominationNumber',
      tool: senateNominationsTool,
      input: { operation: 'get', congress: 119 },
      reason: 'missing_identity',
      message: "The 'get' operation requires nominationNumber. Use 'list' to browse nominations.",
      data: { field: 'nominationNumber', operation: 'get' },
    },
    {
      label: 'senate_nominations missing ordinal',
      tool: senateNominationsTool,
      input: { operation: 'nominees', congress: 119, nominationNumber: '100' },
      reason: 'missing_identity',
      message:
        "The 'nominees' operation requires 'ordinal' — the position number within the nomination. Use 'get' first to see available ordinals in the nominees array.",
      data: { field: 'ordinal' },
    },
    {
      label: 'hearings missing chamber/jacketNumber',
      tool: hearingsTool,
      input: { operation: 'get', congress: 119 },
      reason: 'missing_identity',
      message:
        'Pass congress, chamber and jacketNumber from a hearing list row to retrieve a hearing or its transcript.',
      data: {},
    },
    {
      label: 'bill_summaries billType without congress',
      tool: billSummariesTool,
      input: { billType: 'hr' },
      reason: 'missing_scope',
      message:
        "The 'billType' filter requires 'congress'. Provide both or omit billType to browse across all types.",
      data: { field: 'congress', billType: 'hr' },
    },
    {
      label: 'crs_reports missing reportNumber',
      tool: crsReportsTool,
      input: { operation: 'get' },
      reason: 'missing_identity',
      message:
        "The 'get' operation requires reportNumber. Report IDs are letters then digits (R40097) or two digit groups joined by a hyphen (96-548). Use 'list' to browse available reports.",
      data: { field: 'reportNumber' },
    },
    {
      label: 'committee_reports missing reportType/reportNumber',
      tool: committeeReportsTool,
      input: { operation: 'get', congress: 119 },
      reason: 'missing_identity',
      message:
        "The 'get' operation requires reportType and reportNumber. Use 'list' to browse available reports.",
      data: { operation: 'get' },
    },
    {
      label: 'daily_record missing volumeNumber',
      tool: dailyRecordTool,
      input: { operation: 'issues' },
      reason: 'missing_identity',
      message:
        "The 'issues' operation requires volumeNumber or date. Use 'list' to browse recent Congressional Record issues.",
      data: { field: 'volumeNumber', operation: 'issues' },
    },
    {
      label: 'daily_record articles missing volumeNumber/date',
      tool: dailyRecordTool,
      input: { operation: 'articles' },
      reason: 'missing_identity',
      message:
        "The 'articles' operation requires date, or both volumeNumber and issueNumber. Use 'list' to browse recent Congressional Record issues.",
      data: { field: 'volumeNumber', operation: 'articles' },
    },
    {
      label: 'daily_record missing issueNumber',
      tool: dailyRecordTool,
      input: { operation: 'articles', volumeNumber: '172' },
      reason: 'missing_identity',
      message:
        "The 'articles' operation requires both volumeNumber and issueNumber (or pass date alone). Use 'issues' to see available issues within a volume.",
      data: { field: 'issueNumber' },
    },
    {
      label: 'daily_record impossible date',
      tool: dailyRecordTool,
      input: { operation: 'issues', date: '2023-02-30' },
      reason: 'invalid_date_range',
      message:
        "'date' must be a valid calendar date formatted as YYYY-MM-DD (for example, 2023-12-14) with no time component. Got: 2023-02-30",
      data: { field: 'date', value: '2023-02-30' },
    },
    {
      label: 'daily_record date combined with volumeNumber',
      tool: dailyRecordTool,
      input: { operation: 'issues', date: '2023-12-14', volumeNumber: 169 },
      reason: 'conflicting_identity',
      message:
        "Do not combine 'date' with volumeNumber or issueNumber. Pass either 'date' alone or volumeNumber (plus issueNumber for 'articles' or 'content').",
      data: { field: 'date', operation: 'issues', volumeNumber: 169 },
    },
    {
      label: 'bill_lookup impossible date (validateIsoDateTime)',
      tool: billLookupTool,
      input: { operation: 'list', congress: 119, fromDateTime: '2026-13-01T00:00:00Z' },
      reason: 'invalid_date_range',
      message:
        "'fromDateTime' must be an ISO 8601 date (2026-05-01) or date-time (2026-05-01T00:00:00Z). Got: 2026-13-01T00:00:00Z",
      data: { field: 'fromDateTime', value: '2026-13-01T00:00:00Z' },
    },
    {
      label: 'bill_lookup reversed range (validateDateTimeRange)',
      tool: billLookupTool,
      input: {
        operation: 'list',
        congress: 119,
        fromDateTime: '2026-12-11',
        toDateTime: '2026-12-10',
      },
      reason: 'invalid_date_range',
      message:
        "'fromDateTime' must be earlier than or equal to 'toDateTime'. Got fromDateTime=2026-12-11T00:00:00Z, toDateTime=2026-12-10T23:59:59Z. Swap the two bounds or widen the range.",
      data: {
        field: 'fromDateTime',
        fromDateTime: '2026-12-11T00:00:00Z',
        toDateTime: '2026-12-10T23:59:59Z',
      },
    },
  ] as const;

  for (const testCase of cases) {
    it(`surfaces ${testCase.reason} with recovery hint for ${testCase.label}`, async () => {
      const result = await runToolContract(testCase.tool, { ...testCase.input });
      const declared = testCase.tool.errors?.find((entry) => entry.reason === testCase.reason);
      expect(declared).toBeDefined();
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        error: {
          code: JsonRpcErrorCode.ValidationError,
          message: testCase.message,
          data: {
            ...testCase.data,
            reason: testCase.reason,
            retryable: false,
            recovery: { hint: declared?.recovery },
          },
        },
      });
      const text = rendered(result);
      expect(text).toContain('Recovery:');
      expect(text).toContain(declared?.recovery);
      expect(text).toContain(`reason ${testCase.reason}`);
      expect(text).toContain('not retryable');
      expect(Object.values(api).every((mock) => mock.mock.calls.length === 0)).toBe(true);
    });
  }
});

describe('caller-input refusal severity leaves the envelope unchanged (#153)', () => {
  /** The same definition with every declared severity removed — the pre-#153 contract. */
  function withoutSeverity<T extends { errors?: readonly object[] }>(definition: T): T {
    return {
      ...definition,
      errors: definition.errors?.map((entry) =>
        Object.fromEntries(Object.entries(entry).filter(([key]) => key !== 'severity')),
      ),
    };
  }

  const cases = [
    {
      reason: 'incompatible_identity',
      tool: dailyRecordTool,
      input: { operation: 'list', volumeNumber: 169 },
    },
    {
      reason: 'missing_identity',
      tool: billLookupTool,
      input: { operation: 'get', congress: 119 },
    },
    { reason: 'missing_scope', tool: memberLookupTool, input: { operation: 'list', district: 12 } },
    {
      reason: 'invalid_date_range',
      tool: billLookupTool,
      input: { operation: 'list', congress: 119, fromDateTime: '2026-13-01T00:00:00Z' },
    },
    {
      reason: 'invalid_date_range',
      tool: dailyRecordTool,
      input: { operation: 'issues', date: '2023-02-30' },
    },
    {
      reason: 'conflicting_identity',
      tool: enactedLawsTool,
      input: { operation: 'get', congress: 117, lawType: 'pub', lawNumber: '118-31' },
    },
    {
      reason: 'conflicting_identity',
      tool: dailyRecordTool,
      input: { operation: 'issues', date: '2023-12-14', volumeNumber: 169 },
    },
    {
      reason: 'ambiguous_date',
      tool: dailyRecordTool,
      input: { operation: 'articles', date: '2023-01-03' },
      setup: () =>
        api.getDailyIssuesByDate.mockResolvedValue({
          data: [
            { volumeNumber: 168, issueNumber: '204' },
            { volumeNumber: 169, issueNumber: '1' },
          ],
        }),
    },
    {
      reason: 'incompatible_chamber',
      tool: committeeLookupTool,
      input: { operation: 'nominations', committeeCode: 'hsju00', chamber: 'house' },
    },
    {
      reason: 'invalid_filter',
      tool: memberLookupTool,
      input: { operation: 'list', filter: '!!!' },
    },
    {
      reason: 'offset_past_end',
      tool: billLookupTool,
      input: {
        operation: 'summaries',
        congress: 118,
        billType: 'hr',
        billNumber: 2882,
        characterOffset: 10_000,
      },
      setup: () =>
        api.getBillSubResource.mockResolvedValue({
          data: [{ versionCode: '00', text: '<p>Short summary.</p>' }],
          pagination: { count: 1, nextOffset: null },
        }),
    },
  ] as const;

  for (const testCase of cases) {
    it(`declares ${testCase.reason} at notice on ${testCase.tool.name} and returns the same envelope as without it`, async () => {
      const declared = testCase.tool.errors?.find((entry) => entry.reason === testCase.reason);
      expect(declared && 'severity' in declared ? declared.severity : undefined).toBe('notice');

      ('setup' in testCase ? testCase.setup : undefined)?.();
      const declaredResult = await runToolContract(testCase.tool, { ...testCase.input });
      ('setup' in testCase ? testCase.setup : undefined)?.();
      const undeclaredResult = await runToolContract(withoutSeverity(testCase.tool), {
        ...testCase.input,
      });

      expect(declaredResult.isError).toBe(true);
      expect(declaredResult.structuredContent).toMatchObject({
        error: { code: JsonRpcErrorCode.ValidationError, data: { reason: testCase.reason } },
      });
      expect(JSON.stringify(declaredResult)).toBe(JSON.stringify(undeclaredResult));
    });
  }
});

describe('plain-date filter expansion across date tools (#148)', () => {
  const FROM = '2026-12-10';
  const TO = '2026-12-10';
  const FROM_EXPANDED = '2026-12-10T00:00:00Z';
  const TO_EXPANDED = '2026-12-10T23:59:59Z';

  it.each([
    [
      'bill_lookup',
      billLookupTool,
      { operation: 'list', congress: 119, fromDateTime: `  ${FROM}  `, toDateTime: TO },
      () => api.listBills,
    ],
    [
      'bill_summaries',
      billSummariesTool,
      { congress: 119, fromDateTime: FROM, toDateTime: TO },
      () => api.listSummaries,
    ],
    [
      'amendment_lookup',
      amendmentLookupTool,
      { operation: 'list', congress: 119, fromDateTime: FROM, toDateTime: TO },
      () => api.listAmendments,
    ],
    [
      'committee_lookup',
      committeeLookupTool,
      {
        operation: 'reports',
        committeeCode: 'hsju00',
        fromDateTime: FROM,
        toDateTime: TO,
      },
      () => api.getCommitteeSubResource,
    ],
    [
      'committee_reports',
      committeeReportsTool,
      { operation: 'list', congress: 119, fromDateTime: FROM, toDateTime: TO },
      () => api.listCommitteeReports,
    ],
    [
      'crs_reports',
      crsReportsTool,
      { operation: 'list', fromDateTime: FROM, toDateTime: TO },
      () => api.listCrsReports,
    ],
    [
      'senate_nominations',
      senateNominationsTool,
      { operation: 'list', congress: 119, fromDateTime: FROM, toDateTime: TO },
      () => api.listNominations,
    ],
  ] as const)(
    '%s expands plain dates on the service call and in effectiveQuery',
    async (_name, definition, input, getMock) => {
      const result = await runToolContract(definition, { ...input });
      expect(result.isError).not.toBe(true);
      expect(getMock()).toHaveBeenCalledWith(
        expect.objectContaining({ fromDateTime: FROM_EXPANDED, toDateTime: TO_EXPANDED }),
        expect.anything(),
      );
      expect(result.structuredContent).toMatchObject({
        effectiveQuery: expect.stringContaining(
          `fromDateTime=${FROM_EXPANDED}, toDateTime=${TO_EXPANDED}`,
        ),
      });
    },
  );

  it('omits the 7-day default fromDateTime on bill_summaries when only a plain toDateTime is supplied', async () => {
    const result = await runToolContract(billSummariesTool, { toDateTime: '2026-12-10' });
    expect(result.isError).not.toBe(true);
    const params = api.listSummaries.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(params.fromDateTime).toBeUndefined();
    expect(params.toDateTime).toBe('2026-12-10T23:59:59Z');
    expect(result.structuredContent).toMatchObject({
      effectiveQuery: 'bill summaries (toDateTime=2026-12-10T23:59:59Z)',
    });
  });

  it('emits an ignored-input notice for a valid plain date on a non-date operation and rejects an invalid one', async () => {
    const ok = await runToolContract(billLookupTool, {
      operation: 'get',
      congress: 119,
      billType: 'hr',
      billNumber: 209,
      fromDateTime: '2026-12-10',
    });
    expect(ok.isError).not.toBe(true);
    expect(ok.structuredContent).toMatchObject({
      notice: "'get' does not use fromDateTime, so it was ignored.",
    });
    expect(rendered(ok)).toContain("'get' does not use fromDateTime, so it was ignored.");
    expect(api.getBill).toHaveBeenCalledTimes(1);

    vi.clearAllMocks();
    const bad = await runToolContract(billLookupTool, {
      operation: 'get',
      congress: 119,
      billType: 'hr',
      billNumber: 209,
      fromDateTime: '  2026-02-30  ',
    });
    expect(bad.isError).toBe(true);
    expect(bad.structuredContent).toMatchObject({
      error: {
        code: JsonRpcErrorCode.ValidationError,
        message: expect.stringContaining('Got: 2026-02-30'),
        data: { reason: 'invalid_date_range', retryable: false, value: '2026-02-30' },
      },
    });
    expect(api.getBill).not.toHaveBeenCalled();
  });

  it('rejects a mixed reversed pair before any upstream request', async () => {
    const result = await runToolContract(billLookupTool, {
      operation: 'list',
      congress: 119,
      fromDateTime: '2026-12-11',
      toDateTime: '2026-12-10T23:59:59Z',
    });
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      error: {
        code: JsonRpcErrorCode.ValidationError,
        data: { reason: 'invalid_date_range', retryable: false },
      },
    });
    expect(api.listBills).not.toHaveBeenCalled();
  });
});
