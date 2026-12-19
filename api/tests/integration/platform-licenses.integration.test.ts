import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { and, eq } from 'drizzle-orm';
import { createTestApp } from './support/app.js';
import {
  resetDb,
  schema,
  seedCredential,
  seedLicense,
  seedLicensePlans,
  seedMember,
  seedOrganization,
} from './support/db.js';
import { licensePeriod } from '#infra/db/repositories/license-period.js';

const DAY = 86_400_000;

describe('platform license list and history (OCT-346)', () => {
  let ctx: Awaited<ReturnType<typeof createTestApp>>;
  let plans: Awaited<ReturnType<typeof seedLicensePlans>>;
  let ids: Record<string, string>;
  let orgId: string;
  const bearer = (actor: string) => `Bearer ${actor}`;
  const list = async (query = '', actor = 'admin', status = 200) =>
    (await ctx.http().get(`/v1/platform/licenses${query}`).set('Authorization', bearer(actor)).expect(status)).body;

  /** Sets the license month's counted transactions, as earns and claims would have left them. */
  const setTransactions = async (organizationId: string, license: typeof schema.licenses.$inferSelect, n: number) => {
    const period = licensePeriod(license.startsAt, license.endsAt, new Date());
    await ctx.db
      .insert(schema.licenseUsage)
      .values({
        organizationId,
        licenseId: license.id,
        periodStart: period.start,
        periodEnd: period.end,
        transactions: n,
      })
      .onConflictDoUpdate({
        target: [schema.licenseUsage.licenseId, schema.licenseUsage.periodStart],
        set: { transactions: n },
      });
  };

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
    ids = {};
    orgId = (await seedOrganization(ctx.db, { name: 'Cafe One' })).id;
    for (const actor of ['owner', 'developer', 'admin']) {
      ids[actor] = (await ctx.http().post('/v1/console/auth/google').send({ idToken: actor })).body.user.id;
      if (actor !== 'admin')
        await ctx.db.insert(schema.organizationMemberships).values({
          organizationId: orgId,
          systemUserId: ids[actor],
          role: actor === 'owner' ? 'OWNER' : 'BUSINESS_DEVELOPER',
        });
    }
    await ctx.db
      .update(schema.systemUsers)
      .set({ systemRole: 'SYSTEM_ADMIN' })
      .where(eq(schema.systemUsers.id, ids.admin));
  });

  it('answers 403 to anyone but the System Admin', async () => {
    await list('', 'owner', 403);
    await list('', 'developer', 403);
    await ctx.http().get('/v1/platform/licenses').expect(401);
    const res = await ctx.http().get('/v1/platform/licenses').set('Authorization', bearer('admin')).expect(200);
    expect(res.headers['cache-control']).toBe('no-store');
  });

  it('lists each organization with its license, usage against every limit and the percentages', async () => {
    const startsAt = new Date(Date.now() - 3 * DAY);
    const endsAt = new Date(Date.now() + 27 * DAY);
    const license = await seedLicense(ctx.db, orgId, plans.TRIAL, { startsAt, endsAt });
    await setTransactions(orgId, license, 800);
    await seedMember(ctx.db, orgId);
    await seedCredential(ctx.db, orgId);
    await seedCredential(ctx.db, orgId, { status: 'REVOKED' });
    const bare = await seedOrganization(ctx.db, { name: 'No License Yet' });
    await seedOrganization(ctx.db, { name: 'Archived', status: 'ARCHIVED' });

    const page = await list();
    expect(page).toMatchObject({ total: 2, limit: 50, offset: 0 });
    const period = licensePeriod(startsAt, endsAt, new Date());
    // Trial limits: 1000 transactions, 500 members, 2 API keys, 3 team members.
    expect(page.items[0]).toEqual({
      organizationId: orgId,
      organizationName: 'Cafe One',
      license: {
        id: license.id,
        planId: plans.TRIAL.id,
        tier: 'TRIAL',
        planName: 'Trial',
        source: 'ADMIN',
        startsAt: startsAt.toISOString(),
        endsAt: endsAt.toISOString(),
        graceEndsAt: new Date(endsAt.getTime() + 7 * DAY).toISOString(),
        daysLeft: 27,
      },
      state: 'ACTIVE',
      periodStart: period.start.toISOString(),
      periodEnd: period.end.toISOString(),
      usage: {
        transactionsMonthly: { used: 800, allowed: 1000, percent: 80 },
        members: { used: 1, allowed: 500, percent: 0 },
        apiKeys: { used: 1, allowed: 2, percent: 50 },
        teamMembers: { used: 2, allowed: 3, percent: 66 },
        // The trial has no assistant, so no token allowance.
        assistantTokensMonthly: { used: 0, allowed: null, percent: null },
      },
      usagePercent: 80,
      refusedThisMonth: { transactions: 0, resources: 0 },
    });
    // Never limited, but listed, with what it uses and no percentages.
    expect(page.items[1]).toEqual({
      organizationId: bare.id,
      organizationName: 'No License Yet',
      license: null,
      state: 'NONE',
      periodStart: null,
      periodEnd: null,
      usage: {
        transactionsMonthly: { used: 0, allowed: null, percent: null },
        members: { used: 0, allowed: null, percent: null },
        apiKeys: { used: 0, allowed: null, percent: null },
        teamMembers: { used: 0, allowed: null, percent: null },
        assistantTokensMonthly: { used: 0, allowed: null, percent: null },
      },
      usagePercent: null,
      refusedThisMonth: { transactions: 0, resources: 0 },
    });
  });

  it('filters "usage at least 80%" exactly at the warning: 799 of 1000 is 79%, 800 is 80%', async () => {
    const at799 = await seedOrganization(ctx.db, { name: 'At 799' });
    await setTransactions(at799.id, await seedLicense(ctx.db, at799.id, plans.TRIAL), 799);
    await setTransactions(orgId, await seedLicense(ctx.db, orgId, plans.TRIAL), 800);
    const over = await seedOrganization(ctx.db, { name: 'Over' });
    await setTransactions(over.id, await seedLicense(ctx.db, over.id, plans.TRIAL), 1100);

    const page = await list('?minUsagePercent=80&sort=usage');
    expect(page.total).toBe(2);
    expect(
      page.items.map((item: { organizationName: string; usagePercent: number }) => [
        item.organizationName,
        item.usagePercent,
      ]),
    ).toEqual([
      ['Over', 110],
      ['Cafe One', 80],
    ]);
    const all = await list('?sort=usage');
    expect(all.items.find((item: { organizationId: string }) => item.organizationId === at799.id).usagePercent).toBe(
      79,
    );
  });

  it('takes the highest limit as the organization’s percentage, and a null limit as none', async () => {
    // Enterprise: no transaction, member or team limit; 25 API keys.
    await seedLicense(ctx.db, orgId, plans.ENTERPRISE);
    for (let i = 0; i < 5; i += 1) await seedCredential(ctx.db, orgId);
    const [item] = (await list()).items;
    expect(item.usage.transactionsMonthly).toEqual({ used: 0, allowed: null, percent: null });
    expect(item.usage.apiKeys).toEqual({ used: 5, allowed: 25, percent: 20 });
    expect(item.usagePercent).toBe(20);
  });

  it('filters "expires within N days" to ACTIVE licenses, and by state and tier', async () => {
    await seedLicense(ctx.db, orgId, plans.GROWTH, {
      startsAt: new Date(Date.now() - DAY),
      endsAt: new Date(Date.now() + 5 * DAY),
    });
    const later = await seedOrganization(ctx.db, { name: 'Later' });
    await seedLicense(ctx.db, later.id, plans.STARTER, {
      startsAt: new Date(Date.now() - DAY),
      endsAt: new Date(Date.now() + 10 * DAY),
    });
    const grace = await seedOrganization(ctx.db, { name: 'In grace' });
    await seedLicense(ctx.db, grace.id, plans.STARTER, {
      startsAt: new Date(Date.now() - 30 * DAY),
      endsAt: new Date(Date.now() - 2 * DAY),
    });
    const expired = await seedOrganization(ctx.db, { name: 'Expired' });
    await seedLicense(ctx.db, expired.id, plans.STARTER, {
      startsAt: new Date(Date.now() - 40 * DAY),
      endsAt: new Date(Date.now() - 20 * DAY),
    });
    await seedOrganization(ctx.db, { name: 'None' });

    const names = async (query: string) =>
      (await list(query)).items.map((item: { organizationName: string }) => item.organizationName);
    expect(await names('?expiresWithinDays=7')).toEqual(['Cafe One']);
    expect(await names('?expiresWithinDays=10')).toEqual(['Cafe One', 'Later']);
    expect(await names('?state=GRACE')).toEqual(['In grace']);
    expect(await names('?state=EXPIRED')).toEqual(['Expired']);
    expect(await names('?state=NONE')).toEqual(['None']);
    expect(await names('?tier=STARTER')).toEqual(['Expired', 'In grace', 'Later']);
    // Soonest end first; no license last.
    expect(await names('')).toEqual(['Expired', 'In grace', 'Cafe One', 'Later', 'None']);
  });

  it('keeps counting an expired license’s last month', async () => {
    const startsAt = new Date(Date.now() - 50 * DAY);
    const endsAt = new Date(Date.now() - 20 * DAY);
    const license = await seedLicense(ctx.db, orgId, plans.TRIAL, { startsAt, endsAt });
    await setTransactions(orgId, license, 900);
    const [item] = (await list()).items;
    expect(item.state).toBe('EXPIRED');
    expect(item.usage.transactionsMonthly).toEqual({ used: 900, allowed: 1000, percent: 90 });
    expect(item.periodEnd).toBe(endsAt.toISOString());
  });

  it('pages with limit and offset, and counts every match', async () => {
    for (let i = 0; i < 4; i += 1) await seedOrganization(ctx.db);
    const first = await list('?limit=2');
    expect(first).toMatchObject({ total: 5, limit: 2, offset: 0 });
    expect(first.items).toHaveLength(2);
    const last = await list('?limit=2&offset=4');
    expect(last.items).toHaveLength(1);
    const past = await list('?limit=2&offset=10');
    expect(past).toMatchObject({ items: [], total: 5 });
    const ids = [...first.items, ...(await list('?limit=2&offset=2')).items, ...last.items].map(
      (item: { organizationId: string }) => item.organizationId,
    );
    expect(new Set(ids).size).toBe(5);
  });

  it('refuses unknown or malformed parameters with 400', async () => {
    for (const query of [
      '?state=PAUSED',
      '?tier=GOLD',
      '?sort=name',
      '?limit=0',
      '?limit=101',
      '?offset=-1',
      '?minUsagePercent=111',
      '?expiresWithinDays=abc',
      '?page=2',
    ])
      await list(query, 'admin', 400);
  });

  describe('history (part 2)', () => {
    const history = async (organizationId = orgId, actor = 'admin', status = 200) =>
      (
        await ctx
          .http()
          .get(`/v1/platform/organizations/${organizationId}/license/history`)
          .set('Authorization', bearer(actor))
          .expect(status)
      ).body;
    const reads = () =>
      ctx.db
        .select()
        .from(schema.auditLog)
        .where(
          and(eq(schema.auditLog.organizationId, orgId), eq(schema.auditLog.action, 'platform.license_history.read')),
        );

    it('answers 403 to anyone but the System Admin, and 404 for an unknown organization', async () => {
      await history(orgId, 'owner', 403);
      await history(orgId, 'developer', 403);
      await history('00000000-0000-4000-8000-000000000000', 'admin', 404);
      expect(await reads()).toEqual([]);
    });

    it('lists every license newest first, with each month’s counted transactions and warnings', async () => {
      const trial = await seedLicense(ctx.db, orgId, plans.TRIAL, {
        startsAt: new Date(Date.now() - 74 * DAY),
        endsAt: new Date(Date.now() - 60 * DAY),
        source: 'TRIAL',
      });
      const warnedAt = new Date(Date.now() - 62 * DAY);
      await ctx.db.insert(schema.licenseUsage).values({
        organizationId: orgId,
        licenseId: trial.id,
        periodStart: trial.startsAt,
        periodEnd: trial.endsAt,
        transactions: 1000,
        warned80At: new Date(warnedAt.getTime() - DAY),
        warned100At: warnedAt,
      });
      const starter = await seedLicense(ctx.db, orgId, plans.STARTER, {
        startsAt: new Date(Date.now() - 45 * DAY),
        endsAt: new Date(Date.now() + 45 * DAY),
      });
      // Two months of the Starter license: the earlier one, and the current one.
      const first = licensePeriod(starter.startsAt, starter.endsAt, new Date(starter.startsAt.getTime() + DAY));
      await ctx.db.insert(schema.licenseUsage).values({
        organizationId: orgId,
        licenseId: starter.id,
        periodStart: first.start,
        periodEnd: first.end,
        transactions: 120,
      });
      await setTransactions(orgId, starter, 7);
      // Another organization's history never shows up here.
      const other = await seedOrganization(ctx.db);
      await setTransactions(other.id, await seedLicense(ctx.db, other.id, plans.GROWTH), 50);

      const body = await history();
      expect(body.organizationId).toBe(orgId);
      expect(body.licenses.map((license: { id: string }) => license.id)).toEqual([starter.id, trial.id]);
      const [current, old] = body.licenses;
      expect(current).toMatchObject({ tier: 'STARTER', state: 'ACTIVE', replacedByLicenseId: null });
      expect(current.months.map((month: { transactions: number }) => month.transactions)).toEqual([7, 120]);
      expect(current.months[1]).toEqual({
        periodStart: first.start.toISOString(),
        periodEnd: first.end.toISOString(),
        transactions: 120,
        warned80At: null,
        warned100At: null,
        refused: { transactions: 0, resources: 0 },
        lastRefusedAt: null,
      });
      expect(old).toMatchObject({
        tier: 'TRIAL',
        source: 'TRIAL',
        state: 'EXPIRED',
        entitlements: plans.TRIAL.entitlements,
        months: [
          {
            periodStart: trial.startsAt.toISOString(),
            periodEnd: trial.endsAt.toISOString(),
            transactions: 1000,
            warned80At: new Date(warnedAt.getTime() - DAY).toISOString(),
            warned100At: warnedAt.toISOString(),
          },
        ],
      });
    });

    it('keeps a license replaced by an upgrade, and records the read in the organization’s audit log', async () => {
      const starter = await seedLicense(ctx.db, orgId, plans.STARTER, { startsAt: new Date(Date.now() - 10 * DAY) });
      const growth = await seedLicense(ctx.db, orgId, plans.GROWTH, { startsAt: new Date(Date.now() - DAY) });
      await ctx.db
        .update(schema.licenses)
        .set({ replacedByLicenseId: growth.id })
        .where(eq(schema.licenses.id, starter.id));

      const body = await history();
      expect(
        body.licenses.map((license: { replacedByLicenseId: string | null }) => license.replacedByLicenseId),
      ).toEqual([null, growth.id]);
      const [read] = await reads();
      expect(read).toMatchObject({
        actorType: 'USER',
        actorId: ids.admin,
        targetType: 'organization',
        targetId: orgId,
        changes: { view: 'history' },
      });
    });

    it('answers an empty list for an organization that never had a license', async () => {
      expect(await history()).toEqual({ organizationId: orgId, licenses: [] });
    });
  });
});
