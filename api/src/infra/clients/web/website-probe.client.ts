import { Injectable } from '@nestjs/common';
import { lookup as dnsLookup, type LookupAddress } from 'node:dns';
import { request } from 'node:https';
import type { IncomingMessage } from 'node:http';
import { BlockList, isIP, type LookupFunction } from 'node:net';

/** How long one page may take, redirects included. */
const TIMEOUT_MS = 8_000;
const MAX_REDIRECTS = 3;
/** The most of a page read: enough to find its text, never a whole download. */
const MAX_BYTES = 512 * 1024;
/**
 * A page with fewer readable characters than this, and no script that could draw more, is treated
 * as empty (a blank page).
 */
const MIN_TEXT = 40;

/**
 * Addresses a business's website can't be: loopback, private, link-local, CGNAT, multicast and the
 * like. Core fetches the URL a person typed, so it must not reach inside its own network.
 */
const BLOCKED = new BlockList();
for (const [network, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
] as const)
  BLOCKED.addSubnet(network, prefix, 'ipv4');
for (const [network, prefix] of [
  ['::', 128],
  ['::1', 128],
  ['64:ff9b::', 96],
  ['fc00::', 7],
  ['fe80::', 10],
  ['ff00::', 8],
] as const)
  BLOCKED.addSubnet(network, prefix, 'ipv6');

export const isPublicAddress = (address: string): boolean => {
  // An IPv4-mapped IPv6 address (`::ffff:10.0.0.1`) is judged as the IPv4 address it carries.
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address);
  if (mapped) return isPublicAddress(mapped[1]);
  const family = isIP(address);
  if (family === 0) return false;
  // `BlockList` would also match an IPv4 address against IPv4-mapped IPv6 rules: there are none here.
  return !BLOCKED.check(address, family === 4 ? 'ipv4' : 'ipv6');
};

/**
 * Resolves like `dns.lookup`, then refuses the connection when any address is not public. It runs at
 * connect time, for every redirect too, so a name that resolves to a public address at a first look
 * and a private one later (DNS rebinding) is still refused.
 */
export const publicOnlyLookup: LookupFunction = (hostname, options, callback) => {
  dnsLookup(hostname, { ...options, all: true }, (error, addresses: LookupAddress[]) => {
    if (error) return callback(error, '', 0);
    const list = Array.isArray(addresses) ? addresses : [];
    if (list.length === 0 || list.some((entry) => !isPublicAddress(entry.address)))
      return callback(Object.assign(new Error('not a public address'), { code: 'ENOTPUBLIC' }), '', 0);
    if ((options as { all?: boolean }).all) return (callback as (e: null, a: LookupAddress[]) => void)(null, list);
    callback(null, list[0].address, list[0].family);
  });
};

/** Second-level labels under a country code that are not a business's own: `com.vn`, `co.uk`. */
const SHARED_SECOND_LEVEL = new Set([
  'com',
  'net',
  'org',
  'edu',
  'gov',
  'co',
  'ac',
  'info',
  'biz',
  'name',
  'pro',
  'int',
  'health',
]);

/**
 * The domain a business registers: the last two labels, or three under a country code's shared
 * second level (`shop.example.com.vn` → `example.com.vn`). An approximation of the public suffix
 * list, enough to tell one business's site from another's.
 */
export function registrableDomain(hostname: string): string {
  const labels = hostname.toLowerCase().replace(/\.$/, '').split('.');
  if (labels.length <= 2) return labels.join('.');
  const [second, top] = labels.slice(-2);
  const keep = top.length === 2 && SHARED_SECOND_LEVEL.has(second) ? 3 : 2;
  return labels.slice(-keep).join('.');
}

/** Whether two `https:` URLs belong to the same business domain. */
export const sameSite = (a: string, b: string): boolean =>
  registrableDomain(new URL(a).hostname) === registrableDomain(new URL(b).hostname);

