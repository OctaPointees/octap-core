import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import type { LicenseEntitlements } from '@octap/contracts';
import { LicensesRepository } from '#infra/db/repositories/licenses.repository.js';
import { createTestApp } from './support/app.js';
import {
  resetDb,
  schema,
  seedCredential,
  seedLicense,
  seedLicensePlans,
  seedMember,
  seedOrganization,
  seedProgram,
} from './support/db.js';

const DAY = 86_400_000;

describe('license refusals for the platform (OCT-346, part 3)', () => {
  let ctx: Awaited<ReturnType<typeof createTestApp>>;
  let orgId: string;
  let ids: Record<string, string>;
  let plans: Awaited<ReturnType<typeof seedLicensePlans>>;
  let memberId: string;
  let apiKey: { authorization: string };
  const bearer = (actor: string) => ({ Authorization: `Bearer ${actor}` });

  /** A license on the Growth plan's row with these limits (and every feature unless given). */
  const license = (
    limits: Partial<LicenseEntitlements['limits']>,
    options: { features?: LicenseEntitlements['features']; startsAt?: Date; endsAt?: Date } = {},
  ) =>
    seedLicense(
      ctx.db,
      orgId,
      {
        ...plans.GROWTH,
        entitlements: {
          features: options.features ?? plans.GROWTH.entitlements.features,
          limits: {
            transactionsMonthly: null,
            members: null,
            apiKeys: null,
            teamMembers: null,
            assistantTokensMonthly: null,
            ...limits,
          },
        },
      },
      { startsAt: options.startsAt ?? new Date(Date.now() - DAY), endsAt: options.endsAt },
    );
  const earn = (key: string) =>
    ctx
      .http()
      .post('/v1/credits/earn')
      .set(apiKey)
      .send({ organizationEndUserId: memberId, purchaseAmount: 10_000, idempotencyKey: key });
  const usage = async () => (await ctx.db.select().from(schema.licenseUsage))[0];
  const refusedEvents = async () =>
    (await ctx.db.select().from(schema.organizationEvents)).filter((event) => event.type === 'license.limit_refused');
  const platformFeed = async () =>
    (await ctx.http().get('/v1/platform/notifications').set(bearer('admin')).expect(200)).body.items as {
      type: string;
      severity: string;
      organizationId: string;
      data: Record<string, unknown>;
    }[];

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
    orgId = (await seedOrganization(ctx.db)).id;
    await seedProgram(ctx.db, orgId);
    for (const actor of ['owner', 'admin']) {
      ids[actor] = (await ctx.http().post('/v1/console/auth/google').send({ idToken: actor })).body.user.id;
    }
    await ctx.db.insert(schema.organizationMemberships).values({
      organizationId: orgId,
      systemUserId: ids.owner,
      role: 'OWNER',
    });
    await ctx.db
      .update(schema.systemUsers)
      .set({ systemRole: 'SYSTEM_ADMIN' })
      .where(eq(schema.systemUsers.id, ids.admin));
    memberId = (await seedMember(ctx.db, orgId)).memberId;
    apiKey = { authorization: `Bearer ${(await seedCredential(ctx.db, orgId)).rawKey}` };
  });

  it('counts a refusal at 110% although the refused request rolled back, and records the first one only', async () => {
    await license({ transactionsMonthly: 10 });
    await platformFeed(); // The System Admin's first look: the feed starts here.
    for (let i = 0; i < 11; i += 1) await earn(`earn-${i}`).expect(201);
    const refused = await earn('earn-11').expect(402);
    // The client still gets the refusal as it was, with no organization id added.
    expect(refused.body).toEqual({
      statusCode: 402,
      code: 'LICENSE_LIMIT_REACHED',
      limit: 'transactionsMonthly',
      used: 11,
      allowed: 10,
      message: expect.any(String),
    });
    expect(await usage()).toMatchObject({
      transactions: 11,
      refusedTransactions: 1,
      refusedResources: 0,
      lastRefusedAt: expect.any(Date),
    });
    await earn('earn-12').expect(402);
    await earn('earn-13').expect(402);
    expect((await usage()).refusedTransactions).toBe(3);

    const events = await refusedEvents();
    expect(events).toHaveLength(1);
    expect(events[0].payload).toMatchObject({
      code: 'LICENSE_LIMIT_REACHED',
      limit: 'transactionsMonthly',
      used: 11,
      allowed: 10,
      tier: 'GROWTH',
    });
    // Reaching 100% and the first refusal both reach the System Admin; 80% stays with the Owner.
    const feed = await platformFeed();
    expect(feed.map((item) => [item.type, item.severity])).toEqual([
      ['license.limit_refused', 'WARNING'],
      ['license.usage_threshold', 'WARNING'],
    ]);
    expect(feed[1].data).toMatchObject({ threshold: 100 });

    const [row] = (await ctx.http().get('/v1/platform/licenses').set(bearer('admin')).expect(200)).body.items;
    expect(row.refusedThisMonth).toEqual({ transactions: 3, resources: 0 });
    const history = (
      await ctx.http().get(`/v1/platform/organizations/${orgId}/license/history`).set(bearer('admin')).expect(200)
    ).body;
    expect(history.licenses[0].months[0]).toMatchObject({
      transactions: 11,
      refused: { transactions: 3, resources: 0 },
    });
    expect(history.licenses[0].months[0].lastRefusedAt).toEqual(expect.any(String));
  });

  it('counts a full resource apart, without an event; an expired license as a refused transaction; never a missing feature', async () => {
    const full = await license({ apiKeys: 1 }, { features: [] });
    const createKey = () =>
      ctx
        .http()
        .post(`/v1/console/organizations/${orgId}/api-credentials`)
        .set(bearer('owner'))
        .send({ name: 'pos', scope: 'read' });
    await createKey().expect(402);
    // A refusal alone creates the month's row, with no transactions.
    expect(await usage()).toMatchObject({
      licenseId: full.id,
      transactions: 0,
      refusedTransactions: 0,
      refusedResources: 1,
    });
    await createKey().expect(402);
    expect((await usage()).refusedResources).toBe(2);
    // The Owner got the 402 in the console: no notification for a refused resource.
    expect(await refusedEvents()).toEqual([]);

    // `webhooks` isn't in this license: a missing feature is refused but never counted.
    await ctx
      .http()
      .post(`/v1/console/organizations/${orgId}/webhooks/endpoints`)
      .set(bearer('owner'))
      .send({ url: 'https://example.com/hooks' })
      .expect(402);
    expect((await usage()).refusedResources).toBe(2);

    await ctx.db.delete(schema.licenseUsage);
    await ctx.db.delete(schema.organizationEvents);
    await ctx.db.delete(schema.licenses);
    const endsAt = new Date(Date.now() - 20 * DAY);
    await license({}, { startsAt: new Date(Date.now() - 50 * DAY), endsAt });
    expect((await earn('after-expiry').expect(402)).body.code).toBe('LICENSE_EXPIRED');
    // An expired license keeps counting on its last month.
    expect(await usage()).toMatchObject({ refusedTransactions: 1, refusedResources: 0, periodEnd: endsAt });
    expect((await refusedEvents())[0].payload).toMatchObject({ code: 'LICENSE_EXPIRED', limit: null, used: null });
  });

  it('counts nothing for an organization without a license', async () => {
    for (let i = 0; i < 3; i += 1) await earn(`free-${i}`).expect(201);
    expect(await ctx.db.select().from(schema.licenseUsage)).toEqual([]);
    expect(await refusedEvents()).toEqual([]);
  });

  it("starts each license month's count afresh, with its own first event", async () => {
    const startsAt = new Date(Date.now() - 40 * DAY);
    await license({ transactionsMonthly: 1 }, { startsAt, endsAt: new Date(Date.now() + 50 * DAY) });
    const repo = new LicensesRepository(ctx.db);
    const refusal = {
      statusCode: 402,
      code: 'LICENSE_LIMIT_REACHED',
      limit: 'transactionsMonthly',
      message: 'full',
    } as const;
    const lastMonth = new Date(startsAt.getTime() + 2 * DAY);
    expect(await repo.recordRefusal(orgId, refusal, lastMonth)).toEqual({ transactions: 1, resources: 0 });
    expect(await repo.recordRefusal(orgId, refusal, lastMonth)).toEqual({ transactions: 2, resources: 0 });
    expect(await repo.recordRefusal(orgId, refusal)).toEqual({ transactions: 1, resources: 0 });
    // A refused resource counts apart, and records no event.
    expect(await repo.recordRefusal(orgId, { ...refusal, limit: 'members' })).toEqual({
      transactions: 1,
      resources: 1,
    });
    const months = await ctx.db.select().from(schema.licenseUsage).orderBy(schema.licenseUsage.periodStart);
    expect(months.map((month) => month.refusedTransactions)).toEqual([2, 1]);
    expect((await refusedEvents()).map((event) => (event.payload as { periodStart: string }).periodStart)).toEqual(
      months.map((month) => month.periodStart.toISOString()),
    );
    // A missing feature is never counted, even when called directly.
    expect(await repo.recordRefusal(orgId, { ...refusal, code: 'LICENSE_FEATURE_NOT_INCLUDED' })).toBeNull();
  });
});
