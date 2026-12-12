import { randomUUID } from 'node:crypto';
import { UnauthorizedException } from '@nestjs/common';
import { eq, sql } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { RewardsRepository } from '#infra/db/repositories/rewards.repository.js';
import { createTestApp } from '../support/app.js';
import {
  insertLoyaltyTransaction,
  resetDb,
  schema,
  seedCredential,
  seedMember,
  seedOrganization,
  seedProgram,
  setOwnership,
} from '../support/db.js';

/**
 * One voucher, many copies: the copies members hold of one voucher (`GET …/vouchers/:id/copies`) and
 * how many there are by status (`copyCounts` on the catalog). Plan: planning/2026-12-08_voucher.md §5.
 */
const ACTORS = ['owner', 'developer', 'stranger', 'outsider'] as const;
type Actor = (typeof ACTORS)[number];
const DAY = 24 * 60 * 60 * 1000;

let ctx: Awaited<ReturnType<typeof createTestApp>>;
let orgId: string;
let otherOrgId: string;
let alice: string;
let bob: string;
let stranger: string;
let writer: { authorization: string };
let reader: { authorization: string };
let writeOnly: { authorization: string };
let otherReader: { authorization: string };
let keys = 0;

const google = {
  verify: async (token: string) => {
    if (!(ACTORS as readonly string[]).includes(token)) throw new UnauthorizedException();
    return {
      subject: token,
      email: `${token}@example.com`,
      fullName: token,
      avatarUrl: null,
      expiresAt: Math.floor(Date.now() / 1000) + 3600,
    };
  },
};
const as = (actor: Actor) => ({ Authorization: `Bearer ${actor}` });
const consoleCopies = (actor: Actor, voucherId: string, org = orgId) =>
  ctx.http().get(`/v1/console/organizations/${org}/vouchers/${voucherId}/copies`).set(as(actor));
const keyCopies = (voucherId: string, auth: { authorization: string } = reader) =>
  ctx.http().get(`/v1/rewards/vouchers/${voucherId}/copies`).set(auth);
const repo = () => ctx.app.get(RewardsRepository);

/** A published voucher of the organization, made with its API key as a merchant would. */
async function voucher(body: Record<string, unknown> = {}) {
  const { body: created } = await ctx
    .http()
    .post('/v1/rewards/vouchers')
    .set(writer)
    .send({ code: `C-${randomUUID().slice(0, 8)}`, title: 'Free coffee', discountType: 'FREE_ITEM', ...body })
    .expect(201);
  await repo().markVoucherPublished(created.id, `0xterms-${created.id}`);
  return created as { id: string; code: string };
}

/** A catalog row written straight to the database, for seeding copies in exact states. */
async function rawVoucher(organizationId = orgId, pointsCost = 50) {
  const [row] = await ctx.db
    .insert(schema.vouchers)
    .values({ organizationId, code: `R-${randomUUID().slice(0, 8)}`, title: 'Seeded', pointsCost, status: 'ACTIVE' })
    .returning();
  return row;
}

/** A copy in an exact state, as the flows leave it. */
async function copy(
  voucherId: string,
  memberId: string,
  values: Partial<typeof schema.voucherOwnerships.$inferInsert> = {},
) {
  const [row] = await ctx.db
    .insert(schema.voucherOwnerships)
    .values({
      voucherId,
      organizationCustomerId: memberId,
      serialCode: `S-${randomUUID().slice(0, 8).toUpperCase()}`,
      status: 'AVAILABLE',
      ...values,
    })
    .returning();
  return row;
}

const command = (values: Partial<typeof schema.operations.$inferInsert>) =>
  ctx.db.insert(schema.operations).values({
    tenantId: orgId,
    idempotencyKey: `key-${randomUUID()}`,
    commandType: 'VOUCHER_GRANT',
    status: 'PENDING',
    ...values,
  });

