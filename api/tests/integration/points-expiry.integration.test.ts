import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { NEVER_EXPIRES_MS } from '@octap/contracts';
import { CreditsRepository } from '#infra/db/repositories/credits.repository.js';
import { PointsExpiryRepository } from '#infra/db/repositories/points-expiry.repository.js';
import { createTestApp } from './support/app.js';
import {
  eventsOfType,
  resetDb,
  schema,
  seedCredential,
  seedMember,
  seedOrganization,
  seedProgram,
} from './support/db.js';

const DAY = 24 * 60 * 60 * 1000;

describe('points expiry', () => {
  let ctx: Awaited<ReturnType<typeof createTestApp>>;
  let orgId: string;
  let memberId: string;
  let address: string;
  let auth: { authorization: string };
  let ownerId: string;
  const credits = () => new CreditsRepository(ctx.db);
  const route = (query = '') => `/v1/console/organizations/${orgId}/analytics/points-expiry${query}`;

  /** An earn of `points` the chain confirmed, its bucket expiring `inDays` from now (negative: past). */
  const confirmedEarn = async (key: string, inDays: number) => {
    const accepted = await ctx
      .http()
      .post('/v1/credits/earn')
      .set(auth)
      .send({ organizationEndUserId: memberId, purchaseAmount: 100_000, idempotencyKey: key })
      .expect(201);
    await credits().confirmEarnOnChain({
      loyaltyTransactionId: accepted.body.transactionId,
      organizationEndUserId: memberId,
      confirmedPointsAmount: 1000,
      digest: `DIGEST-${key}`,
      sender: address,
      bucketExpiresAtMs: Date.now() + inDays * DAY,
    });
    return accepted.body.transactionId as string;
  };
  const bucketOf = async (earnTransactionId: string) =>
    (
      await ctx.db
        .select()
        .from(schema.creditBuckets)
        .where(eq(schema.creditBuckets.earnTransactionId, earnTransactionId))
    )[0];

  beforeAll(async () => {
    ctx = await createTestApp(undefined, {
      verify: async (subject: string) => ({
        subject,
        email: `${subject}@example.com`,
        fullName: subject,
        avatarUrl: null,
        expiresAt: Math.floor(Date.now() / 1000) + 3600,
      }),
    });
  });
  afterAll(async () => {
    await ctx?.close();
  });
  beforeEach(async () => {
    await resetDb(ctx.db);
    orgId = (await seedOrganization(ctx.db)).id;
    await seedProgram(ctx.db, orgId);
    ownerId = (await ctx.http().post('/v1/console/auth/google').send({ idToken: 'owner' })).body.user.id;
    await ctx.db
      .insert(schema.organizationMemberships)
      .values({ organizationId: orgId, systemUserId: ownerId, role: 'OWNER' });
    const member = await seedMember(ctx.db, orgId);
    memberId = member.memberId;
    address = member.endUser.suiAddress!;
    auth = { authorization: `Bearer ${(await seedCredential(ctx.db, orgId)).rawKey}` };
  });

  it('counts held, expired unused and expiring points, the same before and after the sweep', async () => {
    const past = await confirmedEarn('past', -2);
    await confirmedEarn('soon', 5);
    await confirmedEarn('later', 20);
    const expected = {
      expires: true,
      held: 2000,
      expiredUnused: 1000,
      expiringIn30Days: 2000,
      expiringIn7Days: 1000,
      unusedAtExpiryPercent: 100,
    };
    const read = () => ctx.http().get(route()).set('Authorization', 'Bearer owner').expect(200);
    expect((await read()).body).toMatchObject({ ...expected, bucket: 'DAY', timeZone: 'Asia/Ho_Chi_Minh' });

    // The lazy sweep forfeits the overdue bucket and remembers how much it lost.
    await credits().expireDueBucketsForMember({ organizationId: orgId, organizationEndUserId: memberId });
    expect(await bucketOf(past)).toMatchObject({ remaining: 0, expiredAmount: 1000 });
    const report = (await read()).body;
    expect(report).toMatchObject(expected);
    const expiredDays = report.series.filter((p: { expired: number }) => p.expired > 0);
    const expiringDays = report.series.filter((p: { expiring: number }) => p.expiring > 0);
    expect(expiredDays.map((p: { expired: number }) => p.expired)).toEqual([1000]);
    expect(expiringDays.map((p: { expiring: number }) => p.expiring)).toEqual([1000, 1000]);

    // Held matches the customer's balance once swept.
    const [ownership] = await ctx.db
      .select()
      .from(schema.creditOwnerships)
      .where(eq(schema.creditOwnerships.organizationCustomerId, memberId));
    expect(Number(ownership.confirmedBalance)).toBe(2000);
  });

  it('does not count a reversed earn as expired', async () => {
    await confirmedEarn('past', -2);
    const reversed = await confirmedEarn('reversed', -1);
    // What a reversal leaves: the earn REVERSED, its bucket emptied, nothing expired.
    await ctx.db
      .update(schema.loyaltyTransactions)
      .set({ status: 'REVERSED' })
      .where(eq(schema.loyaltyTransactions.id, reversed));
    await ctx.db
      .update(schema.creditBuckets)
      .set({ remaining: 0 })
      .where(eq(schema.creditBuckets.earnTransactionId, reversed));
    const body = (await ctx.http().get(route()).set('Authorization', 'Bearer owner').expect(200)).body;
    expect(body).toMatchObject({ expiredUnused: 1000, unusedAtExpiryPercent: 100 });
  });

  it('groups by week or month and refuses a bad query', async () => {
    await confirmedEarn('soon', 5);
    for (const bucket of ['WEEK', 'MONTH'])
      expect(
        (
          await ctx
            .http()
            .get(route(`?bucket=${bucket}`))
            .set('Authorization', 'Bearer owner')
            .expect(200)
        ).body,
      ).toMatchObject({ bucket, expiringIn7Days: 1000 });
    await ctx.http().get(route('?bucket=YEAR')).set('Authorization', 'Bearer owner').expect(400);
    await ctx.http().get(route('?from=yesterday')).set('Authorization', 'Bearer owner').expect(400);
    await ctx.http().get(route('?extra=1')).set('Authorization', 'Bearer owner').expect(400);
  });

  it('shows only the points held for a program whose points never expire', async () => {
    await ctx.db
      .update(schema.programs)
      .set({ expiryMs: NEVER_EXPIRES_MS })
      .where(eq(schema.programs.organizationId, orgId));
    await confirmedEarn('never', 3);
    const body = (await ctx.http().get(route()).set('Authorization', 'Bearer owner').expect(200)).body;
    expect(body).toMatchObject({
      expires: false,
      held: 1000,
      expiredUnused: 0,
      expiringIn30Days: 0,
      expiringIn7Days: 0,
      unusedAtExpiryPercent: null,
    });
    const insights = await ctx
      .http()
      .get(`/v1/console/organizations/${orgId}/analytics/insights`)
      .set('Authorization', 'Bearer owner')
      .expect(200);
    expect(insights.body.pointsExpiry).toMatchObject({ expires: false, held: 1000 });
    expect(insights.body.signals.map((s: { code: string }) => s.code)).not.toContain('POINTS_EXPIRING');
  });

  it('adds the POINTS_EXPIRING signal and the summary to Insights', async () => {
    await confirmedEarn('soon', 5);
    const insights = await ctx
      .http()
      .get(`/v1/console/organizations/${orgId}/analytics/insights`)
      .set('Authorization', 'Bearer owner')
      .expect(200);
    expect(insights.body.pointsExpiry).toMatchObject({ expires: true, expiringIn30Days: 1000 });
    expect(insights.body.signals).toContainEqual({ code: 'POINTS_EXPIRING', value: 1000 });
  });

  it('reminds each customer at 30 and 7 days, never twice for the same points', async () => {
    await confirmedEarn('soon', 5);
    await confirmedEarn('later', 20);
    const notices = new PointsExpiryRepository(ctx.db);
    expect(await notices.noticeExpiringPoints()).toBe(2);
    expect(await notices.noticeExpiringPoints()).toBe(0);
    const payloads = (await eventsOfType(ctx.db, 'points.expiring')).map((e) => e.payload);
    expect(payloads).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ organizationEndUserId: memberId, points: 1000, daysBefore: 7 }),
        expect.objectContaining({ organizationEndUserId: memberId, points: 1000, daysBefore: 30 }),
      ]),
    );

    // Two weeks on, the later points come within 7 days: their second and last reminder.
    const later = new Date(Date.now() + 14 * DAY);
    expect(await notices.noticeExpiringPoints(later)).toBe(1);
    expect(await notices.noticeExpiringPoints(later)).toBe(0);
  });

  it('reminds no one in a suspended organization', async () => {
    await confirmedEarn('soon', 5);
    await ctx.db.update(schema.organizations).set({ status: 'SUSPENDED' }).where(eq(schema.organizations.id, orgId));
    expect(await new PointsExpiryRepository(ctx.db).noticeExpiringPoints()).toBe(0);
  });
});
