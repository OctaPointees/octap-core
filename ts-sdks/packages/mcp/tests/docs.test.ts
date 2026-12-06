import { readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { docPages, docsRoot, docUrl, searchDocs } from '../src/docs.js';
import { toolsForPersona, promptsForPersona } from '../src/personas.js';
import { createServer, integrateSdkText, type CoreClientLike, type ToolName } from '../src/server.js';

const SITE_PAGES = fileURLToPath(new URL('../../../docs/src/content/docs/', import.meta.url));

function sitePages(dir = SITE_PAGES, prefix = ''): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory()
      ? sitePages(`${dir}/${entry.name}`, `${prefix}${entry.name}/`)
      : /\.mdx?$/.test(entry.name)
        ? [`${prefix}${entry.name.replace(/\.mdx?$/, '')}`]
        : [],
  );
}

const client = {
  getBalance: vi.fn(),
  listTransactions: vi.fn(),
  listMemberVouchers: vi.fn(),
  listApiKeys: vi.fn(),
  searchRequestLogs: vi.fn(),
  getRequestLog: vi.fn(),
  getApiErrors: vi.fn(),
  consoleProgram: vi.fn(),
  consoleWebhookEndpoints: vi.fn(),
  consoleWebhookDeliveries: vi.fn(),
} as unknown as CoreClientLike;

async function connect(options: Parameters<typeof createServer>[0] = {}) {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const server = createServer({ client, ...options });
  const mcp = new Client({ name: 'test', version: '1.0.0' }, { capabilities: {} });
  await server.connect(serverTransport);
  await mcp.connect(clientTransport);
  return mcp;
}

const structured = (outcome: Awaited<ReturnType<Client['callTool']>>) =>
  outcome.structuredContent as Record<string, unknown>;

