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

describe('large exports in the background (OCT-402)', () => {
  const tooLarge = Object.assign(new Error('This export has 150000 rows'), {
    statusCode: 400,
    responseBody: { message: 'This export has 150000 rows', error: 'EXPORT_TOO_LARGE', statusCode: 400 },
  });
  const job = {
    id: '6f9619ff-8b86-4011-b42d-00c04fc964ff',
    dataset: 'transactions',
    status: 'QUEUED',
    rows: 150000,
    error: null,
    expiresAt: null,
  };

  it('starts a job when Core says the file is too large to stream, and returns its id, not a link', async () => {
    const createExportLink = vi.fn(async () => {
      throw tooLarge;
    });
    const startExportJob = vi.fn(async () => job);
    const mcp = await connect({
      createExportLink,
      startExportJob,
      getExportJob: vi.fn(),
      createExportJobLink: vi.fn(),
    });
    const answer = await mcp.callTool({ name: 'export_csv', arguments: { dataset: 'transactions' } });
    expect(answer.structuredContent).toEqual({
      dataset: 'transactions',
      rows: 150000,
      jobId: job.id,
      status: 'QUEUED',
    });
    expect(startExportJob).toHaveBeenCalledWith({ dataset: 'transactions' }, expect.anything());
  });

  it('passes any other refusal on, without starting a job', async () => {
    const createExportLink = vi.fn(async () => {
      throw Object.assign(new Error('Only the Owner can export members'), { statusCode: 403, responseBody: {} });
    });
    const startExportJob = vi.fn();
    const mcp = await connect({
      createExportLink,
      startExportJob,
      getExportJob: vi.fn(),
      createExportJobLink: vi.fn(),
    });
    const answer = await mcp.callTool({ name: 'export_csv', arguments: { dataset: 'members' } });
    expect(answer.isError).toBe(true);
    expect(startExportJob).not.toHaveBeenCalled();
  });

  it('get_export says it is still being prepared, then gives the one-time Core link once ready', async () => {
    const getExportJob = vi.fn(async () => job);
    const createExportJobLink = vi.fn(async () => ({
      jobId: job.id,
      url: 'https://api.octap.test/v1/export-jobs/tok',
      expiresAt: '2026-12-02T10:05:00.000Z',
    }));
    const mcp = await connect({
      createExportLink: vi.fn(),
      startExportJob: vi.fn(),
      getExportJob,
      createExportJobLink,
    });
    const waiting = await mcp.callTool({ name: 'get_export', arguments: { jobId: job.id } });
    expect(waiting.structuredContent).toMatchObject({ status: 'QUEUED' });
    expect(waiting.structuredContent).not.toHaveProperty('url');
    expect(createExportJobLink).not.toHaveBeenCalled();

    getExportJob.mockResolvedValueOnce({ ...job, status: 'READY', expiresAt: '2026-12-03T10:00:00.000Z' } as never);
    const ready = await mcp.callTool({ name: 'get_export', arguments: { jobId: job.id } });
    expect(ready.structuredContent).toMatchObject({
      status: 'READY',
      url: 'https://api.octap.test/v1/export-jobs/tok',
      fileExpiresAt: '2026-12-03T10:00:00.000Z',
    });
  });

  it('get_export is not offered by a client without background exports', async () => {
    const mcp = await connect({ createExportLink: vi.fn() });
    const names = (await mcp.listTools()).tools.map((tool) => tool.name);
    expect(names).toContain('export_csv');
    expect(names).not.toContain('get_export');
  });
});
