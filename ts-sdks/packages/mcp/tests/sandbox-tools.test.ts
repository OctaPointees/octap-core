import { describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import type { PreparedChange } from '../src/console-client.js';
import { toolsForPersona } from '../src/personas.js';
import {
  createServer,
  integrateSdkText,
  type ChangeInput,
  type ConsoleReads,
  type CoreClientLike,
  type ToolName,
} from '../src/server.js';

const ORG = '/v1/console/organizations/org-a';
const MEMBER = '33333333-3333-4333-8333-333333333333';

const key = (keyPrefix: string, environment: string, scopes = ['read', 'write'], status = 'ACTIVE') => ({
  id: `id-${keyPrefix}`,
  name: keyPrefix,
  keyPrefix,
  scopes,
  status,
  environment,
  createdAt: '',
  lastUsedAt: null,
});

function fakeCore(keys = [key('octap_live_ab12', 'LIVE'), key('octap_test_cd34', 'SANDBOX')], answer: unknown = {}) {
  const prepared = new Map<string, PreparedChange>();
  const reads: Partial<ConsoleReads> = {
    getMember: vi.fn(async () => ({ id: MEMBER, displayName: 'Lan', status: 'ACTIVE' }) as never),
    listApiKeys: vi.fn(async () => keys),
  };
  const writes = {
    organizationPath: (suffix = '') => `${ORG}${suffix}`,
    consoleVoucher: vi.fn(),
    prepareChange: vi.fn(async (change: ChangeInput) => {
      const confirmation = { ...change, confirmationId: `c${prepared.size + 1}`, expiresAt: '2026-12-06T00:05:00Z' };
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

async function connect(client: CoreClientLike, persona = 'BUSINESS_DEVELOPER', canWrite = true) {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const server = createServer({ client, tools: toolsForPersona(persona, canWrite) });
  const mcp = new Client({ name: 'test', version: '1.0.0' }, { capabilities: {} });
  await server.connect(serverTransport);
  await mcp.connect(clientTransport);
  return mcp;
}

const lastChange = (writes: ReturnType<typeof fakeCore>['writes']) =>
  vi.mocked(writes.prepareChange).mock.calls.at(-1)![0];

describe('sandbox tools (OCT-433)', () => {
  it('are write tools of both personas, and never offered without write access', async () => {
    for (const persona of ['BUSINESS_OWNER', 'BUSINESS_DEVELOPER']) {
      expect(toolsForPersona(persona, true)).toEqual(
        expect.arrayContaining(['sandbox_earn', 'sandbox_redeem', 'reset_sandbox']),
      );
      expect(toolsForPersona(persona, false)).not.toContain('sandbox_earn');
    }
    const reader = await connect(fakeCore().client, 'BUSINESS_DEVELOPER', false);
    const names = (await reader.listTools()).tools.map((tool) => tool.name);
    expect(names).not.toContain('sandbox_earn');
    expect(names).not.toContain('reset_sandbox');
    await reader.close();
  });

  it('prepares a sandbox earn and redemption on the console sandbox routes, under a sandbox key', async () => {
    const { client, writes } = fakeCore();
    const mcp = await connect(client);

    const earn = await mcp.callTool({ name: 'sandbox_earn', arguments: { memberId: MEMBER, purchaseAmount: 50_000 } });
    expect(earn.isError).toBeFalsy();
    expect(lastChange(writes)).toMatchObject({
      method: 'POST',
      path: `${ORG}/sandbox/members/${MEMBER}/earn`,
      body: { purchaseAmount: 50_000, idempotencyKey: expect.stringMatching(/^mcp-sandbox-/) },
      summary: expect.stringMatching(/^Sandbox only: .*Lan .*No real points move\.$/),
    });
    expect(lastChange(writes).body).not.toHaveProperty('credentialId');

    await mcp.callTool({
      name: 'sandbox_redeem',
      arguments: { memberId: MEMBER, pointsAmount: 200, discountAmount: 20_000, keyPrefix: 'octap_test_cd34' },
    });
    expect(lastChange(writes)).toMatchObject({
      path: `${ORG}/sandbox/members/${MEMBER}/redeem`,
      body: { pointsAmount: 200, discountAmount: 20_000, currency: 'VND', credentialId: 'id-octap_test_cd34' },
    });

    // A live key is never used for the sandbox.
    const live = await mcp.callTool({
      name: 'sandbox_earn',
      arguments: { memberId: MEMBER, purchaseAmount: 1, keyPrefix: 'octap_live_ab12' },
    });
    expect(live.isError).toBe(true);
    await mcp.close();
  });

  it('says to create a sandbox key in the console when there is none, and never offers to issue one', async () => {
    const { client, writes } = fakeCore([key('octap_live_ab12', 'LIVE'), key('octap_test_ro', 'SANDBOX', ['read'])]);
    const mcp = await connect(client);
    const refused = await mcp.callTool({ name: 'sandbox_earn', arguments: { memberId: MEMBER, purchaseAmount: 10 } });
    expect(refused.isError).toBe(true);
    expect(JSON.stringify(refused.content)).toContain('create one in the console');
    expect(writes.prepareChange).not.toHaveBeenCalled();
    expect(
      (await mcp.listTools()).tools.map((tool) => tool.name).filter((name) => /issue|create_api/.test(name)),
    ).toEqual([]);
    await mcp.close();
  });

  it('prepares a reset, and reports what a confirmed sandbox change did', async () => {
    const { client, writes } = fakeCore(undefined, { isSandbox: true, balancesCleared: 2, transactionsCleared: 5 });
    const mcp = await connect(client);
    const prepared = await mcp.callTool({ name: 'reset_sandbox', arguments: {} });
    expect(lastChange(writes)).toMatchObject({ method: 'DELETE', path: `${ORG}/sandbox`, body: {} });
    const { confirmationId } = prepared.structuredContent as { confirmationId: string };
    const done = await mcp.callTool({ name: 'confirm_change', arguments: { confirmationId } });
    expect(done.structuredContent).toMatchObject({
      done: true,
      sandbox: { balancesCleared: 2, transactionsCleared: 5, newBalance: null },
    });
    await mcp.close();
  });

  it('filters request logs, errors and usage by environment', async () => {
    const searchRequestLogs = vi.fn(async () => ({ items: [], page: 1, limit: 20, total: 0 }));
    const getApiErrors = vi.fn(async () => []);
    const client = {
      getBalance: vi.fn(),
      listTransactions: vi.fn(),
      listMemberVouchers: vi.fn(),
      searchRequestLogs,
      getApiErrors,
      getRequestLog: vi.fn(),
    } as unknown as CoreClientLike;
    const mcp = await connect(client, 'BUSINESS_DEVELOPER', false);
    await mcp.callTool({ name: 'search_request_logs', arguments: { environment: 'SANDBOX' } });
    await mcp.callTool({ name: 'get_api_errors', arguments: { environment: 'LIVE' } });
    expect(searchRequestLogs).toHaveBeenCalledWith(
      expect.objectContaining({ environment: 'SANDBOX' }),
      expect.anything(),
    );
    expect(getApiErrors).toHaveBeenCalledWith(expect.objectContaining({ environment: 'LIVE' }), expect.anything());
    const bad = await mcp.callTool({ name: 'get_api_errors', arguments: { environment: 'TEST' } });
    expect(bad.isError).toBe(true);
    await mcp.close();
  });

  it('points integrate_sdk at a console-made sandbox key and, with write access, a sandbox earn', () => {
    const reader = integrateSdkText(new Set<ToolName>(['read_doc']));
    expect(reader).toContain('environment SANDBOX');
    expect(reader).toContain('never ask me to paste it here');
    expect(reader).not.toContain('sandbox_earn');
    expect(integrateSdkText(new Set<ToolName>(['sandbox_earn']))).toContain('with sandbox_earn for a test member');
  });
});