describe('developer docs in MCP (OCT-433)', () => {
  it('serves every page the docs site is built from, in English and Vietnamese', () => {
    expect(docsRoot()).not.toBeNull();
    const served = docPages().map((page) => `${page.locale === 'vi' ? 'vi/' : ''}${page.path || 'index'}`);
    expect(served.sort()).toEqual(sitePages().sort());
    for (const page of docPages()) {
      expect(page.title, page.path).not.toBe('');
      expect(page.content, page.path).not.toMatch(/^---/);
    }
  });

  it('builds the site URL of a page', () => {
    expect(docUrl('guides/receive-webhooks', 'en')).toBe('https://docs.octap.biz/guides/receive-webhooks/');
    expect(docUrl('guides/receive-webhooks', 'vi')).toBe('https://docs.octap.biz/vi/guides/receive-webhooks/');
    expect(docUrl('', 'en')).toBe('https://docs.octap.biz/');
  });

  it('ranks the page a setup question is about first', () => {
    const top = (query: string) => searchDocs(docPages(), query, 'en', 3)[0]?.path;
    expect(top('receive webhooks')).toBe('guides/receive-webhooks');
    expect(top('install the SDK')).toBe('get-started/installation');
    expect(top('API key scopes')).toBe('concepts/api-keys-and-scopes');
    expect(searchDocs(docPages(), '?? !!', 'en', 5)).toEqual([]);
  });

  it('links the integration checklist only to pages that exist', () => {
    const paths = new Set(docPages().map((page) => page.path));
    const text = integrateSdkText(new Set<ToolName>(['send_test_webhook', 'get_budget']));
    const linked = [...text.matchAll(/(?:concepts|get-started|guides|reference)\/[a-z/-]+[a-z]/g)].map((m) => m[0]);
    expect(linked.length).toBeGreaterThan(5);
    for (const path of linked) expect(paths.has(path), path).toBe(true);
  });

  it('searches and reads pages through the tools, with their url', async () => {
    const mcp = await connect();
    const found = structured(
      await mcp.callTool({ name: 'search_docs', arguments: { query: 'verify webhook signature' } }),
    );
    const results = found.results as Array<{ path: string; url: string; excerpt: string }>;
    // The guide and the SDK reference both explain the check; either may come first.
    expect(results.slice(0, 2).map((result) => result.path)).toEqual(
      expect.arrayContaining(['guides/receive-webhooks', 'reference/node/webhooks']),
    );
    expect(results.find((result) => result.path === 'guides/receive-webhooks')).toMatchObject({
      url: 'https://docs.octap.biz/guides/receive-webhooks/',
      excerpt: expect.stringMatching(/\S/),
    });

    const page = structured(await mcp.callTool({ name: 'read_doc', arguments: { path: 'guides/receive-webhooks' } }));
    expect(page).toMatchObject({ locale: 'en', title: 'Receive webhooks' });
    expect(page.content).toContain('## 1. Register an endpoint');

    const vietnamese = structured(
      await mcp.callTool({ name: 'read_doc', arguments: { path: '/guides/receive-webhooks/', locale: 'vi' } }),
    );
    expect(vietnamese).toMatchObject({ locale: 'vi', url: 'https://docs.octap.biz/vi/guides/receive-webhooks/' });

    // The resource names work as paths too: `index` is the home page, a `vi/` prefix picks Vietnamese.
    const home = structured(await mcp.callTool({ name: 'read_doc', arguments: { path: 'index' } }));
    expect(home).toMatchObject({ path: '', locale: 'en', url: 'https://docs.octap.biz/' });
    const prefixed = structured(
      await mcp.callTool({ name: 'read_doc', arguments: { path: 'vi/guides/receive-webhooks' } }),
    );
    expect(prefixed).toMatchObject({ locale: 'vi', path: 'guides/receive-webhooks' });
    const homeVi = structured(await mcp.callTool({ name: 'read_doc', arguments: { path: 'vi/index' } }));
    expect(homeVi).toMatchObject({ path: '', locale: 'vi' });

    const missing = await mcp.callTool({ name: 'read_doc', arguments: { path: 'guides/nope' } });
    expect(missing.isError).toBe(true);
    expect(JSON.stringify(missing.content)).toContain('search_docs');
    await mcp.close();
  });

  it('offers each page as a resource', async () => {
    const mcp = await connect();
    const uris = (await mcp.listResources()).resources.map((resource) => resource.uri);
    expect(uris).toContain('octap://docs/guides/receive-webhooks');
    expect(uris).toContain('octap://docs/vi/guides/receive-webhooks');
    expect(uris).toContain('octap://docs/index');
    const read = await mcp.readResource({ uri: 'octap://docs/get-started/installation' });
    expect(read.contents[0]).toMatchObject({ mimeType: 'text/markdown' });
    expect((read.contents[0] as { text: string }).text).toMatch(/^# /);
    await mcp.close();
  });

  it('offers no docs tool or page when the session does not allow them', async () => {
    const mcp = await connect({ tools: ['get_member_balance'] });
    expect((await mcp.listTools()).tools.map((tool) => tool.name)).toEqual(['get_member_balance']);
    expect((await mcp.listResources().catch(() => ({ resources: [] }))).resources).toEqual([]);
    await mcp.close();
  });
});

describe('integrate_sdk prompt (OCT-433)', () => {
  it('is offered to both personas, and asks for a test delivery only with write access', async () => {
    for (const persona of ['BUSINESS_OWNER', 'BUSINESS_DEVELOPER'])
      expect(promptsForPersona(persona)).toContain('integrate_sdk');

    const reader = await connect({
      tools: toolsForPersona('BUSINESS_DEVELOPER'),
      prompts: promptsForPersona('BUSINESS_DEVELOPER'),
    });
    const prompt = await reader.getPrompt({ name: 'integrate_sdk', arguments: {} });
    const text = (prompt.messages[0].content as { text: string }).text;
    expect(text).toContain('list_api_keys');
    expect(text).toContain('an Owner registers it');
    expect(text).toContain('read_doc');
    expect(text).not.toContain('send_test_webhook');
    await reader.close();

    expect(integrateSdkText(new Set<ToolName>(['send_test_webhook']))).toContain(
      'send_test_webhook (only once I agree)',
    );
  });

  it('is not offered without the tools it checks with', async () => {
    const mcp = await connect({ tools: ['read_doc', 'list_api_keys'] });
    const prompts = await mcp.listPrompts().catch(() => ({ prompts: [] as { name: string }[] }));
    expect(prompts.prompts.map((prompt) => prompt.name)).not.toContain('integrate_sdk');
    await mcp.close();
  });
});
