import { eq } from 'drizzle-orm';
import { Redis } from 'ioredis';
import { blake2b } from '@noble/hashes/blake2.js';
import { Transaction } from '@mysten/sui/transactions';
import { messageWithIntent } from '@mysten/sui/cryptography';
import { TransactionDataBuilder } from '@mysten/sui/transactions';
import { fromBase64, toBase64 } from '@mysten/sui/utils';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { REDIS_CLIENT } from '#infra/cache/redis.provider.js';
import { createTestApp } from '../support/app.js';
import { resetDb, schema, seedMember, seedOrganization } from '../support/db.js';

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
async function sponsoredBytes(seed: number, gasOwner = `0x${'5'.repeat(64)}`, sender = CUSTOMER) {
  const tx = new Transaction();
  tx.setSender(sender);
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

/** Core has a transaction waiting for `CUSTOMER` at this organization, as reserving one leaves. */
const waiting = (organizationId: string, customer = CUSTOMER) =>
  redis.set(`signer:waiting:${organizationId}:${customer}`, '1', 'EX', 600);

/** A customer's address, `0x…` from one hex digit. */
const customer = (n: number) => `0x${n.toString(16).padStart(64, '0')}`;

/** How many different customers had a refusal counted against this store today. */
const refusals = async (organizationId: string) => {
  const [key] = await redis.keys(`signer:refused-customers:${organizationId}:*`);
  return key ? redis.scard(key) : 0;
};

const alerts = async () =>
  (await ctx.db.select().from(schema.organizationEvents)).filter((event) => event.type === 'signer.refused_repeatedly');

const pending = (
  kind: 'redeem' | 'use',
  digest: string,
  organizationId: string,
  transactionBytes: string,
  extra: Record<string, unknown> = {},
) =>
  redis.set(
    kind === 'redeem' ? `pos-redeem:reserve:${digest}` : `voucher-use:reserve:${digest}`,
    JSON.stringify({ organizationId, transactionBytes, ...extra }),
    'EX',
    600,
  );

async function voucher(organizationId: string, title: string, code: string) {
  const [row] = await ctx.db
    .insert(schema.vouchers)
    .values({ organizationId, code, title, discountType: 'FIXED_AMOUNT', pointsCost: 3000, status: 'ACTIVE' })
    .returning();
  return row;
}

async function held(voucherId: string, organizationCustomerId: string, serialCode: string) {
  const [row] = await ctx.db
    .insert(schema.voucherOwnerships)
    .values({ voucherId, organizationCustomerId, serialCode })
    .returning();
  return row;
}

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
    ...(await redis.keys('signer:refused-customers:*')),
    ...(await redis.keys('signer:waiting:*')),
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

  it('keeps a website an archived organization still lists (T4)', async () => {
    await seedOrganization(ctx.db, { name: 'Old shop', signInOrigins: [SHOP], status: 'ARCHIVED' });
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
    expect(res.body).toEqual({
      signingDigest: toBase64(expected),
      summary: { kind: 'POINTS_REDEMPTION', organizationName: 'Bean Shop', pointsAmount: 0, vouchers: [] },
    });
  });

  it('records when the customer was first asked, for the trace, without ageing the hold', async () => {
    const tx = await sponsoredBytes(12);
    const heldAt = new Date('2026-12-21T10:00:00Z');
    const [command] = await ctx.db
      .insert(schema.operations)
      .values({
        tenantId: orgId,
        commandType: 'CREDIT_POS_REDEEM_RESERVE',
        idempotencyKey: 'order-12',
        status: 'PENDING',
        updatedAt: heldAt,
      })
      .returning();
    await pending('redeem', tx.digest, orgId, tx.base64, { idempotencyKey: 'order-12' });
    const read = async () =>
      (await ctx.db.select().from(schema.operations).where(eq(schema.operations.id, command.id)))[0];

    await approve({ organizationId: orgId, transactionBytes: tx.base64 }).expect(200);
    const first = (await read()).customerAskedAt;
    expect(first).toBeInstanceOf(Date);
    // Asked again (the box reopened): the first time stays, and the hold's age is untouched.
    await approve({ organizationId: orgId, transactionBytes: tx.base64 }).expect(200);
    expect(await read()).toMatchObject({ customerAskedAt: first, updatedAt: heldAt });
  });

  it('describes a points redemption by the points it spends, for the frame to show the customer', async () => {
    const tx = await sponsoredBytes(11);
    await pending('redeem', tx.digest, orgId, tx.base64, { pointsAmount: 1500 });
    const res = await approve({ organizationId: orgId, transactionBytes: tx.base64 }).expect(200);
    expect(res.body.summary).toEqual({
      kind: 'POINTS_REDEMPTION',
      organizationName: 'Bean Shop',
      pointsAmount: 1500,
      vouchers: [],
    });
  });

  it('describes a voucher claim by the voucher it buys and its price in points', async () => {
    const bought = await voucher(orgId, '30,000 VND off', 'SGN30K');
    const tx = await sponsoredBytes(12);
    await pending('redeem', tx.digest, orgId, tx.base64, { pointsAmount: 3000, voucherId: bought.id });
    const res = await approve({ organizationId: orgId, transactionBytes: tx.base64 }).expect(200);
    expect(res.body.summary).toEqual({
      kind: 'VOUCHER_CLAIM',
      organizationName: 'Bean Shop',
      pointsAmount: 3000,
      vouchers: [{ title: '30,000 VND off', code: 'SGN30K' }],
    });
  });

  it('describes a voucher use by each voucher used, in the order Core keeps them', async () => {
    const { memberId } = await seedMember(ctx.db, orgId);
    const coffee = await held((await voucher(orgId, 'Free coffee', 'COFFEE')).id, memberId, 'S-1');
    const ship = await held((await voucher(orgId, 'Free shipping', 'SHIP')).id, memberId, 'S-2');
    const tx = await sponsoredBytes(13);
    await pending('use', tx.digest, orgId, tx.base64, { voucherOwnershipIds: [ship.id, coffee.id] });
    const res = await approve({ organizationId: orgId, transactionBytes: tx.base64 }).expect(200);
    expect(res.body.summary).toEqual({
      kind: 'VOUCHER_USE',
      organizationName: 'Bean Shop',
      pointsAmount: 0,
      vouchers: [
        { title: 'Free shipping', code: 'SHIP' },
        { title: 'Free coffee', code: 'COFFEE' },
      ],
    });
  });

  it("refuses a claim whose voucher it can't name, even one of another organization's, and counts nothing", async () => {
    const foreign = await voucher(otherId, 'Tea for two', 'TEA');
    const tx = await sponsoredBytes(14);
    await waiting(orgId);
    await pending('redeem', tx.digest, orgId, tx.base64, { pointsAmount: 500, voucherId: foreign.id });
    const res = await approve({ organizationId: orgId, transactionBytes: tx.base64, origin: SHOP }).expect(409);
    expect(res.body.message).toBe('OctaP could not describe this transaction, so it was not signed. Try again.');
    expect(res.body).not.toHaveProperty('signingDigest');
    expect(await refusals(orgId)).toBe(0);
  });

  it('refuses a use when one of its vouchers is missing: the customer sees every voucher or signs nothing', async () => {
    const { memberId } = await seedMember(ctx.db, orgId);
    const coffee = await held((await voucher(orgId, 'Free coffee', 'COFFEE')).id, memberId, 'S-9');
    const tx = await sponsoredBytes(15);
    await pending('use', tx.digest, orgId, tx.base64, {
      voucherOwnershipIds: [coffee.id, '00000000-0000-4000-8000-000000000099'],
    });
    await approve({ organizationId: orgId, transactionBytes: tx.base64 }).expect(409);
  });

  it('refuses a use that names no voucher at all', async () => {
    const tx = await sponsoredBytes(16);
    await pending('use', tx.digest, orgId, tx.base64, { voucherOwnershipIds: [] });
    await approve({ organizationId: orgId, transactionBytes: tx.base64 }).expect(409);
  });

  it('approves a voucher use Core sponsored for this organization', async () => {
    const { memberId } = await seedMember(ctx.db, orgId);
    const used = await held((await voucher(orgId, 'Free coffee', 'COFFEE-2')).id, memberId, 'S-2');
    const tx = await sponsoredBytes(2);
    await pending('use', tx.digest, orgId, tx.base64, { voucherOwnershipIds: [used.id] });
    await approve({ organizationId: orgId, transactionBytes: tx.base64 }).expect(200);
  });

  it("refuses another organization's transaction, without naming it", async () => {
    const tx = await sponsoredBytes(3);
    await pending('redeem', tx.digest, otherId, tx.base64);
    const res = await approve({ organizationId: orgId, transactionBytes: tx.base64, origin: SHOP }).expect(403);
    expect(res.body.message).toBe('OctaP did not prepare this transaction for this store.');
    expect(res.body.message).not.toContain('Tea House');
  });

  it('refuses the same call with the store paying gas for itself instead of OctaP (T9)', async () => {
    const sponsored = await sponsoredBytes(4);
    await pending('redeem', sponsored.digest, orgId, sponsored.base64);
    const selfPaid = await sponsoredBytes(4, `0x${'b'.repeat(64)}`);
    await approve({ organizationId: orgId, transactionBytes: selfPaid.base64 }).expect(403);
    // The sponsored one, waiting under its own digest, is still approved.
    await approve({ organizationId: orgId, transactionBytes: sponsored.base64 }).expect(200);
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
    await waiting(orgId);
    await approve({ organizationId: 'nope', transactionBytes: 'AAAA' }).expect(400);
    await approve({ organizationId: orgId }).expect(400);
    await approve({ organizationId: orgId, transactionBytes: '***' }).expect(400);
    await approve({ organizationId: orgId, transactionBytes: 'A'.repeat(70_000) }).expect(400);
    expect(await redis.keys('signer:refused-customers:*')).toEqual([]);
  });
});

