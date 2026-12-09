import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Redis } from 'ioredis';
import { eq } from 'drizzle-orm';
import { signReceiptToken } from '#domain/receipts/receipt-links.js';
import { RECEIPT_MISSES_ALLOWED } from '#domain/receipts/public-receipts.service.js';
import { REDIS_CLIENT } from '#infra/cache/redis.provider.js';
import { createTestApp } from '../support/app.js';
import {
  insertLoyaltyTransaction,
  resetDb,
  schema,
  seedMember,
  seedOrganization,
  setOwnership,
} from '../support/db.js';

describe('public receipts: a voucher by serial, a points change by signed link, nothing personal', () => {
  let ctx: Awaited<ReturnType<typeof createTestApp>>;
  let orgId: string;
  let alice: string;
  const AT = new Date('2026-12-01T10:00:00Z');
  const SERIAL = 'COFFEE-0123456789ABCDEF';

  const clearMisses = async () => {
    const redis = ctx.app.get<Redis>(REDIS_CLIENT);
    const keys = await redis.keys('receipt-misses:*');
    if (keys.length) await redis.del(...keys);
  };
  const command = (values: Partial<typeof schema.operations.$inferInsert>) =>
    ctx.db.insert(schema.operations).values({
      tenantId: orgId,
      idempotencyKey: `key-${randomUUID()}`,
      commandType: 'VOUCHER_GRANT',
      status: 'PENDING',
      updatedAt: AT,
      ...values,
    });
  const voucher = async () =>
    (
      await ctx.db
        .insert(schema.vouchers)
        .values({
          organizationId: orgId,
          code: 'COFFEE',
          title: 'Free coffee',
          description: 'Any size',
          pointsCost: 50,
          discountType: 'FREE_ITEM',
          suiTermsId: '0xterms',
        })
        .returning()
    )[0];
  const chainTx = async (digest: string) =>
    (
      await ctx.db
        .insert(schema.blockchainTransactions)
        .values({ digest, sender: '0xalice', status: 'CONFIRMED', confirmedAt: AT })
        .returning()
    )[0];

  beforeAll(async () => {
    ctx = await createTestApp();
  });
  afterAll(async () => {
    await ctx?.close();
  });
  beforeEach(async () => {
    await resetDb(ctx.db);
    await clearMisses();
    orgId = (await seedOrganization(ctx.db)).id;
    await ctx.db
      .update(schema.organizations)
      .set({ name: 'Sáng Coffee', logoUrl: 'https://cdn.example/logo.png' })
      .where(eq(schema.organizations.id, orgId));
    alice = (await seedMember(ctx.db, orgId)).memberId;
    await setOwnership(ctx.db, alice, { suiCreditAccountId: '0xalice', confirmedBalance: 0 });
  });

  it("shows a paid, used voucher by its serial: claimed and used by the customer's own key", async () => {
    const coffee = await voucher();
    const claim = await insertLoyaltyTransaction(ctx.db, {
      organizationId: orgId,
      organizationEndUserId: alice,
      transactionType: 'REDEEM',
      pointsAmount: 50,
      idempotencyKey: `claim-${randomUUID()}`,
      status: 'CONFIRMED',
      blockchainTransactionId: (await chainTx('ClaimD')).id,
    });
    const usedAt = new Date('2026-12-02T07:32:00Z');
    const [owned] = await ctx.db
      .insert(schema.voucherOwnerships)
      .values({
        voucherId: coffee.id,
        organizationEndUserId: alice,
        loyaltyTransactionId: claim.id,
        serialCode: SERIAL,
        status: 'REDEEMED',
        claimedAt: AT,
        redeemedAt: usedAt,
        expiresAt: new Date('2026-12-31T00:00:00Z'),
      })
      .returning();
    await command({
      commandType: 'VOUCHER_USE_RESERVE',
      status: 'SUBMITTED',
      suiTxDigest: 'UseD',
      payload: { voucherOwnershipId: owned.id },
    });

    const res = await ctx.http().get(`/v1/public/receipts/vouchers/${SERIAL.toLowerCase()}`).expect(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.headers['x-robots-tag']).toBe('noindex');
    expect(res.body).toEqual({
      kind: 'VOUCHER',
      issuer: { name: 'Sáng Coffee', logoUrl: 'https://cdn.example/logo.png', verifiedBusiness: false },
      chain: { network: 'testnet', creditAccountId: '0xalice' },
      voucher: {
        title: 'Free coffee',
        description: 'Any size',
        discountType: 'FREE_ITEM',
        discountValue: null,
        status: 'USED',
        expiresAt: '2026-12-31T00:00:00.000Z',
        termsObjectId: '0xterms',
      },
      steps: [
        {
          kind: 'VOUCHER_CLAIMED',
          points: 50,
          signedBy: 'CUSTOMER',
          at: AT.toISOString(),
          ledger: { status: 'CONFIRMED', digest: 'ClaimD', confirmedAt: AT.toISOString() },
        },
        {
          kind: 'VOUCHER_USED',
          points: null,
          signedBy: 'CUSTOMER',
          at: usedAt.toISOString(),
          ledger: { status: 'CONFIRMED', digest: 'UseD', confirmedAt: AT.toISOString() },
        },
      ],
    });
    // Nothing that identifies the customer or the merchant's own records.
    const text = JSON.stringify(res.body);
    for (const secret of [alice, owned.id, claim.id, coffee.id, orgId]) expect(text).not.toContain(secret);
  });

  it('shows a free voucher as granted by OctaP for the business, and a cancelled paid one with its points back', async () => {
    const coffee = await voucher();
    const [gift] = await ctx.db
      .insert(schema.voucherOwnerships)
      .values({ voucherId: coffee.id, organizationEndUserId: alice, serialCode: SERIAL, claimedAt: AT })
      .returning();
    await command({ status: 'PENDING', payload: { voucherOwnershipId: gift.id } });
    const free = (await ctx.http().get(`/v1/public/receipts/vouchers/${SERIAL}`).expect(200)).body;
    expect(free.voucher.status).toBe('AVAILABLE');
    expect(free.steps).toEqual([
      {
        kind: 'VOUCHER_GRANTED',
        points: null,
        signedBy: 'OCTAP_FOR_BUSINESS',
        at: AT.toISOString(),
        ledger: { status: 'PENDING', digest: null, confirmedAt: null },
      },
    ]);

    const claim = await insertLoyaltyTransaction(ctx.db, {
      organizationId: orgId,
      organizationEndUserId: alice,
      transactionType: 'REDEEM',
      pointsAmount: 50,
      idempotencyKey: `claim-${randomUUID()}`,
      status: 'REVERSED',
      blockchainTransactionId: (await chainTx('ClaimD')).id,
    });
    const paidSerial = 'COFFEE-FEDCBA9876543210';
    await ctx.db.insert(schema.voucherOwnerships).values({
      voucherId: coffee.id,
      organizationEndUserId: alice,
      loyaltyTransactionId: claim.id,
      serialCode: paidSerial,
      status: 'CANCELLED',
      claimedAt: AT,
    });
    const refundAt = new Date('2026-12-03T00:00:00Z');
    const refund = await insertLoyaltyTransaction(ctx.db, {
      organizationId: orgId,
      organizationEndUserId: alice,
      transactionType: 'REVERSAL',
      pointsAmount: 50,
      idempotencyKey: `refund-${randomUUID()}`,
      status: 'CONFIRMED',
      reversesTransactionId: claim.id,
      createdAt: refundAt,
    });
    await command({
      idempotencyKey: `reversal:${refund.id}`,
      commandType: 'CREDIT_REVERSAL_CHAIN_SUBMIT',
      status: 'SUBMITTED',
      suiTxDigest: 'RefundD',
    });
    const cancelled = (await ctx.http().get(`/v1/public/receipts/vouchers/${paidSerial}`).expect(200)).body;
    expect(cancelled.voucher.status).toBe('CANCELLED');
    expect(cancelled.steps.map((step: { kind: string }) => step.kind)).toEqual([
      'VOUCHER_CLAIMED',
      'VOUCHER_CANCELLED',
    ]);
    expect(cancelled.steps[1]).toEqual({
      kind: 'VOUCHER_CANCELLED',
      points: 50,
      signedBy: 'OCTAP_FOR_BUSINESS',
      at: refundAt.toISOString(),
      ledger: { status: 'CONFIRMED', digest: 'RefundD', confirmedAt: AT.toISOString() },
    });
  });

  it('shows an earn and its take-back by signed link only, never by the bare transaction id', async () => {
    const earn = await insertLoyaltyTransaction(ctx.db, {
      organizationId: orgId,
      organizationEndUserId: alice,
      transactionType: 'EARN',
      pointsAmount: 400,
      purchaseAmount: 400000,
      receiptReference: 'ORDER-A-1029',
      idempotencyKey: `earn-${randomUUID()}`,
      status: 'CONFIRMED',
      blockchainTransactionId: (await chainTx('EarnD')).id,
      createdAt: AT,
    });
    const res = await ctx
      .http()
      .get(`/v1/public/receipts/transactions/${signReceiptToken(earn.id)}`)
      .expect(200);
    expect(res.body).toEqual({
      kind: 'TRANSACTION',
      issuer: { name: 'Sáng Coffee', logoUrl: 'https://cdn.example/logo.png', verifiedBusiness: false },
      chain: { network: 'testnet', creditAccountId: '0xalice' },
      transactionType: 'EARN',
      step: {
        kind: 'POINTS_EARNED',
        points: 400,
        signedBy: 'OCTAP_FOR_BUSINESS',
        at: AT.toISOString(),
        ledger: { status: 'CONFIRMED', digest: 'EarnD', confirmedAt: AT.toISOString() },
      },
    });
    const text = JSON.stringify(res.body);
    for (const secret of ['ORDER-A-1029', '400000', alice, orgId]) expect(text).not.toContain(secret);

    await ctx.http().get(`/v1/public/receipts/transactions/${earn.id}`).expect(404);
    await ctx
      .http()
      .get(`/v1/public/receipts/transactions/${earn.id}.${'A'.repeat(22)}`)
      .expect(404);

    const takeBack = await insertLoyaltyTransaction(ctx.db, {
      organizationId: orgId,
      organizationEndUserId: alice,
      transactionType: 'REVERSAL',
      pointsAmount: 400,
      idempotencyKey: `reverse-${randomUUID()}`,
      status: 'CONFIRMED',
      reversesTransactionId: earn.id,
    });
    const reversal = (
      await ctx
        .http()
        .get(`/v1/public/receipts/transactions/${signReceiptToken(takeBack.id)}`)
        .expect(200)
    ).body;
    expect(reversal.step).toMatchObject({ kind: 'POINTS_TAKEN_BACK', points: 400, signedBy: 'OCTAP_FOR_BUSINESS' });
    // No mirror command yet: what it reversed was on the chain, so nothing proves the reversal there.
    expect(reversal.step.ledger).toBeNull();
  });

  it('answers 404 for unknown or malformed serials, then refuses a client that keeps missing', async () => {
    await ctx.http().get('/v1/public/receipts/vouchers/COFFEE-0000000000000000').expect(404);
    await ctx.http().get('/v1/public/receipts/vouchers/not-a-serial').expect(404);
    await ctx
      .http()
      .get(`/v1/public/receipts/transactions/${randomUUID()}.${'A'.repeat(22)}`)
      .expect(404);
    for (let i = 3; i < RECEIPT_MISSES_ALLOWED; i++) {
      await ctx
        .http()
        .get(`/v1/public/receipts/vouchers/COFFEE-${String(i).padStart(16, '0')}`)
        .expect(404);
    }
    // Locked out now, even for a serial that exists.
    const coffee = await voucher();
    await ctx.db
      .insert(schema.voucherOwnerships)
      .values({ voucherId: coffee.id, organizationEndUserId: alice, serialCode: SERIAL });
    await ctx.http().get(`/v1/public/receipts/vouchers/${SERIAL}`).expect(429);
    await clearMisses();
    await ctx.http().get(`/v1/public/receipts/vouchers/${SERIAL}`).expect(200);
  });
  it('opens the same receipts by the Sui digest that records them, for /verify on the member portal', async () => {
    const CLAIM = '4kq5QhsuXc7Z5bFeZsiTu6yMJNbGE9j6fQyXpEqV3wDn';
    const USE = '9Lmx2nUeZzT3DvRpMrp8yw1H6tKc5fHQbVnoGy4sAkBX';
    const EARN = 'HdP3vXyT7wqM2RzGKc9sbN5eLmF8aJ6tQ1uYpXo4iVjZ';
    const coffee = await voucher();
    const claim = await insertLoyaltyTransaction(ctx.db, {
      organizationId: orgId,
      organizationEndUserId: alice,
      transactionType: 'REDEEM',
      pointsAmount: 50,
      idempotencyKey: `claim-${randomUUID()}`,
      status: 'CONFIRMED',
      blockchainTransactionId: (await chainTx(CLAIM)).id,
    });
    const [owned] = await ctx.db
      .insert(schema.voucherOwnerships)
      .values({
        voucherId: coffee.id,
        organizationEndUserId: alice,
        loyaltyTransactionId: claim.id,
        serialCode: SERIAL,
        status: 'AVAILABLE',
        claimedAt: AT,
      })
      .returning();
    // A use the chain has not confirmed yet: its digest still opens the voucher, still settling.
    await command({
      commandType: 'VOUCHER_USE_RESERVE',
      status: 'SUBMITTED',
      suiTxDigest: USE,
      payload: { voucherOwnershipId: owned.id },
    });
    await ctx.db
      .update(schema.voucherOwnerships)
      .set({ pendingOperationId: randomUUID() })
      .where(eq(schema.voucherOwnerships.id, owned.id));
    const earn = await insertLoyaltyTransaction(ctx.db, {
      organizationId: orgId,
      organizationEndUserId: alice,
      transactionType: 'EARN',
      pointsAmount: 400,
      receiptReference: 'ORDER-A-1029',
      idempotencyKey: `earn-${randomUUID()}`,
      status: 'CONFIRMED',
      blockchainTransactionId: (await chainTx(EARN)).id,
      createdAt: AT,
    });

    const byClaim = (await ctx.http().get(`/v1/public/receipts/chain/${CLAIM}`).expect(200)).body;
    const bySerial = (await ctx.http().get(`/v1/public/receipts/vouchers/${SERIAL}`).expect(200)).body;
    expect(byClaim).toEqual(bySerial);
    expect(JSON.stringify(byClaim)).not.toContain(SERIAL);

    const byUse = (await ctx.http().get(`/v1/public/receipts/chain/${USE}`).expect(200)).body;
    expect(byUse.voucher.status).toBe('IN_USE');

    const byEarn = await ctx.http().get(`/v1/public/receipts/chain/${EARN}`).expect(200);
    expect(byEarn.headers['cache-control']).toBe('no-store');
    const bySignedLink = (
      await ctx
        .http()
        .get(`/v1/public/receipts/transactions/${signReceiptToken(earn.id)}`)
        .expect(200)
    ).body;
    expect(byEarn.body).toEqual(bySignedLink);
    for (const secret of ['ORDER-A-1029', alice, orgId, earn.id])
      expect(JSON.stringify(byEarn.body)).not.toContain(secret);

    await ctx.http().get('/v1/public/receipts/chain/5XgVcN8aUhJ2mKfQwTzRb7sYeP3dL9nC6vA1oHxGiMtE').expect(404);
    await ctx.http().get('/v1/public/receipts/chain/not-a-digest').expect(404);
  });
});
