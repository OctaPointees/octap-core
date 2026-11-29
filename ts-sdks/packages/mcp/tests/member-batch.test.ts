import { describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { OctaApiError } from '@octap/sdk';
import { toolsForPersona } from '../src/personas.js';
import { createServer, type CoreClientLike } from '../src/server.js';
import { READ_ERRORS } from '../src/tool-kit.js';

const ID = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const member = (id: string) => ({
  id,
  displayName: `Member ${id.slice(-2)}`,
  email: null,
  phoneNumber: null,
  status: 'ACTIVE',
  externalMemberId: null,
  joinedAt: '2026-10-01T00:00:00.000Z',
  balance: { confirmedBalance: '100', pendingDelta: '0', availableBalance: '100' },
});

function fakeCore(getMember: (id: string) => Promise<unknown>, findMembers?: () => Promise<unknown>) {
  return {
    getBalance: vi.fn(),
    listTransactions: vi.fn(),
    listMemberVouchers: vi.fn(),
    getMember: vi.fn(getMember),
    findMembers: vi.fn(findMembers ?? (async () => ({ items: [], nextCursor: null }))),
  } as unknown as CoreClientLike & { getMember: ReturnType<typeof vi.fn> };
}

async function connect(client: CoreClientLike) {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const server = createServer({ client, tools: toolsForPersona('BUSINESS_OWNER') });
  const mcp = new Client({ name: 'test', version: '1.0.0' }, { capabilities: {} });
  await server.connect(serverTransport);
  await mcp.connect(clientTransport);
  return mcp;
}

describe('get_members', () => {
  it('reads several members in one call, once each, and lists the ones not found', async () => {
    const client = fakeCore(async (id) => {
      if (id === ID(3)) throw new OctaApiError(404, 'Not Found', null);
      return member(id);
    });
    const mcp = await connect(client);
    const ids = [ID(1), ID(2), ID(3), ID(1), ID(4), ID(5), ID(6), ID(7)];
    const answer = await mcp.callTool({ name: 'get_members', arguments: { memberIds: ids } });
    const value = answer.structuredContent as { members: Array<{ member: { memberId: string } }>; notFound: string[] };
    expect(value.members.map((row) => row.member.memberId)).toEqual([ID(1), ID(2), ID(4), ID(5), ID(6), ID(7)]);
    expect(value.notFound).toEqual([ID(3)]);
    expect(client.getMember).toHaveBeenCalledTimes(7);
  });

  it('fails the call on any error other than a missing member', async () => {
    const client = fakeCore(async () => {
      throw new OctaApiError(503, 'Service Unavailable', null);
    });
    const mcp = await connect(client);
    const answer = await mcp.callTool({ name: 'get_members', arguments: { memberIds: [ID(1)] } });
    expect(answer.isError).toBe(true);
    expect(JSON.stringify(answer.content)).toContain(READ_ERRORS.unavailable);
  });
});

describe('find_member with several matches', () => {
  it('asks the model to let the user choose, and stays quiet for a single match or a plain list', async () => {
    const two = { items: [member(ID(1)), member(ID(2))], nextCursor: null };
    const client = fakeCore(
      async (id) => member(id),
      async () => two,
    );
    const mcp = await connect(client);
    const several = await mcp.callTool({ name: 'find_member', arguments: { query: 'Member' } });
    expect((several.structuredContent as { note: string }).note).toContain('Ask the user which one');
    const listed = await mcp.callTool({ name: 'find_member', arguments: { status: 'ACTIVE' } });
    expect((listed.structuredContent as { note: unknown }).note).toBeNull();
  });
});

describe('read errors say what to do next', () => {
  it.each([
    [401, READ_ERRORS.expired],
    [403, READ_ERRORS.denied],
    [404, 'No member with this id'],
    [409, READ_ERRORS.conflict],
    [400, READ_ERRORS.invalid],
  ])('%s', async (status, text) => {
    const client = fakeCore(async () => {
      throw new OctaApiError(status, 'x', null);
    });
    const mcp = await connect(client);
    const answer = await mcp.callTool({ name: 'get_member', arguments: { memberId: ID(1) } });
    expect(answer.isError).toBe(true);
    expect(JSON.stringify(answer.content)).toContain(text);
  });
});
