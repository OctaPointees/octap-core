import { afterEach, describe, expect, it, vi } from 'vitest';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import type { SignInProfileField } from '@octap/contracts';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { consoleCoreClient } from '../src/console-client.js';
import {
  CARD_INSTRUCTION,
  CONSOLE_LINKS_INSTRUCTION,
  HIDDEN_CONTACTS_INSTRUCTION,
  createHttpHandler,
} from '../src/http.js';
import { createServer } from '../src/server.js';
import { WRITE_TOOLS } from '../src/write-tools.js';

const CORE = 'https://core.test';
const PUBLIC = 'http://localhost:4100';
const ORG = '11111111-1111-4111-8111-111111111111';
const MEMBER = '22222222-2222-4222-8222-222222222222';
const SILVER = '66666666-6666-4666-8666-666666666661';
const GOLD = '66666666-6666-4666-8666-666666666662';
const PLATINUM = '66666666-6666-4666-8666-666666666663';
const STRANGER = '77777777-7777-4777-8777-777777777777';
const GOOD = 'octap_mcp_good';
const DEVELOPER = 'octap_mcp_developer';
const OTHER_AUDIENCE = 'octap_mcp_other_audience';
/** A token Core issued to its dashboard assistant (OCT-308). */
const ASSISTANT = 'octap_mcp_assistant';
/** Tokens that may make changes (`mcp:write`): the assistant's (OCT-422) and another host's. */
const ASSISTANT_WRITE = 'octap_mcp_assistant_write';
const HOST_WRITE = 'octap_mcp_host_write';

const oauthMetadata = {
  issuer: CORE,
  authorization_endpoint: `${CORE}/oauth/authorize`,
  token_endpoint: `${CORE}/oauth/token`,
  registration_endpoint: `${CORE}/oauth/register`,
  response_types_supported: ['code'],
  code_challenge_methods_supported: ['S256'],
};

const introspection = (
  resource: string,
  persona = 'BUSINESS_OWNER',
  clientId = 'mcpc_client',
  scopes: string[] = ['mcp'],
) => ({
  active: true,
  clientId,
  scopes,
  userId: 'user-1',
  organizationId: ORG,
  persona,
  resource,
  expiresAt: Math.floor(Date.now() / 1000) + 3600,
});

const DEVELOPER_TOOLS = [
  'export_csv',
  'find_member',
  'get_api_errors',
  'get_api_usage',
  'get_audit_log',
  'get_budget',
  'get_campaign',
  'get_campaign_performance',
  'get_connection',
  'get_export',
  'get_member',
  'get_member_balance',
  'get_member_level',
  'get_member_segments',
  'get_member_summary',
  'get_members',
  'get_membership',
  'get_organization',
  'get_program',
  'get_program_analytics',
  'get_program_insights',
  'get_request_log',
  'get_sign_in_origins',
  'get_voucher',
  'get_voucher_batch',
  'get_voucher_performance',
  'list_api_keys',
  'list_campaigns',
  'list_member_segment',
  'list_member_transactions',
  'list_member_vouchers',
  'list_transactions',
  'list_voucher_batches',
  'list_vouchers',
  'list_webhook_deliveries',
  'list_webhook_endpoints',
  'preview_voucher_plan',
  'read_doc',
  'search_docs',
  'search_request_logs',
  'top_members',
  'trace_key',
];
const OWNER_TOOLS = [
  ...DEVELOPER_TOOLS,
  'get_refund_policy',
  'get_refund_policy_history',
  'list_invitations',
  'list_mcp_tool_calls',
  'list_sealed_records',
  'list_staff',
  'verify_sealed_record',
].sort();
const VOUCHER = '33333333-3333-4333-8333-333333333333';
const BATCH = '44444444-4444-4444-8444-444444444444';
const ENDPOINT = '55555555-5555-4555-8555-555555555555';
const voucher = (id: string, status: string, title: string, extra: Record<string, unknown> = {}) => ({
  id,
  organizationId: ORG,
  code: title.toUpperCase().replace(/[^A-Z0-9]+/g, '-'),
  title,
  description: 'A treat',
  pointsCost: 300,
  discountType: 'FREE_ITEM',
  discountValue: null,
  terms: { schema: 'octap.benefit.v1', kind: 'FREE_ITEM', item: 'Latte' },
  publishStatus: status === 'ACTIVE' ? 'PUBLISHED' : 'NOT_PUBLISHED',
  suiTermsId: null,
  totalSupply: 100,
  perMemberLimit: 1,
  claimedCount: 40,
  status,
  startsAt: null,
  expiresAt: '2027-12-31T16:59:59.000Z',
  validForDays: 30,
  metadata: { internal: 'must-never-reach-the-model' },
  approval: null,
  batchId: BATCH,
  createdAt: '2026-11-01T00:00:00.000Z',
  updatedAt: '2026-11-01T00:00:00.000Z',
  ...extra,
});

/**
 * Stands in for Core: the token check and the console routes, recording what was called. Like Core,
 * it answers the refund policy to the Owner only, whatever tool map the MCP server uses.
 */
