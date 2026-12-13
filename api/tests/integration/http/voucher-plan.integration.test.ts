import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { UnauthorizedException } from '@nestjs/common';
import { McpOAuthService } from '#domain/mcp-auth/mcp-oauth.service.js';
import { createTestApp } from '../support/app.js';
import {
  insertLoyaltyTransaction,
  resetDb,
  schema,
  seedMember,
  seedOrganization,
  setOwnership,
} from '../support/db.js';

const ACTORS = ['owner', 'developer', 'stranger'] as const;
type Actor = (typeof ACTORS)[number];
const DAY_MS = 24 * 60 * 60 * 1000;
const NOW = Date.now();
const daysAgo = (days: number) => new Date(NOW - days * DAY_MS);
const RESOURCE = 'https://mcp.octap.test/mcp';

/** Fifty thousand off, three hundred points, two hundred of them: ten million at most. */
const PLAN = {
  voucher: {
    title: 'Welcome back',
    pointsCost: 300,
    discountType: 'FIXED_AMOUNT',
    discountValue: '50000',
    totalSupply: 200,
    expiresAt: daysAgo(-30).toISOString(),
  },
  audience: 'lapsing',
  budget: '10000000',
};

describe('a voucher plan, checked before anything is created (OCT-420)', () => {
  let ctx: Awaited<ReturnType<typeof createTestApp>>;
  let orgId: string;
  let ownerId: string;
  let endedCampaignId: string;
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
  const preview = (actor: string, body: unknown) =>
    ctx
      .http()
      .post(`/v1/console/organizations/${orgId}/analytics/voucher-plan`)
      .set('Authorization', `Bearer ${actor}`)
      .send(body as object);
  const earn = (member: string, at: Date) =>
    insertLoyaltyTransaction(ctx.db, {
      organizationId: orgId,
      organizationCustomerId: member,
      transactionType: 'EARN',
      pointsAmount: 100,
      idempotencyKey: randomUUID(),
      status: 'CONFIRMED',
      createdAt: at,
    });

  beforeAll(async () => {
    ctx = await createTestApp(undefined, google);
  });
  afterAll(async () => {
    await ctx?.close();
  });
  beforeEach(async () => {
    vi.stubEnv('MCP_OAUTH_ISSUER_URL', 'http://127.0.0.1:3000');
    vi.stubEnv('MCP_OAUTH_SIGNING_KEY', Buffer.alloc(32, 3).toString('base64'));
    await resetDb(ctx.db);
    orgId = (await seedOrganization(ctx.db)).id;
    const ids = {} as Record<Actor, string>;
    for (const actor of ACTORS)
      ids[actor] = (await ctx.http().post('/v1/console/auth/google').send({ idToken: actor }).expect(201)).body.user.id;
    ownerId = ids.owner;
    await ctx.db.insert(schema.organizationMemberships).values([
      { organizationId: orgId, systemUserId: ids.owner, role: 'OWNER' },
      { organizationId: orgId, systemUserId: ids.developer, role: 'BUSINESS_DEVELOPER' },
      { organizationId: orgId, systemUserId: ids.stranger, role: 'STAFF' },
    ]);

    // One member in each group, with the points they hold now.
    const alice = (await seedMember(ctx.db, orgId)).memberId; // active
    const bob = (await seedMember(ctx.db, orgId)).memberId; // lapsing, can pay 300
    const ben = (await seedMember(ctx.db, orgId)).memberId; // lapsing, cannot
    const carol = (await seedMember(ctx.db, orgId)).memberId; // dormant
    const dave = (await seedMember(ctx.db, orgId)).memberId; // never transacted
    await earn(alice, daysAgo(5));
    await earn(bob, daysAgo(45));
    await earn(ben, daysAgo(60));
    await earn(carol, daysAgo(120));
    await setOwnership(ctx.db, alice, { confirmedBalance: 500 });
    await setOwnership(ctx.db, bob, { confirmedBalance: 400 });
    await setOwnership(ctx.db, ben, { confirmedBalance: 100 });
    await setOwnership(ctx.db, carol, { confirmedBalance: 900 });
    void dave;

    // History: an earlier voucher, claimed 12 times in the last 90 days and used 6 times.
    const [coffee] = await ctx.db
      .insert(schema.vouchers)
      .values({ organizationId: orgId, code: 'COFFEE', title: 'Free coffee' })
      .returning();
    await ctx.db.insert(schema.voucherOwnerships).values(
      Array.from({ length: 12 }, (_, index) => ({
        voucherId: coffee.id,
        organizationCustomerId: alice,
        serialCode: randomUUID(),
        claimedAt: daysAgo(20 + index),
        ...(index < 6 ? { status: 'REDEEMED' as const, redeemedAt: daysAgo(10 + index) } : {}),
      })),
    );
    const [ended] = await ctx.db
      .insert(schema.campaigns)
      .values({ organizationId: orgId, name: 'Summer', startsAt: daysAgo(60), endsAt: daysAgo(30) })
      .returning();
    endedCampaignId = ended.id;
  });

  it('accepts a plan within its budget, with the cap, the audience and estimates from history', async () => {
    const before = await ctx.db.select().from(schema.vouchers);
    const answer = (await preview('developer', PLAN).expect(201)).body;
    expect(answer).toMatchObject({
      valid: true,
      errors: [],
      cost: { currency: 'VND', maxCost: '10000000', budget: '10000000', fitsBudget: true, maxSupplyForBudget: 200 },
      audience: { segment: 'lapsing', members: 2, canAffordPointsCost: 1, activeDays: 30, dormantDays: 90 },
      history: { days: 90, claimed: 12, redeemed: 6, redeemRate: 0.5, minClaims: 10 },
      estimate: { usesIfAllClaimed: 100, costIfAllClaimed: '5000000' },
    });
    expect(answer.warnings).toContainEqual(expect.objectContaining({ field: 'code' }));
    // Nothing was created.
    expect(await ctx.db.select().from(schema.vouchers)).toHaveLength(before.length);
  });

  it('counts the uses of the vouchers claimed in the window only, so the estimate stays under the cap', async () => {
    // A big run four months ago, used in the last days: 30 uses that belong to no claim in the window.
    const [old] = await ctx.db
      .insert(schema.vouchers)
      .values({ organizationId: orgId, code: 'SPRING', title: 'Spring sale' })
      .returning();
    const [member] = await ctx.db.select().from(schema.organizationCustomers).limit(1);
    await ctx.db.insert(schema.voucherOwnerships).values(
      Array.from({ length: 30 }, () => ({
        voucherId: old.id,
        organizationCustomerId: member.id,
        serialCode: randomUUID(),
        claimedAt: daysAgo(120),
        status: 'REDEEMED' as const,
        redeemedAt: daysAgo(5),
      })),
    );
    const answer = (await preview('owner', PLAN).expect(201)).body;
    expect(answer.history).toMatchObject({ claimed: 12, redeemed: 6, redeemRate: 0.5 });
    expect(answer.history.note).toMatch(/claimed in the window/);
    expect(Number(answer.estimate.costIfAllClaimed)).toBeLessThanOrEqual(Number(answer.cost.maxCost));
  });

  it('counts each group, and who in it can already pay the points', async () => {
    const audience = async (segment: string) =>
      (await preview('owner', { ...PLAN, audience: segment }).expect(201)).body.audience;
    expect(await audience('all')).toMatchObject({ members: 5, canAffordPointsCost: 3 });
    expect(await audience('active')).toMatchObject({ members: 1, canAffordPointsCost: 1 });
    expect(await audience('dormant')).toMatchObject({ members: 1, canAffordPointsCost: 1 });
    expect(await audience('never_transacted')).toMatchObject({ members: 1, canAffordPointsCost: 0 });
  });

  it('lists every rule the plan breaks: the budget, a taken code, a short window and an ended campaign', async () => {
    const answer = (
      await preview('owner', {
        ...PLAN,
        voucher: {
          ...PLAN.voucher,
          code: 'COFFEE',
          totalSupply: 300,
          expiresAt: daysAgo(-0.5).toISOString(),
          campaignId: endedCampaignId,
        },
      }).expect(201)
    ).body;
    expect(answer.valid).toBe(false);
    expect(answer.cost).toMatchObject({ maxCost: '15000000', fitsBudget: false, maxSupplyForBudget: 200 });
    expect(answer.errors.map((error: { field: string }) => error.field).sort()).toEqual([
      'campaignId',
      'code',
      'expiresAt',
      'totalSupply',
    ]);
    expect(answer.errors).toContainEqual({
      field: 'totalSupply',
      message: expect.stringContaining('lower totalSupply to at most 200'),
    });
  });

  it("reports Core's own voucher rules, as creating the voucher would", async () => {
    const answer = (
      await preview('owner', {
        voucher: { title: 'Half off', pointsCost: 100, discountType: 'PERCENTAGE', discountValue: '150' },
      }).expect(201)
    ).body;
    expect(answer.valid).toBe(false);
    expect(answer.errors).toEqual([{ field: 'discountValue', message: 'Percentage discount cannot exceed 100' }]);
  });

  it('refuses a start in the past, as creating the voucher would', async () => {
    const answer = (
      await preview('owner', { ...PLAN, voucher: { ...PLAN.voucher, startsAt: daysAgo(1).toISOString() } }).expect(201)
    ).body;
    expect(answer.valid).toBe(false);
    expect(answer.errors).toContainEqual({ field: 'startsAt', message: 'startsAt cannot be in the past' });
  });

  it('says when nothing caps the cost, and when there is too little history to estimate', async () => {
    await ctx.db.delete(schema.voucherOwnerships);
    const answer = (
      await preview('owner', {
        voucher: { title: 'Ten percent', pointsCost: 0, discountType: 'PERCENTAGE', discountValue: '10' },
        budget: '1000000',
      }).expect(201)
    ).body;
    expect(answer.valid).toBe(true);
    expect(answer.cost).toMatchObject({ maxCost: null, fitsBudget: null });
    expect(answer.history.redeemRate).toBeNull();
    expect(answer.estimate).toEqual({ usesIfAllClaimed: null, costIfAllClaimed: null });
    const fields = answer.warnings.map((warning: { field: string | null }) => warning.field);
    expect(fields).toContain('totalSupply');
    expect(answer.warnings.some((warning: { message: string }) => /too few to estimate/.test(warning.message))).toBe(
      true,
    );
  });

  it('refuses a malformed plan and anyone but an Owner or Business Developer', async () => {
    await preview('owner', { ...PLAN, audience: 'vip' }).expect(400);
    await preview('owner', { ...PLAN, budget: '10 million' }).expect(400);
    await preview('owner', { ...PLAN, voucher: { ...PLAN.voucher, status: 'ACTIVE' } }).expect(400);
    await preview('owner', { ...PLAN, extra: true }).expect(400);
    await preview('owner', { audience: 'all' }).expect(400);
    await preview('stranger', PLAN).expect(403);
    // Access comes first: someone outside the organization learns nothing about the body.
    await preview('stranger', { ...PLAN, audience: 'vip' }).expect(403);
  });

  it("is open to the dashboard assistant's read-only MCP token, and changes nothing", async () => {
    const token = await ctx.app.get(McpOAuthService).issueAssistantToken({
      userId: ownerId,
      organizationId: orgId,
      persona: 'BUSINESS_OWNER',
      resource: RESOURCE,
    });
    const answer = await ctx
      .http()
      .post(`/v1/console/organizations/${orgId}/analytics/voucher-plan`)
      .set('Authorization', `Bearer ${token}`)
      .set('X-OctaP-MCP-Tool', 'preview_voucher_plan')
      .set('X-OctaP-MCP-Call', randomUUID())
      .send(PLAN)
      .expect(201);
    expect(answer.body.valid).toBe(true);
    expect(await ctx.db.select().from(schema.vouchers)).toHaveLength(1);
  });
});
