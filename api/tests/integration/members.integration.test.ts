import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { createTestApp } from './support/app.js';
import {
  resetDb,
  schema,
  seedCredential,
  seedOrganization,
  seedMember,
  seedProgram,
  setOwnership,
} from './support/db.js';
import { CreditsRepository } from '#infra/db/repositories/credits.repository.js';
import { EarnService } from '#domain/credits/earn.service.js';
import { PosRedemptionService } from '#domain/credits/pos-redemption.service.js';
import { RewardsService } from '#domain/rewards/rewards.service.js';
import { POS_BENEFIT } from '../helpers/fixtures.js';

describe('tenant customer member directory', () => {
  let ctx: Awaited<ReturnType<typeof createTestApp>>;
  let orgId: string;
  let memberId: string;
  let otherId: string;
  const bearer = (actor = 'owner') => `Bearer ${actor}`;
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
    otherId = (await seedOrganization(ctx.db)).id;
    for (const actor of ['owner', 'developer', 'outsider']) {
      const login = await ctx.http().post('/v1/console/auth/google').send({ idToken: actor }).expect(201);
      if (actor !== 'outsider')
        await ctx.db.insert(schema.organizationMemberships).values({
          organizationId: orgId,
          systemUserId: login.body.user.id,
          role: actor === 'owner' ? 'OWNER' : 'BUSINESS_DEVELOPER',
        });
    }
    const { member } = await seedMember(ctx.db, orgId);
    memberId = member.id;
    await ctx.db
      .update(schema.customers)
      .set({ email: 'alice@example.com' })
      .where(eq(schema.customers.id, member.customerId));
    await ctx.db
      .update(schema.organizationCustomers)
      .set({ displayName: 'Alice Customer' })
      .where(eq(schema.organizationCustomers.id, memberId));
    await setOwnership(ctx.db, memberId, { confirmedBalance: 123, pendingEarn: 5 });
    await seedMember(ctx.db, otherId);
  });
  const path = () => `/v1/console/organizations/${orgId}/members`;
  it('lists, searches, paginates and returns current balance without tenant leaks', async () => {
    await seedMember(ctx.db, orgId);
    const first = await ctx.http().get(`${path()}?limit=1`).set('Authorization', bearer('developer')).expect(200);
    expect(first.body.items).toHaveLength(1);
    const second = await ctx
      .http()
      .get(`${path()}?limit=1&cursor=${first.body.nextCursor}`)
      .set('Authorization', bearer())
      .expect(200);
    expect(second.body.items).toHaveLength(1);
    expect(second.body.items[0].id).not.toBe(first.body.items[0].id);
    expect(second.body.nextCursor).toBeNull();
    for (const query of ['q=alice', 'status=ACTIVE']) {
      const result = await ctx.http().get(`${path()}?${query}`).set('Authorization', bearer()).expect(200);
      expect(result.body.items.some((item: { id: string }) => item.id === memberId)).toBe(true);
    }
    const detail = await ctx.http().get(`${path()}/${memberId}`).set('Authorization', bearer()).expect(200);
    expect(detail.body).not.toHaveProperty('tier');
    expect(first.body.items[0]).not.toHaveProperty('tier');
    expect(detail.body.balance).toMatchObject({ confirmedBalance: 123, pendingEarn: 5, stale: true });
    await ctx.http().get(path()).set('Authorization', bearer('outsider')).expect(403);
    await ctx.http().get(`/v1/console/organizations/${otherId}/members`).set('Authorization', bearer()).expect(403);
    await ctx.http().get(`${path()}/00000000-0000-4000-8000-000000000000`).set('Authorization', bearer()).expect(404);
    await ctx
      .http()
      .patch(`${path()}/00000000-0000-4000-8000-000000000000`)
      .set('Authorization', bearer())
      .send({ status: 'BLOCKED' })
      .expect(404);
  });
  it("gives the organization's server a member's profile with its API key, and nobody else's", async () => {
    const key = { Authorization: `Bearer ${(await seedCredential(ctx.db, orgId, { scopes: ['read'] })).rawKey}` };
    const get = (id: string, auth: Record<string, string> = key) => ctx.http().get(`/v1/members/${id}`).set(auth);

    const profile = (await get(memberId).expect(200)).body;
    expect(profile).toMatchObject({
      id: memberId,
      displayName: 'Alice Customer',
      email: 'alice@example.com',
      status: 'ACTIVE',
      phoneNumber: null,
      level: null,
    });
    expect(profile).not.toHaveProperty('balance');

    // The number the customer gave this business; another business's number for them never shows.
    expect((await get(memberId).expect(200)).body.phoneNumber).toBeNull();
    const [{ customerId }] = await ctx.db
      .select({ customerId: schema.organizationCustomers.customerId })
      .from(schema.organizationCustomers)
      .where(eq(schema.organizationCustomers.id, memberId));
    const { member: elsewhere } = await seedMember(ctx.db, otherId);
    await ctx.db
      .update(schema.organizationCustomers)
      .set({ customerId, phoneNumber: '+84907654321', infoConsentAt: new Date() })
      .where(eq(schema.organizationCustomers.id, elsewhere.id));
    expect((await get(memberId).expect(200)).body.phoneNumber).toBeNull();
    await ctx.db
      .update(schema.organizationCustomers)
      .set({ phoneNumber: '+84901234567', infoConsentAt: new Date() })
      .where(eq(schema.organizationCustomers.id, memberId));
    expect((await get(memberId).expect(200)).body.phoneNumber).toBe('+84901234567');

    // Another organization's member is unknown here, and this member is unknown to its key.
    const { member: theirs } = await seedMember(ctx.db, otherId);
    await get(theirs.id).expect(404);
    await get('00000000-0000-4000-8000-000000000000').expect(404);
    const theirKey = { Authorization: `Bearer ${(await seedCredential(ctx.db, otherId)).rawKey}` };
    await get(memberId, theirKey).expect(404);
    await get(theirs.id, theirKey).expect(200);
    await get('not-a-uuid').expect(400);
    await ctx.http().get(`/v1/members/${memberId}`).expect(401);
  });
  it('lets an Owner edit a member, a Developer only block or unblock, and only status and metadata', async () => {
    const patch = (body: object, actor = 'owner', id = memberId) =>
      ctx.http().patch(`${path()}/${id}`).set('Authorization', bearer(actor)).send(body);
    // Role gaps (Hiếu 2026-12-21): a Developer blocks and unblocks; metadata stays the Owner's.
    await patch({ status: 'BLOCKED' }, 'developer').expect(200);
    await patch({ status: 'ACTIVE' }, 'developer').expect(200);
    await patch({ metadata: { source: 'shop' } }, 'developer').expect(403);
    await patch({ status: 'BLOCKED', metadata: { source: 'shop' } }, 'developer').expect(403);
    await patch({ status: 'BLOCKED' }, 'outsider').expect(403);
    await patch({ status: 'BLOCKED', metadata: { source: 'shop' } }).expect(200);
    const row = await ctx.http().get(`${path()}/${memberId}`).set('Authorization', bearer()).expect(200);
    expect(row.body).toMatchObject({ status: 'BLOCKED', metadata: { source: 'shop' } });
    expect(row.body).not.toHaveProperty('externalMemberId');
    for (const body of [
      {},
      { role: 'OWNER' },
      { tier: 'GOLD' },
      { status: 'DELETED' },
      { metadata: [] },
      // The store's own id for a member is gone (#244): neither kept nor searched.
      { externalMemberId: 'POS-2' },
    ])
      await patch(body).expect(400);
    for (const query of [
      'tier=BRONZE',
      'limit=0',
      'cursor=bad',
      'status=DELETED',
      `q=${'a'.repeat(161)}`,
      'externalMemberId=POS-1',
    ])
      await ctx.http().get(`${path()}?${query}`).set('Authorization', bearer()).expect(400);
    await patch({ status: 'ACTIVE' }).expect(200);
    expect(
      (await ctx.db.query.organizationCustomers.findFirst({ where: eq(schema.organizationCustomers.id, memberId) }))
        ?.tier,
    ).toBeNull();
  });
  it('blocks new earn/redemption acceptance for blocked members before creating operations', async () => {
    await ctx
      .http()
      .patch(`${path()}/${memberId}`)
      .set('Authorization', bearer())
      .send({ status: 'BLOCKED' })
      .expect(200);
    const credits = new CreditsRepository(ctx.db);
    const params = {
      organizationId: orgId,
      organizationEndUserId: memberId,
      pointsAmount: 10,
      purchaseAmount: 1000,
      estimatedPoints: 10,
      idempotencyKey: 'blocked',
    };
    await expect(credits.recordEarnTransaction(params)).rejects.toMatchObject({ kind: 'FORBIDDEN' });
    await expect(credits.reservePosRedemption({ ...params, benefit: POS_BENEFIT })).rejects.toMatchObject({
      kind: 'FORBIDDEN',
    });
    await seedProgram(ctx.db, orgId);
    const [voucher] = await ctx.db
      .insert(schema.vouchers)
      .values({
        organizationId: orgId,
        code: 'BLOCKED',
        title: 'Blocked test',
        discountType: 'PERCENTAGE',
        discountValue: '10',
      })
      .returning();
    const request = {
      organizationEndUserId: memberId,
      pointsAmount: 10,
      purchaseAmount: 1000,
      idempotencyKey: 'blocked-service',
      orderReference: 'order-1',
      discountAmount: 1000,
      currency: 'VND',
    };
    await expect(ctx.app.get(EarnService).executeEarn(orgId, request)).rejects.toMatchObject({ status: 403 });
    await expect(ctx.app.get(PosRedemptionService).reserve(orgId, request)).rejects.toMatchObject({ status: 403 });
    await expect(ctx.app.get(RewardsService).claimVoucher(orgId, voucher.id, request)).rejects.toMatchObject({
      status: 403,
    });
    expect(await ctx.db.select().from(schema.operations)).toEqual([]);
    await ctx.db
      .update(schema.organizationCustomers)
      .set({ status: 'ACTIVE' })
      .where(eq(schema.organizationCustomers.id, memberId));
    const [member] = await ctx.db
      .select()
      .from(schema.organizationCustomers)
      .where(eq(schema.organizationCustomers.id, memberId));
    await ctx.db.update(schema.customers).set({ status: 'BLOCKED' }).where(eq(schema.customers.id, member.customerId));
    await expect(credits.recordEarnTransaction(params)).rejects.toMatchObject({ kind: 'FORBIDDEN' });
    await ctx.db.update(schema.organizations).set({ status: 'SUSPENDED' }).where(eq(schema.organizations.id, orgId));
    await expect(credits.recordEarnTransaction(params)).rejects.toMatchObject({ kind: 'FORBIDDEN' });
  });
  it('creates one credit account under concurrent first earns and balance reads', async () => {
    const { member } = await seedMember(ctx.db, orgId);
    const credits = new CreditsRepository(ctx.db);
    await ctx.db.delete(schema.creditOwnerships).where(eq(schema.creditOwnerships.organizationCustomerId, member.id));
    await Promise.all(
      Array.from({ length: 4 }, (_, i) =>
        credits.recordEarnTransaction({
          organizationId: orgId,
          organizationEndUserId: member.id,
          purchaseAmount: 10,
          estimatedPoints: 10,
          idempotencyKey: `first-${i}`,
        }),
      ),
    );
    const accounts = await ctx.db
      .select()
      .from(schema.creditOwnerships)
      .where(eq(schema.creditOwnerships.organizationCustomerId, member.id));
    expect(accounts).toHaveLength(1);
    expect(Number(accounts[0].pendingEarn)).toBe(40);
    await ctx.db
      .delete(schema.loyaltyTransactions)
      .where(eq(schema.loyaltyTransactions.organizationCustomerId, member.id));
    await ctx.db.delete(schema.creditOwnerships).where(eq(schema.creditOwnerships.organizationCustomerId, member.id));
    const reads = await Promise.all(
      Array.from({ length: 4 }, () => credits.getOrCreateCreditOwnership(orgId, member.id)),
    );
    expect(new Set(reads.map((row) => row.id)).size).toBe(1);
  });
});