/** Claims with points; the customer signs. */
async function paidClaim(voucherId: string, memberId: string) {
  const { body: claim } = await ctx
    .http()
    .post(`/v1/rewards/vouchers/${voucherId}/claim`)
    .set(writer)
    .send({ organizationEndUserId: memberId, idempotencyKey: `claim-${++keys}` })
    .expect(201);
  await ctx
    .http()
    .post('/v1/credits/redeem/finalize')
    .send({ digest: claim.digest, signature: 'customer' })
    .expect(201);
  return claim as { voucherOwnershipId: string; serialCode: string; digest: string };
}

/** The customer uses it at the merchant's checkout, for that order. */
async function use(serialCode: string, orderReference?: string) {
  const { body } = await ctx
    .http()
    .post('/v1/rewards/vouchers/use')
    .set(writer)
    .send({ serialCode, idempotencyKey: `use-${++keys}`, ...(orderReference ? { orderReference } : {}) })
    .expect(201);
  await ctx
    .http()
    .post('/v1/rewards/vouchers/use/finalize')
    .send({ digest: body.digest, signature: 'customer' })
    .expect(201);
}

/** What the worker leaves once the chain has issued a grant: the copy AVAILABLE, the command SUBMITTED. */
async function grantLands(voucherOwnershipId: string, digest: string) {
  await repo().confirmVoucherGrant({ voucherOwnershipId, digest, issuedAt: new Date() });
  await ctx.db
    .update(schema.operations)
    .set({ status: 'SUBMITTED', suiTxDigest: digest })
    .where(sql`${schema.operations.payload} ->> 'voucherOwnershipId' = ${voucherOwnershipId}`);
}

type Copy = Record<string, unknown> & { id: string; serialCode: string; status: string };
const items = (body: { items: Copy[] }) => body.items;
const idsOf = (body: { items: Copy[] }) => body.items.map((item) => item.id);

beforeAll(async () => {
  ctx = await createTestApp(undefined, google);
});
afterAll(async () => {
  await ctx?.close();
});
beforeEach(async () => {
  await resetDb(ctx.db);
  const ids = {} as Record<Actor, string>;
  for (const actor of ACTORS) {
    ids[actor] = (await ctx.http().post('/v1/console/auth/google').send({ idToken: actor }).expect(201)).body.user.id;
  }
  orgId = (await seedOrganization(ctx.db)).id;
  otherOrgId = (await seedOrganization(ctx.db)).id;
  await seedProgram(ctx.db, orgId);
  await seedProgram(ctx.db, otherOrgId);
  await ctx.db.insert(schema.organizationMemberships).values([
    { organizationId: orgId, systemUserId: ids.owner, role: 'OWNER' },
    { organizationId: orgId, systemUserId: ids.developer, role: 'BUSINESS_DEVELOPER' },
    { organizationId: orgId, systemUserId: ids.stranger, role: 'STAFF' },
    { organizationId: otherOrgId, systemUserId: ids.outsider, role: 'OWNER' },
  ]);
  const seededAlice = await seedMember(ctx.db, orgId);
  alice = seededAlice.memberId;
  await ctx.db
    .update(schema.customers)
    .set({ displayName: 'Alice', email: 'alice@example.com', phoneNumber: '+84900000001' })
    .where(eq(schema.customers.id, seededAlice.endUser.id));
  await ctx.db
    .update(schema.organizationCustomers)
    .set({ externalMemberId: 'POS-ALICE' })
    .where(eq(schema.organizationCustomers.id, alice));
  bob = (await seedMember(ctx.db, orgId)).memberId;
  stranger = (await seedMember(ctx.db, otherOrgId)).memberId;
  await setOwnership(ctx.db, alice, { confirmedBalance: 500, suiCreditAccountId: '0xalice' });
  await setOwnership(ctx.db, bob, { confirmedBalance: 0, suiCreditAccountId: '0xbob' });
  writer = { authorization: `Bearer ${(await seedCredential(ctx.db, orgId, { scopes: ['read', 'write'] })).rawKey}` };
  reader = { authorization: `Bearer ${(await seedCredential(ctx.db, orgId, { scopes: ['read'] })).rawKey}` };
  writeOnly = { authorization: `Bearer ${(await seedCredential(ctx.db, orgId, { scopes: ['write'] })).rawKey}` };
  otherReader = {
    authorization: `Bearer ${(await seedCredential(ctx.db, otherOrgId, { scopes: ['read'] })).rawKey}`,
  };
  let sponsored = 0;
  ctx.adapters.enoki.createSponsoredTransaction.mockImplementation(async () => ({
    bytes: 'sponsored-bytes',
    digest: `SPONSORED-${++sponsored}`,
  }));
});
afterEach(() => {
  ctx.adapters.enoki.createSponsoredTransaction.mockImplementation(async () => ({
    bytes: 'sponsored-bytes',
    digest: 'SPONSORED-DIGEST',
  }));
});

