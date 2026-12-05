import { describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { OctaApiError } from '@octap/sdk';
import type { VoucherPlanView } from '../src/insight-tools.js';
import { toolsForPersona } from '../src/personas.js';
import { createServer, type CoreClientLike } from '../src/server.js';

const PREVIEW: VoucherPlanView = {
  valid: false,
  errors: [{ field: 'totalSupply', message: 'It can cost up to 15000000 VND, above the budget of 10000000 VND' }],
  warnings: [],
  cost: { currency: 'VND', maxCost: '15000000', budget: '10000000', fitsBudget: false, maxSupplyForBudget: 200 },
  audience: { segment: 'lapsing', members: 120, canAffordPointsCost: 45, activeDays: 30, dormantDays: 90 },
  history: {
    days: 90,
    claimed: 80,
    redeemed: 52,
    redeemRate: 0.65,
    minClaims: 10,
    note: 'Vouchers claimed in the window',
  },
  estimate: { usesIfAllClaimed: 195, costIfAllClaimed: '9750000' },
};

function fakeCore(preview = vi.fn(async () => PREVIEW)) {
  const client = {
    getBalance: vi.fn(),
    listTransactions: vi.fn(),
    listMemberVouchers: vi.fn(),
    previewVoucherPlan: preview,
  } as unknown as CoreClientLike;
  return { client, preview };
}

async function connect(client: CoreClientLike, persona = 'BUSINESS_DEVELOPER') {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const server = createServer({ client, tools: toolsForPersona(persona) });
  const mcp = new Client({ name: 'test', version: '1.0.0' }, { capabilities: {} });
  await server.connect(serverTransport);
  await mcp.connect(clientTransport);
  return mcp;
}

const PLAN = {
  voucher: {
    title: 'Welcome back',
    pointsCost: 300,
    discountType: 'FIXED_AMOUNT',
    discountValue: '50000',
    totalSupply: 300,
    expiresAt: '2026-12-31T23:59:59+07:00',
  },
  audience: 'lapsing',
  budget: '10000000',
};

describe('preview_voucher_plan (OCT-420)', () => {
  it('is a read-only tool for both personas', async () => {
    for (const persona of ['BUSINESS_DEVELOPER', 'BUSINESS_OWNER']) {
      const mcp = await connect(fakeCore().client, persona);
      const tool = (await mcp.listTools()).tools.find(({ name }) => name === 'preview_voucher_plan');
      expect(tool?.annotations?.readOnlyHint).toBe(true);
      await mcp.close();
    }
  });

  it("sends the plan to Core and returns Core's answer: errors, the cost cap and the estimates", async () => {
    const { client, preview } = fakeCore();
    const mcp = await connect(client);
    const answer = await mcp.callTool({ name: 'preview_voucher_plan', arguments: PLAN });
    expect(preview).toHaveBeenCalledWith(PLAN, expect.anything());
    expect(answer.structuredContent).toEqual(PREVIEW);
  });

  it('defaults the audience to every member', async () => {
    const { client, preview } = fakeCore();
    const mcp = await connect(client);
    await mcp.callTool({ name: 'preview_voucher_plan', arguments: { voucher: PLAN.voucher } });
    expect(preview).toHaveBeenCalledWith({ voucher: PLAN.voucher, audience: 'all' }, expect.anything());
  });

  it('refuses a plan it cannot send before asking Core: a malformed budget or an unknown field', async () => {
    const { client, preview } = fakeCore();
    const mcp = await connect(client);
    for (const args of [
      { ...PLAN, budget: '10 million' },
      { ...PLAN, voucher: { ...PLAN.voucher, status: 'ACTIVE' } },
    ]) {
      const answer = await mcp.callTool({ name: 'preview_voucher_plan', arguments: args });
      expect(answer.isError).toBe(true);
    }
    expect(preview).not.toHaveBeenCalled();
  });

  it("says the plan is invalid without passing Core's error body on", async () => {
    const failing = vi.fn(async () => {
      throw new OctaApiError(400, 'Bad Request', { message: 'voucher must be an object', internal: 'stack' });
    });
    const mcp = await connect(fakeCore(failing).client);
    const answer = await mcp.callTool({ name: 'preview_voucher_plan', arguments: PLAN });
    expect(answer.isError).toBe(true);
    expect(JSON.stringify(answer)).not.toContain('stack');
  });
});
