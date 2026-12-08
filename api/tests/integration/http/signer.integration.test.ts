import { Redis } from 'ioredis';
import { blake2b } from '@noble/hashes/blake2.js';
import { Transaction } from '@mysten/sui/transactions';
import { messageWithIntent } from '@mysten/sui/cryptography';
import { TransactionDataBuilder } from '@mysten/sui/transactions';
import { fromBase64, toBase64 } from '@mysten/sui/utils';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { REDIS_CLIENT } from '#infra/cache/redis.provider.js';
import { createTestApp } from '../support/app.js';
import { resetDb, seedOrganization } from '../support/db.js';

/**
 * The Core-hosted signing frame (trust.md §9.3, decided 2026-12-09): only the organization's own
 * websites may embed it, and it signs only a transaction Core built and sponsored for that
 * organization, still waiting for the customer's signature.
 */
const SHOP = 'https://shop.example';
const OTHER = 'https://tea.example';
const CUSTOMER = `0x${'c'.repeat(64)}`;

let ctx: Awaited<ReturnType<typeof createTestApp>>;
let redis: Redis;
let orgId: string;
let otherId: string;

/** Sponsored-shaped bytes: the customer sends, OctaP's sponsor pays. Built offline. */
async function sponsoredBytes(seed: number, gasOwner = `0x${'5'.repeat(64)}`) {
  const tx = new Transaction();
  tx.setSender(CUSTOMER);
  tx.setGasOwner(gasOwner);
  tx.setGasPrice(1000);
  tx.setGasBudget(10_000_000);
  tx.setGasPayment([{ objectId: `0x${'9'.repeat(64)}`, version: '1', digest: '11111111111111111111111111111111' }]);
  tx.moveCall({
    target: `0x${'a'.repeat(64)}::credit_account::redeem`,
    arguments: [
      tx.sharedObjectRef({
        objectId: `0x${seed.toString(16).padStart(64, '0')}`,
        initialSharedVersion: 1,
        mutable: true,
      }),
    ],
  });
  const bytes = await tx.build();
  return { base64: toBase64(bytes), digest: TransactionDataBuilder.getDigestFromBytes(bytes) };
}

const pending = (kind: 'redeem' | 'use', digest: string, organizationId: string, transactionBytes: string) =>
  redis.set(
    kind === 'redeem' ? `pos-redeem:reserve:${digest}` : `voucher-use:reserve:${digest}`,
    JSON.stringify({ organizationId, transactionBytes }),
    'EX',
    600,
  );

const approve = (body: unknown) =>
  ctx
    .http()
    .post('/v1/identity/signer/approve')
    .send(body as object);

beforeAll(async () => {
  ctx = await createTestApp();
  redis = ctx.app.get<Redis>(REDIS_CLIENT);
  if (redis.status !== 'ready') await new Promise((ready) => redis.once('ready', ready));
});

beforeEach(async () => {
  await resetDb(ctx.db);
  const keys = [
    ...(await redis.keys('pos-redeem:reserve:*')),
    ...(await redis.keys('voucher-use:reserve:*')),
    ...(await redis.keys('signer:refused:*')),
  ];
  if (keys.length) await redis.del(...keys);
  orgId = (await seedOrganization(ctx.db, { name: 'Bean Shop', signInOrigins: [SHOP, 'http://localhost:3000'] })).id;
  otherId = (await seedOrganization(ctx.db, { name: 'Tea House', signInOrigins: [OTHER] })).id;
});

afterAll(async () => {
  await ctx.close();
});

