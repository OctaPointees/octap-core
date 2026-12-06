import { describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { toolsForPersona } from '../src/personas.js';
import { createServer, type CoreClientLike } from '../src/server.js';
import { currentToolCall } from '../src/tool-kit.js';

function fakeCore() {
  const calls: Array<string | undefined> = [];
  const track = <T>(value: T) => {
    calls.push(currentToolCall()?.tool);
    return value;
  };
  const client = {
    getBalance: vi.fn(),
    listTransactions: vi.fn(),
    listMemberVouchers: vi.fn(),
    getOrganization: vi.fn(async () =>
      track({
        id: 'org-1',
        name: 'Lotus Mart',
        slug: 'lotus-mart',
        status: 'ACTIVE',
        timeZone: 'Asia/Ho_Chi_Minh',
        currency: 'VND',
        voucherApprovalRequired: true,
        taxId: 'never shown',
      }),
    ),
    consoleProgram: vi.fn(async () =>
      track({
        programId: 'p-1',
        status: 'ACTIVE',
        earnBps: 100,
        expiryMs: 86_400_000,
        provisionedAt: '2026-11-01T00:00:00.000Z',
        policyStatus: 'PUBLISHED',
        policy: { version: 3, earnBps: 100, expiryMs: 86_400_000, publishedAt: null },
      }),
    ),
    getRefundPolicy: vi.fn(async () =>
      track({
        version: 2,
        allowUnused: true,
        allowExpired: false,
        allowRedeemed: false,
        restockUnused: true,
        refundWindowDays: 7,
        reason: 'internal note',
      }),
    ),
  } as unknown as CoreClientLike;
  return { client, calls };
}

async function connect(client: CoreClientLike, persona: string) {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const server = createServer({ client, tools: toolsForPersona(persona) });
  const mcp = new Client({ name: 'test', version: '1.0.0' }, { capabilities: {} });
  await server.connect(serverTransport);
  await mcp.connect(clientTransport);
  return mcp;
}

describe('MCP resources', () => {
  it("offers each one only with its persona's read tool", async () => {
    const owner = await connect(fakeCore().client, 'BUSINESS_OWNER');
    const notDocs = (uri: string) => !uri.startsWith('octap://docs/');
    expect(
      (await owner.listResources()).resources
        .map((resource) => resource.uri)
        .filter(notDocs)
        .sort(),
    ).toEqual(['octap://organization', 'octap://program', 'octap://refund-policy']);
    const developer = await connect(fakeCore().client, 'BUSINESS_DEVELOPER');
    expect(
      (await developer.listResources()).resources
        .map((resource) => resource.uri)
        .filter(notDocs)
        .sort(),
    ).toEqual(['octap://organization', 'octap://program']);
  });

  it('reads whitelisted fields, each as a named call Core records', async () => {
    const { client, calls } = fakeCore();
    const mcp = await connect(client, 'BUSINESS_OWNER');
    const read = async (uri: string) => {
      const answer = await mcp.readResource({ uri });
      return JSON.parse((answer.contents[0] as { text: string }).text);
    };
    expect(await read('octap://organization')).toEqual({
      id: 'org-1',
      name: 'Lotus Mart',
      slug: 'lotus-mart',
      status: 'ACTIVE',
      timeZone: 'Asia/Ho_Chi_Minh',
      currency: 'VND',
      voucherApprovalRequired: true,
    });
    expect(await read('octap://program')).toMatchObject({ earnBps: 100, policyVersion: 3 });
    expect(await read('octap://refund-policy')).not.toHaveProperty('reason');
    expect(calls).toEqual(['resource_organization', 'resource_program', 'resource_refund_policy']);
  });
});