function fakeCore() {
  const calls: Array<{ url: string; authorization: string | null; tool: string | null; callId: string | null }> = [];
  const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    const headers = new Headers(init?.headers);
    const authorization = headers.get('authorization');
    calls.push({ url, authorization, tool: headers.get('x-octap-mcp-tool'), callId: headers.get('x-octap-mcp-call') });
    const persona = [GOOD, ASSISTANT, ASSISTANT_WRITE, HOST_WRITE].some((token) => authorization === `Bearer ${token}`)
      ? 'BUSINESS_OWNER'
      : authorization === `Bearer ${DEVELOPER}`
        ? 'BUSINESS_DEVELOPER'
        : null;
    if (url === `${CORE}/v1/console/mcp/token`) {
      if (authorization === `Bearer ${ASSISTANT_WRITE}`)
        return Response.json(
          introspection(`${PUBLIC}/mcp`, persona!, 'octap-dashboard-assistant', ['mcp', 'mcp:write']),
        );
      if (authorization === `Bearer ${HOST_WRITE}`)
        return Response.json(introspection(`${PUBLIC}/mcp`, persona!, 'mcpc_client', ['mcp', 'mcp:write']));
      if (authorization === `Bearer ${ASSISTANT}`)
        return Response.json(introspection(`${PUBLIC}/mcp`, persona!, 'octap-dashboard-assistant'));
      if (persona) return Response.json(introspection(`${PUBLIC}/mcp`, persona));
      if (authorization === `Bearer ${OTHER_AUDIENCE}`) return Response.json(introspection('http://elsewhere/mcp'));
      return Response.json({ message: 'invalid' }, { status: 401 });
    }
    if (!persona) return Response.json({ message: 'invalid' }, { status: 401 });
    if (url === `${CORE}/v1/console/me`)
      return Response.json({
        user: { id: 'user-1', email: 'owner@example.test', fullName: 'Test Owner', systemRole: 'SYSTEM_USER' },
        organizations: [{ organizationId: ORG, name: 'Coffee', slug: 'coffee', persona }],
        expiresAt: '2026-11-22T16:00:00.000Z',
      });
    if (url === `${CORE}/v1/console/organizations/${ORG}/refund-policy`)
      return persona === 'BUSINESS_OWNER'
        ? Response.json({
            version: 2,
            allowUnused: true,
            allowExpired: false,
            allowRedeemed: false,
            restockUnused: true,
            refundWindowDays: 14,
            reason: 'Two-week window',
            createdByUserId: 'user-1',
            createdAt: '2026-11-01T00:00:00.000Z',
          })
        : Response.json({ message: 'Organization access is required' }, { status: 403 });
    if (url === `${CORE}/v1/console/organizations/${ORG}/sign-in-origins`)
      return Response.json({ origins: ['https://shop.example', 'http://localhost:3000'] });
    if (url === `${CORE}/v1/console/organizations/${ORG}/api-credentials`)
      return Response.json([
        {
          id: 'key-1',
          name: 'POS',
          keyPrefix: 'octap_live_ab',
          scopes: ['read', 'write'],
          status: 'ACTIVE',
          createdAt: '2026-10-01T00:00:00.000Z',
          lastUsedAt: null,
          keyHash: 'must-never-reach-the-model',
        },
      ]);
    if (url === `${CORE}/v1/console/organizations/${ORG}/members/${MEMBER}/transactions?limit=5`)
      return Response.json({
        items: [{ id: 'tx-1', transactionType: 'EARN', status: 'CONFIRMED', pointsAmount: 10 }],
        nextCursor: null,
      });
    const org = `${CORE}/v1/console/organizations/${ORG}`;
    const ownerOnly = (body: unknown) =>
      persona === 'BUSINESS_OWNER'
        ? Response.json(body)
        : Response.json({ message: 'Organization access is required' }, { status: 403 });
    if (url === `${org}/members/${MEMBER}`)
      return Response.json({
        id: MEMBER,
        endUserId: 'end-user-1',
        displayName: 'Lan Nguyen',
        email: 'lan@example.test',
        phoneNumber: '+84900000001',
        status: 'ACTIVE',
        metadata: { cccd: '079123456789' },
        // What a store may ask at sign-in: the console shows it, no model ever does.
        dateOfBirth: '1998-04-12',
        gender: 'FEMALE',
        address: '12 Nguyen Hue, District 1',
        occupation: 'Software engineer',
        monthlyIncome: 'FROM_10M_TO_20M',
        maritalStatus: 'SINGLE',
        marketingConsent: { email: '2026-10-02T08:30:00.000Z', sms: null, zalo: null },
        joinedAt: '2026-10-01T00:00:00.000Z',
        balance: { organizationEndUserId: MEMBER, confirmedBalance: 42 },
      });
    // A search by name or by email: Core matches it, whatever the model then sees of the email.
    if (url === `${org}/members?q=Lan&limit=20` || url === `${org}/members?q=lan%40example.test&limit=20`)
      return Response.json({
        items: [
          {
            id: MEMBER,
            endUserId: 'end-user-1',
            displayName: 'Lan Nguyen',
            email: 'lan@example.test',
            phoneNumber: null,
            status: 'ACTIVE',
            metadata: { cccd: '079123456789' },
            joinedAt: '2026-10-01T00:00:00.000Z',
          },
        ],
        nextCursor: 'next-page',
      });
    if (url === `${org}/members/${MEMBER}/transactions?limit=2`)
      return Response.json({
        items: [{ id: 'tx-9', transactionType: 'EARN', status: 'PENDING', pointsAmount: null }],
        nextCursor: null,
      });
    if (url === `${org}/members/${MEMBER}/vouchers`)
      return Response.json([
        { id: 'own-1', voucherId: VOUCHER, serialCode: 'SERIAL-must-never-reach-the-model', status: 'CLAIMED' },
        { id: 'own-2', voucherId: VOUCHER, serialCode: 'SERIAL-2', status: 'USED' },
        { id: 'own-3', voucherId: VOUCHER, serialCode: 'SERIAL-3', status: 'USED' },
      ]);
    if (url === org)
      return Response.json({
        id: ORG,
        name: 'Coffee',
        slug: 'coffee',
        legalName: 'Coffee JSC',
        taxId: 'TAX-must-never-reach-the-model',
        organizationType: 'COMPANY',
        representativeName: 'Rep',
        logoUrl: null,
        voucherApprovalRequired: true,
        nationalIdLast4: '6789',
        status: 'ACTIVE',
        persona,
      });
    if (url === `${org}/vouchers`)
      return Response.json([
        voucher(VOUCHER, 'PENDING_APPROVAL', 'Free latte', {
          approval: { status: 'PENDING', submittedAt: '2026-11-20T00:00:00.000Z', reviewedAt: null, reason: null },
        }),
        voucher('66666666-6666-4666-8666-666666666666', 'ACTIVE', 'Cake day', { totalSupply: null }),
      ]);
    if (url === `${org}/vouchers/${VOUCHER}`)
      return Response.json(
        voucher(VOUCHER, 'DRAFT', 'Free latte', {
          approval: {
            status: 'REJECTED',
            submittedBy: { type: 'USER', id: 'user-2' },
            submittedAt: '2026-11-20T00:00:00.000Z',
            reviewedById: 'user-1',
            reviewedAt: '2026-11-21T00:00:00.000Z',
            reason: 'Points cost too low',
          },
        }),
      );
    if (url === `${org}/voucher-batches`)
      return Response.json([
        {
          id: BATCH,
          organizationId: ORG,
          name: 'catalog-11-11.csv',
          source: 'CONSOLE',
          createdBy: { type: 'USER', id: 'user-1' },
          createdAt: '2026-11-11T00:00:00.000Z',
          archivedAt: null,
          statusCounts: { DRAFT: 2, ACTIVE: 1 },
        },
      ]);
    if (url === `${org}/voucher-batches/${BATCH}`)
      return Response.json({
        id: BATCH,
        organizationId: ORG,
        name: 'catalog-11-11.csv',
        source: 'CONSOLE',
        createdBy: null,
        createdAt: '2026-11-11T00:00:00.000Z',
        archivedAt: null,
        statusCounts: { DRAFT: 1 },
        vouchers: [voucher(VOUCHER, 'DRAFT', 'Free latte')],
      });
    if (url === `${org}/budget`)
      return Response.json({
        organizationId: ORG,
        remaining: 1500,
        initialBudget: 10000,
        capacity: 10000,
        warningThreshold: 80,
        shards: [
          { shardId: 's1', remaining: 1000 },
          { shardId: 's2', remaining: 500 },
        ],
        recentTopUps: [{ operationId: 'op-1', amount: 5000, status: 'APPLIED', createdAt: '2026-10-01T00:00:00.000Z' }],
        observedAt: '2026-11-23T00:00:00.000Z',
      });
    if (url === `${org}/webhooks/endpoints`)
      return ownerOnly([
        {
          id: ENDPOINT,
          organizationId: ORG,
          url: 'https://shop.example/hooks?token=must-never-reach-the-model',
          description: 'Shop',
          status: 'ACTIVE',
          secret: 'whsec_must-never-reach-the-model',
          createdAt: '2026-10-01T00:00:00.000Z',
          updatedAt: '2026-10-01T00:00:00.000Z',
        },
      ]);
    if (url === `${org}/webhooks/deliveries`)
      return ownerOnly([
        {
          id: 'd-1',
          endpointId: ENDPOINT,
          eventType: 'credits.earned',
          status: 'DEAD_LETTER',
          attemptCount: 8,
          nextAttemptAt: '2026-11-22T00:00:00.000Z',
          lastResponseStatus: 401,
          lastError: 'x'.repeat(1000),
          payload: { secret: 'must-never-reach-the-model' },
          createdAt: '2026-11-20T00:00:00.000Z',
          updatedAt: '2026-11-22T00:00:00.000Z',
        },
        { id: 'd-2', endpointId: ENDPOINT, eventType: 'credits.earned', status: 'DELIVERED', attemptCount: 1 },
      ]);
    if (url === `${org}/refund-policy/history?limit=1`)
      return ownerOnly([
        {
          version: 3,
          allowUnused: true,
          allowExpired: false,
          allowRedeemed: false,
          restockUnused: true,
          refundWindowDays: 7,
          reason: 'Shorter window',
          createdByUserId: 'user-1',
          createdAt: '2026-11-15T00:00:00.000Z',
        },
      ]);
    if (url === `${org}/staff`)
      return ownerOnly([
        {
          id: 'user-1',
          fullName: 'Test Owner',
          email: 'owner@example.test',
          persona: 'BUSINESS_OWNER',
          status: 'ACTIVE',
        },
      ]);
    if (url === `${org}/invitations`)
      return ownerOnly([
        {
          id: 'inv-1',
          email: 'dev@example.test',
          persona: 'BUSINESS_DEVELOPER',
          status: 'PENDING',
          expiresAt: '2026-11-30T00:00:00.000Z',
          token: 'invite-token-must-never-reach-the-model',
        },
      ]);
    // Membership levels (OCT-425).
    if (url === `${org}/membership`)
      return Response.json({
        mode: 'OCTAP',
        rule: 'POINTS_EARNED',
        downgrade: 'NEVER',
        levels: [
          { id: GOLD, name: 'Gold', target: 20000, multiplierBps: 15000, customers: 11 },
          { id: PLATINUM, name: 'Platinum', target: 50000, multiplierBps: 20000, customers: 9 },
        ],
      });
    if (url === `${org}/members?levelId=${GOLD}&limit=20`)
      return Response.json({
        items: [
          {
            id: MEMBER,
            displayName: 'Lan Nguyen',
            email: 'lan@example.test',
            phoneNumber: '+84900000001',
            status: 'ACTIVE',
            joinedAt: '2026-10-01T00:00:00.000Z',
            level: {
              id: GOLD,
              name: 'Gold',
              source: 'MANUAL',
              reachedAt: '2026-12-01T00:00:00.000Z',
              multiplierBps: 15000,
            },
          },
        ],
        nextCursor: null,
      });
    if (url === `${org}/members/${MEMBER}/level`)
      return Response.json({
        mode: 'OCTAP',
        level: {
          id: GOLD,
          name: 'Gold',
          source: 'MANUAL',
          reachedAt: '2026-12-01T00:00:00.000Z',
          multiplierBps: 15000,
        },
        progress: {
          rule: 'POINTS_EARNED',
          total: 17170,
          countedSince: null,
          next: { id: PLATINUM, name: 'Platinum', target: 50000, remaining: 32830, multiplierBps: 20000 },
          nextDownCheckAt: null,
        },
      });
    if (url === `${org}/members/${MEMBER}/level/history?limit=10`)
      return Response.json({
        items: [
          {
            id: 'chg-2',
            from: { id: SILVER, name: 'Silver' },
            to: { id: GOLD, name: 'Gold' },
            cause: 'SET_BY_OWNER',
            actorType: 'USER',
            actorId: 'user-1',
            reason: 'Loyal customer since the store opened',
            rule: null,
            createdAt: '2026-12-05T17:29:00.000Z',
          },
          {
            id: 'chg-1',
            from: null,
            to: { id: SILVER, name: 'Silver' },
            cause: 'MOVED_UP',
            actorType: 'SYSTEM',
            actorId: null,
            reason: null,
            rule: { rule: 'POINTS_EARNED', total: 8000, target: 5000, countedSince: null },
            createdAt: '2026-11-18T03:12:00.000Z',
          },
        ],
        nextCursor: null,
      });
    return Response.json({ message: 'not found' }, { status: 404 });
  });
  vi.stubGlobal('fetch', fetchMock);
  return { calls };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