describe('a voucher’s copies (C1)', () => {
  it('shows each copy with its member, how it was issued, points paid, its order and its chain records', async () => {
    const coffee = await voucher({ pointsCost: 50 });
    const paid = await paidClaim(coffee.id, alice);
    await use(paid.serialCode, 'ORDER-7');
    const granted = (
      await ctx
        .http()
        .post(`/v1/rewards/vouchers/${coffee.id}/grant`)
        .set(writer)
        .send({ organizationEndUserId: bob, idempotencyKey: `grant-${++keys}` })
        .expect(201)
    ).body as { voucherOwnershipId: string };

    // Bob's grant is waiting for the chain: no claim record yet.
    let page = (await consoleCopies('owner', coffee.id).expect(200)).body;
    expect(page.nextCursor).toBeNull();
    const pending = items(page).find((item) => item.id === granted.voucherOwnershipId)!;
    expect(pending).toMatchObject({
      status: 'RESERVED',
      issuedVia: 'GRANT',
      pointsPaid: 0,
      claimDigest: null,
      useDigest: null,
    });

    await grantLands(granted.voucherOwnershipId, 'GrantD');
    page = (await consoleCopies('owner', coffee.id).expect(200)).body;
    const [bobs, alices] = items(page);
    // Newest first.
    expect(bobs).toMatchObject({
      id: granted.voucherOwnershipId,
      voucherId: coffee.id,
      status: 'AVAILABLE',
      issuedVia: 'GRANT',
      pointsPaid: 0,
      claimDigest: 'GrantD',
      useDigest: null,
      orderReference: null,
      member: { id: bob, externalMemberId: null, displayName: null },
    });
    expect(alices).toMatchObject({
      id: paid.voucherOwnershipId,
      serialCode: paid.serialCode,
      status: 'REDEEMED',
      issuedVia: 'PAID_CLAIM',
      pointsPaid: 50,
      claimDigest: paid.digest,
      useDigest: expect.any(String),
      orderReference: 'ORDER-7',
      redeemedAt: expect.any(String),
      member: { id: alice, externalMemberId: 'POS-ALICE', displayName: 'Alice' },
    });
    // Never a member's contact details, and no copy embeds the voucher again.
    for (const item of items(page)) {
      expect(Object.keys(item.member as object).sort()).toEqual(['displayName', 'externalMemberId', 'id']);
      expect(item).not.toHaveProperty('voucher');
      expect(item).not.toHaveProperty('organizationEndUserId');
    }
    // The API key reads the same page.
    expect((await keyCopies(coffee.id).expect(200)).body).toEqual(page);
  });

  it('records a reissue and a free claim as such, with no points paid', async () => {
    const exam = await voucher({ pointsCost: 25 });
    const used = await paidClaim(exam.id, alice);
    await use(used.serialCode);
    const reissued = (
      await ctx
        .http()
        .post(`/v1/rewards/claims/${used.voucherOwnershipId}/reissue`)
        .set(writer)
        .send({ idempotencyKey: `reissue-${++keys}`, reason: 'Booking B-42 cancelled' })
        .expect(201)
    ).body as { voucherOwnershipId: string };
    const free = await voucher({ pointsCost: 0 });
    const claimed = (
      await ctx
        .http()
        .post(`/v1/rewards/vouchers/${free.id}/claim`)
        .set(writer)
        .send({ organizationEndUserId: bob, idempotencyKey: `free-${++keys}` })
        .expect(201)
    ).body as { voucherOwnershipId: string };

    expect(items((await keyCopies(exam.id).expect(200)).body)).toMatchObject([
      {
        id: reissued.voucherOwnershipId,
        issuedVia: 'REISSUE',
        pointsPaid: 0,
        reissuedFromOwnershipId: used.voucherOwnershipId,
      },
      { id: used.voucherOwnershipId, issuedVia: 'PAID_CLAIM', pointsPaid: 25 },
    ]);
    expect(items((await keyCopies(free.id).expect(200)).body)).toMatchObject([
      { id: claimed.voucherOwnershipId, issuedVia: 'FREE_CLAIM', pointsPaid: 0 },
    ]);
  });

  it('pages newest first and keeps paging after the last row of a page changed status', async () => {
    const seeded = await rawVoucher();
    const at = (day: number) => new Date(Date.UTC(2026, 10, day));
    const c1 = await copy(seeded.id, alice, { claimedAt: at(1) });
    const c2 = await copy(seeded.id, bob, { claimedAt: at(2) });
    const c3 = await copy(seeded.id, alice, { claimedAt: at(3), status: 'REDEEMED', redeemedAt: at(4) });
    // Same claim time: the id breaks the tie, the same way on every page.
    const c4 = await copy(seeded.id, bob, { claimedAt: at(3) });
    const tied = [c3, c4].sort((a, b) => (a.id < b.id ? 1 : -1));

    const first = (await keyCopies(seeded.id).query({ limit: '2' }).expect(200)).body;
    expect(idsOf(first)).toEqual(tied.map((row) => row.id));
    expect(first.nextCursor).toBe(tied[1].id);
    // The anchor leaves the filter between pages: paging still resumes after it.
    await ctx.db
      .update(schema.voucherOwnerships)
      .set({ status: 'EXPIRED' })
      .where(eq(schema.voucherOwnerships.id, tied[1].id));
    const rest = (await keyCopies(seeded.id).query({ limit: '2', cursor: first.nextCursor }).expect(200)).body;
    expect(idsOf(rest)).toEqual([c2.id, c1.id]);
    expect(rest.nextCursor).toBeNull();
    // Default page size is 25: all four on one page.
    expect(idsOf((await keyCopies(seeded.id).expect(200)).body)).toHaveLength(4);
  });

  it('skips no copy claimed within the same millisecond as the end of a page', async () => {
    const seeded = await rawVoucher();
    const a = await copy(seeded.id, alice);
    const b = await copy(seeded.id, bob);
    const c = await copy(seeded.id, alice);
    // Microseconds apart, inside one millisecond: a cursor cut to milliseconds would lose b and c.
    for (const [row, at] of [
      [a, '2026-11-01 10:00:00.123789+00'],
      [b, '2026-11-01 10:00:00.123456+00'],
      [c, '2026-11-01 10:00:00.123001+00'],
    ] as const)
      await ctx.db.execute(sql`update voucher_ownerships set claimed_at = ${at}::timestamptz where id = ${row.id}`);

    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const query: Record<string, string> = cursor ? { limit: '1', cursor } : { limit: '1' };
      const page = (await keyCopies(seeded.id).query(query).expect(200)).body;
      seen.push(...idsOf(page));
      cursor = page.nextCursor;
    } while (cursor);
    expect(seen).toEqual([a.id, b.id, c.id]);
  });

  it('filters by a list of statuses and by a serial prefix, ignoring case', async () => {
    const seeded = await rawVoucher();
    const ready = await copy(seeded.id, alice, { serialCode: 'COFFEE-AB12' });
    const used = await copy(seeded.id, bob, { serialCode: 'COFFEE-CD34', status: 'REDEEMED', redeemedAt: new Date() });
    const cancelled = await copy(seeded.id, bob, { serialCode: 'COFFEE-AB99', status: 'CANCELLED' });

    expect(idsOf((await keyCopies(seeded.id).query({ status: 'REDEEMED' }).expect(200)).body)).toEqual([used.id]);
    expect(
      new Set(idsOf((await keyCopies(seeded.id).query({ status: 'AVAILABLE,CANCELLED' }).expect(200)).body)),
    ).toEqual(new Set([ready.id, cancelled.id]));
    expect(new Set(idsOf((await keyCopies(seeded.id).query({ serial: 'coffee-ab' }).expect(200)).body))).toEqual(
      new Set([ready.id, cancelled.id]),
    );
    // A prefix, not a substring; LIKE wildcards are matched literally.
    expect(idsOf((await keyCopies(seeded.id).query({ serial: 'AB12' }).expect(200)).body)).toEqual([]);
    expect(idsOf((await keyCopies(seeded.id).query({ serial: 'COFFEE-%' }).expect(200)).body)).toEqual([]);
    expect(
      idsOf((await keyCopies(seeded.id).query({ serial: 'COFFEE-AB', status: 'AVAILABLE' }).expect(200)).body),
    ).toEqual([ready.id]);
  });

  it('refuses a bad query with 400, never an empty page', async () => {
    const seeded = await rawVoucher();
    for (const query of [
      { limit: '0' },
      { limit: '101' },
      { limit: 'ten' },
      { cursor: 'not-a-uuid' },
      { status: 'USED' },
      { status: 'AVAILABLE,' },
      { serial: 'X'.repeat(101) },
      { memberId: alice },
    ])
      await keyCopies(seeded.id).query(query).expect(400);
    await consoleCopies('owner', seeded.id).query({ limit: '0' }).expect(400);
  });

  it('expires a copy past its deadline before showing it', async () => {
    const seeded = await rawVoucher();
    const overdue = await copy(seeded.id, alice, { expiresAt: new Date(Date.now() - 60_000) });
    expect(items((await keyCopies(seeded.id).expect(200)).body)).toMatchObject([{ id: overdue.id, status: 'EXPIRED' }]);
  });

  it('shows a chain record only once the chain has it', async () => {
    const seeded = await rawVoucher(orgId, 0);
    // A grant sent but not yet confirmed: the digest is pinned, the copy still RESERVED.
    const waiting = await copy(seeded.id, alice, { status: 'RESERVED' });
    await command({ status: 'PENDING', suiTxDigest: 'NotYetD', payload: { voucherOwnershipId: waiting.id } });
    // A grant the chain refused.
    const refused = await copy(seeded.id, alice, { status: 'CANCELLED' });
    await command({ status: 'FAILED', suiTxDigest: 'RefusedD', payload: { voucherOwnershipId: refused.id } });
    // A use that failed, then one that landed: the landed one counts.
    const usedTwice = await copy(seeded.id, bob, { status: 'REDEEMED', redeemedAt: new Date() });
    await command({ status: 'SUBMITTED', suiTxDigest: 'GrantD', payload: { voucherOwnershipId: usedTwice.id } });
    await command({
      commandType: 'VOUCHER_USE_RESERVE',
      status: 'FAILED',
      suiTxDigest: 'FailedUseD',
      payload: { voucherOwnershipId: usedTwice.id, orderReference: 'FAILED-ORDER' },
      createdAt: new Date(Date.now() - DAY),
    });
    await command({
      commandType: 'VOUCHER_USE_RESERVE',
      status: 'SUBMITTED',
      suiTxDigest: 'UseD',
      payload: { voucherOwnershipId: usedTwice.id, orderReference: 'ORDER-9' },
    });
    // Two copies used in one transaction (OCT-218) share its digest.
    const pairA = await copy(seeded.id, bob, { status: 'REDEEMED', redeemedAt: new Date() });
    const pairB = await copy(seeded.id, bob, { status: 'REDEEMED', redeemedAt: new Date() });
    await command({
      commandType: 'VOUCHER_USE_RESERVE',
      status: 'SUBMITTED',
      suiTxDigest: 'PairD',
      payload: { voucherOwnershipIds: [pairA.id, pairB.id], organizationEndUserId: bob },
    });
    // Another organization's command naming this copy is never read.
    await ctx.db.insert(schema.operations).values({
      tenantId: otherOrgId,
      idempotencyKey: `key-${randomUUID()}`,
      commandType: 'VOUCHER_USE_RESERVE',
      status: 'SUBMITTED',
      suiTxDigest: 'ForeignD',
      payload: { voucherOwnershipId: waiting.id, orderReference: 'FOREIGN' },
    });

    const byId = new Map(items((await keyCopies(seeded.id).expect(200)).body).map((item) => [item.id, item]));
    expect(byId.get(waiting.id)).toMatchObject({ claimDigest: null, useDigest: null, orderReference: null });
    expect(byId.get(refused.id)).toMatchObject({ claimDigest: null, useDigest: null });
    expect(byId.get(usedTwice.id)).toMatchObject({
      claimDigest: 'GrantD',
      useDigest: 'UseD',
      orderReference: 'ORDER-9',
    });
    expect(byId.get(pairA.id)).toMatchObject({ useDigest: 'PairD', orderReference: null });
    expect(byId.get(pairB.id)).toMatchObject({ useDigest: 'PairD' });
  });
});

