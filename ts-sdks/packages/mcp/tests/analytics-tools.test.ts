import { describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { OctaApiError } from '@octap/sdk';
import type { InsightReads } from '../src/insight-tools.js';
import { toolsForPersona } from '../src/personas.js';
import { createServer, type CoreClientLike } from '../src/server.js';

const MEMBER = '11111111-1111-4111-8111-111111111111';
const CAMPAIGN = '22222222-2222-4222-8222-222222222222';
const CIRCULATION = { earned: 100, redeemed: 30, reversed: 20, net: 50 };
const COUNTS = { claimed: 2, redeemed: 1, expiredUnused: 0 };
const SEGMENTS = {
  asOf: '2026-11-29T00:00:00.000Z',
  active: 1,
  lapsing: 1,
  dormant: 0,
  neverTransacted: 1,
  enrolled: 3,
  activeDays: 30,
  dormantDays: 90,
};
const VOUCHER_ROW = {
  voucherId: 'v-1',
  code: 'COFFEE',
  title: 'Free coffee',
  status: 'ACTIVE',
  campaignId: CAMPAIGN,
  claimed: 2,
  redeemed: 1,
  expiredUnused: 0,
};
const RANGE = { from: '2026-10-30T00:00:00.000Z', to: '2026-11-29T00:00:00.000Z' };

function fakeCore() {
  const reads: Partial<InsightReads> = {
    getProgramInsights: vi.fn(async () => ({
      ...RANGE,
      previous: { from: '2026-09-30T00:00:00.000Z', to: RANGE.from },
      circulation: { current: { ...CIRCULATION, extra: 1 } as never, previous: { ...CIRCULATION, earned: 400 } },
      activeMembers: { current: 1, previous: 1 },
      vouchers: { current: COUNTS, previous: COUNTS },
      budget: { remaining: 900, capacity: 1000, earnedPerDay: 3.33, daysLeft: 270 },
      expiringSoon: { days: 7, vouchers: 1 },
      segments: SEGMENTS,
      topVouchers: [{ ...VOUCHER_ROW, secret: 'never shown' } as never],
      signals: [{ code: 'EARN_DOWN', value: -75 }],
    })),
    getVoucherPerformance: vi.fn(async () => ({ ...RANGE, items: [VOUCHER_ROW] })),
    getCampaignPerformance: vi.fn(async () => ({
      ...RANGE,
      items: [
        {
          campaignId: CAMPAIGN,
          name: 'Double points',
          status: 'ACTIVE',
          startsAt: RANGE.from,
          endsAt: RANGE.to,
          boostedEarns: 1,
          boostedPoints: 100,
          vouchersClaimed: 2,
          vouchersRedeemed: 1,
        },
      ],
    })),
    getMemberSegments: vi.fn(async () => SEGMENTS),
    getMemberActivity: vi.fn(async () => ({
      memberId: MEMBER,
      ...RANGE,
      points: CIRCULATION,
      lifetime: { ...CIRCULATION, earned: 500 },
      transactions: { earns: 1, redemptions: 1 },
      firstActivityAt: '2026-11-01T00:00:00.000Z',
      lastActivityAt: null,
      vouchers: { held: 1, usedInWindow: 1 },
    })),
    getAuditLog: vi.fn(async () => ({
      items: [
        {
          id: 'a-1',
          occurredAt: RANGE.to,
          actor: { type: 'USER', id: 'u-1', label: 'Owner' },
          action: 'voucher.created',
          target: { type: 'voucher', id: 'v-1' },
          requestId: null,
          changes: { status: { to: 'DRAFT' } },
        },
      ],
      nextCursor: 'next',
    })),
    listMcpToolCalls: vi.fn(async () => ({
      items: [
        {
          callId: 'c-1',
          occurredAt: RANGE.to,
          user: { id: 'u-1', label: 'Owner' },
          clientId: 'mcpc',
          persona: 'BUSINESS_OWNER',
          tool: 'confirm_change',
          outcome: 'SUCCESS',
          httpStatus: 200,
          requestId: 'r-1',
          durationMs: 42,
          write: { targetType: 'voucher', targetId: 'v-1', confirmationId: 'secret-ish', idempotencyKey: null },
        },
        {
          callId: 'c-2',
          occurredAt: RANGE.to,
          user: { id: 'u-2', label: null },
          clientId: 'mcpc',
          persona: 'BUSINESS_OWNER',
          tool: 'get_member',
          outcome: 'DENIED',
          httpStatus: 403,
          requestId: null,
          write: null,
        },
      ],
      nextCursor: null,
    })),
    traceKey: vi.fn(async (key: string) => {
      if (key === 'none') return { status: 'NOT_FOUND' as const, key };
      if (key === 'ORDER-1')
        return {
          status: 'CHOOSE' as const,
          key,
          matchedAs: 'orderReference',
          choices: [{ subject: { type: 'transaction', id: 'tx-1' }, at: RANGE.to, summary: 'Earn of 400 points' }],
        };
      return {
        status: 'FOUND' as const,
        key,
        matchedAs: 'serial',
        trace: {
          subject: { type: 'voucherCopy', id: 'vc-1', voucherId: 'v-1' },
          transaction: null,
          voucherCopy: {
            id: 'vc-1',
            voucherId: 'v-1',
            voucherTitle: 'Free coffee',
            serialCode: 'SER-1',
            status: 'USED',
            organizationEndUserId: MEMBER,
            claimedAt: RANGE.from,
          },
          ledger: [
            {
              step: 'claim',
              record: { status: 'CONFIRMED', digest: 'dig-1', confirmedAt: RANGE.from },
              request: {
                requestId: 'r-1',
                method: 'POST',
                path: '/v1/vouchers/claim',
                statusCode: 201,
                latencyMs: 30,
                credential: { id: 'k-1', name: 'POS', keyPrefix: 'octap_live_ab' },
                createdAt: RANGE.from,
              },
              requestAbsent: null,
              expiredRequest: null,
              sealedIn: { periodId: 'p-1', periodStart: RANGE.from, periodEnd: RANGE.to, status: 'SEALED' },
              sealedAbsent: null,
            },
            {
              step: 'use',
              record: { status: 'PENDING', digest: null, confirmedAt: null },
              request: null,
              requestAbsent: 'EXPIRED',
              expiredRequest: {
                requestId: 'r-2',
                credential: { id: 'k-1', name: 'POS', keyPrefix: 'octap_live_ab' },
                occurredAt: RANGE.to,
              },
              sealedIn: null,
              sealedAbsent: 'NOT_CONFIRMED',
            },
            {
              step: 'refund',
              record: null,
              request: null,
              requestAbsent: 'CONSOLE',
              expiredRequest: null,
              sealedIn: null,
              sealedAbsent: 'NOT_CONFIRMED',
            },
          ],
          deliveries: [
            {
              id: 'd-1',
              endpointId: 'e-1',
              eventType: 'voucher.claimed',
              status: 'DELIVERED',
              attemptCount: 1,
              lastResponseStatus: 200,
              createdAt: RANGE.from,
            },
          ],
          deliveriesAbsent: null,
        },
      };
    }),
    listEvidencePeriods: vi.fn(async () => ({
      sealedThrough: RANGE.to,
      periodCount: 1,
      items: [
        {
          id: 'p-1',
          periodStart: RANGE.from,
          periodEnd: RANGE.to,
          ledgerCount: 3,
          auditCount: 5,
          voucherCount: null,
          status: 'SEALED',
          archiveStatus: 'ARCHIVED',
        },
      ],
      nextCursor: null,
    })),
    verifyEvidencePeriod: vi.fn(async (periodId: string) => {
      const manifest = {
        format: 'octap.evidence.manifest/v2',
        periodStart: RANGE.from,
        periodEnd: RANGE.to,
        ledger: { count: 3, sha256: 'l' },
        audit: { count: 5, sha256: 'a' },
        vouchers: { count: 1, sha256: 'v' },
        previousManifestHash: 'prev',
      };
      return {
        periodId,
        sealedManifest: manifest,
        recomputedManifest:
          periodId === 'p-same'
            ? manifest
            : { ...manifest, audit: { count: 6, sha256: 'a2' }, vouchers: undefined, previousManifestHash: 'other' },
        seal:
          periodId === 'p-same'
            ? {
                network: 'testnet',
                packageId: 'pkg',
                sealObjectId: 'o',
                transactionDigest: 'seal-dig',
                sealedAt: RANGE.to,
              }
            : null,
        computedAt: RANGE.to,
      };
    }),
  };
  const client = {
    getBalance: vi.fn(),
    listTransactions: vi.fn(),
    listMemberVouchers: vi.fn(),
    ...reads,
  } as unknown as CoreClientLike;
  return { client, reads };
}

async function connect(client: CoreClientLike, persona = 'BUSINESS_OWNER') {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const server = createServer({ client, tools: toolsForPersona(persona) });
  const mcp = new Client({ name: 'test', version: '1.0.0' }, { capabilities: {} });
  await server.connect(serverTransport);
  await mcp.connect(clientTransport);
  return mcp;
}

describe('MCP summary and performance tools', () => {
  it('answers "how are we doing?" in one call, with whitelisted fields only', async () => {
    const { client, reads } = fakeCore();
    const mcp = await connect(client, 'BUSINESS_DEVELOPER');
    const answer = await mcp.callTool({ name: 'get_program_insights', arguments: { from: RANGE.from } });
    const value = answer.structuredContent as Record<string, unknown>;
    expect(value.circulation).toEqual({ current: CIRCULATION, previous: { ...CIRCULATION, earned: 400 } });
    expect(value.topVouchers).toEqual([VOUCHER_ROW]);
    expect(value.budget).toEqual({ remaining: 900, capacity: 1000, earnedPerDay: 3.33, daysLeft: 270 });
    expect(value.signals).toEqual([{ code: 'EARN_DOWN', value: -75 }]);
    expect(reads.getProgramInsights).toHaveBeenCalledWith({ from: RANGE.from }, expect.anything());

    vi.mocked(reads.getProgramInsights!).mockResolvedValueOnce({
      ...(await reads.getProgramInsights!({})),
      budget: null,
    });
    const noBudget = await mcp.callTool({ name: 'get_program_insights', arguments: {} });
    expect((noBudget.structuredContent as { budget: unknown }).budget).toBeNull();
  });

  it('reads voucher and campaign performance, and member segments', async () => {
    const { client, reads } = fakeCore();
    const mcp = await connect(client, 'BUSINESS_DEVELOPER');
    const vouchers = await mcp.callTool({ name: 'get_voucher_performance', arguments: { campaignId: CAMPAIGN } });
    expect(vouchers.structuredContent).toEqual({ ...RANGE, vouchers: [VOUCHER_ROW] });
    expect(reads.getVoucherPerformance).toHaveBeenCalledWith({ campaignId: CAMPAIGN, limit: 20 }, expect.anything());
    const campaigns = await mcp.callTool({ name: 'get_campaign_performance', arguments: {} });
    expect((campaigns.structuredContent as { campaigns: unknown[] }).campaigns).toEqual([
      expect.objectContaining({ name: 'Double points', boostedPoints: 100 }),
    ]);
    const segments = await mcp.callTool({ name: 'get_member_segments', arguments: {} });
    expect(segments.structuredContent).toEqual(SEGMENTS);
  });

  it("sums one member's activity in one call, and says when the member isn't there", async () => {
    const { client, reads } = fakeCore();
    const mcp = await connect(client, 'BUSINESS_DEVELOPER');
    const answer = await mcp.callTool({ name: 'get_member_summary', arguments: { memberId: MEMBER, to: RANGE.to } });
    expect(answer.structuredContent).toMatchObject({
      memberId: MEMBER,
      points: CIRCULATION,
      lifetime: { ...CIRCULATION, earned: 500 },
      lastActivityAt: null,
      vouchers: { held: 1, usedInWindow: 1 },
    });
    expect(reads.getMemberActivity).toHaveBeenCalledWith(MEMBER, { to: RANGE.to }, expect.anything());
    vi.mocked(reads.getMemberActivity!).mockRejectedValueOnce(new OctaApiError(404, 'Not Found', null));
    const missing = await mcp.callTool({ name: 'get_member_summary', arguments: { memberId: MEMBER } });
    expect(missing.isError).toBe(true);
  });

  it('gives an Owner the audit log and what assistants did, without confirmation ids', async () => {
    const { client, reads } = fakeCore();
    const mcp = await connect(client);
    const audit = await mcp.callTool({ name: 'get_audit_log', arguments: { action: 'voucher.' } });
    expect(audit.structuredContent).toEqual({
      entries: [
        {
          occurredAt: RANGE.to,
          actor: { type: 'USER', label: 'Owner' },
          action: 'voucher.created',
          target: { type: 'voucher', id: 'v-1' },
          requestId: null,
          changes: { status: { to: 'DRAFT' } },
        },
      ],
      nextCursor: 'next',
    });
    expect(reads.getAuditLog).toHaveBeenCalledWith({ action: 'voucher.', limit: 20 }, expect.anything());
    const calls = await mcp.callTool({ name: 'list_mcp_tool_calls', arguments: { outcome: 'DENIED' } });
    expect(calls.structuredContent).toEqual({
      calls: [
        {
          occurredAt: RANGE.to,
          user: 'Owner',
          tool: 'confirm_change',
          outcome: 'SUCCESS',
          httpStatus: 200,
          coreMs: 42,
          changed: { targetType: 'voucher', targetId: 'v-1' },
        },
        {
          occurredAt: RANGE.to,
          user: null,
          tool: 'get_member',
          outcome: 'DENIED',
          httpStatus: 403,
          coreMs: null,
          changed: null,
        },
      ],
      nextCursor: null,
    });
  });

  it('gives a Developer the audit log (Core filters it, OCT-433) and Trace, but not the assistant trail or sealed records', async () => {
    const { client } = fakeCore();
    const mcp = await connect(client, 'BUSINESS_DEVELOPER');
    const names = (await mcp.listTools()).tools.map((tool) => tool.name);
    expect(names).toContain('get_member_summary');
    expect(names).toContain('get_audit_log');
    expect(names).toContain('trace_key');
    expect(names).not.toContain('list_mcp_tool_calls');
    expect(names).not.toContain('list_sealed_records');
    expect(names).not.toContain('verify_sealed_record');
  });

  it('traces a key from its API call to the chain, the sealed day and its webhooks, naming the key only', async () => {
    const { client, reads } = fakeCore();
    const mcp = await connect(client, 'BUSINESS_DEVELOPER');
    const found = await mcp.callTool({ name: 'trace_key', arguments: { key: ' SER-1 ' } });
    expect(reads.traceKey).toHaveBeenCalledWith('SER-1', expect.anything());
    const value = found.structuredContent as { fact: unknown; writes: unknown[]; webhooks: unknown[] };
    expect(value).toMatchObject({ status: 'FOUND', matchedAs: 'serial', choices: [], noWebhooksBecause: null });
    expect(value.fact).toEqual({
      type: 'voucherCopy',
      id: 'vc-1',
      memberId: MEMBER,
      kind: 'Free coffee',
      status: 'USED',
      points: null,
      serial: 'SER-1',
      orderReference: null,
      at: RANGE.from,
    });
    expect(value.writes[0]).toEqual({
      step: 'claim',
      chain: { status: 'CONFIRMED', digest: 'dig-1', confirmedAt: RANGE.from },
      call: {
        requestId: 'r-1',
        method: 'POST',
        path: '/v1/vouchers/claim',
        statusCode: 201,
        key: { name: 'POS', keyPrefix: 'octap_live_ab' },
        at: RANGE.from,
      },
      noCallBecause: null,
      sealedIn: { periodId: 'p-1', periodStart: RANGE.from, periodEnd: RANGE.to, status: 'SEALED' },
      notSealedBecause: null,
    });
    // Past the request log: the key is still named, the HTTP details are gone.
    expect(value.writes[1]).toMatchObject({
      chain: { status: 'PENDING', digest: null },
      call: { requestId: 'r-2', method: null, path: null, statusCode: null, key: { name: 'POS' }, at: RANGE.to },
      noCallBecause: 'EXPIRED',
      notSealedBecause: 'NOT_CONFIRMED',
    });
    expect(value.writes[2]).toMatchObject({ chain: null, call: null, noCallBecause: 'CONSOLE' });
    expect(value.webhooks).toEqual([
      { eventType: 'voucher.claimed', status: 'DELIVERED', attempts: 1, lastResponseStatus: 200, at: RANGE.from },
    ]);
    expect(JSON.stringify(value)).not.toContain('k-1');

    const choose = await mcp.callTool({ name: 'trace_key', arguments: { key: 'ORDER-1' } });
    expect(choose.structuredContent).toMatchObject({
      status: 'CHOOSE',
      matchedAs: 'orderReference',
      choices: [{ type: 'transaction', id: 'tx-1', at: RANGE.to, summary: 'Earn of 400 points' }],
      fact: null,
      writes: [],
    });
    const none = await mcp.callTool({ name: 'trace_key', arguments: { key: 'none' } });
    expect(none.structuredContent).toMatchObject({ status: 'NOT_FOUND', key: 'none', matchedAs: null, writes: [] });
  });

  it('traces a points transaction', async () => {
    const { client, reads } = fakeCore();
    vi.mocked(reads.traceKey!).mockResolvedValueOnce({
      status: 'FOUND',
      key: 'tx-1',
      matchedAs: 'transactionId',
      trace: {
        subject: { type: 'transaction', id: 'tx-1' },
        transaction: {
          id: 'tx-1',
          organizationEndUserId: MEMBER,
          transactionType: 'EARN',
          pointsAmount: 400,
          status: 'CONFIRMED',
          receiptReference: 'ORDER-1',
          createdAt: RANGE.from,
        },
        voucherCopy: null,
        ledger: [],
        deliveries: [],
        deliveriesAbsent: 'NO_ENDPOINT',
      },
    });
    const mcp = await connect(client);
    const answer = await mcp.callTool({ name: 'trace_key', arguments: { key: 'tx-1' } });
    expect(answer.structuredContent).toMatchObject({
      fact: { type: 'transaction', kind: 'EARN', points: 400, serial: null, orderReference: 'ORDER-1' },
      webhooks: [],
      noWebhooksBecause: 'NO_ENDPOINT',
    });
  });

  it("lists an Owner's sealed days and checks one against what was sealed on Sui", async () => {
    const { client, reads } = fakeCore();
    const mcp = await connect(client);
    const days = await mcp.callTool({ name: 'list_sealed_records', arguments: { limit: 5 } });
    expect(reads.listEvidencePeriods).toHaveBeenCalledWith({ limit: 5 }, expect.anything());
    expect(days.structuredContent).toEqual({
      sealedThrough: RANGE.to,
      periodCount: 1,
      days: [
        {
          periodId: 'p-1',
          periodStart: RANGE.from,
          periodEnd: RANGE.to,
          transactions: 3,
          auditEntries: 5,
          voucherWrites: null,
          status: 'SEALED',
          archive: 'ARCHIVED',
        },
      ],
      nextCursor: null,
    });

    const same = '11111111-1111-4111-8111-111111111111';
    vi.mocked(reads.verifyEvidencePeriod!).mockImplementationOnce(
      async () => (await fakeCore().reads.verifyEvidencePeriod!('p-same')) as never,
    );
    const ok = await mcp.callTool({ name: 'verify_sealed_record', arguments: { periodId: same } });
    expect(ok.structuredContent).toEqual({
      periodId: 'p-same',
      matches: true,
      differs: [],
      sealed: { transactions: 3, auditEntries: 5, voucherWrites: 1 },
      recomputed: { transactions: 3, auditEntries: 5, voucherWrites: 1 },
      seal: { network: 'testnet', transactionDigest: 'seal-dig', sealedAt: RANGE.to },
      computedAt: RANGE.to,
    });
    const changed = await mcp.callTool({ name: 'verify_sealed_record', arguments: { periodId: same } });
    expect(reads.verifyEvidencePeriod).toHaveBeenLastCalledWith(same, expect.anything());
    expect(changed.structuredContent).toMatchObject({
      matches: false,
      differs: ['auditEntries', 'voucherWrites', 'chain'],
      recomputed: { auditEntries: 6, voucherWrites: null },
      seal: null,
    });
    const bad = await mcp.callTool({ name: 'verify_sealed_record', arguments: { periodId: 'p-1' } });
    expect(bad.isError).toBe(true);
  });
});
