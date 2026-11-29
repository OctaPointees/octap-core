import { describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport, McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';
import { currentToolCall, namingToolCalls } from '../src/tool-kit.js';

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
