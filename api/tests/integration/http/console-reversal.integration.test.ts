import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { UnauthorizedException } from '@nestjs/common';
import { and, eq } from 'drizzle-orm';
import { createTestApp } from '../support/app.js';
import {
  getOwnership,
  insertLoyaltyTransaction,
  resetDb,
  schema,
  seedMember,
  seedOrganization,
  seedProgram,
  setOwnership,
} from '../support/db.js';

const ACTORS = ['owner', 'developer', 'stranger'] as const;
type Actor = (typeof ACTORS)[number];
const DAY = 24 * 60 * 60 * 1000;

/** Role gaps (2026-12-21): an Owner reverses one transaction from the console, by the API's rules. */
describe('an Owner reverses a transaction from the console', () => {
  let ctx: Awaited<ReturnType<typeof createTestApp>>;
  let orgId: string;
  let memberId: string;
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
  const reverse = (transactionId: string, body: object, actor: Actor = 'owner') =>
    ctx
      .http()
      .post(`/v1/console/organizations/${orgId}/transactions/${transactionId}/reverse`)
      .set({ Authorization: `Bearer ${actor}` })
      .send(body);

  /** A confirmed earn of `points`, its whole bucket unspent, on the member's balance. */
  async function confirmedEarn(points: number) {
    const ownership = await setOwnership(ctx.db, memberId, {
      confirmedBalance: ((await getOwnership(ctx.db, memberId))?.confirmedBalance ?? 0) + points,
    });
    const earn = await insertLoyaltyTransaction(ctx.db, {
      organizationId: orgId,
      organizationCustomerId: memberId,
      transactionType: 'EARN',
      status: 'CONFIRMED',
      pointsAmount: points,
      purchaseAmount: points * 100,
      receiptReference: `ORDER-${randomUUID()}`,
      idempotencyKey: `earn-${randomUUID()}`,
    } as typeof schema.loyaltyTransactions.$inferInsert);
    await ctx.db.insert(schema.creditBuckets).values({
      creditOwnershipId: ownership.id,
      earnTransactionId: earn.id,
      amount: points,
      remaining: points,
      expiresAtMs: Date.now() + 30 * DAY,
    });
    return earn;
  }
  const reversalOf = async (transactionId: string) =>
    (
      await ctx.db
        .select()
        .from(schema.loyaltyTransactions)
        .where(
          and(
            eq(schema.loyaltyTransactions.reversesTransactionId, transactionId),
            eq(schema.loyaltyTransactions.transactionType, 'REVERSAL'),
          ),
        )
    )[0];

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
    const ids = {} as Record<Actor, string>;
    for (const actor of ACTORS)
      ids[actor] = (await ctx.http().post('/v1/console/auth/google').send({ idToken: actor }).expect(201)).body.user.id;
    await ctx.db.insert(schema.organizationMemberships).values([
      { organizationId: orgId, systemUserId: ids.owner, role: 'OWNER' },
      { organizationId: orgId, systemUserId: ids.developer, role: 'BUSINESS_DEVELOPER' },
    ]);
  });

  it('takes the points back once, keeping the reason and note on the reversal', async () => {
    const earn = await confirmedEarn(400);
    const body = { idempotencyKey: 'console-reverse-1', reasonCode: 'CUSTOMER_RETURN', note: 'size too small' };
    const reversed = (await reverse(earn.id, body).expect(200)).body;
    expect(reversed).toMatchObject({ reversedTransactionId: earn.id, pointsAmount: 400, newBalance: 0 });
    // A retry with the same key replays; another key finds it already reversed.
    expect((await reverse(earn.id, body).expect(200)).body.reversalTransactionId).toBe(reversed.reversalTransactionId);
    await reverse(earn.id, { ...body, idempotencyKey: 'console-reverse-2' }).expect(400);

    const reversal = await reversalOf(earn.id);
    expect(reversal.receiptReference).toBe('Customer returned the order');
    expect(reversal.metadata).toMatchObject({ reasonCode: 'CUSTOMER_RETURN', note: 'size too small' });
    expect((await getOwnership(ctx.db, memberId))?.confirmedBalance).toBe(0);
  });

  it('keeps an OTHER note in the reason the business reads', async () => {
    const earn = await confirmedEarn(100);
    await reverse(earn.id, { idempotencyKey: 'k', reasonCode: 'OTHER', note: 'asked by the manager' }).expect(200);
    expect((await reversalOf(earn.id)).receiptReference).toBe('Other: asked by the manager');
  });

  it('is for an Owner only, and refuses a reason not on the list or OTHER without a note', async () => {
    const earn = await confirmedEarn(100);
    await reverse(earn.id, { idempotencyKey: 'k', reasonCode: 'WRONG_ORDER' }, 'developer').expect(403);
    await reverse(earn.id, { idempotencyKey: 'k', reasonCode: 'WRONG_ORDER' }, 'stranger').expect(403);
    for (const body of [
      { idempotencyKey: 'k' },
      { idempotencyKey: 'k', reasonCode: 'BORED' },
      { idempotencyKey: 'k', reasonCode: 'OTHER' },
      { idempotencyKey: 'k', reasonCode: 'WRONG_ORDER', reason: 'free text' },
      { reasonCode: 'WRONG_ORDER' },
    ])
      await reverse(earn.id, body).expect(400);
    await reverse(randomUUID(), { idempotencyKey: 'k', reasonCode: 'WRONG_ORDER' }).expect(404);
    expect(await reversalOf(earn.id)).toBeUndefined();
  });

  it('follows the API rules: spent points stay, the earn is untouched', async () => {
    const earn = await confirmedEarn(100);
    await ctx.db
      .update(schema.creditBuckets)
      .set({ remaining: 40 })
      .where(eq(schema.creditBuckets.earnTransactionId, earn.id));
    await reverse(earn.id, { idempotencyKey: 'k', reasonCode: 'ORDER_CANCELLED' }).expect(409);
    expect(await reversalOf(earn.id)).toBeUndefined();
  });
});