async function handler() {
  return createHttpHandler({ apiUrl: CORE, publicUrl: PUBLIC, oauthMetadata });
}

/** An MCP client whose HTTP requests go straight into the handler, with an optional bearer token. */
async function connect(serve: (request: Request) => Promise<Response>, token?: string) {
  const client = new Client({ name: 'test', version: '1.0.0' }, { capabilities: {} });
  const transport = new StreamableHTTPClientTransport(new URL(`${PUBLIC}/mcp`), {
    fetch: (input, init) => serve(new Request(input, init)),
    ...(token ? { requestInit: { headers: { Authorization: `Bearer ${token}` } } } : {}),
  });
  await client.connect(transport);
  return client;
}

describe('remote MCP over HTTP (OCT-293)', () => {
  it('publishes protected resource metadata that points at Core', async () => {
    fakeCore();
    const serve = await handler();
    const response = await serve(new Request(`${PUBLIC}/.well-known/oauth-protected-resource/mcp`));
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ resource: `${PUBLIC}/mcp`, authorization_servers: [CORE] });
  });

  it('answers 401 with a discovery challenge without a valid, audience-bound token', async () => {
    fakeCore();
    const serve = await handler();
    const post = (token?: string) =>
      serve(
        new Request(`${PUBLIC}/mcp`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json, text/event-stream',
            ...(token ? { Authorization: `Bearer ${token}` } : {}),
          },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
        }),
      );
    for (const token of [undefined, 'octap_mcp_revoked', OTHER_AUDIENCE]) {
      const response = await post(token);
      expect(response.status).toBe(401);
      expect(response.headers.get('www-authenticate')).toContain(
        `resource_metadata="${PUBLIC}/.well-known/oauth-protected-resource/mcp"`,
      );
    }
  });

  it('refuses a request for another host', async () => {
    fakeCore();
    const serve = await handler();
    const response = await serve(
      new Request('http://attacker.test/mcp', { method: 'POST', headers: { Host: 'attacker.test' } }),
    );
    expect(response.status).toBe(403);
  });

  it('lists tools and reads through the console routes of the token organization, as the user', async () => {
    const { calls } = fakeCore();
    const client = await connect(await handler(), GOOD);
    const tools = await client.listTools();
    expect(tools.tools.map((tool) => tool.name).sort()).toEqual(OWNER_TOOLS);
    const history = await client.callTool({
      name: 'list_member_transactions',
      arguments: { memberId: MEMBER, limit: 5 },
    });
    expect(history.isError).toBeFalsy();
    expect(JSON.stringify(history.content)).toContain('tx-1');
    const balance = await client.callTool({ name: 'get_member_balance', arguments: { memberId: MEMBER } });
    expect(JSON.stringify(balance.content)).toContain('42');

    const coreReads = calls.filter((call) => call.url.includes('/members/'));
    expect(coreReads.length).toBeGreaterThan(0);
    for (const call of coreReads) {
      expect(call.url.startsWith(`${CORE}/v1/console/organizations/${ORG}/`)).toBe(true);
      expect(call.authorization).toBe(`Bearer ${GOOD}`);
    }
    await client.close();
  });
});