/** Readable text of an HTML page: scripts, styles and tags removed, whitespace collapsed. */
export function pageText(html: string): string {
  return html
    .replace(/<(script|style|noscript|template)[^>]*>[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&(nbsp|#160);/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

interface PageAnswer {
  status: number;
  location?: string;
  contentType: string;
  body: string;
}

/**
 * Opens a business's website or terms page the way a visitor would, to check it is a real page with
 * content: `https:` only, public addresses only, at most `MAX_REDIRECTS` redirects, `TIMEOUT_MS`
 * in all and `MAX_BYTES` read.
 */
@Injectable()
export class WebsiteProbeClient {
  /** What is wrong with the page at `url`, in words for the person who typed it, or null when it is fine. */
  async problem(url: string, label: string): Promise<string | null> {
    const deadline = Date.now() + TIMEOUT_MS;
    let current = url;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      let parsed: URL;
      try {
        parsed = new URL(current);
      } catch {
        return `${label} redirects to an address that is not valid`;
      }
      if (parsed.protocol !== 'https:') return `${label} must stay on https`;
      if (isIP(parsed.hostname.replace(/^\[|\]$/g, ''))) return `${label} must use a domain name, not an IP address`;
      let answer: PageAnswer;
      try {
        answer = await this.get(parsed, deadline - Date.now());
      } catch (error) {
        const code = (error as { code?: string }).code;
        if (code === 'ENOTPUBLIC') return `${label} must be a public website`;
        if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') return `${label}: the domain does not exist`;
        if (code === 'ETIMEDOUT') return `${label} did not answer in time`;
        return `${label} could not be opened`;
      }
      if (answer.status >= 300 && answer.status < 400 && answer.location) {
        current = new URL(answer.location, parsed).toString();
        continue;
      }
      if (answer.status < 200 || answer.status >= 300) return `${label} answered HTTP ${answer.status}`;
      if (!/^text\/(html|plain)\b|^application\/xhtml\+xml\b/i.test(answer.contentType))
        return `${label} is not a web page`;
      const text = /html/i.test(answer.contentType) ? pageText(answer.body) : answer.body.replace(/\s+/g, ' ').trim();
      // A page that draws itself, or a bot check that reloads it, has little text but a script.
      if (text.length < MIN_TEXT && !/<script\b/i.test(answer.body)) return `${label} has no content`;
      return null;
    }
    return `${label} redirects too many times`;
  }

  private get(url: URL, timeoutMs: number): Promise<PageAnswer> {
    return new Promise((outerResolve, outerReject) => {
      const timedOut = () => Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' });
      if (timeoutMs <= 0) return outerReject(timedOut());
      // `timeout` below is the socket's idle time only: a server sending a byte now and then would
      // keep it open. This ends the request at the deadline, whatever arrives (M6).
      const resolve = (answer: PageAnswer) => {
        clearTimeout(timer);
        outerResolve(answer);
      };
      const reject = (error: unknown) => {
        clearTimeout(timer);
        outerReject(error);
      };
      const req = request(
        url,
        {
          method: 'GET',
          lookup: publicOnlyLookup,
          timeout: timeoutMs,
          headers: { 'user-agent': 'OctaP-site-check/1.0', accept: 'text/html,text/plain;q=0.9,*/*;q=0.1' },
        },
        (res: IncomingMessage) => {
          const status = res.statusCode ?? 0;
          const contentType = String(res.headers['content-type'] ?? '');
          if (status >= 300 && status < 400) {
            res.resume();
            return resolve({ status, location: res.headers.location, contentType, body: '' });
          }
          const chunks: Buffer[] = [];
          let size = 0;
          res.on('data', (chunk: Buffer) => {
            if (size >= MAX_BYTES) return;
            chunks.push(chunk);
            size += chunk.length;
            if (size >= MAX_BYTES) res.destroy();
          });
          const done = () =>
            resolve({ status, contentType, body: Buffer.concat(chunks).subarray(0, MAX_BYTES).toString('utf8') });
          res.on('end', done);
          res.on('close', done);
          res.on('error', (error) => (size > 0 ? done() : reject(error)));
        },
      );
      const timer = setTimeout(() => req.destroy(timedOut()), timeoutMs);
      req.on('timeout', () => req.destroy(timedOut()));
      req.on('error', reject);
      req.end();
    });
  }
}
