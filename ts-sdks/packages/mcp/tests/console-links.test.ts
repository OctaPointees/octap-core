import { describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { OctaApiError, type VoucherDto } from '@octap/sdk';
import type { PreparedChange } from '../src/console-client.js';
import { CONSOLE_LINKS_FIELD, MAX_RECORD_LINKS, consoleLinksFor } from '../src/console-links.js';
import { CARD_MIME_TYPE, CARD_URI } from '../src/console-app.js';
import { toolsForPersona } from '../src/personas.js';
import { createServer, type ChangeInput, type CoreClientLike } from '../src/server.js';
import { nextStepAfter } from '../src/write-tools.js';

const CONSOLE = 'https://dash.octap.test/';
const ORG = '11111111-1111-4111-8111-111111111111';
const MEMBER = '22222222-2222-4222-8222-222222222222';
const VOUCHER = '33333333-3333-4333-8333-333333333333';
const BATCH = '44444444-4444-4444-8444-444444444444';
const CAMPAIGN = '55555555-5555-4555-8555-555555555555';
const options = { consoleUrl: CONSOLE, organizationId: ORG };
const page = (path: string) => `https://dash.octap.test/organizations/${ORG}/${path}`;

describe('consoleLinksFor', () => {
  it('links each record an answer names, by its name, then the page the read comes from', () => {
    const links = consoleLinksFor(
      'get_member',
      {
        member: { memberId: MEMBER, displayName: 'Lan Nguyen' },
        vouchers: [{ voucherId: VOUCHER, title: 'Free coffee' }],
        transactions: [{ memberId: MEMBER, campaignId: CAMPAIGN }],
      },
      options,
    );
    expect(links).toEqual([
      { label: 'Member "Lan Nguyen"', url: page(`members?open=${MEMBER}`) },
      { label: 'Voucher "Free coffee"', url: page(`vouchers?open=${VOUCHER}`) },
      { label: 'Members page', url: page('members') },
    ]);
  });

  it('skips a bare id inside a list, but links the record an answer is about even without a name', () => {
    const transactions = Array.from({ length: 12 }, (_, i) => ({ transactionId: `t${i}`, memberId: `member-${i}` }));
    expect(consoleLinksFor('list_transactions', { transactions }, options)).toEqual([
      { label: 'Transactions page', url: page('transactions') },
    ]);
    expect(consoleLinksFor('get_member_balance', { memberId: MEMBER, balance: 120 }, options)).toEqual([
      { label: 'This member', url: page(`members?open=${MEMBER}`) },
      { label: 'Members page', url: page('members') },
    ]);
  });

  it('links a batch and a campaign to their own pages', () => {
    expect(consoleLinksFor('get_voucher_batch', { batchId: BATCH, name: 'Tet 2027' }, options)).toEqual([
      { label: 'Voucher import "Tet 2027"', url: page(`vouchers/imports/${BATCH}`) },
      { label: 'Voucher imports page', url: page('vouchers/imports') },
    ]);
    expect(consoleLinksFor('get_campaign', { campaignId: CAMPAIGN, name: 'Year-end' }, options)[0]).toEqual({
      label: 'Campaign "Year-end"',
      url: page(`campaigns/${CAMPAIGN}`),
    });
  });

  it(`stops at ${MAX_RECORD_LINKS} records, still adding the page`, () => {
    const members = Array.from({ length: 25 }, (_, i) => ({
      memberId: `member-${String(i).padStart(2, '0')}`,
      displayName: `Member ${i}`,
    }));
    const links = consoleLinksFor('find_member', { members }, options);
    expect(links).toHaveLength(MAX_RECORD_LINKS + 1);
    expect(links.at(-1)).toEqual({ label: 'Members page', url: page('members') });
  });

  it('gives a page link alone where the read has no records, and nothing for a tool with no page', () => {
    expect(consoleLinksFor('get_api_errors', { errors: [] }, options)).toEqual([
      { label: 'Request log page', url: page('request-log') },
    ]);
    expect(consoleLinksFor('search_docs', { results: [{ title: 'Earn' }] }, options)).toEqual([]);
  });

  it('opens the trace and the sealed day an answer is about, not just their pages', () => {
    expect(consoleLinksFor('trace_key', { status: 'FOUND', key: 'ORDER #1/a', writes: [] }, options)).toEqual([
      { label: 'Trace page', url: page('request-log?trace=ORDER%20%231%2Fa') },
    ]);
    const day = '66666666-6666-4666-8666-666666666666';
    expect(consoleLinksFor('verify_sealed_record', { periodId: day, matches: true }, options)).toEqual([
      { label: 'Sealed record page', url: page(`audit?tab=sealed&day=${day}`) },
    ]);
    expect(consoleLinksFor('verify_sealed_record', { periodId: 'x"/../y' }, options)).toEqual([
      { label: 'Sealed record page', url: page('audit?tab=sealed') },
    ]);
  });

  it('never puts an id that is not a plain token into a link', () => {
    const links = consoleLinksFor('get_voucher', { voucherId: 'x"/../../evil?y=1', title: 'Bad' }, options);
    expect(links).toEqual([{ label: 'Vouchers page', url: page('vouchers') }]);
  });
});

describe('nextStepAfter', () => {
  const none = { voucher: null, campaign: null, outcomes: null, sandbox: null };

  it('says a voucher still publishing is not live until a read shows it', () => {
    expect(nextStepAfter({ ...none, voucher: { publishStatus: 'PUBLISHING' } })).toContain(
      'only once publishStatus is PUBLISHED',
    );
    expect(nextStepAfter({ ...none, voucher: { publishStatus: 'NOT_PUBLISHED' } })).toContain('get_voucher');
  });

  it('points a batch at get_voucher_batch, a campaign at get_campaign, and the sandbox at test points', () => {
    expect(nextStepAfter({ ...none, outcomes: [] })).toContain('get_voucher_batch');
    expect(nextStepAfter({ ...none, campaign: {} })).toContain('get_campaign');
    expect(nextStepAfter({ ...none, sandbox: {} })).toContain('test points only');
  });
});

const voucher = (overrides: Partial<VoucherDto> = {}) =>
  ({
    id: VOUCHER,
    organizationId: ORG,
    code: 'COFFEE',
    title: 'Free coffee',
    pointsCost: 100,
    publishStatus: 'PUBLISHING',
    perMemberLimit: null,
    claimedCount: 0,
    status: 'DRAFT',
    validForDays: null,
    createdBy: null,
    activatedBy: null,
    activatedAt: null,
    createdAt: '2026-11-27T00:00:00.000Z',
    updatedAt: '2026-11-27T00:00:00.000Z',
    ...overrides,
  }) as VoucherDto;

/** A fake Core whose prepared changes are kept by id; applying one returns `answer`. */
function fakeCore(answer: unknown) {
  const prepared = new Map<string, PreparedChange>();
  return {
    getBalance: vi.fn(),
    listTransactions: vi.fn(),
    listMemberVouchers: vi.fn(),
    organizationPath: (suffix = '') => `/v1/console/organizations/${ORG}${suffix}`,
    consoleVoucher: vi.fn(async () => voucher({ publishStatus: 'NOT_PUBLISHED' })),
    prepareChange: vi.fn(async (change: ChangeInput) => {
      const confirmation = { ...change, confirmationId: `c${prepared.size + 1}`, expiresAt: '2026-11-27T00:05:00Z' };
      prepared.set(confirmation.confirmationId, confirmation);
      return confirmation;
    }),
    getChange: vi.fn(async (id: string) => {
      const change = prepared.get(id);
      if (!change) throw new OctaApiError(404, 'Not Found', { message: 'No pending change' });
      return change;
    }),
    applyChange: vi.fn(async (): Promise<unknown> => answer),
  } as unknown as CoreClientLike;
}

async function connect(client: CoreClientLike, withLinks: boolean) {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const server = createServer({
    client,
    tools: toolsForPersona('BUSINESS_OWNER', true),
    ...(withLinks ? { consoleLinks: options } : {}),
  });
  const mcp = new Client({ name: 'test', version: '1.0.0' }, { capabilities: {} });
  await server.connect(serverTransport);
  await mcp.connect(clientTransport);
  return mcp;
}

const texts = (answer: { content: unknown }) => (answer.content as Array<{ text: string }>).map((item) => item.text);

describe('console links on confirm_change', () => {
  it('links the voucher a change made, keeps the value as declared, and says to read it again', async () => {
    const mcp = await connect(fakeCore(voucher()), true);
    await mcp.callTool({ name: 'activate_voucher', arguments: { voucherId: VOUCHER } });
    const applied = await mcp.callTool({ name: 'confirm_change', arguments: { confirmationId: 'c1' } });
    expect(applied.isError).toBeFalsy();
    expect(applied.structuredContent).toMatchObject({
      done: true,
      voucher: { voucherId: VOUCHER, publishStatus: 'PUBLISHING' },
      batch: null,
      nextStep: expect.stringContaining('only once publishStatus is PUBLISHED'),
    });
    // The links are a field of the structured content only: an MCP Apps host's model reads the text, which
    // has none to repeat under the card.
    expect(texts(applied)).toHaveLength(1);
    const { [CONSOLE_LINKS_FIELD]: links, ...rest } = applied.structuredContent as Record<string, unknown>;
    expect(links).toBeDefined();
    expect(JSON.parse(texts(applied)[0]!)).toEqual(rest);
    expect((applied.structuredContent as Record<string, unknown>)[CONSOLE_LINKS_FIELD]).toContainEqual({
      label: 'Voucher "Free coffee"',
      url: page(`vouchers?open=${VOUCHER}`),
    });
  });

  it('links the batch an import made', async () => {
    const answer = { batch: { id: BATCH, name: 'Tet 2027' }, items: [{ code: 'TET-1', status: 'created' }] };
    const mcp = await connect(fakeCore(answer), true);
    const prepared = await mcp.callTool({
      name: 'import_vouchers',
      arguments: {
        name: 'Tet 2027',
        items: [{ code: 'TET-1', title: 'Tet', pointsCost: 10, discountType: 'FIXED_AMOUNT', discountValue: '10000' }],
      },
    });
    expect(prepared.isError, JSON.stringify(prepared.content)).toBeFalsy();
    const applied = await mcp.callTool({ name: 'confirm_change', arguments: { confirmationId: 'c1' } });
    expect(applied.structuredContent).toMatchObject({ batch: { batchId: BATCH, name: 'Tet 2027' } });
    expect((applied.structuredContent as Record<string, unknown>)[CONSOLE_LINKS_FIELD]).toContainEqual({
      label: 'Voucher import "Tet 2027"',
      url: page(`vouchers/imports/${BATCH}`),
    });
  });

  it('declares the links field on the output schema only while links are on', async () => {
    const schemaOf = async (withLinks: boolean) =>
      (await (await connect(fakeCore(voucher()), withLinks)).listTools()).tools.find((t) => t.name === 'confirm_change')
        ?.outputSchema as { properties?: Record<string, unknown> };
    expect((await schemaOf(true)).properties).toHaveProperty(CONSOLE_LINKS_FIELD);
    expect((await schemaOf(false)).properties).not.toHaveProperty(CONSOLE_LINKS_FIELD);
  });

  it('adds nothing without console links, and nothing to an error', async () => {
    const plain = await connect(fakeCore(voucher()), false);
    await plain.callTool({ name: 'activate_voucher', arguments: { voucherId: VOUCHER } });
    const applied = await plain.callTool({ name: 'confirm_change', arguments: { confirmationId: 'c1' } });
    expect(applied.structuredContent).not.toHaveProperty(CONSOLE_LINKS_FIELD);

    const linked = await connect(fakeCore(voucher()), true);
    const refused = await linked.callTool({ name: 'confirm_change', arguments: { confirmationId: 'nope' } });
    expect(refused.isError).toBe(true);
    expect(JSON.stringify(refused.content)).not.toContain(CONSOLE_LINKS_FIELD);
  });
});

describe('the OctaP card (MCP App)', () => {
  it('links the tools with links or a change to confirm to the card, only while links are on', async () => {
    const meta = async (withLinks: boolean) =>
      Object.fromEntries(
        (await (await connect(fakeCore(voucher()), withLinks)).listTools()).tools.map((t) => [t.name, t._meta]),
      );
    const on = await meta(true);
    for (const tool of ['create_voucher', 'confirm_change', 'activate_voucher'])
      expect(on[tool]).toMatchObject({ ui: { resourceUri: CARD_URI }, 'ui/resourceUri': CARD_URI });
    const off = await meta(false);
    expect(off.create_voucher?.ui).toBeUndefined();
  });

  it('serves the card as an MCP App page with no outside resource', async () => {
    const mcp = await connect(fakeCore(voucher()), true);
    const read = await mcp.readResource({ uri: CARD_URI });
    const page = read.contents[0] as { mimeType: string; text: string };
    expect(page.mimeType).toBe(CARD_MIME_TYPE);
    for (const method of [
      'ui/initialize',
      'ui/notifications/initialized',
      'ui/notifications/tool-result',
      'ui/open-link',
    ])
      expect(page.text).toContain(method);
    expect(page.text).toContain("name: 'confirm_change'");
    expect(page.text).not.toMatch(/<script[^>]+src=|<link[^>]+href=|https?:\/\//);
    expect(page.text).not.toContain('innerHTML');
    const plain = await connect(fakeCore(voucher()), false);
    expect((await plain.listResources()).resources.some((r) => r.uri === CARD_URI)).toBe(false);
  });
});
