import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { and, eq } from 'drizzle-orm';
import { createTestApp } from '../support/app.js';
import {
  resetDb,
  schema,
  seedCredential,
  seedLicense,
  seedLicensePlans,
  seedOrganization,
  seedProgram,
} from '../support/db.js';

describe('console setup summary', () => {
  let ctx: Awaited<ReturnType<typeof createTestApp>>;
  let orgId: string;
  let ids: Record<string, string>;
  let plans: Awaited<ReturnType<typeof seedLicensePlans>>;
  const read = (actor: string, status = 200) =>
    ctx
      .http()
      .get(`/v1/console/organizations/${orgId}/setup`)
      .set({ Authorization: `Bearer ${actor}` })
      .expect(status);
  const byKey = (body: { items: Array<{ key: string }> }) =>
    Object.fromEntries(body.items.map((item) => [item.key, item]));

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
    for (const actor of ['owner', 'developer', 'outsider']) {
      ids[actor] = (await ctx.http().post('/v1/console/auth/google').send({ idToken: actor })).body.user.id;
      if (actor !== 'outsider')
        await ctx.db.insert(schema.organizationMemberships).values({
          organizationId: orgId,
          systemUserId: ids[actor],
          role: actor === 'owner' ? 'OWNER' : 'BUSINESS_DEVELOPER',
        });
    }
  });

  it('lists every item, nothing done yet, for the Owner and Business Developers only', async () => {
    // The founder alone: the team isn't set up yet.
    await ctx.db
      .delete(schema.organizationMemberships)
      .where(
        and(
          eq(schema.organizationMemberships.organizationId, orgId),
          eq(schema.organizationMemberships.systemUserId, ids.developer),
        ),
      );
    const body = (await read('owner')).body;
    expect(body.items.map((item: { key: string }) => item.key)).toEqual([
      'pointsRules',
      'apiKey',
      'webhook',
      'membershipLevels',
      'voucher',
      'campaign',
      'team',
      'signInOrigin',
    ]);
    // No license limits nothing, so every item is included.
    for (const item of body.items)
      expect(item).toEqual({ key: item.key, done: false, included: true, upgradeTo: null });
    await read('outsider', 403);
  });

  it('ticks what the organization has, and names the plan that includes what its plan leaves out', async () => {
    await seedLicense(ctx.db, orgId, plans.STARTER, {
      startsAt: new Date(Date.now() - 86_400_000),
      endsAt: new Date(Date.now() + 30 * 86_400_000),
    });
    await seedProgram(ctx.db, orgId);
    await seedCredential(ctx.db, orgId);
    await ctx.db
      .update(schema.organizations)
      .set({ signInOrigins: ['https://shop.example'] })
      .where(eq(schema.organizations.id, orgId));
    const items = byKey((await read('developer')).body);
    expect(items.pointsRules).toMatchObject({ done: true, included: true });
    expect(items.apiKey).toMatchObject({ done: true });
    expect(items.team).toMatchObject({ done: true });
    expect(items.signInOrigin).toMatchObject({ done: true });
    expect(items.webhook).toMatchObject({ done: false, included: true, upgradeTo: null });
    expect(items.voucher).toMatchObject({ done: false });
    expect(items.campaign).toMatchObject({ done: false });
    // The seeded Starter has no membership levels; Growth is the lowest plan on sale with them.
    expect(items.membershipLevels).toEqual({
      key: 'membershipLevels',
      done: false,
      included: false,
      upgradeTo: 'GROWTH',
    });
  });
});
