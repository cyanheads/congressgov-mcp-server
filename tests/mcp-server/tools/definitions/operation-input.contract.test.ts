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
vi.mock('@/services/senate-lis/voteview-source.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/senate-lis/voteview-source.js')>();
  return { ...actual, getVoteviewSource: vi.fn() };
});
vi.mock('@/services/committee-membership/committee-membership-service.js', () => ({
  getCommitteeMembership: vi.fn(),
  isOperationalRosterError: vi.fn(() => false),
}));
vi.mock('@/services/congress-documents/congress-documents-service.js', () => ({
  getCongressDocuments: vi.fn(),
}));
vi.mock('@/services/congress-mirror/congress-mirror-service.js', () => ({
  getCongressMirror: vi.fn(),
}));
vi.mock('@/services/govinfo/govinfo-service.js', () => ({ getGovInfo: vi.fn() }));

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
import { searchBillsTool } from '@/mcp-server/tools/definitions/search-bills.tool.js';
import { searchDocumentsTool } from '@/mcp-server/tools/definitions/search-documents.tool.js';
import { senateNominationsTool } from '@/mcp-server/tools/definitions/senate-nominations.tool.js';
import { getCommitteeMembership } from '@/services/committee-membership/committee-membership-service.js';
import { getCongressApi } from '@/services/congress-api/congress-api-service.js';
import { getCongressDocuments } from '@/services/congress-documents/congress-documents-service.js';
import { getCongressMirror } from '@/services/congress-mirror/congress-mirror-service.js';
import { getGovInfo } from '@/services/govinfo/govinfo-service.js';
import { getSenateVoteService } from '@/services/senate-lis/senate-vote-service.js';
import { getVoteviewSource } from '@/services/senate-lis/voteview-source.js';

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
  getVoteMembers: vi.fn(),
  listHearings: vi.fn(),
  getHearing: vi.fn(),
  listNominations: vi.fn(),
  getNomination: vi.fn(),
  listCrsReports: vi.fn(),
  getCrsReport: vi.fn(),
  listCommitteeReports: vi.fn(),
  getCommitteeReport: vi.fn(),
  getCommitteeReportText: vi.fn(),
  listDailyRecord: vi.fn(),
  getDailyIssues: vi.fn(),
  getDailyIssuesByDate: vi.fn(),
  getDailyArticles: vi.fn(),
  listMembers: vi.fn(),
  getMember: vi.fn(),
  getMemberLegislation: vi.fn(),
  listLaws: vi.fn(),
  getLaw: vi.fn(),
  listCommittees: vi.fn(),
  getCommittee: vi.fn(),
  getCommitteeSubResource: vi.fn(),
};
const senateApi = {
  listVotes: vi.fn(),
  getVote: vi.fn(),
  getVoteMembers: vi.fn(),
};
const documents = {
  fetchDocument: vi.fn(),
};
const mirror = {
  status: vi.fn(),
  mirroredCongresses: vi.fn(),
  search: vi.fn(),
};
const govInfo = {
  getHearingTitles: vi.fn(),
  searchDocuments: vi.fn(),
};
const voteviewSource = {
  fetchRollcalls: vi.fn(),
  fetchCongressData: vi.fn(),
};
const committeeMembership = {
  getCommitteeMembers: vi.fn(),
  getMemberCommittees: vi.fn(),
};

function allServiceMocks() {
  return [
    ...Object.values(api),
    ...Object.values(senateApi),
    ...Object.values(documents),
    ...Object.values(mirror),
    ...Object.values(govInfo),
    ...Object.values(voteviewSource),
    ...Object.values(committeeMembership),
  ];
}