describe('persona tool sets and prompts (OCT-294)', () => {
  it('gives an Owner every tool and prompt, and says which persona the session acts as', async () => {
    fakeCore();
    const client = await connect(await handler(), GOOD);
    expect((await client.listTools()).tools.map((tool) => tool.name).sort()).toEqual(OWNER_TOOLS);
    expect((await client.listPrompts()).prompts.map((prompt) => prompt.name).sort()).toEqual([
      'check_budget',
      'check_member_transactions',
      'check_webhooks',
      'debug_integration',
      'find_customer',
      'integrate_sdk',
      'program_summary',
      'review_api_keys',
      'review_console_access',
      'review_pending_vouchers',
      'summarize_member',
      'weekly_report',
      'win_back_members',
    ]);
    expect(client.getInstructions()).toContain('as Business Owner');
    await client.close();
  });

  it('gives a Developer only the Developer tools and prompts', async () => {
    fakeCore();
    const client = await connect(await handler(), DEVELOPER);
    expect((await client.listTools()).tools.map((tool) => tool.name).sort()).toEqual(DEVELOPER_TOOLS);
    expect((await client.listPrompts()).prompts.map((prompt) => prompt.name).sort()).toEqual([
      'check_member_transactions',
      'check_webhooks',
      'debug_integration',
      'find_customer',
      'integrate_sdk',
      'program_summary',
      'review_api_keys',
      'summarize_member',
      'weekly_report',
    ]);
    expect(client.getInstructions()).toContain('as Business Developer');
    await client.close();
  });

  it('refuses at the MCP server a tool outside the caller set, without calling Core', async () => {
    const { calls } = fakeCore();
    const client = await connect(await handler(), DEVELOPER);
    const refused = await client.callTool({ name: 'get_refund_policy', arguments: {} }).then(
      (outcome) => outcome.isError === true,
      () => true,
    );
    expect(refused).toBe(true);
    expect(calls.some((call) => call.url.endsWith('/refund-policy'))).toBe(false);
    await client.close();
  });

  it('lets server options narrow the persona set but never widen it', async () => {
    fakeCore();
    const serve = await createHttpHandler({
      apiUrl: CORE,
      publicUrl: PUBLIC,
      oauthMetadata,
      server: { tools: ['get_connection', 'get_refund_policy'] },
    });
    const developer = await connect(serve, DEVELOPER);
    expect((await developer.listTools()).tools.map((tool) => tool.name)).toEqual(['get_connection']);
    await developer.close();
  });

  it('still gets Core 403 when a wrong map gives a Developer an Owner-only tool', async () => {
    fakeCore();
    // Deliberately wrong map: the Developer is handed the Owner-only refund policy.
    const server = createServer({
      tools: ['get_refund_policy'],
      client: consoleCoreClient(CORE, DEVELOPER, ORG),
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'test', version: '1.0.0' }, { capabilities: {} });
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    const outcome = await client.callTool({ name: 'get_refund_policy', arguments: {} });
    expect(outcome.isError).toBe(true);
    expect(JSON.stringify(outcome.content)).toContain('Core denied this read');
    expect(JSON.stringify(outcome.content)).not.toContain('allowUnused');
    await client.close();
    await server.close();
  });

  it('tells the user which organization and persona the session is connected as', async () => {
    fakeCore();
    const client = await connect(await handler(), DEVELOPER);
    const outcome = await client.callTool({ name: 'get_connection', arguments: {} });
    expect(outcome.isError).toBeFalsy();
    const text = JSON.stringify(outcome.content);
    expect(text).toContain('Coffee');
    expect(text).toContain('BUSINESS_DEVELOPER');
    expect(text).not.toContain('owner@example.test');
    await client.close();
  });

  it('reads the refund policy for an Owner and lists API keys without secrets', async () => {
    fakeCore();
    const client = await connect(await handler(), GOOD);
    const policy = JSON.stringify((await client.callTool({ name: 'get_refund_policy', arguments: {} })).content);
    expect(policy).toContain('refundWindowDays');
    expect(policy).not.toContain('createdByUserId');
    const keys = JSON.stringify((await client.callTool({ name: 'list_api_keys', arguments: {} })).content);
    expect(keys).toContain('octap_live_ab');
    expect(keys).not.toContain('must-never-reach-the-model');
    expect(keys).not.toContain('key-1');
    await client.close();
  });
});

