/**
 * @fileoverview Tool for browsing enacted public and private laws from Congress.gov.
 * @module mcp-server/tools/definitions/enacted-laws
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';

import { formatLaws } from '@/mcp-server/tools/format-helpers.js';
import {
  anyLetterCase,
  buildEffectiveQuery,
  clampPageLimit,
  congressErrorContracts,
  identityErrorContracts,
  lawNumberIdentifier,
  listEnrichment,
  listOrDetail,
  missingIdentityErrorContract,
  notifyIfNoMatches,
  pageLimitInput,
  toLawNumber,
} from '@/mcp-server/tools/tool-helpers.js';
import { getCongressApi } from '@/services/congress-api/congress-api-service.js';

export const enactedLawsTool = tool('congressgov_enacted_laws', {
  title: 'Congress.gov Enacted Laws',
  description: `Browse enacted public and private laws from Congress.gov by congress and law type ('pub' for public laws, 'priv' for private). 'list' filters by enactment status and law type — the discovery path 'bill_lookup' does not offer. 'get' returns the origin bill record (sponsor, actions, summaries, text), with the public/private law citation on the bill's 'laws' array (e.g. {"number":"118-2","type":"Public Law"}).`,
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
  errors: [
    ...congressErrorContracts,
    ...identityErrorContracts,
    missingIdentityErrorContract,
    {
      code: JsonRpcErrorCode.ValidationError,
      reason: 'conflicting_identity',
      thrownBy: 'service',
      retryable: false,
      severity: 'notice',
      when: 'A law citation names a law type or congress that disagrees with the supplied arguments.',
      recovery:
        'Pass the congress and lawType named in the law citation, or remove the conflicting prefix from lawNumber.',
    },
  ],
  input: z.object({
    operation: z.enum(['list', 'get']).describe('Which data to retrieve.'),
    congress: z.number().int().positive().describe('Congress number.'),
    lawType: anyLetterCase(z.enum(['pub', 'priv']))
      .optional()
      .describe(
        "Law type — 'pub' (public laws, general application, most common) or 'priv' (private laws, specific individuals or entities). Required for 'get'.",
      ),
    lawNumber: lawNumberIdentifier(
      "Law number from a 'list' row's laws[].number ('118-90'), its displayed citation ('Public Law 118-90'), or the bare law number ('90'). Prefixes such as 'P.L.' or 'Priv. L. No.' may name the type. Cited congress and type must match congress and lawType. The row's own number identifies the origin bill. Required for 'get'; 'list' refuses it.",
    ).optional(),
    limit: pageLimitInput(),
    offset: z.number().int().min(0).default(0).describe('Pagination offset.'),
  }),
  output: listOrDetail(
    { law: 'record' },
    "Origin bill record for `get`; absent for `list`. The bill's `laws` array carries the law citation.",
  ),
  enrichment: listEnrichment,
  format: formatLaws,

  async handler(input, ctx) {
    const api = getCongressApi();

    if (input.operation === 'list') {
      if (input.lawNumber !== undefined) {
        throw ctx.fail(
          'incompatible_identity',
          "'list' does not use lawNumber. Remove lawNumber to browse, or use 'get' with congress, lawType, and lawNumber.",
          { field: 'lawNumber', operation: input.operation },
        );
      }
      const result = await api.listLaws(
        {
          congress: input.congress,
          lawType: input.lawType,
          limit: clampPageLimit(ctx, input.limit),
          offset: input.offset,
        },
        ctx,
      );
      ctx.log.info('Laws listed', { congress: input.congress, count: result.data.length });
      ctx.enrich.echo(
        buildEffectiveQuery('enacted laws', { congress: input.congress, lawType: input.lawType }),
      );
      ctx.enrich.total(result.pagination.count);
      notifyIfNoMatches(
        ctx,
        result,
        'No laws matched the filters. Verify the congress number or try a different lawType.',
      );
      return result;
    }

    if (!input.lawType || !input.lawNumber) {
      throw ctx.fail(
        'missing_identity',
        "The 'get' operation requires lawType ('pub' or 'priv') and lawNumber. Use 'list' to browse laws by congress.",
        { lawType: input.lawType, lawNumber: input.lawNumber },
      );
    }

    /** List rows carry the law number only inside the `{congress}-{number}` citation. */
    const lawNumber = toLawNumber(input.lawNumber, input.congress, input.lawType);

    const result = await api.getLaw(
      {
        congress: input.congress,
        lawType: input.lawType,
        lawNumber,
      },
      ctx,
    );
    ctx.log.info('Law retrieved', {
      congress: input.congress,
      lawType: input.lawType,
      lawNumber,
    });
    ctx.enrich.echo(
      `${input.lawType === 'pub' ? 'Public' : 'Private'} Law ${input.congress}-${lawNumber}`,
    );
    ctx.enrich.total(1);
    return result;
  },
});
