import { afterEach, describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport, McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';
import { consoleCoreClient } from '../src/console-client.js';
import { currentToolCall, namingToolCalls, runToolCall } from '../src/tool-kit.js';

describe('namingToolCalls (OCT-296)', () => {
  it('names every call of a tool registered directly on the server, with a new id each time', async () => {
    const server = namingToolCalls(new McpServer({ name: 'test', version: '0.0.0' }));
    // Registered without registerRead, like a write tool: it must still name its call.
    server.registerTool('confirm_change', { inputSchema: z.object({}) }, async () => ({
      content: [{ type: 'text' as const, text: JSON.stringify(currentToolCall() ?? null) }],
    }));
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'test', version: '0.0.0' }, { capabilities: {} });
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    try {
      const callOnce = async () => {
        const result = await client.callTool({ name: 'confirm_change', arguments: {} });
        return JSON.parse((result.content as { text: string }[])[0].text) as { tool: string; id: string };
      };
      const first = await callOnce();
      const second = await callOnce();
      expect(first.tool).toBe('confirm_change');
      expect(first.id).toMatch(/^[0-9a-f-]{36}$/);
      expect(second.id).not.toBe(first.id);
      expect(currentToolCall()).toBeUndefined();
    } finally {
      await client.close();
      await server.close();
    }
  });
});

describe('consoleCoreClient names the tool call on writes too (OCT-296)', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('sends the tool and call id when preparing, confirming and exporting', async () => {
    const sent: Array<{
      url: string;
      method: string;
      tool: string | null;
      call: string | null;
      confirmation: string | null;
    }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const headers = new Headers(init?.headers);
        sent.push({
          url: String(input),
          method: init?.method ?? 'GET',
          tool: headers.get('x-octap-mcp-tool'),
          call: headers.get('x-octap-mcp-call'),
          confirmation: headers.get('x-mcp-confirmation'),
        });
        return Response.json({});
      }),
    );
    const core = consoleCoreClient('https://core.test', 'octap_mcp_token', 'org-1');
    const path = core.organizationPath('/vouchers');

    await runToolCall('create_voucher', () =>
      core.prepareChange({ method: 'POST', path, body: { code: 'A' }, summary: 'Create A' }),
    );
    await runToolCall('confirm_change', () =>
      core.applyChange({ confirmationId: 'c1', method: 'POST', path, body: { code: 'A' } } as never),
    );
    await runToolCall('export_csv', () => core.startExportJob({} as never));
    // Outside a tool call (the token check), no call is named.
    await core.prepareChange({ method: 'POST', path, body: {}, summary: '' });

    expect(sent.map(({ method, tool, confirmation }) => ({ method, tool, confirmation }))).toEqual([
      { method: 'POST', tool: 'create_voucher', confirmation: null },
      { method: 'POST', tool: 'confirm_change', confirmation: 'c1' },
      { method: 'POST', tool: 'export_csv', confirmation: null },
      { method: 'POST', tool: null, confirmation: null },
    ]);
    expect(sent[0].call).toMatch(/^[0-9a-f-]{36}$/);
    expect(sent[1].call).toMatch(/^[0-9a-f-]{36}$/);
    expect(sent[1].call).not.toBe(sent[0].call);
    expect(sent[3].call).toBeNull();
  });
});