describe('read tools on existing console routes (OCT-294)', () => {
  const call = async (token: string, name: string, args: Record<string, unknown> = {}) => {
    const client = await connect(await handler(), token);
    try {
      return await client.callTool({ name, arguments: args });
    } finally {
      await client.close();
    }
  };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const structured = (outcome: Awaited<ReturnType<typeof call>>): Record<string, any> => {
    expect(outcome.isError).toBeFalsy();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return outcome.structuredContent as Record<string, any>;
  };

  it('declares an output schema for every tool', async () => {
    fakeCore();
    const client = await connect(await handler(), GOOD);
    const tools = (await client.listTools()).tools;
    expect(tools.filter((tool) => !tool.outputSchema).map((tool) => tool.name)).toEqual([]);
    expect(tools.every((tool) => tool.annotations?.readOnlyHint === true)).toBe(true);
    await client.close();
  });

  it('finds a member by name and reads them with recent transactions and vouchers, never a serial', async () => {
    fakeCore();
    const found = structured(await call(GOOD, 'find_member', { query: 'Lan' }));
    expect(found).toEqual({
      members: [
        {
          memberId: MEMBER,
          displayName: 'Lan Nguyen',
          email: '[hidden]',
          phoneNumber: null,
          status: 'ACTIVE',
          joinedAt: '2026-10-01T00:00:00.000Z',
          level: null,
        },
      ],
      nextCursor: 'next-page',
      // More pages: more than one member matches, so the model asks the user first.
      note: expect.stringContaining('Several members match'),
    });

    const member = await call(GOOD, 'get_member', {
      memberId: MEMBER,
      include: ['transactions', 'vouchers'],
      limit: 2,
    });
    const detail = structured(member);
    expect(detail.member).not.toHaveProperty('posId');
    expect(detail.balance.confirmedBalance).toBe(42);
    expect(detail.recentTransactions).toEqual([expect.objectContaining({ transactionId: 'tx-9', status: 'PENDING' })]);
    expect(detail.vouchers.map((v: { ownershipId: string }) => v.ownershipId)).toEqual(['own-1', 'own-2']);
    const text = JSON.stringify(member);
    expect(text).not.toContain('SERIAL-');
    expect(text).not.toContain('079123456789');

    const plain = structured(await call(GOOD, 'get_member', { memberId: MEMBER }));
    expect(plain.recentTransactions).toBeNull();
    expect(plain.vouchers).toBeNull();
  });

  it('names the tool call on every Core request it makes, one id per call (OCT-296)', async () => {
    const { calls } = fakeCore();
    await call(GOOD, 'get_member', { memberId: MEMBER, include: ['transactions', 'vouchers'] });
    await call(GOOD, 'get_budget');
    const reads = calls.filter((c) => !c.url.endsWith('/v1/console/mcp/token'));
    const member = reads.filter((c) => c.tool === 'get_member');
    expect(member).toHaveLength(3);
    expect(new Set(member.map((c) => c.callId)).size).toBe(1);
    expect(member[0].callId).toMatch(/^[0-9a-f-]{36}$/);
    const budget = reads.filter((c) => c.tool === 'get_budget');
    expect(budget).toHaveLength(1);
    expect(budget[0].callId).not.toBe(member[0].callId);
    expect(reads.every((c) => c.tool && c.callId)).toBe(true);
    // The server's own token check serves no tool call.
    const checks = calls.filter((c) => c.url.endsWith('/v1/console/mcp/token'));
    expect(checks.length).toBeGreaterThan(0);
    expect(checks.every((c) => c.tool === null && c.callId === null)).toBe(true);
  });

  it('filters the voucher catalog and reads one voucher with its rejection reason', async () => {
    fakeCore();
    const pending = structured(await call(DEVELOPER, 'list_vouchers', { status: 'PENDING_APPROVAL' }));
    expect(pending.matching).toBe(1);
    expect(pending.vouchers[0]).toMatchObject({
      voucherId: VOUCHER,
      title: 'Free latte',
      approvalStatus: 'PENDING',
      totalSupply: 100,
      remainingSupply: 60,
    });
    const cake = structured(await call(DEVELOPER, 'list_vouchers', { query: 'cake' }));
    expect(cake.vouchers).toEqual([expect.objectContaining({ title: 'Cake day', remainingSupply: null })]);

    const one = await call(DEVELOPER, 'get_voucher', { voucherId: VOUCHER });
    expect(structured(one).approval).toEqual({
      status: 'REJECTED',
      submittedAt: '2026-11-20T00:00:00.000Z',
      reviewedAt: '2026-11-21T00:00:00.000Z',
      reason: 'Points cost too low',
    });
    expect(JSON.stringify(one)).not.toContain('must-never-reach-the-model');
  });

  it('names what was not found', async () => {
    fakeCore();
    const missing = await call(GOOD, 'get_voucher', { voucherId: '77777777-7777-4777-8777-777777777777' });
    expect(missing.isError).toBe(true);
    expect(JSON.stringify(missing.content)).toContain('No voucher with this id');
  });

  it('reads batches, the budget and the organization without its tax or identity numbers', async () => {
    fakeCore();
    const batches = structured(await call(DEVELOPER, 'list_voucher_batches'));
    expect(batches.batches).toEqual([
      expect.objectContaining({ batchId: BATCH, name: 'catalog-11-11.csv', statusCounts: { DRAFT: 2, ACTIVE: 1 } }),
    ]);
    const batch = structured(await call(DEVELOPER, 'get_voucher_batch', { batchId: BATCH }));
    expect(batch.vouchers).toEqual([expect.objectContaining({ voucherId: VOUCHER, status: 'DRAFT' })]);

    const budget = structured(await call(DEVELOPER, 'get_budget'));
    expect(budget).toMatchObject({ remaining: 1500, usedPercent: 85, warningThreshold: 80, lowestShardRemaining: 500 });

    const organization = await call(DEVELOPER, 'get_organization');
    expect(structured(organization)).toMatchObject({ name: 'Coffee', voucherApprovalRequired: true });
    const text = JSON.stringify(organization);
    expect(text).not.toContain('TAX-must-never-reach-the-model');
    expect(text).not.toContain('6789');
  });

  it('reads the sign-in origins for either persona, with no tool that changes them', async () => {
    const { calls } = fakeCore();
    for (const token of [DEVELOPER, GOOD]) {
      const origins = await call(token, 'get_sign_in_origins');
      expect(structured(origins)).toEqual({ origins: ['https://shop.example', 'http://localhost:3000'] });
    }
    expect(calls.filter((c) => c.url.endsWith(`/organizations/${ORG}/sign-in-origins`))).toHaveLength(2);
    expect(WRITE_TOOLS.some((tool) => tool.includes('origin'))).toBe(false);
  });

  it("explains an Owner's webhook failures without secrets, tokens or the payload", async () => {
    fakeCore();
    const endpoints = await call(GOOD, 'list_webhook_endpoints');
    expect(structured(endpoints).endpoints).toEqual([
      expect.objectContaining({ endpointId: ENDPOINT, url: 'https://shop.example/hooks', status: 'ACTIVE' }),
    ]);
    const deliveries = await call(GOOD, 'list_webhook_deliveries', { status: 'DEAD_LETTER' });
    const failed = structured(deliveries);
    expect(failed.matching).toBe(1);
    expect(failed.deliveries[0]).toMatchObject({ deliveryId: 'd-1', lastResponseStatus: 401, attemptCount: 8 });
    expect(failed.deliveries[0].lastError).toHaveLength(300);
    for (const outcome of [endpoints, deliveries]) {
      expect(JSON.stringify(outcome)).not.toContain('must-never-reach-the-model');
    }
  });

  it("reads an Owner's refund-policy history, staff and invitations, never an invitation token", async () => {
    fakeCore();
    const history = structured(await call(GOOD, 'get_refund_policy_history', { limit: 1 }));
    expect(history).toEqual({
      versions: [expect.objectContaining({ version: 3, refundWindowDays: 7, reason: 'Shorter window' })],
      nextBeforeVersion: 3,
    });
    expect(structured(await call(GOOD, 'list_staff')).staff).toEqual([
      expect.objectContaining({ fullName: 'Test Owner', persona: 'BUSINESS_OWNER' }),
    ]);
    const invitations = await call(GOOD, 'list_invitations');
    expect(structured(invitations).invitations).toEqual([
      expect.objectContaining({ email: '[hidden]', status: 'PENDING' }),
    ]);
    expect(JSON.stringify(invitations)).not.toContain('invite-token');
  });

  it('still gets Core 403 when a wrong map gives a Developer the Owner-only webhook deliveries', async () => {
    fakeCore();
    const server = createServer({
      tools: ['list_webhook_deliveries', 'list_staff'],
      client: consoleCoreClient(CORE, DEVELOPER, ORG),
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'test', version: '1.0.0' }, { capabilities: {} });
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    for (const name of ['list_webhook_deliveries', 'list_staff']) {
      const outcome = await client.callTool({ name, arguments: {} });
      expect(outcome.isError).toBe(true);
      expect(JSON.stringify(outcome.content)).toContain('Core denied this read');
      expect(JSON.stringify(outcome.content)).not.toContain('credits.earned');
    }
    await client.close();
    await server.close();
  });
});

