import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { beforeEach, describe, expect, it, vi } from 'vitest';

type Reply = { status: number; headers?: Record<string, string>; body?: string; error?: string; hang?: boolean };
const replies = new Map<string, Reply>();
const opened: string[] = [];

vi.mock('node:https', () => ({
  request: (url: URL, _options: unknown, onResponse: (res: unknown) => void) => {
    const req = Object.assign(new EventEmitter(), {
      end: () => {
        const reply = replies.get(url.toString());
        opened.push(url.toString());
        if (!reply || reply.error)
          return queueMicrotask(() => req.emit('error', Object.assign(new Error('fail'), { code: reply?.error })));
        const res = Object.assign(new PassThrough(), { statusCode: reply.status, headers: reply.headers ?? {} });
        onResponse(res);
        // A server that keeps the answer open, sending a little now and then.
        if (reply.hang) return void res.write('<html>');
        res.end(reply.body ?? '');
      },
      destroy: (error?: Error) => req.emit('error', error),
    });
    return req;
  },
}));

const { WebsiteProbeClient, isPublicAddress, pageText, publicOnlyLookup, registrableDomain, sameSite } =
  await import('#infra/clients/web/website-probe.client.js');

const html = (text: string) => ({ status: 200, headers: { 'content-type': 'text/html; charset=utf-8' }, body: text });

describe('WebsiteProbeClient', () => {
  beforeEach(() => {
    replies.clear();
    opened.length = 0;
  });

  it('accepts a page with text, or with a script that draws it, after a redirect', async () => {
    replies.set('https://example.vn/', { status: 301, headers: { location: '/home' } });
    replies.set(
      'https://example.vn/home',
      html(`<html><body><h1>Bánh mì</h1><p>${'Chính sách đổi trả. '.repeat(5)}</p></body></html>`),
    );
    replies.set(
      'https://spa.vn/',
      html('<html><body><div id="root"></div><script src="/app.js"></script></body></html>'),
    );
    const probe = new WebsiteProbeClient();
    await expect(probe.problem('https://example.vn/', 'The website')).resolves.toBeNull();
    expect(opened).toEqual(['https://example.vn/', 'https://example.vn/home']);
    await expect(probe.problem('https://spa.vn/', 'The website')).resolves.toBeNull();
  });

  it('names what is wrong: status, kind, emptiness, redirects, protocol, address and DNS', async () => {
    replies.set('https://gone.vn/', { status: 404 });
    replies.set('https://json.vn/', { status: 200, headers: { 'content-type': 'application/json' }, body: '{}' });
    replies.set('https://blank.vn/', html('<html><body> </body></html>'));
    replies.set('https://loop.vn/', { status: 302, headers: { location: 'https://loop.vn/' } });
    replies.set('https://down.vn/', { status: 302, headers: { location: 'http://down.vn/' } });
    replies.set('https://inside.vn/', { status: 200, error: 'ENOTPUBLIC' });
    replies.set('https://nowhere.vn/', { status: 200, error: 'ENOTFOUND' });
    replies.set('https://slow.vn/', { status: 200, error: 'ETIMEDOUT' });
    replies.set('https://reset.vn/', { status: 200, error: 'ECONNRESET' });
    const probe = new WebsiteProbeClient();
    const cases: Array<[string, string]> = [
      ['https://gone.vn/', 'The page answered HTTP 404'],
      ['https://json.vn/', 'The page is not a web page'],
      ['https://blank.vn/', 'The page has no content'],
      ['https://loop.vn/', 'The page redirects too many times'],
      ['https://down.vn/', 'The page must stay on https'],
      ['https://inside.vn/', 'The page must be a public website'],
      ['https://nowhere.vn/', 'The page: the domain does not exist'],
      ['https://slow.vn/', 'The page did not answer in time'],
      ['https://reset.vn/', 'The page could not be opened'],
      ['https://10.0.0.1/', 'The page must use a domain name, not an IP address'],
    ];
    for (const [url, problem] of cases) await expect(probe.problem(url, 'The page')).resolves.toBe(problem);
  });

  it('allows public addresses only, IPv4-mapped ones judged as IPv4', () => {
    for (const address of ['8.8.8.8', '171.244.232.18', '2001:4860::8888', '::ffff:8.8.8.8'])
      expect(isPublicAddress(address)).toBe(true);
    for (const address of [
      '127.0.0.1',
      '10.1.2.3',
      '172.20.0.1',
      '192.168.1.1',
      '169.254.169.254',
      '100.64.0.1',
      '::1',
      'fd00::1',
      'fe80::1',
      '::ffff:127.0.0.1',
      'not-an-ip',
    ])
      expect(isPublicAddress(address)).toBe(false);
  });

  it('refuses a name that resolves to a private address when connecting', async () => {
    const error = await new Promise<NodeJS.ErrnoException | null>((resolve) =>
      publicOnlyLookup('localhost', {}, (err) => resolve(err)),
    );
    expect(error?.code).toBe('ENOTPUBLIC');
  });

  it('passes public addresses through, one or all', async () => {
    const one = await new Promise<[NodeJS.ErrnoException | null, unknown]>((resolve) =>
      publicOnlyLookup('8.8.8.8', {}, (err, address) => resolve([err, address])),
    );
    expect(one).toEqual([null, '8.8.8.8']);
    const all = await new Promise<[NodeJS.ErrnoException | null, unknown]>((resolve) =>
      publicOnlyLookup('8.8.8.8', { all: true }, (err, addresses) => resolve([err, addresses])),
    );
    expect(all).toEqual([null, [{ address: '8.8.8.8', family: 4 }]]);
  });

  it('gives up on a page that never finishes, at the overall deadline', async () => {
    vi.useFakeTimers();
    try {
      replies.set('https://slow.vn/', { ...html(''), hang: true });
      const answer = new WebsiteProbeClient().problem('https://slow.vn/', 'The website');
      await vi.advanceTimersByTimeAsync(10_000);
      await expect(answer).resolves.toBe('The website did not answer in time');
    } finally {
      vi.useRealTimers();
    }
  });

  it('reads a plain-text page, and stops reading a very large one', async () => {
    replies.set('https://plain.vn/terms', {
      status: 200,
      headers: { 'content-type': 'text/plain' },
      body: 'Điều khoản sử dụng: '.repeat(10),
    });
    replies.set('https://huge.vn/', html(`<p>${'x'.repeat(600 * 1024)}</p>`));
    replies.set('https://short.vn/', { status: 200, headers: { 'content-type': 'text/plain' }, body: 'hi' });
    const probe = new WebsiteProbeClient();
    await expect(probe.problem('https://plain.vn/terms', 'The page')).resolves.toBeNull();
    await expect(probe.problem('https://huge.vn/', 'The page')).resolves.toBeNull();
    await expect(probe.problem('https://short.vn/', 'The page')).resolves.toBe('The page has no content');
  });

  it('tells one business’s domain from another’s, and reads a page’s text', () => {
    expect(registrableDomain('shop.example.com.vn')).toBe('example.com.vn');
    expect(registrableDomain('www.example.vn')).toBe('example.vn');
    expect(registrableDomain('example.vn')).toBe('example.vn');
    expect(sameSite('https://www.example.vn', 'https://help.example.vn/terms')).toBe(true);
    expect(sameSite('https://example.com.vn', 'https://other.com.vn/terms')).toBe(false);
    expect(pageText('<style>p{}</style><p>Xin&nbsp;chào</p><!-- x --><script>alert(1)</script>')).toBe('Xin chào');
  });
});
