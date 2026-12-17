import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { UnauthorizedException } from '@nestjs/common';
import { createTestApp } from '../support/app.js';
import { insertLoyaltyTransaction, resetDb, schema, seedMember, seedOrganization } from '../support/db.js';

const ACTORS = ['owner', 'developer', 'stranger'] as const;
type Actor = (typeof ACTORS)[number];
const DAY_MS = 24 * 60 * 60 * 1000;
const NOW = Date.now();
const daysAgo = (days: number) => new Date(NOW - days * DAY_MS);

describe('analytics for the assistant: performance, segments, a member summary and insights', () => {
  let ctx: Awaited<ReturnType<typeof createTestApp>>;
  let orgId: string;
  let alice: string;
  let bob: string;
  let carol: string;
  let campaignId: string;
  let voucherId: string;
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
      .set('Authorization', `Bearer ${actor}`);
  const tx = (member: string, type: 'EARN' | 'REDEEM' | 'REVERSAL', points: number, at: Date, extra = {}) =>
    insertLoyaltyTransaction(ctx.db, {
      organizationId: orgId,
      organizationCustomerId: member,
      transactionType: type,
      pointsAmount: points,
      idempotencyKey: randomUUID(),
      status: 'CONFIRMED',
      createdAt: at,
      ...extra,
    });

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
    carol = (await seedMember(ctx.db, orgId)).memberId; // never transacts
    const ids = {} as Record<Actor, string>;
    for (const actor of ACTORS)
      ids[actor] = (await ctx.http().post('/v1/console/auth/google').send({ idToken: actor }).expect(201)).body.user.id;
    await ctx.db.insert(schema.organizationMemberships).values([
      { organizationId: orgId, systemUserId: ids.owner, role: 'OWNER' },
      { organizationId: orgId, systemUserId: ids.developer, role: 'BUSINESS_DEVELOPER' },
      { organizationId: orgId, systemUserId: ids.stranger, role: 'STAFF' },
    ]);
    const [campaign] = await ctx.db
      .insert(schema.campaigns)
      .values({ organizationId: orgId, name: 'Double points', startsAt: daysAgo(20), endsAt: daysAgo(-10) })
      .returning();
    campaignId = campaign.id;
    const [voucher] = await ctx.db
      .insert(schema.vouchers)
      .values({ organizationId: orgId, code: 'COFFEE', title: 'Free coffee', campaignId })
      .returning();
    voucherId = voucher.id;

    // This window (last 30 days): Alice earns 100 (boosted by the campaign) and redeems 30.
    // The previous window: Bob earns 400, and has been quiet for 45 days since (lapsing).
    const earn = await tx(alice, 'EARN', 100, daysAgo(5), { campaignId });
    await tx(alice, 'REDEEM', 30, daysAgo(4));
    await tx(alice, 'REVERSAL', 20, daysAgo(3), { reversesTransactionId: earn.id });
    await tx(bob, 'EARN', 400, daysAgo(45));
    await ctx.db.insert(schema.voucherOwnerships).values([
      // Claimed and used this window.
      {
        voucherId,
        organizationCustomerId: alice,
        serialCode: randomUUID(),
        claimedAt: daysAgo(6),
        status: 'REDEEMED',
        redeemedAt: daysAgo(2),
        // Each copy keeps the campaign it was claimed in, as issuing one records it.
        campaignId,
      },
      // Claimed this window, still unused, deadline in 3 days.
      {
        voucherId,
        organizationCustomerId: alice,
        serialCode: randomUUID(),
        claimedAt: daysAgo(6),
        expiresAt: daysAgo(-3),
        campaignId,
      },
    ]);
  });

  it('shows each voucher and campaign with activity in the window', async () => {
    const vouchers = (await read('developer', 'vouchers').expect(200)).body;
    expect(vouchers.items).toEqual([
      {
        voucherId,
        code: 'COFFEE',
        title: 'Free coffee',
        status: 'DRAFT',
        campaignId,
        claimed: 2,
        redeemed: 1,
        expiredUnused: 0,
      },
    ]);
    expect((await read('owner', 'vouchers', { campaignId: randomUUID() }).expect(200)).body.items).toEqual([]);
    await read('owner', 'vouchers', { campaignId: 'nope' }).expect(400);
    await read('owner', 'vouchers', { limit: '0' }).expect(400);

    const campaigns = (await read('owner', 'campaigns').expect(200)).body;
    expect(campaigns.items).toEqual([
      expect.objectContaining({
        campaignId,
        name: 'Double points',
        boostedEarns: 1,
        boostedPoints: 100,
        vouchersClaimed: 2,
        vouchersRedeemed: 1,
      }),
    ]);
  });

  it('puts every member in one segment by their last earn or redemption', async () => {
    const segments = (await read('owner', 'members').expect(200)).body;
    expect(segments).toMatchObject({ active: 1, lapsing: 1, dormant: 0, neverTransacted: 1, enrolled: 3 });
    expect(segments).toMatchObject({ activeDays: 30, dormantDays: 90 });
    await read('owner', 'members', { from: daysAgo(1).toISOString() }).expect(400);
  });

  it("sums one member's activity without paging, and hides other organizations' members", async () => {
    const summary = (await read('developer', `members/${alice}`).expect(200)).body;
    expect(summary).toMatchObject({
      memberId: alice,
      points: { earned: 100, redeemed: 30, reversed: 20, net: 50 },
      lifetime: { earned: 100, redeemed: 30, reversed: 20, net: 50 },
      transactions: { earns: 1, redemptions: 1 },
      lastActivityAt: daysAgo(4).toISOString(),
      vouchers: { held: 1, usedInWindow: 1 },
    });
    expect((await read('owner', `members/${carol}`).expect(200)).body).toMatchObject({
      firstActivityAt: null,
      lastActivityAt: null,
      transactions: { earns: 0, redemptions: 0 },
    });
    // Bob earned 45 days ago: nothing in the 30-day window, all of it in his lifetime totals.
    expect((await read('owner', `members/${bob}`).expect(200)).body).toMatchObject({
      points: { earned: 0, net: 0 },
      lifetime: { earned: 400, redeemed: 0, reversed: 0, net: 400 },
      lastActivityAt: daysAgo(45).toISOString(),
    });
    const other = await seedOrganization(ctx.db);
    const outsider = (await seedMember(ctx.db, other.id)).memberId;
    await read('owner', `members/${outsider}`).expect(404);
    await read('owner', `members/${bob}`, { cursor: 'x' }).expect(400);
  });

  it('answers "how are we doing?" in one read, with the signals behind it', async () => {
    const insights = (await read('owner', 'insights').expect(200)).body;
    expect(insights.circulation.current).toEqual({ earned: 100, redeemed: 30, reversed: 20, net: 50 });
    expect(insights.circulation.previous).toEqual({ earned: 400, redeemed: 0, reversed: 0, net: 400 });
    expect(insights.activeMembers).toEqual({ current: 1, previous: 1 });
    expect(new Date(insights.previous.to).getTime()).toBe(new Date(insights.from).getTime());
    expect(insights.expiringSoon).toEqual({ days: 7, vouchers: 1 });
    expect(insights.segments).toMatchObject({ active: 1, lapsing: 1 });
    expect(insights.topVouchers.map((row: { code: string }) => row.code)).toEqual(['COFFEE']);
    // No program on the chain in tests: the budget can't be read, and the rest still answers.
    expect(insights.budget).toBeNull();
    expect(insights.signals).toEqual([
      { code: 'EARN_DOWN', value: -75 },
      { code: 'REVERSALS_HIGH', value: 20 },
      { code: 'VOUCHERS_EXPIRING', value: 1 },
    ]);
  });

  it('opens every new read to Owners and Business Developers only', async () => {
    for (const path of ['vouchers', 'campaigns', 'members', `members/${alice}`, 'insights'])
      await read('stranger', path).expect(403);
  });
});