/**
 * How the instructions name each detail a store may ask at sign-in. A `Record` over the contract's union: a
 * new field fails the typecheck here until it is named, and then the test until the instructions name it.
 */
const SIGN_IN_DETAIL_NAMES: Record<SignInProfileField, string> = {
  DATE_OF_BIRTH: 'date of birth',
  GENDER: 'gender',
  ADDRESS: 'address',
  OCCUPATION: 'occupation',
  MONTHLY_INCOME: 'monthly income',
  MARITAL_STATUS: 'marital status',
  MARKETING_EMAIL: 'marketing consent',
  MARKETING_SMS: 'marketing consent',
  MARKETING_ZALO: 'marketing consent',
};

it('names every sign-in detail a store can ask for in the instructions, as kept from the model', () => {
  for (const name of Object.values(SIGN_IN_DETAIL_NAMES)) expect(HIDDEN_CONTACTS_INSTRUCTION).toContain(name);
});

describe('contacts for the dashboard assistant', () => {
  const call = async (token: string, name: string, args: Record<string, unknown> = {}) => {
    const client = await connect(await handler(), token);
    try {
      const outcome = await client.callTool({ name, arguments: args });
      expect(outcome.isError).toBeFalsy();
      const content = outcome.content as Array<{ type: string; text: string }>;
      return { text: JSON.stringify(outcome), value: JSON.parse(content[0]!.text) };
    } finally {
      await client.close();
    }
  };

  it('hides every member, staff and invitation email and phone number from its tool results', async () => {
    fakeCore();
    const found = await call(ASSISTANT, 'find_member', { query: 'Lan' });
    expect(found.value.members[0]).toEqual(
      expect.objectContaining({ displayName: 'Lan Nguyen', email: '[hidden]', phoneNumber: null }),
    );

    const member = await call(ASSISTANT, 'get_member', { memberId: MEMBER });
    expect(member.value.member).toEqual(expect.objectContaining({ email: '[hidden]', phoneNumber: '[hidden]' }));
    expect(member.value.balance.confirmedBalance).toBe(42);

    const staff = await call(ASSISTANT, 'list_staff');
    const invitations = await call(ASSISTANT, 'list_invitations');
    for (const text of [found.text, member.text, staff.text, invitations.text]) {
      expect(text).not.toMatch(/@example\.test/);
      expect(text).not.toContain('+84900000001');
    }
  });

  it('hides them from every other host too, keeping the output schema, and still finds by email', async () => {
    fakeCore();
    const member = await call(GOOD, 'get_member', { memberId: MEMBER });
    expect(member.value.member).toEqual(expect.objectContaining({ email: '[hidden]', phoneNumber: '[hidden]' }));
    expect(member.text).not.toMatch(/lan@example\.test|\+84900000001/);
    expect(member.text).not.toMatch(
      /1998-04-12|FEMALE|Nguyen Hue|Software engineer|FROM_10M_TO_20M|SINGLE|marketingConsent|2026-10-02T08:30/,
    );
    const client = await connect(await handler(), GOOD);
    try {
      const schema = (await client.listTools()).tools.find((t) => t.name === 'get_member')?.outputSchema;
      expect(schema).toBeDefined();
      const found = await client.callTool({ name: 'find_member', arguments: { query: 'lan@example.test' } });
      expect(found.structuredContent).toMatchObject({
        members: [expect.objectContaining({ displayName: 'Lan Nguyen' })],
      });
      expect(client.getInstructions()).toContain('never shown to you');
      expect(client.getInstructions()).toContain('Do not say the member has none');
    } finally {
      await client.close();
    }
  });
});