/**
 * T5: the approve route is public, so a refusal counts against a store only when the store's own
 * page had a waiting customer sign something else: the frame asked from one of the store's websites,
 * and Core has a transaction waiting for that same customer there.
 */
describe('counting refusals against a store', () => {
  it("counts a different transaction the store's website asked to sign while Core waits for that customer", async () => {
    await waiting(orgId);
    const tx = await sponsoredBytes(20);
    await approve({ organizationId: orgId, transactionBytes: tx.base64, origin: SHOP }).expect(403);
    expect(await refusals(orgId)).toBe(1);
  });

  it('counts nothing for a made-up transaction while no customer is waiting', async () => {
    const tx = await sponsoredBytes(21);
    for (let i = 0; i < 6; i++)
      await approve({ organizationId: orgId, transactionBytes: tx.base64, origin: SHOP }).expect(403);
    expect(await refusals(orgId)).toBe(0);
    expect(await alerts()).toEqual([]);
  });

  it("counts nothing without one of the store's own websites", async () => {
    await waiting(orgId);
    const tx = await sponsoredBytes(22);
    await approve({ organizationId: orgId, transactionBytes: tx.base64 }).expect(403);
    await approve({ organizationId: orgId, transactionBytes: tx.base64, origin: OTHER }).expect(403);
    await approve({ organizationId: orgId, transactionBytes: tx.base64, origin: 42 }).expect(403);
    expect(await refusals(orgId)).toBe(0);
  });

  it('counts nothing while the customer waits at another store', async () => {
    await waiting(otherId);
    const tx = await sponsoredBytes(23);
    await approve({ organizationId: orgId, transactionBytes: tx.base64, origin: SHOP }).expect(403);
    expect(await refusals(orgId)).toBe(0);
  });

  it('counts one customer once a day, however often, so one signed-in customer cannot raise the alert', async () => {
    await waiting(orgId);
    for (let i = 0; i < 7; i++) {
      const tx = await sponsoredBytes(30 + i);
      await approve({ organizationId: orgId, transactionBytes: tx.base64, origin: SHOP }).expect(403);
    }
    expect(await refusals(orgId)).toBe(1);
    expect(await alerts()).toEqual([]);
  });

  it('tells System Admins when a fifth different customer is refused in a day, once', async () => {
    for (let i = 1; i <= 7; i++) {
      await waiting(orgId, customer(i));
      const tx = await sponsoredBytes(50 + i, undefined, customer(i));
      await approve({ organizationId: orgId, transactionBytes: tx.base64, origin: SHOP }).expect(403);
      await approve({ organizationId: orgId, transactionBytes: tx.base64, origin: SHOP }).expect(403);
    }
    expect(await refusals(orgId)).toBe(7);
    const sent = await alerts();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      organizationId: orgId,
      payload: { day: new Date().toISOString().slice(0, 10), customers: 5 },
    });
  });

  it('keeps counting on a day the previous release already counted refusals under its own key', async () => {
    // The previous release kept a plain number per store and day; the set must not collide with it.
    const today = new Date().toISOString().slice(0, 10);
    await redis.set(`signer:refused:${orgId}:${today}`, '3', 'EX', 600);
    await waiting(orgId);
    const tx = await sponsoredBytes(60);
    await approve({ organizationId: orgId, transactionBytes: tx.base64, origin: SHOP }).expect(403);
    expect(await refusals(orgId)).toBe(1);
  });

  it('never counts a signature it approves', async () => {
    await waiting(orgId);
    const tx = await sponsoredBytes(40);
    await pending('redeem', tx.digest, orgId, tx.base64);
    await approve({ organizationId: orgId, transactionBytes: tx.base64, origin: SHOP }).expect(200);
    expect(await refusals(orgId)).toBe(0);
  });
});
