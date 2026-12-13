import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { UnauthorizedException } from '@nestjs/common';
import { createTestApp } from '../support/app.js';
import { insertLoyaltyTransaction, resetDb, schema, seedMember, seedOrganization } from '../support/db.js';

const ACTORS = ['owner', 'developer', 'stranger'] as const;
type Actor = (typeof ACTORS)[number];

const DAY_MS = 24 * 60 * 60 * 1000;
const FROM = new Date('2026-11-08T00:00:00Z');
const TO = new Date('2026-11-15T00:00:00Z');
const WEEK = { from: FROM.toISOString(), to: TO.toISOString() };
/** Days from the start of the window; negative for the week before. */
const day = (n: number) => new Date(FROM.getTime() + n * DAY_MS + 60 * 60 * 1000);

describe('member insights: rankings and segments (OCT-376)', () => {
  let ctx: Awaited<ReturnType<typeof createTestApp>>;
  let orgId: string;
  let alice: string;
  let bob: string;
  let carol: string;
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
  const read = (actor: Actor, path: string, query: Record<string, string> = {}) =>
    ctx
      .http()
      .get(`/v1/console/organizations/${orgId}/analytics/${path}`)
      .query(query)
      .set({ Authorization: `Bearer ${actor}` });

  const transact = (
    memberId: string,
    transactionType: 'EARN' | 'REDEEM',
    pointsAmount: number,
    createdAt: Date,
    status: 'CONFIRMED' | 'PENDING' = 'CONFIRMED',
    organizationId = orgId,
  ) =>
    insertLoyaltyTransaction(ctx.db, {
      organizationId,
      organizationCustomerId: memberId,
      transactionType,
      pointsAmount,
      idempotencyKey: randomUUID(),
      status,
      createdAt,
    });
  const joined = (memberId: string, joinedAt: Date) =>
    ctx.db.update(schema.organizationCustomers).set({ joinedAt }).where(eq(schema.organizationCustomers.id, memberId));
  const holds = (memberId: string, confirmedBalance: number) =>
    ctx.db
      .insert(schema.creditOwnerships)
      .values({ organizationCustomerId: memberId, confirmedBalance })
      .onConflictDoUpdate({ target: schema.creditOwnerships.organizationCustomerId, set: { confirmedBalance } });
  const ids = (body: { items: { memberId: string }[] }) => body.items.map((item) => item.memberId);

  beforeAll(async () => {
    ctx = await createTestApp(undefined, google);
  });
  afterAll(async () => {
    await ctx?.close();
  });
  beforeEach(async () => {
    await resetDb(ctx.db);
    orgId = (await seedOrganization(ctx.db)).id;
    alice = (await seedMember(ctx.db, orgId)).memberId;
    bob = (await seedMember(ctx.db, orgId)).memberId;
    carol = (await seedMember(ctx.db, orgId)).memberId;
    const before = new Date(FROM.getTime() - 60 * DAY_MS);
    for (const memberId of [alice, bob, carol]) await joined(memberId, before);
    const users = {} as Record<Actor, string>;
    for (const actor of ACTORS)
      users[actor] = (
        await ctx.http().post('/v1/console/auth/google').send({ idToken: actor }).expect(201)
      ).body.user.id;
    await ctx.db.insert(schema.organizationMemberships).values([
      { organizationId: orgId, systemUserId: users.owner, role: 'OWNER' },
      { organizationId: orgId, systemUserId: users.developer, role: 'BUSINESS_DEVELOPER' },
      { organizationId: orgId, systemUserId: users.stranger, role: 'STAFF' },
    ]);
  });

  it('ranks members by each metric, confirmed and in the window only, without contact details', async () => {
    await transact(alice, 'EARN', 100, day(1));
    await transact(bob, 'EARN', 60, day(1));
    await transact(bob, 'EARN', 10, day(2));
    await transact(bob, 'REDEEM', 5, day(3));
    // None of these count: pending, before the window, at its end.
    await transact(carol, 'EARN', 900, day(1), 'PENDING');
    await transact(carol, 'EARN', 900, day(-1));
    await transact(carol, 'EARN', 900, TO);
    await holds(carol, 900);
    await holds(alice, 100);

    const active = (await read('owner', 'top-members', WEEK).expect(200)).body;
    expect(active).toMatchObject({ ...WEEK, metric: 'transactions' });
    expect(active.items).toMatchObject([
      { memberId: bob, earned: 70, redeemed: 5, transactions: 3, balance: 0 },
      { memberId: alice, earned: 100, redeemed: 0, transactions: 1, balance: 100 },
    ]);
    for (const item of active.items) {
      expect(item).not.toHaveProperty('email');
      expect(item).not.toHaveProperty('phoneNumber');
    }
    expect(ids((await read('developer', 'top-members', { ...WEEK, metric: 'earned' }).expect(200)).body)).toEqual([
      alice,
      bob,
    ]);
    expect(ids((await read('owner', 'top-members', { ...WEEK, metric: 'redeemed' }).expect(200)).body)).toEqual([bob]);
    // Balance is what they hold now, so carol is there although the window has nothing of hers.
    expect(
      ids((await read('owner', 'top-members', { ...WEEK, metric: 'balance', limit: '1' }).expect(200)).body),
    ).toEqual([carol]);
  });

  it('finds members who never redeemed, inactive ones and new ones, with a total over every page', async () => {
    await holds(alice, 50);
    await holds(bob, 80);
    // Carol holds nothing. Bob redeemed long ago, outside any window.
    await transact(bob, 'REDEEM', 5, day(-40));
    await transact(alice, 'EARN', 50, day(2));
    const dave = (await seedMember(ctx.db, orgId)).memberId;
    await joined(dave, day(3));

    const never = (await read('owner', 'member-segments', { ...WEEK, segment: 'never_redeemed' }).expect(200)).body;
    expect(ids(never)).toEqual([alice]);
    // Dave joined in the window, so he never had the whole of it to be active in.
    const inactive = (await read('owner', 'member-segments', { ...WEEK, segment: 'inactive' }).expect(200)).body;
    expect(ids(inactive)).toEqual([bob, carol]);
    const paged = (
      await read('owner', 'member-segments', { ...WEEK, segment: 'inactive', page: '2', limit: '1' }).expect(200)
    ).body;
    expect(paged).toMatchObject({ page: 2, limit: 1, total: 2, items: [{ memberId: carol }] });
    const fresh = (await read('developer', 'member-segments', { ...WEEK, segment: 'new' }).expect(200)).body;
    expect(ids(fresh)).toEqual([dave]);
  });

  it('a pending redemption is not one yet', async () => {
    await holds(alice, 50);
    await transact(alice, 'REDEEM', 5, day(1), 'PENDING');
    const never = (await read('owner', 'member-segments', { segment: 'never_redeemed' }).expect(200)).body;
    expect(ids(never)).toEqual([alice]);
  });

  it("never returns another organization's members or transactions", async () => {
    const other = (await seedOrganization(ctx.db)).id;
    const mallory = (await seedMember(ctx.db, other)).memberId;
    await joined(mallory, day(1));
    await holds(mallory, 5000);
    await transact(mallory, 'EARN', 5000, day(1), 'CONFIRMED', other);

    for (const metric of ['earned', 'transactions', 'balance'])
      expect((await read('owner', 'top-members', { ...WEEK, metric }).expect(200)).body.items).toEqual([]);
    for (const segment of ['never_redeemed', 'new'])
      expect((await read('owner', 'member-segments', { ...WEEK, segment }).expect(200)).body).toMatchObject({
        items: [],
        total: 0,
      });
  });

  it('is for the Owner and Developers, and refuses what it does not know', async () => {
    for (const [path, query] of [
      ['top-members', {}],
      ['member-segments', { segment: 'new' }],
    ] as const)
      await read('stranger', path, query).expect(403);
    await read('owner', 'top-members', { metric: 'height' }).expect(400);
    await read('owner', 'top-members', { limit: '51' }).expect(400);
    await read('owner', 'member-segments').expect(400);
    await read('owner', 'member-segments', { segment: 'vip' }).expect(400);
    await read('owner', 'top-members', { bogus: 'x' }).expect(400);
  });
});