describe('the signing frame page', () => {
  const page = (organizationId: string) => ctx.http().get(`/v1/identity/signer?organizationId=${organizationId}`);

  it("may be framed by the organization's own websites only, under a strict policy", async () => {
    const res = await page(orgId).expect(200);
    const csp = res.headers['content-security-policy'] as string;
    expect(csp).toContain(`frame-ancestors ${SHOP} http://localhost:3000;`);
    expect(csp).not.toContain(OTHER);
    expect(csp).toContain("default-src 'none'");
    expect(csp).toMatch(/script-src 'nonce-[A-Za-z0-9+/_=-]{16,}'/);
    expect(csp).toContain("connect-src 'self'");
    expect(csp).not.toMatch(/unsafe-inline|unsafe-eval|\*/);
    expect(res.headers['x-frame-options']).toBeUndefined();
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.headers['referrer-policy']).toBe('no-referrer');
    // No outside script, and the one inline script carries this response's nonce.
    expect(res.text).not.toMatch(/<script[^>]+src=/);
    const nonce = /'nonce-([^']+)'/.exec(csp)![1];
    expect(res.text).toContain(`<script nonce="${nonce}">`);
    expect(res.text).toContain(JSON.stringify([SHOP, 'http://localhost:3000']));
    // The one script is whole JavaScript, as a browser will run it.
    const script = /<script nonce="[^"]+">([\s\S]*)<\/script>/.exec(res.text)![1];
    expect(() => new Function(script)).not.toThrow();
  });

  it('may be framed by nobody for an unknown, closed or website-less organization', async () => {
    const closed = (
      await seedOrganization(ctx.db, { name: 'Closed', signInOrigins: ['https://closed.example'], status: 'SUSPENDED' })
    ).id;
    const bare = (await seedOrganization(ctx.db, { name: 'Bare' })).id;
    for (const id of ['00000000-0000-4000-8000-000000000000', closed, bare, 'not-a-uuid']) {
      const res = await page(id);
      expect(res.status).toBe(404);
      expect(res.headers['content-security-policy']).toContain("frame-ancestors 'none'");
      expect(res.text).not.toContain('<script');
    }
  });

  it("keeps a developer's own machine for every organization that lists it", async () => {
    await seedOrganization(ctx.db, { name: 'Copycat', signInOrigins: ['http://localhost:3000'] });
    const csp = (await page(orgId).expect(200)).headers['content-security-policy'] as string;
    expect(csp).toContain(`frame-ancestors ${SHOP} http://localhost:3000;`);
  });

  it('leaves out a website two organizations list, until one of them removes it', async () => {
    await seedOrganization(ctx.db, { name: 'Copycat', signInOrigins: [SHOP] });
    const csp = (await page(orgId).expect(200)).headers['content-security-policy'] as string;
    expect(csp).toContain('frame-ancestors http://localhost:3000;');
    expect(csp).not.toContain(SHOP);
  });
});

describe('approving a signature', () => {
  it('approves a redemption Core sponsored for this organization, with the exact message to sign', async () => {
    const tx = await sponsoredBytes(1);
    await pending('redeem', tx.digest, orgId, tx.base64);
    const res = await approve({ organizationId: orgId, transactionBytes: tx.base64 }).expect(200);
    const expected = blake2b(messageWithIntent('TransactionData', fromBase64(tx.base64)), { dkLen: 32 });
    expect(res.body).toEqual({ signingDigest: toBase64(expected) });
  });

  it('approves a voucher use Core sponsored for this organization', async () => {
    const tx = await sponsoredBytes(2);
    await pending('use', tx.digest, orgId, tx.base64);
    await approve({ organizationId: orgId, transactionBytes: tx.base64 }).expect(200);
  });

  it("refuses another organization's transaction, and counts the refusal", async () => {
    const tx = await sponsoredBytes(3);
    await pending('redeem', tx.digest, otherId, tx.base64);
    const res = await approve({ organizationId: orgId, transactionBytes: tx.base64 }).expect(403);
    expect(res.body.message).toBe('OctaP did not prepare this transaction for this store.');
    expect(res.body.message).not.toContain('Tea House');
    const [key] = await redis.keys(`signer:refused:${orgId}:*`);
    expect(await redis.get(key)).toBe('1');
  });

  it('refuses a transaction Core never sponsored, such as one the store pays gas for itself', async () => {
    const tx = await sponsoredBytes(4, `0x${'b'.repeat(64)}`);
    await approve({ organizationId: orgId, transactionBytes: tx.base64 }).expect(403);
  });

  it('refuses bytes that differ from what Core sponsored under that digest', async () => {
    const tx = await sponsoredBytes(5);
    const other = await sponsoredBytes(6);
    await pending('redeem', tx.digest, orgId, other.base64);
    await approve({ organizationId: orgId, transactionBytes: tx.base64 }).expect(403);
  });

  it('refuses once the transaction is no longer waiting for a signature', async () => {
    const tx = await sponsoredBytes(7);
    await pending('redeem', tx.digest, orgId, tx.base64);
    await redis.del(`pos-redeem:reserve:${tx.digest}`);
    await approve({ organizationId: orgId, transactionBytes: tx.base64 }).expect(403);
  });

  it('rejects malformed requests without counting them against a store', async () => {
    await approve({ organizationId: 'nope', transactionBytes: 'AAAA' }).expect(400);
    await approve({ organizationId: orgId }).expect(400);
    await approve({ organizationId: orgId, transactionBytes: '***' }).expect(400);
    await approve({ organizationId: orgId, transactionBytes: 'A'.repeat(70_000) }).expect(400);
    expect(await redis.keys('signer:refused:*')).toEqual([]);
  });
});