describe('who reads a voucher’s copies', () => {
  it('lets the Owner, a Business Developer and a read key in; refuses everyone else', async () => {
    const seeded = await rawVoucher();
    const held = await copy(seeded.id, alice);

    expect(idsOf((await consoleCopies('owner', seeded.id).expect(200)).body)).toEqual([held.id]);
    expect(idsOf((await consoleCopies('developer', seeded.id).expect(200)).body)).toEqual([held.id]);
    expect((await consoleCopies('owner', seeded.id).expect(200)).headers['cache-control']).toBe('no-store');
    await consoleCopies('stranger', seeded.id).expect(403);
    // Not a member of this organization.
    await consoleCopies('outsider', seeded.id).expect(403);
    await ctx.http().get(`/v1/console/organizations/${orgId}/vouchers/${seeded.id}/copies`).expect(401);

    expect(idsOf((await keyCopies(seeded.id).expect(200)).body)).toEqual([held.id]);
    await keyCopies(seeded.id, writeOnly).expect(403);
    await ctx.http().get(`/v1/rewards/vouchers/${seeded.id}/copies`).expect(401);
  });

  it('never shows another organization’s voucher, copies or members', async () => {
    const ours = await rawVoucher();
    await copy(ours.id, alice);
    const theirs = await rawVoucher(otherOrgId);
    const theirCopy = await copy(theirs.id, stranger);

    // Their voucher through our organization, or ours through theirs: not found, nothing leaked.
    const viaOurs = await consoleCopies('owner', theirs.id).expect(404);
    expect(viaOurs.body).not.toHaveProperty('items');
    await consoleCopies('outsider', ours.id, otherOrgId).expect(404);
    await keyCopies(theirs.id).expect(404);
    await keyCopies(ours.id, otherReader).expect(404);
    // An unknown voucher looks the same as another organization's.
    await consoleCopies('owner', randomUUID()).expect(404);
    await keyCopies(randomUUID()).expect(404);
    await consoleCopies('owner', 'not-a-uuid').expect(400);

    // Their own copies, to them.
    expect(idsOf((await keyCopies(theirs.id, otherReader).expect(200)).body)).toEqual([theirCopy.id]);
    // A cursor from their organization does not open ours.
    const page = (await keyCopies(ours.id).query({ cursor: theirCopy.id }).expect(200)).body;
    expect(page.items).toEqual([]);
  });
});

