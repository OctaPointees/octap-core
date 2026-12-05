import { describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { toolsForPersona } from '../src/personas.js';
import { createServer, type CoreClientLike } from '../src/server.js';
import { hideContacts } from '../src/tool-kit.js';

const AT = '2026-12-05T00:00:00.000Z';

/** Core labels a user with their email when they have no name yet, such as someone just invited. */
function fakeCore() {
  return {
    getBalance: vi.fn(),
    listTransactions: vi.fn(),
    listMemberVouchers: vi.fn(),
    getAuditLog: vi.fn(async () => ({
      items: [
        {
          id: 'a-1',
          occurredAt: AT,
          actor: { type: 'USER', id: 'u-1', label: 'new.staff@example.test' },
          action: 'invitation.created',
          target: { type: 'invitation', id: 'i-1' },
          requestId: null,
          changes: { note: { to: 'Invited by owner@example.test' } },
        },
      ],
      nextCursor: null,
    })),
    listMcpToolCalls: vi.fn(async () => ({
      items: [
        {
          callId: 'c-1',
          occurredAt: AT,
          user: { id: 'u-1', label: 'new.staff@example.test' },
          clientId: 'octap-dashboard-assistant',
          persona: 'BUSINESS_OWNER',
          tool: 'get_member',
          outcome: 'SUCCESS',
          httpStatus: 200,
          requestId: 'r-1',
          durationMs: 12,
          write: null,
        },
      ],
      nextCursor: null,
    })),
  } as unknown as CoreClientLike;
}

async function connect() {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const server = createServer({ client: fakeCore(), tools: toolsForPersona('BUSINESS_OWNER'), project: hideContacts });
  const mcp = new Client({ name: 'test', version: '1.0.0' }, { capabilities: {} });
  await server.connect(serverTransport);
  await mcp.connect(clientTransport);
  return mcp;
}

describe('hideContacts (OCT-420)', () => {
  it('hides contact fields and any email inside another string, keeping the shape', () => {
    expect(
      hideContacts('any', {
        email: 'lan@example.test',
        phoneNumber: '+84900000001',
        missing: { email: null },
        label: 'lan@example.test',
        note: 'Ask lan.nguyen+vip@example.co.vn, or Minh',
        name: 'Lan Nguyen',
        amount: '50000',
      }),
    ).toEqual({
      email: '[hidden]',
      phoneNumber: '[hidden]',
      missing: { email: null },
      label: '[hidden]',
      note: 'Ask [hidden], or Minh',
      name: 'Lan Nguyen',
      amount: '50000',
    });
  });

  it("hides a staff member's email that Core uses as their label in the audit log and the MCP trail", async () => {
    const mcp = await connect();
    for (const name of ['get_audit_log', 'list_mcp_tool_calls']) {
      const answer = await mcp.callTool({ name, arguments: {} });
      expect(answer.isError).toBeFalsy();
      const text = JSON.stringify(answer);
      expect(text).not.toContain('@example.test');
      expect(text).toContain('[hidden]');
    }
  });
});
