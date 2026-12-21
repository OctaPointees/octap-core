import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { UnauthorizedException } from '@nestjs/common';
import { eq } from 'drizzle-orm';
import { createTestApp } from '../support/app.js';
import { resetDb, schema, seedCredential, seedMember, seedOrganization, seedProgram } from '../support/db.js';

const ACTORS = ['owner'] as const;

/**
 * Role gaps (Hiếu 2026-12-21): a sandbox key reverses, claims and uses vouchers on the sandbox
 * ledger, against the live voucher read only: no unit of stock, no chain, no webhook.
 */
describe('sandbox: reverse, voucher claim and voucher use', () => {
  let ctx: Awaited<ReturnType<typeof createTestApp>>;
  let orgId: string;
  let memberId: string;
  let sandbox: { authorization: string };
  let live: { authorization: string };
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
  const earn = (idempotencyKey = 'earn-1', purchaseAmount = 100_000) =>
    ctx
      .http()
      .post('/v1/credits/earn')
      .set(sandbox)
      .send({ organizationEndUserId: memberId, purchaseAmount, idempotencyKey })
      .expect(201);
  const balance = async () =>
    (await ctx.http().get(`/v1/credits/members/${memberId}/balance`).set(sandbox).expect(200)).body;
  const claim = (voucherId: string, idempotencyKey = 'claim-1', auth = sandbox) =>
    ctx
      .http()
      .post(`/v1/rewards/vouchers/${voucherId}/claim`)
      .set(auth)
      .send({ organizationEndUserId: memberId, idempotencyKey });
  const signRedeem = (digest: string) =>
    ctx.http().post('/v1/credits/redeem/finalize').send({ digest, signature: 'any-signature' });
  const prepareUse = (body: Record<string, unknown>) =>
    ctx.http().post('/v1/rewards/vouchers/use').set(sandbox).send(body);
  const signUse = (digest: string) =>
    ctx.http().post('/v1/rewards/vouchers/use/finalize').send({ digest, signature: 'any-signature' });
  const reverse = (transactionId: string, idempotencyKey: string) =>
    ctx
      .http()
      .post(`/v1/credits/transactions/${transactionId}/reverse`)
      .set(sandbox)
      .send({ idempotencyKey, reason: 'testing a refund' });
  async function voucher(values: Partial<typeof schema.vouchers.$inferInsert> = {}) {
    const [row] = await ctx.db
      .insert(schema.vouchers)
      .values({
        organizationId: orgId,
        code: `latte${randomUUID().slice(0, 6)}`,
        title: 'Free latte',
        pointsCost: 300,
        status: 'ACTIVE',
        discountType: 'FREE_ITEM',
        ...values,
      } as typeof schema.vouchers.$inferInsert)
      .returning();
    return row;
  }
  const untouchedLive = async (voucherId: string) => {
    const [row] = await ctx.db.select().from(schema.vouchers).where(eq(schema.vouchers.id, voucherId));
    expect(row.claimedCount).toBe(0);
    expect(await ctx.db.select().from(schema.voucherOwnerships)).toEqual([]);
    expect(await ctx.db.select().from(schema.loyaltyTransactions)).toEqual([]);
    expect(await ctx.db.select().from(schema.operations)).toEqual([]);
    expect(await ctx.db.select().from(schema.organizationEvents)).toEqual([]);
  };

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
    sandbox = {
      authorization: `Bearer ${(await seedCredential(ctx.db, orgId, { environment: 'SANDBOX' })).rawKey}`,
    };
    live = { authorization: `Bearer ${(await seedCredential(ctx.db, orgId)).rawKey}` };
  });

  it('claims a paid voucher behind a hold any signature settles, then uses it with a signature, all sandbox', async () => {
    await earn();
    const latte = await voucher();
    const claimed = (await claim(latte.id).expect(201)).body;
    expect(claimed).toMatchObject({
      isSandbox: true,
      status: 'RESERVED',
      pointsCost: 300,
      pointsDeducted: 0,
      digest: expect.stringMatching(/^sandbox_/),
      transactionBytes: expect.any(String),
    });
    expect(claimed.serialCode).toMatch(/^SANDBOX-/);
    expect(await balance()).toMatchObject({ confirmedBalance: 1000, pendingRedemption: 300 });
    // The same key replays the claim.
    expect((await claim(latte.id).expect(201)).body.voucherOwnershipId).toBe(claimed.voucherOwnershipId);

    await signRedeem(claimed.digest).expect(201);
    expect(await balance()).toMatchObject({ confirmedBalance: 700, pendingRedemption: 0 });
    const read = (await ctx.http().get(`/v1/rewards/claims/${claimed.voucherOwnershipId}`).set(sandbox).expect(200))
      .body;
    expect(read).toMatchObject({ status: 'AVAILABLE', pointsDeducted: 300, digest: null, isSandbox: true });

    const prepared = (await prepareUse({ serialCode: claimed.serialCode, idempotencyKey: 'use-1' }).expect(201)).body;
    expect(prepared).toMatchObject({
      isSandbox: true,
      status: 'AVAILABLE',
      voucherTitle: 'Free latte',
      digest: expect.stringMatching(/^sandbox_/),
    });
    const used = (await signUse(prepared.digest).expect(201)).body;
    expect(used).toMatchObject({ isSandbox: true, status: 'REDEEMED', serialCode: claimed.serialCode });
    // A replay of the use answers it settled; the copy can't be used again.
    expect(
      (await prepareUse({ serialCode: claimed.serialCode, idempotencyKey: 'use-1' }).expect(201)).body.digest,
    ).toBeNull();
    await prepareUse({ serialCode: claimed.serialCode, idempotencyKey: 'use-2' }).expect(400);

    await untouchedLive(latte.id);
  });

  it('gives a free voucher at once, counts the per-member limit over sandbox copies, and lists them to sandbox keys only', async () => {
    const free = await voucher({ pointsCost: 0, perMemberLimit: 1 });
    const claimed = (await claim(free.id).expect(201)).body;
    expect(claimed).toMatchObject({ status: 'AVAILABLE', digest: null, transactionId: null });
    await claim(free.id, 'claim-2').expect(409);
    const listed = (await ctx.http().get(`/v1/rewards/members/${memberId}/vouchers`).set(sandbox).expect(200)).body;
    expect(listed).toMatchObject([{ id: claimed.voucherOwnershipId, isSandbox: true }]);
    expect((await ctx.http().get(`/v1/rewards/members/${memberId}/vouchers`).set(live).expect(200)).body).toEqual([]);
    await untouchedLive(free.id);
  });

  it("refuses what live refuses: a voucher not active, sold out, not the organization's, short on points", async () => {
    await claim((await voucher({ status: 'PAUSED' })).id).expect(400);
    await claim((await voucher({ totalSupply: 2, claimedCount: 2 })).id).expect(400);
    await claim(randomUUID()).expect(404);
    await claim((await voucher({ pointsCost: 5_000 })).id).expect(400);
    // A sandbox key uses only sandbox copies; a live serial is unknown to it.
    const liveVoucher = await voucher();
    await ctx.db.insert(schema.voucherOwnerships).values({
      voucherId: liveVoucher.id,
      organizationCustomerId: memberId,
      serialCode: 'LIVE-SERIAL-1',
      status: 'AVAILABLE',
    });
    await prepareUse({ serialCode: 'LIVE-SERIAL-1', idempotencyKey: 'use-live' }).expect(404);
  });

  it('reverses an earn while the balance covers it, and a voucher claim by its refund policy, once each', async () => {
    const earned = (await earn()).body;
    const latte = await voucher();
    const claimed = (await claim(latte.id).expect(201)).body;
    // 300 of the 1000 points are held by the claim: the earn can't be taken back.
    await reverse(earned.transactionId, 'rev-earn').expect(409);

    await signRedeem(claimed.digest).expect(201);
    const refunded = (await reverse(claimed.transactionId, 'rev-claim').expect(201)).body;
    expect(refunded).toMatchObject({ isSandbox: true, pointsAmount: 300, newBalance: 1000 });
    expect(
      (await ctx.http().get(`/v1/rewards/claims/${claimed.voucherOwnershipId}`).set(sandbox).expect(200)).body.status,
    ).toBe('CANCELLED');
    // The same key replays; another key finds it reversed.
    expect((await reverse(claimed.transactionId, 'rev-claim').expect(201)).body.reversalTransactionId).toBe(
      refunded.reversalTransactionId,
    );
    await reverse(claimed.transactionId, 'rev-claim-2').expect(400);

    const reversedEarn = (await reverse(earned.transactionId, 'rev-earn-2').expect(201)).body;
    expect(reversedEarn).toMatchObject({ pointsAmount: 1000, newBalance: 0 });
    const history = (await ctx.http().get('/v1/credits/transactions').set(sandbox).expect(200)).body.items;
    expect(history.filter((row: { transactionType: string }) => row.transactionType === 'REVERSAL')).toHaveLength(2);
    await untouchedLive(latte.id);
  });

  it('cancels a sandbox claim or use waiting for a signature, and replaces an unsigned use, as live', async () => {
    await earn();
    const latte = await voucher();
    const first = (await claim(latte.id).expect(201)).body;
    const cancelled = (
      await ctx.http().post(`/v1/credits/redeem/${first.transactionId}/cancel`).set(sandbox).expect(200)
    ).body;
    expect(cancelled).toMatchObject({ isSandbox: true, status: 'FAILED', failureCode: 'CANCELLED' });
    // A second cancel replays the first.
    await ctx.http().post(`/v1/credits/redeem/${first.transactionId}/cancel`).set(sandbox).expect(200);
    const [kept] = await ctx.db
      .select()
      .from(schema.sandboxLoyaltyTransactions)
      .where(eq(schema.sandboxLoyaltyTransactions.id, first.transactionId));
    expect(kept.failureCode).toBe('CANCELLED');
    expect(await balance()).toMatchObject({ confirmedBalance: 1000, pendingRedemption: 0 });
    expect(
      (await ctx.http().get(`/v1/rewards/claims/${first.voucherOwnershipId}`).set(sandbox).expect(200)).body.status,
    ).toBe('CANCELLED');
    await signRedeem(first.digest).expect(409);

    const second = (await claim(latte.id, 'claim-2').expect(201)).body;
    await signRedeem(second.digest).expect(201);
    await ctx.http().post(`/v1/credits/redeem/${second.transactionId}/cancel`).set(sandbox).expect(409);
    const one = (await prepareUse({ serialCode: second.serialCode, idempotencyKey: 'use-1' }).expect(201)).body;
    // A new use replaces the unsigned one; the old bytes no longer finalize.
    const two = (await prepareUse({ serialCode: second.serialCode, idempotencyKey: 'use-2' }).expect(201)).body;
    await signUse(one.digest).expect(404);
    // As live, a claim isn't refunded while a use of its voucher is being signed.
    await reverse(second.transactionId, 'reverse-in-use').expect(409);
    expect(
      (
        await ctx
          .http()
          .post('/v1/rewards/vouchers/use/cancel')
          .set(sandbox)
          .send({ idempotencyKey: 'use-2' })
          .expect(200)
      ).body,
    ).toEqual({ idempotencyKey: 'use-2', status: 'CANCELLED', isSandbox: true });
    await signUse(two.digest).expect(404);
    await ctx.http().post('/v1/rewards/vouchers/use/cancel').set(sandbox).send({ idempotencyKey: 'use-2' }).expect(404);

    // A hold released after 30 minutes was not cancelled: live answers 409 there too.
    const stale = (await claim(latte.id, 'claim-3').expect(201)).body;
    await ctx.db
      .update(schema.sandboxLoyaltyTransactions)
      .set({ createdAt: new Date(Date.now() - 31 * 60 * 1000) })
      .where(eq(schema.sandboxLoyaltyTransactions.id, stale.transactionId));
    await balance();
    await ctx.http().post(`/v1/credits/redeem/${stale.transactionId}/cancel`).set(sandbox).expect(409);
    await untouchedLive(latte.id);
  });

  it('refuses to refund a used sandbox voucher when its policy says so, and reset clears the copies', async () => {
    await earn();
    const latte = await voucher();
    const claimed = (await claim(latte.id).expect(201)).body;
    await signRedeem(claimed.digest).expect(201);
    const prepared = (await prepareUse({ serialCode: claimed.serialCode, idempotencyKey: 'use-1' }).expect(201)).body;
    await signUse(prepared.digest).expect(201);
    await reverse(claimed.transactionId, 'rev-used').expect(409);

    await ctx.db.insert(schema.organizationMemberships).values({
      organizationId: orgId,
      systemUserId: (await ctx.http().post('/v1/console/auth/google').send({ idToken: 'owner' }).expect(201)).body.user
        .id,
      role: 'OWNER',
    });
    const cleared = (
      await ctx
        .http()
        .delete(`/v1/console/organizations/${orgId}/sandbox`)
        .set({ Authorization: 'Bearer owner' })
        .expect(200)
    ).body;
    expect(cleared).toMatchObject({ isSandbox: true, vouchersCleared: 1 });
    expect(await ctx.db.select().from(schema.sandboxVoucherOwnerships)).toEqual([]);
  });
});
