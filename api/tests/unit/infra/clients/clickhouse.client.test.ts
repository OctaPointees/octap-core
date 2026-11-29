import { afterEach, describe, expect, it, vi } from 'vitest';
import { ClickHouseClient, ClickHouseError } from '#infra/clients/clickhouse/clickhouse.client.js';

function mockFetch(responses: Array<{ status?: number; body?: string }>) {
  const fetch = vi.fn(async () => {
    const next = responses.shift() ?? {};
    return new Response(next.body ?? '', { status: next.status ?? 200 });
  });
  vi.stubGlobal('fetch', fetch);
  return fetch;
}
const call = (fetch: ReturnType<typeof mockFetch>, n = 0) => {
  const [url, init] = fetch.mock.calls[n] as unknown as [URL, RequestInit];
  return { url, init, headers: init.headers as Record<string, string> };
};

afterEach(() => vi.unstubAllGlobals());

describe('ClickHouseClient', () => {
  it('binds values as parameters, never in the statement, and reads JSONEachRow rows', async () => {
    const fetch = mockFetch([{ body: '{"n":1}\n{"n":2}\n' }]);
    const client = new ClickHouseClient({ url: 'http://ch:8123', database: 'db', user: 'u', password: 'p' });
    const rows = await client.query<{ n: number }>('SELECT n FROM t WHERE org = {org:UUID}', { org: "x' OR 1=1" });
    expect(rows).toEqual([{ n: 1 }, { n: 2 }]);
    const { url, init, headers } = call(fetch);
    expect(url.searchParams.get('database')).toBe('db');
    expect(url.searchParams.get('param_org')).toBe("x' OR 1=1");
    expect(init.body).toBe('SELECT n FROM t WHERE org = {org:UUID}\nFORMAT JSONEachRow');
    expect(headers).toEqual({ 'X-ClickHouse-User': 'u', 'X-ClickHouse-Key': 'p' });
  });

  it('sends a user and password from the URL as headers, not in the URL', async () => {
    const fetch = mockFetch([{}, {}]);
    await new ClickHouseClient({ url: 'http://us%40er:p%3Ass@ch:8123', database: 'db' }).command('SELECT 1');
    const { url, headers } = call(fetch);
    expect(url.username).toBe('');
    expect(url.password).toBe('');
    expect(headers).toEqual({ 'X-ClickHouse-User': 'us@er', 'X-ClickHouse-Key': 'p:ss' });
    await new ClickHouseClient({ url: 'http://ch:8123', database: 'db' }).command('SELECT 1');
    expect(call(fetch, 1).headers).toEqual({});
  });

  it('inserts rows as JSONEachRow with the statement in the URL, and sends nothing for none', async () => {
    const fetch = mockFetch([{}]);
    const client = new ClickHouseClient({ url: 'http://ch:8123', database: 'db' });
    await client.insert('members', []);
    expect(fetch).not.toHaveBeenCalled();
    await client.insert('members', [{ id: 'a' }, { id: 'b' }]);
    const { url, init } = call(fetch);
    expect(url.searchParams.get('query')).toBe('INSERT INTO members FORMAT JSONEachRow');
    expect(init.body).toBe('{"id":"a"}\n{"id":"b"}');
    await expect(client.insert('members; DROP TABLE x', [{ id: 'a' }])).rejects.toThrow(ClickHouseError);
  });

  it('runs a statement without the database when asked (creating the database itself)', async () => {
    const fetch = mockFetch([{}]);
    await new ClickHouseClient({ url: 'http://ch:8123', database: 'db' }).command('CREATE DATABASE db', {}, true);
    expect(call(fetch).url.searchParams.has('database')).toBe(false);
  });

  it('fails with ClickHouseError on an error answer or no answer', async () => {
    mockFetch([{ status: 500, body: 'Code: 60. Table missing' }]);
    const client = new ClickHouseClient({ url: 'http://ch:8123', database: 'db', timeoutMs: 50 });
    await expect(client.query('SELECT 1')).rejects.toMatchObject({ status: 500, message: /Table missing/ });
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new Error('ECONNREFUSED');
      }),
    );
    await expect(client.query('SELECT 1')).rejects.toThrow(/unreachable: ECONNREFUSED/);
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw 'down';
      }),
    );
    await expect(client.query('SELECT 1')).rejects.toThrow(/unreachable: down/);
  });
});