describe('copy counts on the catalog (C2)', () => {
  const zero = { reserved: 0, available: 0, redeemed: 0, expired: 0, cancelled: 0, paid: 0, expiringSoon: 0 };

  it('counts every copy by status, paid claims not cancelled, and copies expiring within 7 days', async () => {
    const seeded = await rawVoucher();
    const empty = await rawVoucher();
    const paidTx = async (status: 'CONFIRMED' | 'REVERSED' = 'CONFIRMED') =>
      (
        await insertLoyaltyTransaction(ctx.db, {
          organizationId: orgId,
          organizationCustomerId: alice,
          transactionType: 'REDEEM',
          pointsAmount: 50,
          idempotencyKey: `claim-${randomUUID()}`,
          status,
        })
      ).id;
    await copy(seeded.id, alice, { status: 'RESERVED' });
    await copy(seeded.id, alice, { loyaltyTransactionId: await paidTx(), expiresAt: new Date(Date.now() + 2 * DAY) });
    await copy(seeded.id, bob, { expiresAt: new Date(Date.now() + 30 * DAY) });
    await copy(seeded.id, bob, { expiresAt: null });
    await copy(seeded.id, alice, { status: 'REDEEMED', redeemedAt: new Date(), loyaltyTransactionId: await paidTx() });
    await copy(seeded.id, bob, { status: 'EXPIRED' });
    // Past its deadline but not swept yet: an expired copy, not an available one.
    await copy(seeded.id, bob, { expiresAt: new Date(Date.now() - 60_000) });
    // A refunded paid claim is not a paid copy.
    await copy(seeded.id, alice, { status: 'CANCELLED', loyaltyTransactionId: await paidTx() });
    // A used copy refunded afterwards stays used, and its points went back: not a paid copy either.
    await copy(seeded.id, bob, {
      status: 'REDEEMED',
      redeemedAt: new Date(),
      loyaltyTransactionId: await paidTx('REVERSED'),
    });
    // Another organization's copies never count.
    const theirs = await rawVoucher(otherOrgId);
    await copy(theirs.id, stranger);

    const expected = { reserved: 1, available: 3, redeemed: 2, expired: 2, cancelled: 1, paid: 2, expiringSoon: 1 };
    const listed = (await ctx.http().get('/v1/rewards/vouchers').set(reader).expect(200)).body as Array<{
      id: string;
      copyCounts: unknown;
    }>;
    expect(listed.map((v) => v.id).sort()).toEqual([seeded.id, empty.id].sort());
    expect(listed.find((v) => v.id === seeded.id)!.copyCounts).toEqual(expected);
    expect(listed.find((v) => v.id === empty.id)!.copyCounts).toEqual(zero);
    expect((await ctx.http().get(`/v1/rewards/vouchers/${seeded.id}`).set(reader).expect(200)).body.copyCounts).toEqual(
      expected,
    );
    const consoleList = (
      await ctx.http().get(`/v1/console/organizations/${orgId}/vouchers`).set(as('developer')).expect(200)
    ).body as Array<{ id: string; copyCounts: unknown }>;
    expect(consoleList.find((v) => v.id === seeded.id)!.copyCounts).toEqual(expected);
    expect(
      (await ctx.http().get(`/v1/console/organizations/${orgId}/vouchers/${seeded.id}`).set(as('owner')).expect(200))
        .body.copyCounts,
    ).toEqual(expected);
    // Their own count, to them.
    expect(
      (await ctx.http().get(`/v1/rewards/vouchers/${theirs.id}`).set(otherReader).expect(200)).body.copyCounts,
    ).toEqual({
      ...zero,
      available: 1,
    });
  });

  it('is only on catalog reads, not on a member’s vouchers', async () => {
    const seeded = await rawVoucher();
    await copy(seeded.id, alice);
    const mine = (await ctx.http().get(`/v1/rewards/members/${alice}/vouchers`).set(reader).expect(200)).body as Array<{
      voucher: Record<string, unknown>;
    }>;
    expect(mine).toHaveLength(1);
    expect(mine[0].voucher).not.toHaveProperty('copyCounts');
  });
});
