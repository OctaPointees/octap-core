import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { UnauthorizedException } from '@nestjs/common';
import { eq } from 'drizzle-orm';
import { createTestApp } from '../support/app.js';
import {
  getOwnership,
  resetDb,
  schema,
  seedCredential,
  seedMember,
  seedOrganization,
  seedProgram,
} from '../support/db.js';

const ACTORS = ['owner', 'developer', 'staff'] as const;
type Actor = (typeof ACTORS)[number];

describe('the sandbox from the console: earn, redeem and reset without an API key (OCT-433)', () => {
  let ctx: Awaited<ReturnType<typeof createTestApp>>;
  let orgId: string;
  let memberId: string;
  let sandboxKeyId: string;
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
  const path = (suffix: string) => `/v1/console/organizations/${orgId}/sandbox${suffix}`;
  const earn = (actor: Actor, body: Record<string, unknown> = { purchaseAmount: 100_000 }, member = memberId) =>
    ctx
      .http()
      .post(path(`/members/${member}/earn`))
      .set(as(actor))
      .send(body);
  const redeem = (actor: Actor, body: Record<string, unknown> = {}) =>
    ctx
      .http()
      .post(path(`/members/${memberId}/redeem`))
      .set(as(actor))
      .send({ pointsAmount: 300, discountAmount: 25000, currency: 'VND', ...body });
  const sandboxRows = () =>
    ctx.db
      .select()
      .from(schema.sandboxLoyaltyTransactions)
      .where(eq(schema.sandboxLoyaltyTransactions.organizationId, orgId));

  beforeAll(async () => {
    ctx = await createTestApp(undefined, google);
  });
  afterAll(async () => {
    await ctx?.close();
  });
  beforeEach(async () => {
    await resetDb(ctx.db);
    orgId = (await seedOrganization(ctx.db)).id;
    await seedProgram(ctx.db, orgId);
    memberId = (await seedMember(ctx.db, orgId)).memberId;
    sandboxKeyId = (await seedCredential(ctx.db, orgId, { environment: 'SANDBOX' })).credential.id;
    await seedCredential(ctx.db, orgId); // a live write key: never used by these routes
    const ids = {} as Record<Actor, string>;
    for (const actor of ACTORS) {
      ids[actor] = (await ctx.http().post('/v1/console/auth/google').send({ idToken: actor }).expect(201)).body.user.id;
    }
    await ctx.db.insert(schema.organizationMemberships).values([
      { organizationId: orgId, systemUserId: ids.owner, role: 'OWNER' },
      { organizationId: orgId, systemUserId: ids.developer, role: 'BUSINESS_DEVELOPER' },
      { organizationId: orgId, systemUserId: ids.staff, role: 'STAFF' },
    ]);
  });

  it('earns and redeems on the sandbox ledger, under the sandbox key, and never touches live points', async () => {
    const earned = (await earn('developer').expect(201)).body;
    expect(earned).toMatchObject({ isSandbox: true, status: 'CONFIRMED', pointsEarned: 1000, newBalance: 1000 });

    const redeemed = (await redeem('developer').expect(201)).body;
    expect(redeemed).toMatchObject({ isSandbox: true, status: 'CONFIRMED', pointsRedeemed: 300, newBalance: 700 });

    const rows = await sandboxRows();
    expect(rows.map((row) => row.credentialId)).toEqual([sandboxKeyId, sandboxKeyId]);
    expect(await getOwnership(ctx.db, memberId)).toBeFalsy();
    expect(await ctx.db.select().from(schema.loyaltyTransactions)).toHaveLength(0);
    expect(await ctx.db.select().from(schema.operations)).toHaveLength(0);
    expect(await ctx.db.select().from(schema.organizationEvents)).toHaveLength(0);

    // The same checks as the API-key route.
    await redeem('owner', { pointsAmount: 10_000 }).expect(400);
    await earn('owner', { purchaseAmount: 100_000 }, randomUUID()).expect(404);
    await earn('owner', { purchaseAmount: -1 }).expect(400);
    await earn('owner', { purchaseAmount: 1, sneaky: true }).expect(400);
  });

  it('replays an earn retried with the same idempotency key', async () => {
    const first = (await earn('owner', { purchaseAmount: 50_000, idempotencyKey: 'demo-1' }).expect(201)).body;
    const again = (await earn('owner', { purchaseAmount: 50_000, idempotencyKey: 'demo-1' }).expect(201)).body;
    expect(again.transactionId).toBe(first.transactionId);
    expect(await sandboxRows()).toHaveLength(1);
  });

  it('needs an active sandbox write key, and uses only one of this organization', async () => {
    await earn('owner', { purchaseAmount: 1000, credentialId: randomUUID() }).expect(409);
    const readOnly = await seedCredential(ctx.db, orgId, { environment: 'SANDBOX', scopes: ['read'] });
    await earn('owner', { purchaseAmount: 1000, credentialId: readOnly.credential.id }).expect(409);
    await ctx.db
      .update(schema.apiCredentials)
      .set({ status: 'REVOKED' })
      .where(eq(schema.apiCredentials.id, sandboxKeyId));
    const refused = await earn('owner').expect(409);
    expect(refused.body.message).toContain('sandbox write key');
  });

  it('resets the sandbox for an Owner or a Business Developer, and audits it', async () => {
    await earn('developer').expect(201);
    await redeem('developer').expect(201);

    const cleared = (await ctx.http().delete(path('')).set(as('developer')).expect(200)).body;
    expect(cleared).toEqual({ isSandbox: true, balancesCleared: 1, transactionsCleared: 2, vouchersCleared: 0 });
    expect(await sandboxRows()).toHaveLength(0);
    const balance = await ctx.db
      .select()
      .from(schema.sandboxCreditBalances)
      .where(eq(schema.sandboxCreditBalances.organizationId, orgId));
    expect(balance).toHaveLength(0);

    const log = (
      await ctx
        .http()
        .get(`/v1/console/organizations/${orgId}/audit-log`)
        .query({ targetType: 'sandbox' })
        .set(as('developer'))
        .expect(200)
    ).body.items;
    expect(log).toEqual([
      expect.objectContaining({
        action: 'sandbox.reset',
        target: { type: 'sandbox', id: orgId },
        changes: { balancesCleared: 1, transactionsCleared: 2, vouchersCleared: 0 },
      }),
    ]);
  });

  it("reads the sandbox history across members and a member's sandbox balance, for the Live/Sandbox switch", async () => {
    const other = (await seedMember(ctx.db, orgId)).memberId;
    await earn('developer').expect(201);
    await redeem('developer').expect(201);
    await earn('owner', { purchaseAmount: 20_000 }, other).expect(201);
    const read = (query: Record<string, string> = {}, actor: Actor = 'developer') =>
      ctx.http().get(path('/transactions')).query(query).set(as(actor));

    const all = (await read().expect(200)).body;
    expect(all.items).toHaveLength(3);
    expect(all.items.every((item: { isSandbox: boolean }) => item.isSandbox)).toBe(true);
    expect(all.items[0]).toMatchObject({ organizationEndUserId: other, transactionType: 'EARN', pointsAmount: 200 });

    const mine = (await read({ memberId }).expect(200)).body.items;
    expect(mine.map((item: { transactionType: string }) => item.transactionType)).toEqual(['REDEEM', 'EARN']);
    expect((await read({ type: 'REDEEM' }).expect(200)).body.items).toHaveLength(1);
    expect((await read({ status: 'FAILED' }).expect(200)).body.items).toHaveLength(0);
    // A type the sandbox never holds is an empty page, not an error.
    expect((await read({ type: 'REVERSAL' }).expect(200)).body.items).toHaveLength(0);

    // Pages, newest first, like the live list.
    const first = (await read({ limit: '2' }).expect(200)).body;
    expect(first.items).toHaveLength(2);
    const second = (await read({ limit: '2', cursor: first.nextCursor }).expect(200)).body;
    expect(second).toMatchObject({ nextCursor: null });
    expect(second.items).toHaveLength(1);

    // Narrowed to a campaign, it keeps only the earns that campaign boosted; the live ledger is not read.
    expect((await read({ campaignId: randomUUID() }).expect(200)).body.items).toEqual([]);
    await read({ cursor: randomUUID() }).expect(400);
    expect(await ctx.db.select().from(schema.loyaltyTransactions)).toHaveLength(0);

    const balance = (
      await ctx
        .http()
        .get(path(`/members/${memberId}/balance`))
        .set(as('owner'))
        .expect(200)
    ).body;
    expect(balance).toMatchObject({ confirmedBalance: 700, lifetimeEarned: 1000, lifetimeRedeemed: 300 });
    await ctx
      .http()
      .get(path(`/members/${randomUUID()}/balance`))
      .set(as('owner'))
      .expect(404);
  });

  it('keeps the sandbox history to the team: outsiders are refused', async () => {
    await ctx.http().get(path('/transactions')).expect(401);
    await ctx
      .http()
      .get(path(`/members/${memberId}/balance`))
      .expect(401);
    const stranger = (await seedOrganization(ctx.db)).id;
    await ctx.http().get(`/v1/console/organizations/${stranger}/sandbox/transactions`).set(as('owner')).expect(403);
  });

  it('refuses staff and outsiders', async () => {
    await earn('staff').expect(403);
    await redeem('staff').expect(403);
    await ctx.http().delete(path('')).set(as('staff')).expect(403);
    await ctx.http().delete(path('')).expect(401);
  });
});
