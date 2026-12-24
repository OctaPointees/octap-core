import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { OctaApiError, OctaPointClient, type VoucherDto } from '@octap/sdk';
import type { PreparedChange } from '../src/console-client.js';
import { campaignOver } from '../src/console-tools.js';
import { toolsForPersona } from '../src/personas.js';
import {
  MEMBER_TOOLS,
  createServer,
  offeredTools,
  type CampaignDetailView,
  type ChangeInput,
  type ConsoleReads,
  type CoreClientLike,
} from '../src/server.js';

const ORG = '/v1/console/organizations/org-a';
const CAMPAIGN = '66666666-6666-4666-8666-666666666666';
const VOUCHER = '77777777-7777-4777-8777-777777777777';

const voucher = (code: string, status: string, extra: Partial<VoucherDto> = {}): VoucherDto =>
  ({
    id: `id-${code}`,
    code,
    title: code,
    status,
    updatedAt: `2026-11-27T00:00:0${code.length}.000Z`,
    ...extra,
  }) as VoucherDto;

const campaign = (extra: Partial<CampaignDetailView> = {}): CampaignDetailView => ({
  id: CAMPAIGN,
  name: 'Tet double points',
  description: null,
  status: 'ACTIVE',
  startsAt: '2027-01-20T00:00:00.000Z',
  endsAt: '2099-02-10T00:00:00.000Z',
  multiplierBps: 20_000,
  earnBoostLive: true,
  approvedAt: '2027-01-19T00:00:00.000Z',
  vouchers: [voucher('A', 'DRAFT'), voucher('BB', 'ACTIVE'), voucher('CCC', 'PENDING_APPROVAL')],
  ...extra,
});

/** A fake Core with the campaign and program reads. `answer` is what applying a change returns. */
function fakeCore(overrides: Partial<ConsoleReads> = {}, answer: unknown = {}) {
  const prepared = new Map<string, PreparedChange>();
  const reads: Partial<ConsoleReads> = {
    consoleVoucher: vi.fn(async () => voucher('SOLO', 'DRAFT', { id: VOUCHER, campaignId: CAMPAIGN })),
    consoleCampaign: vi.fn(async () => campaign()),
    consoleCampaigns: vi.fn(async () => [
      campaign(),
      campaign({ id: 'c-2', name: 'Grouping only', status: 'DRAFT', multiplierBps: null, earnBoostLive: false }),
    ]),
    consoleProgram: vi.fn(async () => ({
      programId: 'p-1',
      status: 'ACTIVE',
      earnBps: 100,
      expiryMs: 365 * 86_400_000,
      provisionedAt: '2026-10-01T00:00:00.000Z',
      policyStatus: 'MATCH',
      policy: { version: 2, earnBps: 100, expiryMs: 365 * 86_400_000, publishedAt: '2026-10-02T00:00:00.000Z' },
    })),
    ...overrides,
  };
  const writes = {
    organizationPath: (suffix = '') => `${ORG}${suffix}`,
    prepareChange: vi.fn(async (change: ChangeInput) => {
      const confirmation = { ...change, confirmationId: `c${prepared.size + 1}`, expiresAt: '2026-11-27T00:05:00Z' };
      prepared.set(confirmation.confirmationId, confirmation);
      return confirmation;
    }),
    getChange: vi.fn(async (id: string) => prepared.get(id)!),
    applyChange: vi.fn(async (): Promise<unknown> => answer),
  };
  const client = {
    getBalance: vi.fn(),
    listTransactions: vi.fn(),
    listMemberVouchers: vi.fn(),
    ...reads,
    ...writes,
  } as unknown as CoreClientLike;
  return { client, writes };
}

async function connect(client: CoreClientLike, persona = 'BUSINESS_OWNER', canWrite = true) {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const server = createServer({ client, tools: toolsForPersona(persona, canWrite) });
  const mcp = new Client({ name: 'test', version: '1.0.0' }, { capabilities: {} });
  await server.connect(serverTransport);
  await mcp.connect(clientTransport);
  return mcp;
}

async function prepared(
  mcp: Client,
  writes: ReturnType<typeof fakeCore>['writes'],
  name: string,
  args: object,
): Promise<Partial<ChangeInput> & { error?: string }> {
  const before = vi.mocked(writes.prepareChange).mock.calls.length;
  const answer = await mcp.callTool({ name, arguments: args as Record<string, unknown> });
  if (answer.isError) return { error: JSON.stringify(answer.content) };
  expect(vi.mocked(writes.prepareChange).mock.calls.length).toBe(before + 1);
  return vi.mocked(writes.prepareChange).mock.calls.at(-1)![0];
}