describe('changes from the dashboard assistant (OCT-422)', () => {
  const tools = async (token: string) => {
    const client = await connect(await handler(), token);
    try {
      return (await client.listTools()).tools.map((tool) => tool.name);
    } finally {
      await client.close();
    }
  };

  it('lets the assistant prepare a change but never confirm one: the user does, in the chat', async () => {
    fakeCore();
    const assistant = await tools(ASSISTANT_WRITE);
    expect(assistant).toContain('create_voucher');
    expect(assistant).not.toContain('confirm_change');
    // Another MCP host confirms after asking its user, as before.
    expect(await tools(HOST_WRITE)).toContain('confirm_change');
  });

  it("tells the assistant's model that the user confirms on a card, not with confirm_change", async () => {
    fakeCore();
    const instructions = async (token: string) => {
      const client = await connect(await handler(), token);
      try {
        return client.getInstructions() ?? '';
      } finally {
        await client.close();
      }
    };
    const assistant = await instructions(ASSISTANT_WRITE);
    expect(assistant).toContain('makes it by pressing Confirm');
    expect(assistant).not.toContain('confirm_change');
    expect(await instructions(HOST_WRITE)).toContain('call confirm_change only after they clearly agree');
  });
});

describe('membership levels (OCT-425)', () => {
  const call = async (token: string, name: string, args: Record<string, unknown> = {}) => {
    const client = await connect(await handler(), token);
    try {
      const outcome = await client.callTool({ name, arguments: args });
      expect(outcome.isError).toBeFalsy();
      const content = outcome.content as Array<{ type: string; text: string }>;
      return { text: JSON.stringify(outcome), value: JSON.parse(content[0]!.text) };
    } finally {
      await client.close();
    }
  };

  it('reads the levels, with their unit, extra points and customers, for both personas', async () => {
    fakeCore();
    for (const token of [GOOD, DEVELOPER]) {
      const { value } = await call(token, 'get_membership');
      expect(value).toEqual({
        mode: 'OCTAP',
        rule: 'POINTS_EARNED',
        unit: 'points',
        currency: null,
        moveDown: 'NEVER',
        levels: [
          { levelId: GOLD, name: 'Gold', target: 20000, extraPoints: 1.5, customers: 11 },
          { levelId: PLATINUM, name: 'Platinum', target: 50000, extraPoints: 2, customers: 9 },
        ],
        note: null,
      });
    }
  });

  it("reads a money rule in the organization's own currency, never as VND by default", async () => {
    fakeCore();
    const coreFetch = globalThis.fetch;
    const org = `${CORE}/v1/console/organizations/${ORG}`;
    vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url === `${org}/membership`)
        return Response.json({
          mode: 'OCTAP',
          rule: 'MONEY_SPENT',
          downgrade: 'YEARLY',
          levels: [{ id: GOLD, name: 'Gold', target: 50000, multiplierBps: 10000, customers: 2 }],
        });
      if (url === org)
        return Response.json({ id: ORG, name: 'Coffee', slug: 'coffee', currency: 'USD', persona: 'BUSINESS_OWNER' });
      return coreFetch(input, init);
    });
    const { value } = await call(GOOD, 'get_membership');
    expect(value).toMatchObject({ rule: 'MONEY_SPENT', unit: 'money', currency: 'USD', levels: [{ target: 50000 }] });
  });

  it("lists a level's members with their level, and says how far each is from the next one", async () => {
    const { calls } = fakeCore();
    const found = await call(GOOD, 'find_member', { levelId: GOLD });
    expect(calls.some((c) => c.url.endsWith(`/members?levelId=${GOLD}&limit=20`))).toBe(true);
    expect(found.value.members[0].level).toEqual({ levelId: GOLD, name: 'Gold', setBy: 'HAND', extraPoints: 1.5 });

    const { value } = await call(GOOD, 'get_member_level', { memberIds: [STRANGER, MEMBER] });
    expect(value.members).toEqual([
      {
        memberId: MEMBER,
        level: { levelId: GOLD, name: 'Gold', setBy: 'HAND', extraPoints: 1.5 },
        progress: {
          rule: 'POINTS_EARNED',
          unit: 'points',
          counted: 17170,
          countedSince: null,
          nextLevel: { name: 'Platinum', target: 50000, remaining: 32830, extraPoints: 2 },
          mayMoveDownAt: null,
        },
        history: null,
        error: null,
      },
      // One member that can't be read doesn't hide the others; with no next level it comes last.
      { memberId: STRANGER, level: null, progress: null, history: null, error: 'Not found in this organization' },
    ]);
  });

  it("gives one member's level history, with who and why but never a user's id", async () => {
    fakeCore();
    const { value, text } = await call(GOOD, 'get_member_level', { memberIds: [MEMBER], includeHistory: true });
    expect(value.members[0].history).toEqual([
      {
        from: 'Silver',
        to: 'Gold',
        cause: 'SET_BY_OWNER',
        by: 'a person',
        reason: 'Loyal customer since the store opened',
        counted: null,
        at: '2026-12-05T17:29:00.000Z',
      },
      {
        from: null,
        to: 'Silver',
        cause: 'MOVED_UP',
        by: 'OctaP',
        reason: null,
        counted: 8000,
        at: '2026-11-18T03:12:00.000Z',
      },
    ]);
    expect(text).not.toContain('user-1');
  });

  it("keeps the assistant's view of a level's members free of contacts", async () => {
    fakeCore();
    const found = await call(ASSISTANT, 'find_member', { levelId: GOLD });
    expect(found.value.members[0]).toEqual(
      expect.objectContaining({
        email: '[hidden]',
        phoneNumber: '[hidden]',
        level: expect.objectContaining({ name: 'Gold' }),
      }),
    );
    expect(found.text).not.toMatch(/@example\.test|\+84900000001/);
  });

  /** The fake Core, with some console reads answered differently for one test. */
  const overriding = (answers: Record<string, () => Response>) => {
    fakeCore();
    const coreFetch = globalThis.fetch;
    vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      const answer = answers[url.replace(`${CORE}/v1/console/organizations/${ORG}`, '')];
      return answer ? answer() : coreFetch(input, init);
    });
  };
  const levels = (mode: string, rule: string | null) => () =>
    Response.json({
      mode,
      rule,
      downgrade: 'NEVER',
      levels: [
        { id: SILVER, name: 'Silver', target: rule === 'MANUAL' ? null : 5, multiplierBps: 10000, customers: 3 },
      ],
    });

  it('says when levels are off or set by the merchant, and reads every rule in its unit', async () => {
    overriding({ '/membership': levels('OFF', null) });
    expect((await call(GOOD, 'get_membership')).value).toMatchObject({
      mode: 'OFF',
      rule: null,
      unit: null,
      currency: null,
      note: expect.stringContaining('Levels are off'),
    });
    overriding({ '/membership': levels('OWN_CODE', 'MANUAL') });
    expect((await call(GOOD, 'get_membership')).value).toMatchObject({
      unit: null,
      levels: [{ target: null }],
      note: expect.stringContaining("The merchant's server sets each level"),
    });
    overriding({ '/membership': levels('OCTAP', 'PURCHASE_COUNT') });
    expect((await call(GOOD, 'get_membership')).value).toMatchObject({ unit: 'purchases', currency: null, note: null });
  });

  it('reads a member at the highest level, one with no progress, and who set each level', async () => {
    const level = (source: string) => ({
      id: PLATINUM,
      name: 'Platinum',
      source,
      reachedAt: null,
      multiplierBps: 20000,
    });
    overriding({
      [`/members/${MEMBER}/level`]: () =>
        Response.json({
          mode: 'OCTAP',
          level: level('AUTOMATIC'),
          progress: {
            rule: 'MONEY_SPENT',
            total: 900,
            countedSince: '2026-01-01T00:00:00.000Z',
            next: null,
            nextDownCheckAt: '2027-01-01T00:00:00.000Z',
          },
        }),
      [`/members/${STRANGER}/level`]: () =>
        Response.json({ mode: 'OWN_CODE', level: level('OWN_CODE'), progress: null }),
    });
    const { value } = await call(GOOD, 'get_member_level', { memberIds: [MEMBER, STRANGER], includeHistory: true });
    expect(value.members).toEqual([
      {
        memberId: MEMBER,
        level: { levelId: PLATINUM, name: 'Platinum', setBy: 'RULE', extraPoints: 2 },
        progress: {
          rule: 'MONEY_SPENT',
          unit: 'money',
          counted: 900,
          countedSince: '2026-01-01T00:00:00.000Z',
          nextLevel: null,
          mayMoveDownAt: '2027-01-01T00:00:00.000Z',
        },
        // History is read for a single member only.
        history: null,
        error: null,
      },
      {
        memberId: STRANGER,
        level: { levelId: PLATINUM, name: 'Platinum', setBy: 'YOUR_SERVER', extraPoints: 2 },
        progress: null,
        history: null,
        error: null,
      },
    ]);
  });

  it("fails the call on a Core error that isn't a missing member", async () => {
    overriding({ [`/members/${MEMBER}/level`]: () => Response.json({ message: 'Core is down' }, { status: 503 }) });
    const client = await connect(await handler(), GOOD);
    try {
      const outcome = await client.callTool({ name: 'get_member_level', arguments: { memberIds: [MEMBER] } });
      expect(outcome.isError).toBe(true);
    } finally {
      await client.close();
    }
  });
});