beforeEach(() => {
  vi.resetAllMocks();
  for (const mock of Object.values(api)) mock.mockResolvedValue(emptyPage);
  for (const mock of Object.values(senateApi)) mock.mockResolvedValue(emptyPage);
  api.getBill.mockResolvedValue({ bill: { title: 'Test bill', number: '27', type: 'HR' } });
  api.getAmendment.mockResolvedValue({
    amendment: { type: 'HAMDT', number: '255', purpose: 'Test amendment' },
  });
  api.getCrsReport.mockResolvedValue({ report: { id: 'IF13328', title: 'Test CRS report' } });
  api.getCommitteeReport.mockResolvedValue({ reports: [{ title: 'Test committee report' }] });
  api.getCommitteeReportText.mockResolvedValue({
    text: [
      {
        formats: [
          {
            type: 'Formatted Text',
            url: 'https://www.congress.gov/119/crpt/hrpt1/CRPT-119hrpt1.htm',
          },
        ],
      },
    ],
  });
  api.getDailyArticles.mockResolvedValue({
    data: [
      {
        title: 'Floor Debate',
        text: [
          {
            type: 'Formatted Text',
            url: 'https://www.congress.gov/119/crec/2026/01/03/CREC-2026-01-03.htm',
          },
        ],
      },
    ],
    pagination: { count: 1, nextOffset: null },
  });
  api.getNomination.mockResolvedValue({ nomination: { number: '1000' } });
  api.getVote.mockResolvedValue({ vote: { rollCallNumber: 1 } });
  api.getVoteMembers.mockResolvedValue({
    data: [
      { bioguideId: 'P000197', voteState: 'CA', voteParty: 'D', voteCast: 'Yea' },
      { bioguideId: 'S000510', voteState: 'WA', voteParty: 'D', voteCast: 'Nay' },
    ],
    vote: { rollCallNumber: 1 },
    pagination: { count: 2, nextOffset: null },
  });
  api.getHearing.mockResolvedValue({ hearing: { jacketNumber: 53974, title: 'Test hearing' } });
  documents.fetchDocument.mockResolvedValue({
    text: 'Sample document text.',
    totalCharacters: 21,
    offset: 0,
    truncated: false,
    nextOffset: null,
  });
  mirror.status.mockResolvedValue({
    ready: true,
    completedAt: '2026-12-01T00:00:00Z',
    checkpoint: '2026-12-01|119',
  });
  mirror.mirroredCongresses.mockResolvedValue([119]);
  mirror.search.mockResolvedValue({
    items: [],
    total: 0,
    offset: 0,
    unmatched: [],
    exclusions: [],
  });
  govInfo.getHearingTitles.mockResolvedValue(new Map());
  govInfo.searchDocuments.mockResolvedValue({ data: [], pagination: { count: 0 } });
  voteviewSource.fetchRollcalls.mockResolvedValue({
    chamber: 'house',
    congress: 119,
    rollCalls: [],
    retainedBytes: 0,
  });
  voteviewSource.fetchCongressData.mockResolvedValue({
    chamber: 'house',
    congress: 119,
    rollCalls: [],
    membersByIcpsr: new Map(),
    icpsrsByBioguide: new Map(),
    voteByRoll: new Map(),
    retainedBytes: 0,
  });
  committeeMembership.getCommitteeMembers.mockResolvedValue({ members: [], asOf: undefined });
  committeeMembership.getMemberCommittees.mockResolvedValue({
    found: false,
    committees: [],
    asOf: undefined,
  });
  vi.mocked(getCongressApi).mockReturnValue(api as never);
  vi.mocked(getSenateVoteService).mockReturnValue(senateApi as never);
  vi.mocked(getVoteviewSource).mockReturnValue(voteviewSource as never);
  vi.mocked(getCommitteeMembership).mockReturnValue(committeeMembership as never);
  vi.mocked(getCongressDocuments).mockReturnValue(documents as never);
  vi.mocked(getCongressMirror).mockReturnValue(mirror as never);
  vi.mocked(getGovInfo).mockReturnValue(govInfo as never);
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

describe('blank optional constrained string and enum inputs (#139)', () => {
  type BlankCase = {
    label: string;
    tool: Parameters<typeof runToolContract>[0];
    base: Record<string, unknown>;
    field: string;
    invalid: string;
    setup?: () => void;
    verifyBlank: (result: Awaited<ReturnType<typeof runToolContract>>) => void;
  };

  const billTextFormats = () => {
    api.getBillSubResource.mockResolvedValue({
      data: [
        {
          type: 'Enrolled Bill',
          formats: [
            {
              type: 'Formatted Text',
              url: 'https://www.congress.gov/119/bills/hr27/BILLS-119hr27enr.htm',
            },
            {
              type: 'Formatted XML',
              url: 'https://www.congress.gov/119/bills/hr27/BILLS-119hr27enr.xml',
            },
          ],
        },
      ],
      pagination: { count: 1, nextOffset: null },
    });
  };

  /** All 32 constrained optional string/enum inputs from #139 plus roll_votes' 3 member filters. */
  const matrix: readonly BlankCase[] = [
    // --- 15 constrained optional string inputs (#139) ---
    {
      label: 'amendment_lookup.find',
      tool: amendmentLookupTool,
      base: { operation: 'list', congress: 119 },
      field: 'find',
      invalid: 'a',
      verifyBlank: (res) => {
        expect(api.listAmendments).toHaveBeenCalledTimes(1);
        expect(res.structuredContent).not.toMatchObject({
          notice: expect.stringContaining('find'),
        });
      },
    },
    {
      label: 'bill_lookup.find',
      tool: billLookupTool,
      base: { operation: 'list', congress: 119 },
      field: 'find',
      invalid: 'a',
      verifyBlank: (res) => {
        expect(api.listBills).toHaveBeenCalledTimes(1);
        expect(res.structuredContent).not.toMatchObject({
          notice: expect.stringContaining('find'),
        });
      },
    },
    {
      label: 'committee_reports.find',
      tool: committeeReportsTool,
      base: { operation: 'list', congress: 119 },
      field: 'find',
      invalid: 'a',
      verifyBlank: (res) => {
        expect(api.listCommitteeReports).toHaveBeenCalledTimes(1);
        expect(res.structuredContent).not.toMatchObject({
          notice: expect.stringContaining('find'),
        });
      },
    },
    {
      label: 'crs_reports.find',
      tool: crsReportsTool,
      base: { operation: 'list' },
      field: 'find',
      invalid: 'a',
      verifyBlank: (res) => {
        expect(api.listCrsReports).toHaveBeenCalledTimes(1);
        expect(res.structuredContent).not.toMatchObject({
          notice: expect.stringContaining('find'),
        });
      },
    },
    {
      label: 'daily_record.find',
      tool: dailyRecordTool,
      base: { operation: 'list' },
      field: 'find',
      invalid: 'a',
      verifyBlank: (res) => {
        expect(api.listDailyRecord).toHaveBeenCalledTimes(1);
        expect(res.structuredContent).not.toMatchObject({
          notice: expect.stringContaining('find'),
        });
      },
    },
    {
      label: 'hearings.find',
      tool: hearingsTool,
      base: { operation: 'list', congress: 119 },
      field: 'find',
      invalid: 'a',
      verifyBlank: (res) => {
        expect(api.listHearings).toHaveBeenCalledTimes(1);
        expect(res.structuredContent).not.toMatchObject({
          notice: expect.stringContaining('find'),
        });
      },
    },
    {
      label: 'member_lookup.bioguideId',
      tool: memberLookupTool,
      base: { operation: 'list', congress: 119 },
      field: 'bioguideId',
      invalid: 'BAD',
      verifyBlank: () => {
        expect(api.listMembers).toHaveBeenCalledWith(
          expect.objectContaining({ congress: 119, stateCode: undefined }),
          expect.anything(),
        );
      },
    },
    {
      label: 'member_lookup.stateCode',
      tool: memberLookupTool,
      base: { operation: 'list', congress: 119 },
      field: 'stateCode',
      invalid: 'CAL',
      verifyBlank: () => {
        expect(api.listMembers).toHaveBeenCalledWith(
          expect.objectContaining({ congress: 119, stateCode: undefined }),
          expect.anything(),
        );
      },
    },
    {
      label: 'committee_lookup.committeeCode',
      tool: committeeLookupTool,
      base: { operation: 'list', congress: 119 },
      field: 'committeeCode',
      invalid: '---',
      verifyBlank: () => {
        expect(api.listCommittees).toHaveBeenCalledTimes(1);
      },
    },
    {
      label: 'bill_lookup.billNumber',
      tool: billLookupTool,
      base: { operation: 'list', congress: 119 },
      field: 'billNumber',
      invalid: 'abc',
      verifyBlank: () => {
        expect(api.listBills).toHaveBeenCalledTimes(1);
      },
    },
    {
      label: 'amendment_lookup.amendmentNumber',
      tool: amendmentLookupTool,
      base: { operation: 'list', congress: 119 },
      field: 'amendmentNumber',
      invalid: 'abc',
      verifyBlank: () => {
        expect(api.listAmendments).toHaveBeenCalledTimes(1);
      },
    },
    {
      label: 'enacted_laws.lawNumber',
      tool: enactedLawsTool,
      base: { operation: 'list', congress: 118 },
      field: 'lawNumber',
      invalid: 'abc',
      verifyBlank: () => {
        expect(api.listLaws).toHaveBeenCalledTimes(1);
      },
    },
    {
      label: 'hearings.jacketNumber',
      tool: hearingsTool,
      base: { operation: 'list', congress: 119 },
      field: 'jacketNumber',
      invalid: 'abc',
      verifyBlank: () => {
        expect(api.listHearings).toHaveBeenCalledTimes(1);
      },
    },
    {
      label: 'daily_record.volumeNumber',
      tool: dailyRecordTool,
      base: { operation: 'list' },
      field: 'volumeNumber',
      invalid: 'abc',
      verifyBlank: () => {
        expect(api.listDailyRecord).toHaveBeenCalledTimes(1);
      },
    },
    {
      label: 'daily_record.issueNumber',
      tool: dailyRecordTool,
      base: { operation: 'list' },
      field: 'issueNumber',
      invalid: 'abc',
      verifyBlank: () => {
        expect(api.listDailyRecord).toHaveBeenCalledTimes(1);
      },
    },

    // --- 3 roll_votes member filter string inputs (z.literal('') union removed) ---
    {
      label: 'roll_votes.bioguideId',
      tool: rollVotesTool,
      base: { operation: 'members', congress: 119, session: 1, voteNumber: 1 },
      field: 'bioguideId',
      invalid: 'BAD',
      verifyBlank: (res) => {
        expect(api.getVoteMembers).toHaveBeenCalledWith(
          { congress: 119, session: 1, voteNumber: 1, limit: 20, offset: 0 },
          expect.anything(),
        );
        expect(res.structuredContent).not.toHaveProperty('memberFilter');
      },
    },
    {
      label: 'roll_votes.stateCode',
      tool: rollVotesTool,
      base: { operation: 'members', congress: 119, session: 1, voteNumber: 1 },
      field: 'stateCode',
      invalid: 'WAS',
      verifyBlank: (res) => {
        expect(api.getVoteMembers).toHaveBeenCalledWith(
          { congress: 119, session: 1, voteNumber: 1, limit: 20, offset: 0 },
          expect.anything(),
        );
        expect(res.structuredContent).not.toHaveProperty('memberFilter');
      },
    },
    {
      label: 'roll_votes.party',
      tool: rollVotesTool,
      base: { operation: 'members', congress: 119, session: 1, voteNumber: 1 },
      field: 'party',
      invalid: 'DEM',
      verifyBlank: (res) => {
        expect(api.getVoteMembers).toHaveBeenCalledWith(
          { congress: 119, session: 1, voteNumber: 1, limit: 20, offset: 0 },
          expect.anything(),
        );
        expect(res.structuredContent).not.toHaveProperty('memberFilter');
      },
    },

    // --- 17 constrained optional/defaulted enum inputs (#139) ---
    {
      label: 'bill_lookup.billType',
      tool: billLookupTool,
      base: { operation: 'list', congress: 119 },
      field: 'billType',
      invalid: 'invalid',
      verifyBlank: () => {
        expect(api.listBills).toHaveBeenCalledWith(
          expect.objectContaining({ congress: 119, billType: undefined }),
          expect.anything(),
        );
      },
    },
    {
      label: 'bill_summaries.billType',
      tool: billSummariesTool,
      base: {},
      field: 'billType',
      invalid: 'invalid',
      verifyBlank: () => {
        expect(api.listSummaries).toHaveBeenCalledWith(
          expect.objectContaining({ billType: undefined }),
          expect.anything(),
        );
      },
    },
    {
      label: 'search_bills.billType',
      tool: searchBillsTool,
      base: { query: 'semiconductor' },
      field: 'billType',
      invalid: 'invalid',
      verifyBlank: () => {
        expect(mirror.search).toHaveBeenCalledWith(
          expect.objectContaining({ query: 'semiconductor', billType: undefined }),
          expect.anything(),
        );
      },
    },
    {
      label: 'committee_lookup.chamber',
      tool: committeeLookupTool,
      base: { operation: 'list', congress: 119 },
      field: 'chamber',
      invalid: 'invalid',
      verifyBlank: () => {
        expect(api.listCommittees).toHaveBeenCalledWith(
          expect.objectContaining({ congress: 119, chamber: undefined }),
          expect.anything(),
        );
      },
    },
    {
      label: 'hearings.chamber',
      tool: hearingsTool,
      base: { operation: 'list', congress: 119 },
      field: 'chamber',
      invalid: 'invalid',
      verifyBlank: () => {
        expect(api.listHearings).toHaveBeenCalledWith(
          expect.objectContaining({ congress: 119, chamber: undefined }),
          expect.anything(),
        );
      },
    },
    {
      label: 'roll_votes.chamber',
      tool: rollVotesTool,
      base: { operation: 'list', congress: 119, session: 1 },
      field: 'chamber',
      invalid: 'joint',
      verifyBlank: () => {
        expect(api.listVotes).toHaveBeenCalledTimes(1);
        expect(senateApi.listVotes).not.toHaveBeenCalled();
      },
    },
    {
      label: 'search_bills.originChamber',
      tool: searchBillsTool,
      base: { query: 'semiconductor' },
      field: 'originChamber',
      invalid: 'Joint',
      verifyBlank: () => {
        expect(mirror.search).toHaveBeenCalledWith(
          expect.objectContaining({ query: 'semiconductor', originChamber: undefined }),
          expect.anything(),
        );
      },
    },
    {
      label: 'committee_reports.reportType',
      tool: committeeReportsTool,
      base: { operation: 'list', congress: 119 },
      field: 'reportType',
      invalid: 'invalid',
      verifyBlank: () => {
        expect(api.listCommitteeReports).toHaveBeenCalledWith(
          expect.objectContaining({ congress: 119, reportType: undefined }),
          expect.anything(),
        );
      },
    },
    {
      label: 'enacted_laws.lawType',
      tool: enactedLawsTool,
      base: { operation: 'list', congress: 118 },
      field: 'lawType',
      invalid: 'invalid',
      verifyBlank: () => {
        expect(api.listLaws).toHaveBeenCalledWith(
          expect.objectContaining({ congress: 118, lawType: undefined }),
          expect.anything(),
        );
      },
    },
    {
      label: 'amendment_lookup.amendmentType',
      tool: amendmentLookupTool,
      base: { operation: 'list', congress: 119 },
      field: 'amendmentType',
      invalid: 'invalid',
      verifyBlank: () => {
        expect(api.listAmendments).toHaveBeenCalledWith(
          expect.objectContaining({ congress: 119, amendmentType: undefined }),
          expect.anything(),
        );
      },
    },
    {
      label: 'bill_lookup.order',
      tool: billLookupTool,
      base: { operation: 'list', congress: 119 },
      field: 'order',
      invalid: 'newest',
      verifyBlank: () => {
        expect(api.listBills).toHaveBeenCalledWith(
          expect.objectContaining({ sort: 'updateDate desc' }),
          expect.anything(),
        );
      },
    },
    {
      label: 'amendment_lookup.order',
      tool: amendmentLookupTool,
      base: { operation: 'list', congress: 119 },
      field: 'order',
      invalid: 'newest',
      verifyBlank: () => {
        expect(api.listAmendments).toHaveBeenCalledWith(
          expect.objectContaining({ sort: 'updateDate desc' }),
          expect.anything(),
        );
      },
    },
    {
      label: 'committee_lookup.order',
      tool: committeeLookupTool,
      base: { operation: 'bills', committeeCode: 'hsju00' },
      field: 'order',
      invalid: 'newest',
      verifyBlank: (res) => {
        expect(api.getCommitteeSubResource).toHaveBeenCalledWith(
          expect.objectContaining({ subResource: 'bills', limit: 1, offset: 0 }),
          expect.anything(),
        );
        expect(res.structuredContent).toMatchObject({
          effectiveQuery: 'bills for committee hsju00 (order=recent)',
        });
      },
    },
    {
      label: 'roll_votes.order',
      tool: rollVotesTool,
      base: { operation: 'list', congress: 119, session: 1 },
      field: 'order',
      invalid: 'newest',
      setup: () => {
        api.listVotes.mockResolvedValue({
          data: [{ rollCallNumber: 1 }, { rollCallNumber: 2 }],
          pagination: { count: 2, nextOffset: null },
        });
      },
      verifyBlank: (res) => {
        expect(res.structuredContent).toMatchObject({
          data: [{ rollCallNumber: 2 }, { rollCallNumber: 1 }],
        });
      },
    },
    {
      label: 'bill_lookup.format',
      tool: billLookupTool,
      base: { operation: 'content', congress: 119, billType: 'hr', billNumber: '27' },
      field: 'format',
      invalid: 'pdf',
      setup: billTextFormats,
      verifyBlank: (res) => {
        expect(documents.fetchDocument).toHaveBeenCalledWith(
          expect.objectContaining({
            url: 'https://www.congress.gov/119/bills/hr27/BILLS-119hr27enr.htm',
          }),
          expect.anything(),
        );
        expect(res.structuredContent).toMatchObject({ content: { format: 'text' } });
      },
    },
    {
      label: 'committee_reports.format',
      tool: committeeReportsTool,
      base: { operation: 'content', congress: 119, reportType: 'hrpt', reportNumber: 1 },
      field: 'format',
      invalid: 'pdf',
      verifyBlank: (res) => {
        expect(documents.fetchDocument).toHaveBeenCalledWith(
          expect.objectContaining({
            url: 'https://www.congress.gov/119/crpt/hrpt1/CRPT-119hrpt1.htm',
          }),
          expect.anything(),
        );
        expect(res.structuredContent).toMatchObject({ content: { format: 'text' } });
      },
    },
    {
      label: 'daily_record.format',
      tool: dailyRecordTool,
      base: { operation: 'content', volumeNumber: '172', issueNumber: '1' },
      field: 'format',
      invalid: 'pdf',
      verifyBlank: (res) => {
        expect(documents.fetchDocument).toHaveBeenCalledWith(
          expect.objectContaining({
            url: 'https://www.congress.gov/119/crec/2026/01/03/CREC-2026-01-03.htm',
          }),
          expect.anything(),
        );
        expect(res.structuredContent).toMatchObject({ content: { format: 'text' } });
      },
    },
    {
      label: 'search_documents.bioguideId',
      tool: searchDocumentsTool,
      base: { query: 'semiconductors' },
      field: 'bioguideId',
      invalid: 'bad',
      verifyBlank: () => {
        expect(govInfo.searchDocuments).toHaveBeenCalledWith(
          expect.objectContaining({ query: 'semiconductors', bioguideId: undefined }),
          expect.anything(),
        );
      },
    },
    {
      label: 'search_documents.sort',
      tool: searchDocumentsTool,
      base: { query: 'semiconductors' },
      field: 'sort',
      invalid: 'oldest',
      verifyBlank: () => {
        expect(govInfo.searchDocuments).toHaveBeenCalledWith(
          expect.objectContaining({ query: 'semiconductors', sort: 'relevance' }),
          expect.anything(),
        );
      },
    },
  ];

  it('covers all 32 #139 inputs plus roll_votes memberFilter and search_documents constrained fields', () => {
    expect(matrix).toHaveLength(37);
  });

  it.each(matrix)(
    '$label accepts "" as unset/default and rejects "   " and nonblank invalid',
    async ({ tool, base, field, invalid, setup, verifyBlank }) => {
      setup?.();
      const blank = await runToolContract(tool, { ...base, [field]: '' });
      expect(blank.isError, `${field}=""`).not.toBe(true);
      expect(rendered(blank).length).toBeGreaterThan(0);
      verifyBlank(blank);

      for (const bad of ['   ', invalid]) {
        vi.clearAllMocks();
        setup?.();
        const rejected = await runToolContract(tool, { ...base, [field]: bad });
        expect(rejected.isError, `${field}=${JSON.stringify(bad)}`).toBe(true);
        expect(rejected.structuredContent, `${field}=${JSON.stringify(bad)}`).toMatchObject({
          error: {
            code: JsonRpcErrorCode.InvalidParams,
            data: { reason: 'invalid_arguments' },
          },
        });
        expect(rendered(rejected), `${field}=${JSON.stringify(bad)}`).toContain(field);
        expect(allServiceMocks().every((mock) => mock.mock.calls.length === 0)).toBe(true);
      }
    },
  );

  it.each([
    [
      'bill_lookup.billType',
      billLookupTool,
      { operation: 'get', congress: 119, billType: '', billNumber: 27 },
      'missing_identity',
    ],
    [
      'bill_lookup.billNumber',
      billLookupTool,
      { operation: 'get', congress: 119, billType: 'hr', billNumber: '' },
      'missing_identity',
    ],
    [
      'amendment_lookup.amendmentType',
      amendmentLookupTool,
      { operation: 'get', congress: 119, amendmentType: '', amendmentNumber: 255 },
      'missing_identity',
    ],
    [
      'amendment_lookup.amendmentNumber',
      amendmentLookupTool,
      { operation: 'get', congress: 119, amendmentType: 'hamdt', amendmentNumber: '' },
      'missing_identity',
    ],
    [
      'enacted_laws.lawType',
      enactedLawsTool,
      { operation: 'get', congress: 118, lawType: '', lawNumber: '90' },
      'missing_identity',
    ],
    [
      'enacted_laws.lawNumber',
      enactedLawsTool,
      { operation: 'get', congress: 118, lawType: 'pub', lawNumber: '' },
      'missing_identity',
    ],
    [
      'member_lookup.bioguideId',
      memberLookupTool,
      { operation: 'get', bioguideId: '' },
      'missing_identity',
    ],
    [
      'member_lookup.stateCode with district',
      memberLookupTool,
      { operation: 'list', district: 12, stateCode: '' },
      'missing_scope',
    ],
    [
      'committee_lookup.committeeCode',
      committeeLookupTool,
      { operation: 'get', committeeCode: '' },
      'missing_identity',
    ],
    [
      'hearings.chamber',
      hearingsTool,
      { operation: 'get', congress: 119, chamber: '', jacketNumber: '53974' },
      'missing_identity',
    ],
    [
      'hearings.jacketNumber',
      hearingsTool,
      { operation: 'get', congress: 119, chamber: 'senate', jacketNumber: '' },
      'missing_identity',
    ],
    [
      'committee_reports.reportType',
      committeeReportsTool,
      { operation: 'get', congress: 119, reportType: '', reportNumber: 1 },
      'missing_identity',
    ],
    [
      'daily_record.volumeNumber',
      dailyRecordTool,
      { operation: 'issues', volumeNumber: '' },
      'missing_identity',
    ],
    [
      'daily_record.issueNumber',
      dailyRecordTool,
      { operation: 'articles', volumeNumber: '172', issueNumber: '' },
      'missing_identity',
    ],
  ] as const)(
    'treats "" on operation-required %s as unset and fails %s',
    async (_label, tool, input, reason) => {
      const result = await runToolContract(tool, { ...input });
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        error: {
          code: JsonRpcErrorCode.ValidationError,
          data: { reason, retryable: false },
        },
      });
      expect(rendered(result)).toContain(`reason ${reason}`);
      expect(allServiceMocks().every((mock) => mock.mock.calls.length === 0)).toBe(true);
    },
  );

  it('handles combinations of multiple blanks alongside valid inputs, and rejects mixed blank + invalid', async () => {
    // 1. Multiple blanks on bill_lookup list.
    const bills = await runToolContract(billLookupTool, {
      operation: 'list',
      congress: 119,
      billType: '',
      billNumber: '',
      order: '',
      format: '',
      find: '',
    });
    expect(bills.isError).not.toBe(true);
    expect(api.listBills).toHaveBeenCalledWith(
      expect.objectContaining({ congress: 119, billType: undefined, sort: 'updateDate desc' }),
      expect.anything(),
    );

    // 2. Multiple blanks on member_lookup list.
    const members = await runToolContract(memberLookupTool, {
      operation: 'list',
      congress: 119,
      bioguideId: '',
      stateCode: '',
    });
    expect(members.isError).not.toBe(true);
    expect(api.listMembers).toHaveBeenCalledWith(
      expect.objectContaining({ congress: 119, stateCode: undefined }),
      expect.anything(),
    );

    // 3. Multiple blanks on daily_record list.
    const record = await runToolContract(dailyRecordTool, {
      operation: 'list',
      volumeNumber: '',
      issueNumber: '',
      format: '',
      find: '',
    });
    expect(record.isError).not.toBe(true);
    expect(api.listDailyRecord).toHaveBeenCalledTimes(1);

    // 4. Multiple blanks alongside one valid member filter on roll_votes members.
    const votes = await runToolContract(rollVotesTool, {
      operation: 'members',
      congress: 119,
      session: 1,
      voteNumber: 1,
      chamber: '',
      order: '',
      bioguideId: '',
      stateCode: 'ca',
      party: '',
    });
    expect(votes.isError).not.toBe(true);
    expect(votes.structuredContent).toMatchObject({
      data: [{ bioguideId: 'P000197', voteState: 'CA' }],
      memberFilter: { stateCode: 'CA', rosterCount: 2 },
    });
    expect(senateApi.getVoteMembers).not.toHaveBeenCalled();

    // 5. Multiple blanks on search_bills alongside valid query.
    const search = await runToolContract(searchBillsTool, {
      query: 'semiconductor',
      billType: '',
      originChamber: '',
    });
    expect(search.isError).not.toBe(true);
    expect(mirror.search).toHaveBeenCalledWith(
      expect.objectContaining({
        query: 'semiconductor',
        billType: undefined,
        originChamber: undefined,
      }),
      expect.anything(),
    );

    // 6. Multiple blanks on bill_lookup content alongside valid bill identity.
    billTextFormats();
    const content = await runToolContract(billLookupTool, {
      operation: 'content',
      congress: 119,
      billType: 'HR',
      billNumber: '27',
      textVersionCode: '',
      format: '',
      find: '',
    });
    expect(content.isError).not.toBe(true);
    expect(content.structuredContent).toMatchObject({
      content: { format: 'text', text: 'Sample document text.' },
    });
    expect(documents.fetchDocument).toHaveBeenCalledWith(
      expect.objectContaining({ find: undefined }),
      expect.anything(),
    );

    // 6b. Multiple blanks on search_documents alongside valid query.
    const docSearch = await runToolContract(searchDocumentsTool, {
      query: 'semiconductors',
      bioguideId: '',
      fromDate: '',
      toDate: '',
      cursor: '',
      sort: '',
    });
    expect(docSearch.isError).not.toBe(true);
    expect(govInfo.searchDocuments).toHaveBeenCalledWith(
      expect.objectContaining({
        query: 'semiconductors',
        bioguideId: undefined,
        fromDate: undefined,
        toDate: undefined,
        cursor: undefined,
        sort: 'relevance',
      }),
      expect.anything(),
    );

    // 6c. Blank granuleId on daily_record content falls back to articleIndex 0.
    const recordContent = await runToolContract(dailyRecordTool, {
      operation: 'content',
      volumeNumber: '172',
      issueNumber: '1',
      granuleId: '',
      format: '',
    });
    expect(recordContent.isError).not.toBe(true);

    // 7. Blank combined with whitespace-only or nonblank invalid fails invalid_arguments with 0 calls.
    vi.clearAllMocks();
    const mixedWhitespace = await runToolContract(billLookupTool, {
      operation: 'list',
      congress: 119,
      billType: '',
      find: '   ',
    });
    expect(mixedWhitespace.isError).toBe(true);
    expect(mixedWhitespace.structuredContent).toMatchObject({
      error: { code: JsonRpcErrorCode.InvalidParams, data: { reason: 'invalid_arguments' } },
    });
    expect(rendered(mixedWhitespace)).toContain('find');

    const mixedInvalid = await runToolContract(memberLookupTool, {
      operation: 'list',
      congress: 119,
      bioguideId: '',
      stateCode: 'CAL',
    });
    expect(mixedInvalid.isError).toBe(true);
    expect(mixedInvalid.structuredContent).toMatchObject({
      error: { code: JsonRpcErrorCode.InvalidParams, data: { reason: 'invalid_arguments' } },
    });
    expect(rendered(mixedInvalid)).toContain('stateCode');
    expect(allServiceMocks().every((mock) => mock.mock.calls.length === 0)).toBe(true);
  });
});
