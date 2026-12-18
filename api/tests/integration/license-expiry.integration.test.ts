import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { LicensesRepository } from '#infra/db/repositories/licenses.repository.js';
import { addMonths } from '#infra/db/repositories/license-period.js';
import { licenseInForce } from '#infra/db/repositories/license-enforcement.js';
import { RewardsRepository } from '#infra/db/repositories/rewards.repository.js';
import { POS_BENEFIT } from '../helpers/fixtures.js';
import { createTestApp } from './support/app.js';
import {
  eventsOfType,
  resetDb,
  schema,
  seedCredential,
  seedLicense,
  seedLicensePlans,
  seedMember,
  seedOrganization,
  seedProgram,
  setOwnership,
} from './support/db.js';

const DAY = 86_400_000;
const days = (from: Date, n: number) => new Date(from.getTime() + n * DAY);

describe('license expiry (OCT-329, part 3)', () => {
  let ctx: Awaited<ReturnType<typeof createTestApp>>;
  let orgId: string;
  let plans: Awaited<ReturnType<typeof seedLicensePlans>>;
  const bearer = (actor: string) => ({ Authorization: `Bearer ${actor}` });
  const repo = () => ctx.app.get(LicensesRepository, { strict: false });
  const setClosesAt = (closesAt: Date | null) =>
    ctx.db.update(schema.organizations).set({ closesAt }).where(eq(schema.organizations.id, orgId));
  const notices = async () =>
    (await eventsOfType(ctx.db, 'license.expiry_notice')).map(
      (event) =>
        event.payload as { stage: string; licenseId: string; featuresLost: string[]; nextPlanName: string | null },
    );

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
    plans = await seedLicensePlans(ctx.db);
    orgId = (await seedOrganization(ctx.db)).id;
  });

  describe('expiry notices', () => {
    it('sends each step once, in order: 30, 7 and 1 days left, grace, expired', async () => {
      const startsAt = new Date();
      const license = await seedLicense(ctx.db, orgId, plans.GROWTH, { startsAt, endsAt: days(startsAt, 90) });
      const at = (n: number) => repo().recordExpiryNotices(days(startsAt, n));

      expect(await at(59)).toBe(0); // 31 days left
      expect(await at(61)).toBe(1);
      expect(await at(62)).toBe(0); // still the same step
      expect(await at(84)).toBe(1);
      expect(await at(89.5)).toBe(1);
      expect(await at(90.1)).toBe(1);
      expect(await at(96)).toBe(0); // grace lasts 7 days
      expect(await at(97.1)).toBe(1);
      expect(await at(120)).toBe(0);

      const sent = await eventsOfType(ctx.db, 'license.expiry_notice');
      expect(sent.map((event) => (event.payload as { stage: string }).stage)).toEqual([
        'DAYS_30',
        'DAYS_7',
        'DAYS_1',
        'GRACE',
        'EXPIRED',
      ]);
      expect(sent[0]).toMatchObject({
        organizationId: orgId,
        payload: {
          licenseId: license.id,
          tier: 'GROWTH',
          planName: plans.GROWTH.name,
          endsAt: license.endsAt.toISOString(),
          graceEndsAt: days(license.endsAt, 7).toISOString(),
          daysLeft: 29,
        },
      });
    });

    it('sends only the current step when several passed unseen', async () => {
      const now = new Date();
      await seedLicense(ctx.db, orgId, plans.GROWTH, { startsAt: days(now, -100), endsAt: days(now, -10) });
      expect(await repo().recordExpiryNotices(now)).toBe(1);
      expect(await notices()).toEqual([expect.objectContaining({ stage: 'EXPIRED' })]);
    });

    it('skips a reminder longer than the license: a 14-day trial is not told "30 days left"', async () => {
      const startsAt = new Date();
      await seedLicense(ctx.db, orgId, plans.TRIAL, { startsAt, endsAt: days(startsAt, 14) });
      expect(await repo().recordExpiryNotices(startsAt)).toBe(0);
      expect(await repo().recordExpiryNotices(days(startsAt, 8))).toBe(1);
      expect(await notices()).toEqual([expect.objectContaining({ stage: 'DAYS_7' })]);
    });

    it('says nothing about a license already renewed', async () => {
      const now = new Date();
      const old = await seedLicense(ctx.db, orgId, plans.GROWTH, { startsAt: days(now, -85), endsAt: days(now, 5) });
      await seedLicense(ctx.db, orgId, plans.GROWTH, { startsAt: old.endsAt, endsAt: addMonths(old.endsAt, 3) });
      expect(await repo().recordExpiryNotices(now)).toBe(0);
      expect(await repo().recordExpiryNotices(days(now, 10))).toBe(0);
    });

    it('warns before a renewal onto a plan without a feature, naming it, and never in grace', async () => {
      const now = new Date();
      const old = await seedLicense(ctx.db, orgId, plans.GROWTH, { startsAt: days(now, -85), endsAt: days(now, 5) });
      const next = await seedLicense(ctx.db, orgId, plans.STARTER, {
        startsAt: old.endsAt,
        endsAt: addMonths(old.endsAt, 3),
      });
      const lost = plans.GROWTH.entitlements.features.filter(
        (feature) => !plans.STARTER.entitlements.features.includes(feature),
      );
      expect(lost).toContain('membership.levels');
      expect(await repo().recordExpiryNotices(now)).toBe(1);
      expect(await notices()).toEqual([
        expect.objectContaining({
          licenseId: old.id,
          stage: 'DAYS_7',
          featuresLost: lost,
          nextPlanName: next.planName,
        }),
      ]);
      expect(await repo().recordExpiryNotices(days(now, 4.5))).toBe(1);
      // Its end passes: no GRACE, the next license is in force.
      expect(await repo().recordExpiryNotices(days(now, 6))).toBe(0);
      expect(await repo().recordExpiryNotices(days(now, 20))).toBe(0);
      expect((await notices()).map((notice) => notice.stage)).toEqual(['DAYS_7', 'DAYS_1']);
    });

    it('names no lost feature, and no next plan, when there is no next license', async () => {
      const now = new Date();
      await seedLicense(ctx.db, orgId, plans.GROWTH, { startsAt: days(now, -85), endsAt: days(now, 5) });
      expect(await repo().recordExpiryNotices(now)).toBe(1);
      expect(await notices()).toEqual([expect.objectContaining({ featuresLost: [], nextPlanName: null })]);
    });

    it('records a step once when two passes run at once', async () => {
      const now = new Date();
      for (let i = 0; i < 5; i += 1) {
        const other = (await seedOrganization(ctx.db)).id;
        await seedLicense(ctx.db, other, plans.GROWTH, { startsAt: days(now, -80), endsAt: days(now, 3) });
      }
      const [a, b] = await Promise.all([repo().recordExpiryNotices(now), repo().recordExpiryNotices(now)]);
      expect(a + b).toBe(5);
      expect(await notices()).toHaveLength(5);
    });

    it('leaves archived organizations alone', async () => {
      const now = new Date();
      await seedLicense(ctx.db, orgId, plans.GROWTH, { startsAt: days(now, -80), endsAt: days(now, 3) });
      await ctx.db.update(schema.organizations).set({ status: 'ARCHIVED' }).where(eq(schema.organizations.id, orgId));
      expect(await repo().recordExpiryNotices(now)).toBe(0);
    });

    it('sends no reminder while the organization is closing, and the current step once that is cancelled', async () => {
      const now = new Date();
      await seedLicense(ctx.db, orgId, plans.GROWTH, { startsAt: days(now, -80), endsAt: days(now, 3) });
      await setClosesAt(days(now, 30));
      expect(await repo().recordExpiryNotices(now)).toBe(0);
      expect(await repo().recordExpiryNotices(days(now, 4))).toBe(0);
      await setClosesAt(null);
      expect(await repo().recordExpiryNotices(days(now, 4))).toBe(1);
      expect(await notices()).toEqual([expect.objectContaining({ stage: 'GRACE' })]);
    });
  });

  describe('an expired license', () => {
    let memberId: string;
    let key: { authorization: string };
    const earn = (idempotencyKey: string) =>
      ctx
        .http()
        .post('/v1/credits/earn')
        .set(key)
        .send({ organizationEndUserId: memberId, purchaseAmount: 10_000, idempotencyKey });

    beforeEach(async () => {
      await seedProgram(ctx.db, orgId);
      memberId = (await seedMember(ctx.db, orgId)).memberId;
      key = { authorization: `Bearer ${(await seedCredential(ctx.db, orgId)).rawKey}` };
    });

    it('still accepts transactions during the grace period', async () => {
      const now = new Date();
      await seedLicense(ctx.db, orgId, plans.GROWTH, { startsAt: days(now, -92), endsAt: days(now, -2) });
      await earn('in-grace').expect(201);
    });

    it('refuses new transactions with 402, and nothing else', async () => {
      const now = new Date();
      await seedLicense(ctx.db, orgId, plans.GROWTH, { startsAt: days(now, -100), endsAt: days(now, -10) });
      const refused = await earn('after-grace').expect(402);
      expect(refused.body).toMatchObject({ statusCode: 402, code: 'LICENSE_EXPIRED' });
      expect(await ctx.db.select().from(schema.loyaltyTransactions)).toEqual([]);

      // Reads keep working: balances, transactions and the voucher catalog.
      await ctx.http().get(`/v1/credits/members/${memberId}/balance`).set(key).expect(200);
      await ctx.http().get(`/v1/credits/members/${memberId}/transactions`).set(key).expect(200);
      await ctx.http().get('/v1/rewards/vouchers').set(key).expect(200);
      expect((await ctx.http().get('/v1/license').set(key).expect(200)).body.license.state).toBe('EXPIRED');
    });

    it('lets customers spend their points while the organization is closing, and refuses again once cancelled', async () => {
      const now = new Date();
      const license = await seedLicense(ctx.db, orgId, plans.GROWTH, {
        startsAt: days(now, -100),
        endsAt: days(now, -10),
      });
      await setOwnership(ctx.db, memberId, { confirmedBalance: 1000, suiCreditAccountId: '0xaccount' });
      const voucher = (
        await ctx
          .http()
          .post('/v1/rewards/vouchers')
          .set(key)
          .send({ code: 'last-coffee', title: 'Last coffee', discountType: 'FREE_ITEM', pointsCost: 100 })
          .expect(201)
      ).body as { id: string };
      await ctx.app.get(RewardsRepository).markVoucherPublished(voucher.id, '0xterms');
      const reserve = (idempotencyKey: string) =>
        ctx
          .http()
          .post('/v1/credits/redeem/reserve')
          .set(key)
          .send({ organizationEndUserId: memberId, pointsAmount: 100, idempotencyKey, ...POS_BENEFIT });
      const claim = (idempotencyKey: string) =>
        ctx
          .http()
          .post(`/v1/rewards/vouchers/${voucher.id}/claim`)
          .set(key)
          .send({ organizationEndUserId: memberId, idempotencyKey });

      expect((await reserve('pos-before').expect(402)).body.code).toBe('LICENSE_EXPIRED');
      expect((await claim('claim-before').expect(402)).body.code).toBe('LICENSE_EXPIRED');

      await setClosesAt(days(now, 20));
      await claim('claim-closing').expect(201);
      await reserve('pos-closing').expect(201);
      // Earning stays refused, by the closing. Both redeems count on the license's last month.
      expect((await earn('earn-closing').expect(409)).body.code).toBe('ORGANIZATION_CLOSING');
      const [usage] = await ctx.db
        .select()
        .from(schema.licenseUsage)
        .where(eq(schema.licenseUsage.licenseId, license.id));
      expect(usage).toMatchObject({ transactions: 2, periodEnd: license.endsAt });

      await setClosesAt(null);
      expect((await reserve('pos-after').expect(402)).body.code).toBe('LICENSE_EXPIRED');
      expect((await claim('claim-after').expect(402)).body.code).toBe('LICENSE_EXPIRED');
    });
  });

  describe('upgrade', () => {
    const renew = (body: object) =>
      ctx.http().post(`/v1/platform/organizations/${orgId}/license`).set(bearer('admin')).send(body);
    const all = () =>
      ctx.db
        .select()
        .from(schema.licenses)
        .where(eq(schema.licenses.organizationId, orgId))
        .orderBy(schema.licenses.createdAt);
    /** Whole days of `to` that `vndDays` (price × days) is worth, as an upgrade adds them. */
    const bonus = (vndDays: number, to: { monthlyPriceVnd: number }) => Math.floor(vndDays / to.monthlyPriceVnd + 1e-9);

    beforeEach(async () => {
      const id = (await ctx.http().post('/v1/console/auth/google').send({ idToken: 'admin' })).body.user.id;
      await ctx.db.update(schema.systemUsers).set({ systemRole: 'SYSTEM_ADMIN' }).where(eq(schema.systemUsers.id, id));
    });

    it('starts a higher tier now, adds the days left as days of it, and replaces the old license', async () => {
      const now = new Date();
      const starter = await seedLicense(ctx.db, orgId, plans.STARTER, {
        startsAt: days(now, -30),
        endsAt: days(now, 60),
      });
      const res = await renew({ planId: plans.GROWTH.id, months: 3 }).expect(201);
      const [old, growth] = await all();
      // Starter's 60 days at 990,000 a month are worth 19 days of Growth at 2,990,000.
      const left = (starter.endsAt.getTime() - growth.startsAt.getTime()) / DAY;
      expect(bonus(plans.STARTER.monthlyPriceVnd * left, plans.GROWTH)).toBe(19);
      expect(Math.abs(growth.startsAt.getTime() - now.getTime())).toBeLessThan(60_000);
      expect(growth.endsAt).toEqual(days(addMonths(growth.startsAt, 3), 19));
      expect(growth).toMatchObject({ tier: 'GROWTH', source: 'ADMIN', monthlyPriceVnd: 0 });
      expect(old).toMatchObject({ id: starter.id, replacedByLicenseId: growth.id, endsAt: starter.endsAt });
      // In force at once, with Growth's limits.
      expect(res.body.license).toMatchObject({ id: growth.id, tier: 'GROWTH' });
      expect(res.body.license.entitlements.limits.apiKeys).toBe(plans.GROWTH.entitlements.limits.apiKeys);
      const [audit] = await ctx.db.select().from(schema.auditLog).where(eq(schema.auditLog.action, 'license.granted'));
      expect(audit).toMatchObject({ organizationId: orgId, targetType: 'license', targetId: growth.id });
      expect(audit.changes).toMatchObject({ kind: 'UPGRADE', bonusDays: 19, months: 3, replaced: [starter.id] });
    });

    it('starts an upgrade from a free admin grant now without bonus days', async () => {
      await renew({ planId: plans.STARTER.id, months: 3 }).expect(201);
      const [starter] = await all();
      expect(starter).toMatchObject({ source: 'ADMIN', monthlyPriceVnd: 0 });

      const now = new Date();
      const res = await renew({ planId: plans.GROWTH.id, months: 3 }).expect(201);
      const [, growth] = await all();
      expect(Math.abs(growth.startsAt.getTime() - now.getTime())).toBeLessThan(60_000);
      expect(growth.endsAt).toEqual(addMonths(growth.startsAt, 3));
      expect(res.body.license).toMatchObject({ id: growth.id, tier: 'GROWTH' });
      const [audit] = await ctx.db.select().from(schema.auditLog).where(eq(schema.auditLog.targetId, growth.id));
      expect(audit).toMatchObject({ action: 'license.granted', changes: { kind: 'UPGRADE', bonusDays: 0 } });
    });

    it('counts a renewal already queued and replaces it too', async () => {
      const now = new Date();
      const starter = await seedLicense(ctx.db, orgId, plans.STARTER, {
        startsAt: days(now, -60),
        endsAt: days(now, 30),
      });
      const queued = await seedLicense(ctx.db, orgId, plans.STARTER, {
        startsAt: starter.endsAt,
        endsAt: addMonths(starter.endsAt, 3),
      });
      await renew({ planId: plans.GROWTH.id, months: 1 }).expect(201);
      const [, , growth] = await all();
      const left =
        (starter.endsAt.getTime() - growth.startsAt.getTime() + queued.endsAt.getTime() - queued.startsAt.getTime()) /
        DAY;
      const expected = bonus(plans.STARTER.monthlyPriceVnd * left, plans.GROWTH);
      expect(expected).toBeGreaterThan(35);
      expect(growth.endsAt).toEqual(days(addMonths(growth.startsAt, 1), expected));
      for (const old of (await all()).slice(0, 2)) expect(old.replacedByLicenseId).toBe(growth.id);
      // The queued Starter never takes over: Growth stays in force after its start, for the read and
      // for the limits.
      const later = days(queued.startsAt, 1);
      expect((await repo().current(orgId, later))?.id).toBe(growth.id);
      expect((await licenseInForce(ctx.db, orgId, later))?.id).toBe(growth.id);
      // Only Growth is reminded of its end, even once the replaced Starter would have been ending.
      await repo().recordExpiryNotices(days(queued.endsAt, -1));
      const sent = await eventsOfType(ctx.db, 'license.expiry_notice');
      expect(sent.length).toBeGreaterThan(0);
      for (const event of sent) expect((event.payload as { licenseId: string }).licenseId).toBe(growth.id);
    });

    it('starts a paid plan now from a trial, with nothing added', async () => {
      const now = new Date();
      await seedLicense(ctx.db, orgId, plans.TRIAL, { startsAt: days(now, -4), endsAt: days(now, 10) });
      await renew({ planId: plans.STARTER.id, months: 3 }).expect(201);
      const [, starter] = await all();
      expect(starter.endsAt).toEqual(addMonths(starter.startsAt, 3));
      expect(Math.abs(starter.startsAt.getTime() - now.getTime())).toBeLessThan(60_000);
    });

    it('follows the current license on a lower tier: a downgrade waits for its end', async () => {
      const now = new Date();
      const growth = await seedLicense(ctx.db, orgId, plans.GROWTH, {
        startsAt: days(now, -10),
        endsAt: days(now, 20),
      });
      await renew({ planId: plans.STARTER.id, months: 3 }).expect(201);
      const [current, starter] = await all();
      expect(starter.startsAt).toEqual(growth.endsAt);
      expect(current.replacedByLicenseId).toBeNull();
      const [audit] = await ctx.db.select().from(schema.auditLog).where(eq(schema.auditLog.action, 'license.granted'));
      expect(audit.changes).toMatchObject({ kind: 'RENEWAL', bonusDays: 0, replaced: [] });
    });

    it('is not an upgrade once the license has expired: it starts now, with nothing added', async () => {
      const now = new Date();
      const starter = await seedLicense(ctx.db, orgId, plans.STARTER, {
        startsAt: days(now, -100),
        endsAt: days(now, -10),
      });
      await renew({ planId: plans.GROWTH.id, months: 3 }).expect(201);
      const [old, growth] = await all();
      expect(old.replacedByLicenseId).toBeNull();
      expect(growth.endsAt).toEqual(addMonths(growth.startsAt, 3));
      expect(old.id).toBe(starter.id);
    });
  });

  describe('renewal', () => {
    const renew = (body: object, actor = 'admin', organizationId = orgId) =>
      ctx.http().post(`/v1/platform/organizations/${organizationId}/license`).set(bearer(actor)).send(body);
    const licenses = () =>
      ctx.db
        .select()
        .from(schema.licenses)
        .where(eq(schema.licenses.organizationId, orgId))
        .orderBy(schema.licenses.startsAt);

    beforeEach(async () => {
      for (const actor of ['admin', 'owner']) {
        const id = (await ctx.http().post('/v1/console/auth/google').send({ idToken: actor })).body.user.id;
        if (actor === 'admin')
          await ctx.db
            .update(schema.systemUsers)
            .set({ systemRole: 'SYSTEM_ADMIN' })
            .where(eq(schema.systemUsers.id, id));
        else
          await ctx.db
            .insert(schema.organizationMemberships)
            .values({ organizationId: orgId, systemUserId: id, role: 'OWNER' });
      }
    });

    it.each([
      ['active', 10],
      ['in grace', -3],
    ])('follows a license of the same tier that is %s from its end', async (_label, endsIn) => {
      const now = new Date();
      const current = await seedLicense(ctx.db, orgId, plans.STARTER, {
        startsAt: days(now, endsIn - 90),
        endsAt: days(now, endsIn),
      });
      const res = await renew({ planId: plans.STARTER.id, months: 3 }).expect(201);
      const [, renewed] = await licenses();
      expect(renewed).toMatchObject({ tier: 'STARTER', source: 'ADMIN', startsAt: current.endsAt });
      expect(renewed.endsAt).toEqual(addMonths(current.endsAt, 3));
      expect(renewed.entitlements).toEqual(plans.STARTER.entitlements);
      // In grace the renewal is in force at once; while active, the current one still is.
      expect(res.body.license.id).toBe(endsIn < 0 ? renewed.id : current.id);
    });

    it('starts now once the license has expired, and transactions work again', async () => {
      const now = new Date();
      await seedLicense(ctx.db, orgId, plans.GROWTH, { startsAt: days(now, -100), endsAt: days(now, -10) });
      const res = await renew({ planId: plans.GROWTH.id, months: 1 }).expect(201);
      expect(res.body.license.state).toBe('ACTIVE');
      const [, renewed] = await licenses();
      expect(Math.abs(renewed.startsAt.getTime() - Date.now())).toBeLessThan(60_000);

      await seedProgram(ctx.db, orgId);
      const memberId = (await seedMember(ctx.db, orgId)).memberId;
      const { rawKey } = await seedCredential(ctx.db, orgId);
      await ctx
        .http()
        .post('/v1/credits/earn')
        .set('Authorization', `Bearer ${rawKey}`)
        .send({ organizationEndUserId: memberId, purchaseAmount: 10_000, idempotencyKey: 'renewed' })
        .expect(201);
    });

    it('chains renewals made one after the other, and starts now without any license', async () => {
      await renew({ planId: plans.STARTER.id, months: 3 }).expect(201);
      await renew({ planId: plans.STARTER.id, months: 3 }).expect(201);
      const [first, second] = await licenses();
      expect(second.startsAt).toEqual(first.endsAt);
    });

    it('waits for a renewal in progress and follows it, instead of overlapping it', async () => {
      // A first renewal holds the organization's row and has just written its license, not committed.
      let release!: () => void;
      const gate = new Promise<void>((resolve) => (release = resolve));
      let held!: () => void;
      const holding = new Promise<void>((resolve) => (held = resolve));
      const now = new Date();
      const first = ctx.db.transaction(async (tx) => {
        await tx.select().from(schema.organizations).where(eq(schema.organizations.id, orgId)).for('update');
        await tx.insert(schema.licenses).values({
          organizationId: orgId,
          planId: plans.STARTER.id,
          tier: 'STARTER',
          planName: plans.STARTER.name,
          entitlements: plans.STARTER.entitlements,
          monthlyPriceVnd: plans.STARTER.monthlyPriceVnd,
          source: 'ADMIN',
          startsAt: now,
          endsAt: addMonths(now, 1),
        });
        held();
        await gate;
      });
      await holding;
      const second = repo().renew({ organizationId: orgId, plan: plans.STARTER, months: 1, source: 'ADMIN', now });
      await new Promise((resolve) => setTimeout(resolve, 200));
      release();
      await first;
      await second;
      const [one, two] = await licenses();
      expect(two.startsAt).toEqual(one.endsAt);
    });

    it('is for the System Admin only, with a valid active plan and term', async () => {
      await renew({ planId: plans.GROWTH.id, months: 3 }, 'owner').expect(403);
      await renew({ planId: plans.GROWTH.id, months: 0 }).expect(400);
      await renew({ planId: plans.GROWTH.id, months: 37 }).expect(400);
      await renew({ planId: plans.GROWTH.id, months: 3, extra: true }).expect(400);
      await renew({ planId: 'not-a-uuid', months: 3 }).expect(400);
      await renew({ planId: plans.TRIAL.id, months: 1 }).expect(400);
      await ctx.db
        .update(schema.licensePlans)
        .set({ active: false })
        .where(eq(schema.licensePlans.id, plans.STARTER.id));
      await renew({ planId: plans.STARTER.id, months: 3 }).expect(400);
      await renew({ planId: plans.GROWTH.id, months: 3 }, 'admin', '00000000-0000-4000-8000-000000000000').expect(404);
      expect(await licenses()).toEqual([]);
    });
  });
});