/** 14:35 in Vietnam: today's midnight there has passed. */
const NOW = '2026-12-24T07:35:00.000Z';

describe('campaign and program tools (OCT-314 part 3)', () => {
  // The tools refuse a time that has passed, so these dates need a fixed clock.
  beforeEach(() => void vi.useFakeTimers({ toFake: ['Date'], now: new Date(NOW) }));
  afterEach(() => void vi.useRealTimers());

  it('starts a campaign when it is confirmed, and refuses a time already past before the user sees it', async () => {
    const { client, writes } = fakeCore();
    const mcp = await connect(client);

    const now = await prepared(mcp, writes, 'create_campaign', { name: 'Now', endsAt: '2026-12-31T23:59:59+07:00' });
    expect(now.body).toEqual({ name: 'Now', endsAt: '2026-12-31T23:59:59+07:00' });
    expect(now.summary).toContain('"Now" from when this is confirmed to 2026-12-31T23:59:59+07:00');

    const calls = vi.mocked(writes.prepareChange).mock.calls.length;
    const midnight = await prepared(mcp, writes, 'create_campaign', {
      name: 'Today',
      startsAt: '2026-12-24T00:00:00+07:00',
      endsAt: '2026-12-31T23:59:59+07:00',
    });
    expect(midnight.error).toContain('it is 2026-12-24T14:35:00+07:00 now');
    expect(midnight.error).toContain('leave startsAt out');
    const over = await prepared(mcp, writes, 'create_campaign', { name: 'Over', endsAt: '2026-12-24T00:00:00Z' });
    expect(over.error).toContain('endsAt 2026-12-24T00:00:00Z has already passed: it is 2026-12-24T07:35:00Z now');
    expect(vi.mocked(writes.prepareChange).mock.calls.length).toBe(calls);
  });

  it('reads campaigns with their boost, and the program with its earn rate', async () => {
    const { client } = fakeCore();
    const mcp = await connect(client, 'BUSINESS_DEVELOPER', false);

    const listed = (await mcp.callTool({ name: 'list_campaigns', arguments: { live: true } })).structuredContent as {
      campaigns: Array<Record<string, unknown>>;
    };
    expect(listed.campaigns).toEqual([
      expect.objectContaining({ campaignId: CAMPAIGN, multiplier: 2, earnBoostLive: true, over: false }),
    ]);

    const one = (await mcp.callTool({ name: 'get_campaign', arguments: { campaignId: CAMPAIGN } }))
      .structuredContent as { vouchers: Array<{ code: string }>; name: string };
    expect(one.name).toBe('Tet double points');
    expect(one.vouchers.map((v) => v.code)).toEqual(['A', 'BB', 'CCC']);

    const program = (await mcp.callTool({ name: 'get_program', arguments: {} })).structuredContent;
    expect(program).toMatchObject({ earnRate: 0.01, earnBps: 100, pointsExpireAfterDays: 365, onChainPolicy: 'MATCH' });
  });

  it('marks a campaign past its window as over before Core has ended it', async () => {
    const { client } = fakeCore({
      consoleCampaigns: vi.fn(async () => [campaign({ endsAt: '2020-01-01T00:00:00.000Z', earnBoostLive: false })]),
    });
    const mcp = await connect(client, 'BUSINESS_OWNER', false);
    const listed = (await mcp.callTool({ name: 'list_campaigns', arguments: {} })).structuredContent as {
      campaigns: Array<{ status: string; over: boolean }>;
    };
    expect(listed.campaigns).toEqual([expect.objectContaining({ status: 'ACTIVE', over: true })]);
    // Core still boosts an earn at exactly endsAt, so that moment isn't over yet.
    const endsAt = '2027-02-10T00:00:00.000Z';
    expect(campaignOver({ status: 'ACTIVE', endsAt }, Date.parse(endsAt))).toBe(false);
    expect(campaignOver({ status: 'ACTIVE', endsAt }, Date.parse(endsAt) + 1)).toBe(true);
  });

  it('prepares each campaign change on its console route, with the campaign named', async () => {
    const { client, writes } = fakeCore();
    const mcp = await connect(client);

    expect(
      await prepared(mcp, writes, 'create_campaign', {
        name: 'Tet',
        startsAt: '2027-01-20T00:00:00+07:00',
        endsAt: '2027-02-10T00:00:00+07:00',
        multiplier: 1.5,
      }),
    ).toMatchObject({
      method: 'POST',
      path: `${ORG}/campaigns`,
      body: {
        name: 'Tet',
        startsAt: '2027-01-20T00:00:00+07:00',
        endsAt: '2027-02-10T00:00:00+07:00',
        multiplierBps: 15_000,
      },
      summary: expect.stringContaining('1.5x points on earns'),
    });
    // Without a boost, the campaign only groups vouchers; no multiplierBps is sent.
    const grouping = await prepared(mcp, writes, 'create_campaign', {
      name: 'Shelf',
      startsAt: '2027-01-20T00:00:00+07:00',
      endsAt: '2027-02-10T00:00:00+07:00',
    });
    expect(grouping.body).not.toHaveProperty('multiplierBps');
    expect(
      (
        await prepared(mcp, writes, 'create_campaign', {
          name: 'Backwards',
          startsAt: '2027-02-10T00:00:00+07:00',
          endsAt: '2027-01-20T00:00:00+07:00',
        })
      ).error,
    ).toContain('endsAt must be after startsAt');

    // Each status change on a campaign Core would allow it from (CampaignsRepository TRANSITIONS).
    for (const [tool, action, status] of [
      ['activate_campaign', 'activate', 'DRAFT'],
      ['pause_campaign', 'pause', 'ACTIVE'],
      ['resume_campaign', 'resume', 'PAUSED'],
    ]) {
      vi.mocked(client.consoleCampaign!).mockResolvedValueOnce(campaign({ status }));
      expect(await prepared(mcp, writes, tool, { campaignId: CAMPAIGN })).toMatchObject({
        method: 'POST',
        path: `${ORG}/campaigns/${CAMPAIGN}/${action}`,
        body: {},
        summary: expect.stringContaining(`"Tet double points" (now ${status})`),
      });
    }
    for (const [tool, action] of [
      ['pause_campaign_vouchers', 'vouchers/pause'],
      ['resume_campaign_vouchers', 'vouchers/resume'],
      ['archive_campaign_vouchers', 'vouchers/archive'],
    ])
      expect(await prepared(mcp, writes, tool, { campaignId: CAMPAIGN })).toMatchObject({
        path: `${ORG}/campaigns/${CAMPAIGN}/${action}`,
        body: {},
      });

    // Only the draft and waiting vouchers, as the user saw them.
    expect(await prepared(mcp, writes, 'activate_campaign_vouchers', { campaignId: CAMPAIGN })).toMatchObject({
      path: `${ORG}/campaigns/${CAMPAIGN}/vouchers/activate`,
      body: {
        seen: [
          { voucherId: 'id-A', updatedAt: '2026-11-27T00:00:01.000Z' },
          { voucherId: 'id-CCC', updatedAt: '2026-11-27T00:00:03.000Z' },
        ],
      },
      summary: expect.stringContaining('2 vouchers (A, CCC)'),
    });
  });

  it('refuses a status change Core would refuse, before the user is asked to confirm it', async () => {
    const { client, writes } = fakeCore();
    const mcp = await connect(client);
    const refused = async (tool: string, extra: Partial<CampaignDetailView>) => {
      vi.mocked(client.consoleCampaign!).mockResolvedValueOnce(campaign(extra));
      return (await prepared(mcp, writes, tool, { campaignId: CAMPAIGN })).error;
    };
    const past = { endsAt: '2020-01-01T00:00:00.000Z' };
    expect(await refused('resume_campaign', { status: 'ENDED' })).toContain("can't resume while it is ENDED");
    expect(await refused('activate_campaign', { status: 'ACTIVE' })).toContain("can't activate while it is ACTIVE");
    expect(await refused('activate_campaign', { status: 'DRAFT', ...past })).toContain('reached its end time');
    expect(await refused('pause_campaign', { status: 'ACTIVE', ...past })).toContain('past its end time');
    expect(writes.prepareChange).not.toHaveBeenCalled();
  });

  it('puts a new voucher or a batch in a campaign that is not over, and refuses one that is', async () => {
    const { client, writes } = fakeCore();
    const mcp = await connect(client);
    const item = { code: 'TET10', title: '10% off', pointsCost: 100, discountType: 'PERCENTAGE', discountValue: '10' };

    expect(await prepared(mcp, writes, 'create_voucher', { ...item, campaignId: CAMPAIGN })).toMatchObject({
      body: { ...item, campaignId: CAMPAIGN, status: 'DRAFT' },
      summary: expect.stringContaining('It joins campaign "Tet double points" (now ACTIVE)'),
    });
    expect(
      await prepared(mcp, writes, 'import_vouchers', { name: 'Tet', items: [item], campaignId: CAMPAIGN }),
    ).toMatchObject({
      body: { name: 'Tet', items: [item], campaignId: CAMPAIGN },
      summary: expect.stringContaining('The new vouchers join campaign "Tet double points"'),
    });
    // A batch's vouchers join the batch's campaign: an item can't name its own.
    expect(
      (await prepared(mcp, writes, 'import_vouchers', { items: [{ ...item, campaignId: CAMPAIGN }] })).error,
    ).toBeDefined();

    const ended = fakeCore({ consoleCampaign: vi.fn(async () => campaign({ status: 'ENDED', earnBoostLive: false })) });
    const late = await connect(ended.client);
    expect((await prepared(late, ended.writes, 'create_voucher', { ...item, campaignId: CAMPAIGN })).error).toContain(
      'is over and takes no new vouchers',
    );
    expect(
      (await prepared(late, ended.writes, 'activate_campaign_vouchers', { campaignId: CAMPAIGN })).error,
    ).toContain("is over: its vouchers can't be activated");
    // One voucher of an ended campaign: Core doesn't refuse it yet, so the tool does.
    expect((await prepared(late, ended.writes, 'activate_voucher', { voucherId: VOUCHER })).error).toContain(
      'which is over, so it should not go live',
    );
    // A voucher of a running campaign activates as before.
    expect(await prepared(mcp, writes, 'activate_voucher', { voucherId: VOUCHER })).toMatchObject({
      method: 'PATCH',
      path: `${ORG}/vouchers/${VOUCHER}`,
      body: { status: 'ACTIVE', expectedUpdatedAt: '2026-11-27T00:00:04.000Z' },
    });
  });

  it('answers a campaign change with the campaign, and a license refusal with what to do', async () => {
    const answer = { ...campaign({ status: 'PAUSED' }), vouchers: undefined };
    const { client } = fakeCore({}, answer);
    const mcp = await connect(client);
    const ready = (await mcp.callTool({ name: 'pause_campaign', arguments: { campaignId: CAMPAIGN } }))
      .structuredContent as { confirmationId: string };
    const done = (await mcp.callTool({ name: 'confirm_change', arguments: { confirmationId: ready.confirmationId } }))
      .structuredContent as { campaign: { status: string }; voucher: unknown };
    expect(done.campaign).toMatchObject({ status: 'PAUSED', multiplier: 2 });
    expect(done.voucher).toBeNull();

    const refused = fakeCore();
    vi.mocked(refused.writes.applyChange).mockRejectedValueOnce(
      new OctaApiError(402, 'Payment Required', {
        message: "The Starter license doesn't include voucher.approval. Upgrade the license to use it.",
      }),
    );
    const owner = await connect(refused.client);
    const pending = (await owner.callTool({ name: 'pause_campaign', arguments: { campaignId: CAMPAIGN } }))
      .structuredContent as { confirmationId: string };
    const answerText = await owner.callTool({
      name: 'confirm_change',
      arguments: { confirmationId: pending.confirmationId },
    });
    expect(answerText.isError).toBe(true);
    expect(JSON.stringify(answerText.content)).toContain("license doesn't allow this");
    expect(JSON.stringify(answerText.content)).toContain('Upgrade the license');
  });

  it("gives a Developer create and the vouchers it may act on, and keeps the lifecycle an Owner's", () => {
    const developer = toolsForPersona('BUSINESS_DEVELOPER', true);
    expect(developer).toEqual(
      expect.arrayContaining([
        'list_campaigns',
        'get_campaign',
        'get_program',
        'create_campaign',
        'activate_campaign_vouchers',
        'archive_campaign_vouchers',
      ]),
    );
    for (const ownerOnly of [
      'activate_campaign',
      'pause_campaign',
      'resume_campaign',
      'pause_campaign_vouchers',
      'resume_campaign_vouchers',
    ])
      expect(developer).not.toContain(ownerOnly);
    expect(toolsForPersona('BUSINESS_OWNER', true)).toEqual(
      expect.arrayContaining(['activate_campaign', 'pause_campaign', 'pause_campaign_vouchers']),
    );
    // Ending or archiving a campaign needs a code from the user's email: only in the console (core#229).
    for (const persona of ['BUSINESS_OWNER', 'BUSINESS_DEVELOPER'] as const)
      for (const gone of ['end_campaign', 'archive_campaign'])
        expect(toolsForPersona(persona, true)).not.toContain(gone);
  });
});

describe('API-key (stdio) server', () => {
  it('offers only the member and docs tools, even where the SDK client has a method a console tool reads', () => {
    // OctaPointClient has its own getProgram (GET /v1/credits/program); a console read with that name
    // would turn into a tool here.
    const tools = offeredTools(new OctaPointClient({ baseUrl: 'http://core.test' }) as unknown as CoreClientLike);
    expect([...tools].sort()).toEqual([...MEMBER_TOOLS, 'read_doc', 'search_docs'].sort());
  });
});
