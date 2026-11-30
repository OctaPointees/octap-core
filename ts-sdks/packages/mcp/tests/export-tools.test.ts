import { describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { toolsForPersona } from '../src/personas.js';
import { createServer, type CoreClientLike } from '../src/server.js';

async function connect(extra: Record<string, unknown>) {
  const client = { getBalance: vi.fn(), listTransactions: vi.fn(), listMemberVouchers: vi.fn(), ...extra };
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const server = createServer({
    client: client as unknown as CoreClientLike,
    tools: toolsForPersona('BUSINESS_OWNER'),
  });
  const mcp = new Client({ name: 'test', version: '1.0.0' }, { capabilities: {} });
  await server.connect(serverTransport);
  await mcp.connect(clientTransport);
  return mcp;
}

describe('export_csv', () => {
  it('returns a download link, never the file, passing only the filters given', async () => {
    const createExportLink = vi.fn(async () => ({
      dataset: 'transactions',
      url: 'https://api.octap.test/v1/exports/tok/octap-transactions-2026-11-29.csv',
      expiresAt: '2026-11-29T10:05:00.000Z',
      rows: 42,
      extra: 'not whitelisted',
    }));
    const mcp = await connect({ createExportLink });
    const answer = await mcp.callTool({
      name: 'export_csv',
      arguments: { dataset: 'transactions', type: 'REDEEM', from: '2026-11-01T00:00:00+07:00' },
    });
    expect(answer.structuredContent).toEqual({
      dataset: 'transactions',
      url: 'https://api.octap.test/v1/exports/tok/octap-transactions-2026-11-29.csv',
      expiresAt: '2026-11-29T10:05:00.000Z',
      rows: 42,
    });
    expect(createExportLink).toHaveBeenCalledWith(
      { dataset: 'transactions', type: 'REDEEM', from: '2026-11-01T00:00:00+07:00' },
      expect.anything(),
    );
    const tool = (await mcp.listTools()).tools.find((candidate) => candidate.name === 'export_csv');
    expect(tool?.description).toContain('Never read, paste or summarize the file');
  });

  it('is not offered by a client that cannot make links (an API key)', async () => {
    const mcp = await connect({});
    expect((await mcp.listTools()).tools.map((tool) => tool.name)).not.toContain('export_csv');
  });

  it('refuses an unknown dataset before reaching Core', async () => {
    const createExportLink = vi.fn();
    const mcp = await connect({ createExportLink });
    const answer = await mcp.callTool({ name: 'export_csv', arguments: { dataset: 'secrets' } });
    expect(answer.isError).toBe(true);
    expect(createExportLink).not.toHaveBeenCalled();
  });
});