describe('console links (serve-http)', () => {
  const CONSOLE = 'https://dash.octap.test';
  const linked = () => createHttpHandler({ apiUrl: CORE, publicUrl: PUBLIC, oauthMetadata, consoleUrl: CONSOLE });
  const answer = async (serve: Promise<(request: Request) => Promise<Response>>, token: string) => {
    const client = await connect(await serve, token);
    try {
      const outcome = await client.callTool({ name: 'find_member', arguments: { query: 'Lan' } });
      expect(outcome.isError).toBeFalsy();
      return {
        texts: (outcome.content as Array<{ text: string }>).map((item) => item.text),
        structured: outcome.structuredContent as Record<string, unknown>,
        instructions: client.getInstructions() ?? '',
      };
    } finally {
      await client.close();
    }
  };

  it('links what a host reads to the console page that shows it, and tells the model to pass the links on', async () => {
    fakeCore();
    const { texts, structured, instructions } = await answer(linked(), GOOD);
    expect(texts).toHaveLength(1);
    expect(structured.members).toEqual([expect.objectContaining({ displayName: 'Lan Nguyen' })]);
    expect(structured.consoleLinks).toEqual(
      expect.arrayContaining([
        { label: 'Member "Lan Nguyen"', url: expect.stringContaining(`${CONSOLE}/organizations/${ORG}/members?open=`) },
        { label: 'Members page', url: `${CONSOLE}/organizations/${ORG}/members` },
      ]),
    );
    const { consoleLinks, ...rest } = structured;
    expect(consoleLinks).toBeDefined();
    expect(JSON.parse(texts[0]!)).toEqual(rest);
    expect(instructions).toContain(CONSOLE_LINKS_INSTRUCTION);
  });

  it('tells a host that draws MCP Apps not to repeat the links the card shows', async () => {
    fakeCore();
    const client = new Client(
      { name: 'app-host', version: '1.0.0' },
      {
        capabilities: {
          extensions: { 'io.modelcontextprotocol/ui': { mimeTypes: ['text/html;profile=mcp-app'] } },
        } as never,
      },
    );
    const serve = await linked();
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${PUBLIC}/mcp`), {
        fetch: (input, init) => serve(new Request(input, init)),
        requestInit: { headers: { Authorization: `Bearer ${GOOD}` } },
      }),
    );
    try {
      const instructions = client.getInstructions() ?? '';
      expect(instructions).toContain(CARD_INSTRUCTION);
      expect(instructions).not.toContain(CONSOLE_LINKS_INSTRUCTION);
    } finally {
      await client.close();
    }
  });

  it('gives the dashboard assistant no links: it runs inside the console', async () => {
    fakeCore();
    const { structured, instructions } = await answer(linked(), ASSISTANT);
    expect(structured ?? {}).not.toHaveProperty('consoleLinks');
    expect(instructions).not.toContain(CONSOLE_LINKS_INSTRUCTION);
  });

  it('adds nothing when the console URL is not set', async () => {
    fakeCore();
    const { structured, instructions } = await answer(handler(), GOOD);
    expect(structured).not.toHaveProperty('consoleLinks');
    expect(instructions).not.toContain(CONSOLE_LINKS_INSTRUCTION);
  });
});
