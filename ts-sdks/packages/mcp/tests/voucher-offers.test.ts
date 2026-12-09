import { describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import type { VoucherDto } from '@octap/sdk';
import type { PreparedChange } from '../src/console-client.js';
import { toolsForPersona } from '../src/personas.js';
import { createServer, type ChangeInput, type CoreClientLike } from '../src/server.js';
import { BENEFIT_SCHEMA, offerFields } from '../src/write-tools.js';

const base = { code: 'V1', title: 'V1', pointsCost: 100 };

describe('offerFields: the terms the console form writes', () => {
  // Each case is what the console's voucher form (`toRewardInput`) sends for the same offer.
  const cases: Array<[string, Record<string, unknown>, Record<string, unknown>]> = [
    [
      'percent off with a cap and a minimum order',
      { discountType: 'PERCENTAGE', discountValue: '20', maxDiscountVnd: 50000, minOrderVnd: 200000 },
      {
        discountType: 'PERCENTAGE',
        discountValue: '20',
        terms: { schema: BENEFIT_SCHEMA, kind: 'PERCENT_OFF', minOrderVnd: 200000, maxDiscountVnd: 50000 },
      },
    ],
    [
      'amount off from a minimum order, for drinks only',
      { kind: 'AMOUNT_OFF', discountValue: '30000', minOrderVnd: 150000, appliesTo: 'Drinks only' },
      {
        discountType: 'FIXED_AMOUNT',
        discountValue: '30000',
        terms: { schema: BENEFIT_SCHEMA, kind: 'AMOUNT_OFF', minOrderVnd: 150000, appliesTo: 'Drinks only' },
      },
    ],
    [
      'a free item',
      { kind: 'FREE_ITEM', item: 'Any drink, size M' },
      { discountType: 'FREE_ITEM', terms: { schema: BENEFIT_SCHEMA, kind: 'FREE_ITEM', item: 'Any drink, size M' } },
    ],
    [
      'buy 2 get 1',
      { kind: 'BUY_X_GET_Y', item: 'Milk tea', buyQuantity: 2 },
      { terms: { schema: BENEFIT_SCHEMA, kind: 'BUY_X_GET_Y', item: 'Milk tea', buyQuantity: 2, getQuantity: 1 } },
    ],
    [
      'free delivery up to 20,000',
      { kind: 'FREE_SHIPPING', maxDiscountVnd: 20000, minOrderVnd: 100000 },
      { terms: { schema: BENEFIT_SCHEMA, kind: 'FREE_SHIPPING', minOrderVnd: 100000, maxDiscountVnd: 20000 } },
    ],
    [
      'a combo at a special price',
      { kind: 'FIXED_PRICE', item: 'Burger and drink', priceVnd: 99000 },
      { terms: { schema: BENEFIT_SCHEMA, kind: 'FIXED_PRICE', item: 'Burger and drink', priceVnd: 99000 } },
    ],
    [
      'a custom reward',
      { kind: 'CUSTOM', benefit: 'One 60-minute treatment' },
      { terms: { schema: BENEFIT_SCHEMA, kind: 'CUSTOM', benefit: 'One 60-minute treatment' } },
    ],
  ];

  it.each(cases)('%s', (_, offer, expected) => {
    expect(offerFields({ ...base, ...offer })).toEqual({ ...base, ...expected });
  });

  it('leaves a plain discount as before: no terms', () => {
    const fields = { ...base, discountType: 'FIXED_AMOUNT', discountValue: '50000' };
    expect(offerFields(fields)).toEqual(fields);
  });

  it('refuses what the console form would refuse, saying what to fix', () => {
    const refused = (offer: Record<string, unknown>) => () => offerFields({ ...base, ...offer });
    expect(refused({})).toThrow(/Say what the voucher gives/);
    expect(refused({ kind: 'CUSTOM', discountType: 'PERCENTAGE', benefit: 'x' })).toThrow(/has no discountType/);
    expect(refused({ kind: 'AMOUNT_OFF', discountType: 'PERCENTAGE' })).toThrow(/has discountType FIXED_AMOUNT/);
    expect(refused({ discountType: 'FIXED_AMOUNT', discountValue: '1', maxDiscountVnd: 5 })).toThrow(
      /maxDiscountVnd does not apply to a AMOUNT_OFF voucher/,
    );
    expect(refused({ kind: 'FIXED_PRICE', item: 'Combo' })).toThrow(
      /needs priceVnd \(the special price\)\. Ask the user for it; do not change the kind/,
    );
    expect(refused({ kind: 'FIXED_PRICE' })).toThrow(/needs item \(what the price is for\) and priceVnd/);
    expect(refused({ kind: 'BUY_X_GET_Y' })).toThrow(/needs item/);
    expect(refused({ kind: 'CUSTOM' })).toThrow(/needs benefit/);
  });
});

describe('offerFields on a draft change', () => {
  const percent: Pick<VoucherDto, 'discountType' | 'terms'> = {
    discountType: 'PERCENTAGE',
    terms: { schema: BENEFIT_SCHEMA, kind: 'PERCENT_OFF', minOrderVnd: 200000, maxDiscountVnd: 50000 },
  };

  it("merges into the voucher's own terms, and sends no terms when no offer field changes", () => {
    expect(offerFields({ minOrderVnd: 300000 }, percent)).toEqual({
      terms: { schema: BENEFIT_SCHEMA, kind: 'PERCENT_OFF', minOrderVnd: 300000, maxDiscountVnd: 50000 },
    });
    expect(offerFields({ discountValue: '15' }, percent)).toEqual({ discountValue: '15' });
  });

  it('drops what no longer applies when the discount type changes', () => {
    expect(offerFields({ discountType: 'FIXED_AMOUNT', discountValue: '30000' }, percent)).toEqual({
      discountType: 'FIXED_AMOUNT',
      discountValue: '30000',
      terms: { schema: BENEFIT_SCHEMA, kind: 'AMOUNT_OFF', minOrderVnd: 200000 },
    });
  });

  it('refuses to turn a discount into a kind without one, which Core cannot do', () => {
    expect(() => offerFields({ kind: 'CUSTOM', benefit: 'A tasting' }, percent)).toThrow(/create a new voucher/);
  });
});

/** A fake Core keeping prepared changes, so a test reads what would be sent. */
function fakeCore(current: Partial<VoucherDto> = {}) {
  const prepared = new Map<string, PreparedChange>();
  const prepareChange = vi.fn(async (change: ChangeInput) => {
    const confirmation = { ...change, confirmationId: `c${prepared.size + 1}`, expiresAt: '2026-11-27T00:05:00Z' };
    prepared.set(confirmation.confirmationId, confirmation);
    return confirmation;
  });
  const client = {
    getBalance: vi.fn(),
    listTransactions: vi.fn(),
    listMemberVouchers: vi.fn(),
    organizationPath: (suffix = '') => `/v1/console/organizations/org-a${suffix}`,
    consoleVoucher: vi.fn(async () => ({
      id: '11111111-1111-4111-8111-111111111111',
      code: 'V1',
      title: 'V1',
      status: 'DRAFT',
      ...current,
    })),
    prepareChange,
    getChange: vi.fn(),
    applyChange: vi.fn(),
  } as unknown as CoreClientLike;
  return { client, prepareChange };
}

async function connect(client: CoreClientLike, persona = 'BUSINESS_OWNER') {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const server = createServer({ client, tools: toolsForPersona(persona, true) });
  const mcp = new Client({ name: 'test', version: '1.0.0' }, { capabilities: {} });
  await server.connect(serverTransport);
  await mcp.connect(clientTransport);
  return mcp;
}

describe('voucher tools with the offer fields', () => {
  it('prepares a free-delivery voucher with its terms and no discount type, and lists every field', async () => {
    const { client, prepareChange } = fakeCore();
    const mcp = await connect(client);
    const answer = await mcp.callTool({
      name: 'create_voucher',
      arguments: { ...base, kind: 'FREE_SHIPPING', maxDiscountVnd: 20000, minOrderVnd: 100000 },
    });
    expect(answer.isError, JSON.stringify(answer.content)).toBeFalsy();
    const change = prepareChange.mock.calls[0]![0];
    expect(change.body).toEqual({
      ...base,
      terms: { schema: BENEFIT_SCHEMA, kind: 'FREE_SHIPPING', minOrderVnd: 100000, maxDiscountVnd: 20000 },
      status: 'DRAFT',
    });
    expect(change.summary).toContain('kind: FREE_SHIPPING; minimum order (VND): 100000; at most off (VND): 20000');
  });

  it('refuses a wrong offer before asking Core, and names the batch item it is in', async () => {
    const { client, prepareChange } = fakeCore();
    const mcp = await connect(client);
    const wrong = await mcp.callTool({ name: 'create_voucher', arguments: { ...base, kind: 'FIXED_PRICE' } });
    expect(wrong.isError).toBe(true);
    expect(JSON.stringify(wrong.content)).toContain('needs item (what the price is for) and priceVnd');

    const batch = await mcp.callTool({
      name: 'import_vouchers',
      arguments: {
        items: [
          { ...base, code: 'OK-1', discountType: 'FREE_ITEM' },
          { ...base, code: 'BAD-2', kind: 'CUSTOM' },
        ],
      },
    });
    expect(batch.isError).toBe(true);
    expect(JSON.stringify(batch.content)).toContain('BAD-2: A CUSTOM voucher needs benefit');
    expect(prepareChange).not.toHaveBeenCalled();
  });

  it("says the offer a batch's vouchers share in its summary", async () => {
    const { client, prepareChange } = fakeCore();
    const mcp = await connect(client);
    const item = (code: string) => ({
      ...base,
      code,
      discountType: 'PERCENTAGE',
      discountValue: '10',
      maxDiscountVnd: 40000,
    });
    await mcp.callTool({ name: 'import_vouchers', arguments: { items: [item('B-1'), item('B-2')] } });
    expect(prepareChange.mock.calls[0]![0].summary).toContain(
      'Each: discount type: PERCENTAGE; discount value: 10; at most off (VND): 40000.',
    );
  });

  it("changes a draft's terms from the voucher's own", async () => {
    const { client, prepareChange } = fakeCore({
      discountType: 'PERCENTAGE',
      terms: { schema: BENEFIT_SCHEMA, kind: 'PERCENT_OFF', maxDiscountVnd: 50000 },
    });
    const mcp = await connect(client);
    await mcp.callTool({
      name: 'update_voucher',
      arguments: { voucherId: '11111111-1111-4111-8111-111111111111', changes: { minOrderVnd: 150000 } },
    });
    expect(prepareChange.mock.calls[0]![0].body).toEqual({
      terms: { schema: BENEFIT_SCHEMA, kind: 'PERCENT_OFF', minOrderVnd: 150000, maxDiscountVnd: 50000 },
    });
  });
});

describe('activating a draft while approval is on', () => {
  const withApproval = (required: boolean) => {
    const core = fakeCore({ updatedAt: '2026-11-27T00:00:00.000Z' });
    (core.client as Record<string, unknown>).getOrganization = vi.fn(async () => ({
      voucherApprovalRequired: required,
    }));
    return core;
  };
  const activate = (mcp: Client) =>
    mcp.callTool({ name: 'activate_voucher', arguments: { voucherId: '11111111-1111-4111-8111-111111111111' } });

  it('points a Business Developer at submit_voucher before anything is prepared', async () => {
    const { client, prepareChange } = withApproval(true);
    const answer = await activate(await connect(client, 'BUSINESS_DEVELOPER'));
    expect(answer.isError).toBe(true);
    expect(JSON.stringify(answer.content)).toContain('Prepare submit_voucher');
    expect(prepareChange).not.toHaveBeenCalled();
  });

  it('prepares it for an Owner, and for a Developer when approval is off', async () => {
    const owner = withApproval(true);
    expect((await activate(await connect(owner.client))).isError).toBeFalsy();
    const developer = withApproval(false);
    expect((await activate(await connect(developer.client, 'BUSINESS_DEVELOPER'))).isError).toBeFalsy();
  });
});
