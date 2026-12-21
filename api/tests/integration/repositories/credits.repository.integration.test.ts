import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { and, eq } from 'drizzle-orm';
import { evaluateVoucherRefund } from '#domain/rewards/refund-policy.js';
import {
  CreditsRepository,
  expireDueBuckets,
  OrderAlreadyEarnedError,
  parsePosRedemptionReference,
  posRedemptionReference,
} from '#infra/db/repositories/credits.repository.js';
import { OperationPayloadConflictError, OperationsRepository } from '#infra/db/repositories/operations.repository.js';
import { WebhooksRepository } from '#infra/db/repositories/webhooks.repository.js';
import {
  connectTestDb,
  deliveriesWithEvents,
  eventsOfType,
  getLoyaltyTransaction,
  getOwnership,
  insertLoyaltyTransaction,
  resetDb,
  schema,
  seedMember,
  seedOrganization,
  setOwnership,
} from '../support/db.js';
import { POS_BENEFIT } from '../../helpers/fixtures.js';

const { db, client } = connectTestDb();
const repo = new CreditsRepository(db);

const DAY_MS = 24 * 60 * 60 * 1000;
let digestSeq = 0;
const nextDigest = () => `DIGEST-${++digestSeq}`;

let orgId: string;
let memberId: string;

beforeEach(async () => {
  await resetDb(client);
  orgId = (await seedOrganization(db)).id;
  memberId = (await seedMember(db, orgId, { suiAddress: '0xbeneficiary' })).memberId;
});

afterAll(async () => {
  await client.end();
});

/** Earn + chain confirmation, the way the chain-submit worker resolves it. */
async function confirmedEarn(amount: number, { expiresInMs = 30 * DAY_MS, key = `earn-${amount}-${digestSeq}` } = {}) {
  const { transaction } = await repo.recordEarnTransaction({
    organizationId: orgId,
    organizationEndUserId: memberId,
    purchaseAmount: amount,
    estimatedPoints: amount,
    idempotencyKey: key,
  });
  await repo.confirmEarnOnChain({
    loyaltyTransactionId: transaction.id,
    organizationEndUserId: memberId,
    confirmedPointsAmount: amount,
    bucketExpiresAtMs: expiresInMs === null ? null : Date.now() + expiresInMs,
    digest: nextDigest(),
    sender: '0xissuer',
  });
  return transaction;
}

/** Simulate the chain-confirmed half of a customer-signed POS redemption. */
async function confirmedPosRedeem(params: {
  organizationId: string;
  organizationEndUserId: string;
  pointsAmount: number;
  idempotencyKey: string;
}) {
  const ownership = await repo.getOrCreateCreditOwnership(params.organizationId, params.organizationEndUserId);
  await repo.setSuiCreditAccountId(ownership.id, '0xacc');
  const hold = await repo.reservePosRedemption({ ...params, benefit: POS_BENEFIT });
  await repo.confirmPosRedemptionOnChain({
    loyaltyTransactionId: hold.transaction.id,
    organizationEndUserId: params.organizationEndUserId,
    pointsAmount: params.pointsAmount,
    digest: nextDigest(),
    sender: '0xbeneficiary',
  });
  return {
    transaction: await getLoyaltyTransaction(db, hold.transaction.id),
    newBalance: (await getOwnership(db, params.organizationEndUserId)).confirmedBalance,
  };
}

async function bucketsOf(member = memberId) {
  const ownership = await getOwnership(db, member);
  return db
    .select()
    .from(schema.creditBuckets)
    .where(eq(schema.creditBuckets.creditOwnershipId, ownership.id))
    .orderBy(schema.creditBuckets.expiresAtMs);
}

describe('membership lookups', () => {
  it('resolves a member’s organization and zkLogin address, and null for unknown/addressless members', async () => {
    expect(await repo.findMemberOrganizationId(memberId)).toBe(orgId);
    expect(await repo.findBeneficiaryAddress(orgId, memberId)).toBe('0xbeneficiary');

    const ghost = '00000000-0000-0000-0000-000000000000';
    expect(await repo.findMemberOrganizationId(ghost)).toBeNull();
    expect(await repo.findBeneficiaryAddress(orgId, ghost)).toBeNull();

    const { memberId: noAddress } = await seedMember(db, orgId, { withAddress: false });
    expect(await repo.findBeneficiaryAddress(orgId, noAddress)).toBeNull();
  });

  it('getOrCreateCreditOwnership creates a zeroed row once', async () => {
    const created = await repo.getOrCreateCreditOwnership(orgId, memberId);
    expect(created).toMatchObject({ confirmedBalance: 0, pendingEarn: 0, pendingRedemption: 0 });
    expect((await repo.getOrCreateCreditOwnership(orgId, memberId)).id).toBe(created.id);
    expect((await repo.getCreditOwnershipByEndUserId(orgId, memberId))?.id).toBe(created.id);
  });
});

describe('earn', () => {
  it('records a PENDING earn, bumps pendingEarn, and enqueues the chain-submit command in the same transaction', async () => {
    const { transaction, newBalance } = await repo.recordEarnTransaction({
      organizationId: orgId,
      organizationEndUserId: memberId,
      purchaseAmount: 10_000,
      estimatedPoints: 10_000,
      idempotencyKey: 'earn-1',
      receiptReference: 'receipt-1',
      metadata: { store: 'A' },
    });

    expect(newBalance).toBe(0);
    expect(transaction).toMatchObject({
      status: 'PENDING',
      transactionType: 'EARN',
      pointsAmount: 10_000,
      receiptReference: 'receipt-1',
    });
    expect(await getOwnership(db, memberId)).toMatchObject({ pendingEarn: 10_000, confirmedBalance: 0 });

    const [operation] = await db.select().from(schema.operations).where(eq(schema.operations.idempotencyKey, 'earn-1'));
    expect(operation).toMatchObject({
      tenantId: orgId,
      commandType: 'CREDIT_EARN_CHAIN_SUBMIT',
      status: 'PENDING',
      payload: {
        loyaltyTransactionId: transaction.id,
        organizationEndUserId: memberId,
        purchaseAmount: 10_000,
      },
    });
    expect(operation.payloadHash).toMatch(/^[0-9a-f]{64}$/);
    expect((await repo.findTransactionByIdempotency(orgId, 'earn-1'))?.id).toBe(transaction.id);
    expect((await repo.findTransactionByMemberAndIdempotency(memberId, 'earn-1'))?.id).toBe(transaction.id);
  });

  it('serializes simultaneous retries of one key and rejects a changed request', async () => {
    const earn = (overrides: Partial<Parameters<typeof repo.recordEarnTransaction>[0]> = {}) =>
      repo.recordEarnTransaction({
        organizationId: orgId,
        organizationEndUserId: memberId,
        purchaseAmount: 1000,
        estimatedPoints: 10,
        idempotencyKey: 'dup',
        metadata: { a: 1, b: 2 },
        ...overrides,
      });
    const results = await Promise.all(Array.from({ length: 5 }, () => earn()));
    expect(results.filter((result) => result.isNew)).toHaveLength(1);
    expect(new Set(results.map((result) => result.transaction.id)).size).toBe(1);
    expect(await getOwnership(db, memberId)).toMatchObject({ pendingEarn: 10 });
    expect(await db.select().from(schema.operations)).toMatchObject([
      { idempotencyKey: 'dup', payload: { loyaltyTransactionId: results[0].transaction.id } },
    ]);

    await expect(earn({ metadata: { b: 2, a: 1 } })).resolves.toMatchObject({ isNew: false });
    await expect(earn({ purchaseAmount: 1001 })).rejects.toThrow(/different payload/);
    await expect(earn({ receiptReference: 'other' })).rejects.toThrow(/different payload/);
    await expect(earn({ metadata: {} })).rejects.toThrow(/different payload/);
    const other = (await seedMember(db, orgId)).memberId;
    await expect(earn({ organizationEndUserId: other })).rejects.toThrow(/different payload/);
    expect(await getOwnership(db, memberId)).toMatchObject({ pendingEarn: 10 });
  });

  it('never reports another operation as an earn, or starts a second transaction for an accepted command', async () => {
    const earn = (idempotencyKey: string) =>
      repo.recordEarnTransaction({
        organizationId: orgId,
        organizationEndUserId: memberId,
        purchaseAmount: 1000,
        estimatedPoints: 10,
        idempotencyKey,
      });
    const unhashedCommand = (idempotencyKey: string) =>
      db.insert(schema.operations).values({
        tenantId: orgId,
        commandType: 'POS_REDEEM_RESERVE',
        idempotencyKey,
        payload: {},
        payloadHash: null,
        status: 'PENDING',
      });

    await unhashedCommand('old-redeem');
    await insertLoyaltyTransaction(db, {
      organizationId: orgId,
      organizationCustomerId: memberId,
      transactionType: 'REDEEM',
      pointsAmount: 40,
      status: 'CONFIRMED',
      idempotencyKey: 'old-redeem',
    });
    await expect(earn('old-redeem')).rejects.toThrow(/different payload/);

    await unhashedCommand('orphan');
    await expect(earn('orphan')).rejects.toThrow(/its transaction is missing/);
    expect(await getOwnership(db, memberId)).toBeUndefined();
  });

  it('rejects a key an operation without a durable command already used', async () => {
    await insertLoyaltyTransaction(db, {
      organizationId: orgId,
      organizationCustomerId: memberId,
      transactionType: 'REVERSAL',
      pointsAmount: 40,
      status: 'CONFIRMED',
      idempotencyKey: 'reversal-key',
    });
    await expect(
      repo.recordEarnTransaction({
        organizationId: orgId,
        organizationEndUserId: memberId,
        purchaseAmount: 1000,
        estimatedPoints: 10,
        idempotencyKey: 'reversal-key',
      }),
    ).rejects.toThrow(/different payload/);
    expect(await db.select().from(schema.operations)).toEqual([]);
  });

  it('records a purchase too small for a point as a CONFIRMED 0-point earn, with no command or balance change', async () => {
    await confirmedEarn(500);
    const params = {
      organizationId: orgId,
      organizationEndUserId: memberId,
      purchaseAmount: 999,
      idempotencyKey: 'tiny-1',
    };
    const first = await repo.recordNoPointsEarn(params);
    expect(first.transaction).toMatchObject({ transactionType: 'EARN', status: 'CONFIRMED', pointsAmount: 0 });
    expect(first.newBalance).toBe(500);
    // A retry reports the same row; a changed purchase under the key is a conflict.
    expect((await repo.recordNoPointsEarn(params)).transaction.id).toBe(first.transaction.id);
    await expect(repo.recordNoPointsEarn({ ...params, purchaseAmount: 998 })).rejects.toBeInstanceOf(
      OperationPayloadConflictError,
    );
    const commands = await db.select().from(schema.operations).where(eq(schema.operations.idempotencyKey, 'tiny-1'));
    expect(commands).toEqual([]);
    expect(await getOwnership(db, memberId)).toMatchObject({ confirmedBalance: 500, pendingEarn: 0 });
    expect(await eventsOfType(db, 'credits.earned')).toHaveLength(1);
  });
  it('a 0-point earn retried with another receipt, metadata or campaign is a conflict, as a normal earn is', async () => {
    const params = {
      organizationId: orgId,
      organizationEndUserId: memberId,
      purchaseAmount: 500,
      idempotencyKey: 'tiny-2',
      receiptReference: 'B-1',
      metadata: { store: 'Q1', till: 2 },
    };
    const first = await repo.recordNoPointsEarn(params);
    // The same request, with its metadata keys in another order, is the same request.
    expect((await repo.recordNoPointsEarn({ ...params, metadata: { till: 2, store: 'Q1' } })).transaction.id).toBe(
      first.transaction.id,
    );
    for (const changed of [
      { receiptReference: 'B-2' },
      { receiptReference: undefined },
      { metadata: { store: 'Q2', till: 2 } },
      { metadata: undefined },
      { campaignId: '00000000-0000-4000-8000-000000000001' },
    ])
      await expect(repo.recordNoPointsEarn({ ...params, ...changed })).rejects.toBeInstanceOf(
        OperationPayloadConflictError,
      );
    expect(
      await db.select().from(schema.loyaltyTransactions).where(eq(schema.loyaltyTransactions.idempotencyKey, 'tiny-2')),
    ).toHaveLength(1);
  });
  it('confirmEarnOnChain moves the hold into the confirmed balance at the chain’s amount and records a bucket', async () => {
    const { transaction } = await repo.recordEarnTransaction({
      organizationId: orgId,
      organizationEndUserId: memberId,
      purchaseAmount: 10_000,
      estimatedPoints: 10_000,
      idempotencyKey: 'e',
    });
    const expiresAtMs = Date.now() + DAY_MS;

    const receipt = await repo.confirmEarnOnChain({
      loyaltyTransactionId: transaction.id,
      organizationEndUserId: memberId,
      confirmedPointsAmount: 100,
      bucketExpiresAtMs: expiresAtMs,
      digest: 'D-EARN',
      sender: '0xissuer',
    });

    expect(receipt).toMatchObject({ digest: 'D-EARN', status: 'CONFIRMED', sender: '0xissuer' });
    expect(await getLoyaltyTransaction(db, transaction.id)).toMatchObject({
      status: 'CONFIRMED',
      pointsAmount: 100,
      blockchainTransactionId: receipt!.id,
    });
    expect(await getOwnership(db, memberId)).toMatchObject({
      confirmedBalance: 100,
      pendingEarn: 0,
      lifetimeEarned: 100,
    });
    expect(await bucketsOf()).toMatchObject([
      { earnTransactionId: transaction.id, amount: 100, remaining: 100, expiresAtMs },
    ]);

    const [listed] = (await repo.listTransactionPageByMember(orgId, memberId, 1))!.rows;
    expect(listed.digest).toBe('D-EARN');
  });

  it('confirming twice (sync path vs. indexer) applies the balance effect exactly once', async () => {
    const { transaction } = await repo.recordEarnTransaction({
      organizationId: orgId,
      organizationEndUserId: memberId,
      purchaseAmount: 50,
      estimatedPoints: 50,
      idempotencyKey: 'e',
    });
    const confirm = (digest: string) =>
      repo.confirmEarnOnChain({
        loyaltyTransactionId: transaction.id,
        organizationEndUserId: memberId,
        confirmedPointsAmount: 50,
        bucketExpiresAtMs: null,
        digest,
        sender: '0xissuer',
      });

    // Concurrent: the row lock lets exactly one through.
    const results = await Promise.all([confirm('D-A'), confirm('D-B')]);
    expect(results.filter(Boolean)).toHaveLength(1);
    expect(await confirm('D-C')).toBeNull();
    expect(await getOwnership(db, memberId)).toMatchObject({
      confirmedBalance: 50,
      pendingEarn: 0,
      lifetimeEarned: 50,
    });
    expect(await bucketsOf()).toEqual([]);
  });

  it('two different earns of one member confirming at once lose no delta (ownership row lock)', async () => {
    const a = await repo.recordEarnTransaction({
      organizationId: orgId,
      organizationEndUserId: memberId,
      purchaseAmount: 30,
      estimatedPoints: 30,
      idempotencyKey: 'a',
    });
    const b = await repo.recordEarnTransaction({
      organizationId: orgId,
      organizationEndUserId: memberId,
      purchaseAmount: 70,
      estimatedPoints: 70,
      idempotencyKey: 'b',
    });
    const confirm = (tx: typeof a.transaction, amount: number, digest: string) =>
      repo.confirmEarnOnChain({
        loyaltyTransactionId: tx.id,
        organizationEndUserId: memberId,
        confirmedPointsAmount: amount,
        bucketExpiresAtMs: null,
        digest,
        sender: '0xissuer',
      });

    await Promise.all([confirm(a.transaction, 30, 'D-A'), confirm(b.transaction, 70, 'D-B')]);

    expect(await getOwnership(db, memberId)).toMatchObject({
      confirmedBalance: 100,
      pendingEarn: 0,
      lifetimeEarned: 100,
    });
  });

  it('failEarnOnChain releases the hold once and marks the row FAILED', async () => {
    const { transaction } = await repo.recordEarnTransaction({
      organizationId: orgId,
      organizationEndUserId: memberId,
      purchaseAmount: 40,
      estimatedPoints: 40,
      idempotencyKey: 'e',
    });
    const fail = () =>
      repo.failEarnOnChain({
        loyaltyTransactionId: transaction.id,
        organizationEndUserId: memberId,
        failureCode: 'REJECTED',
      });

    await fail();
    await fail();

    expect(await getLoyaltyTransaction(db, transaction.id)).toMatchObject({
      status: 'FAILED',
      failureCode: 'REJECTED',
    });
    expect(await getOwnership(db, memberId)).toMatchObject({ pendingEarn: 0, confirmedBalance: 0 });
  });

  it('a confirm after a fail is a no-op (the row is no longer PENDING)', async () => {
    const { transaction } = await repo.recordEarnTransaction({
      organizationId: orgId,
      organizationEndUserId: memberId,
      purchaseAmount: 40,
      estimatedPoints: 40,
      idempotencyKey: 'e',
    });
    await repo.failEarnOnChain({
      loyaltyTransactionId: transaction.id,
      organizationEndUserId: memberId,
      failureCode: 'REJECTED',
    });

    expect(
      await repo.confirmEarnOnChain({
        loyaltyTransactionId: transaction.id,
        organizationEndUserId: memberId,
        confirmedPointsAmount: 40,
        bucketExpiresAtMs: null,
        digest: 'D',
        sender: 's',
      }),
    ).toBeNull();
  });

  it('stores and resolves the on-chain account id', async () => {
    const ownership = await repo.getOrCreateCreditOwnership(orgId, memberId);
    await repo.setSuiCreditAccountId(ownership.id, '0xacc');
    expect((await repo.findCreditOwnershipBySuiAccountId('0xacc'))?.organizationCustomerId).toBe(memberId);
  });
});

describe('one earn per order number', () => {
  const earn = (key: string, receiptReference: string | undefined, organizationId = orgId, member = memberId) =>
    repo.recordEarnTransaction({
      organizationId,
      organizationEndUserId: member,
      purchaseAmount: 10_000,
      estimatedPoints: 10_000,
      idempotencyKey: key,
      receiptReference,
    });

  it('refuses a second earn for the order with another key, naming the first, and writes nothing', async () => {
    const { transaction: first } = await earn('earn-a', 'ORDER-7');
    const refused = await earn('earn-b', 'ORDER-7').catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(OrderAlreadyEarnedError);
    expect(refused).toMatchObject({ receiptReference: 'ORDER-7', transactionId: first.id });
    // Nothing of the refused earn stays: no row, no command, no pending points.
    expect(
      await db.select().from(schema.loyaltyTransactions).where(eq(schema.loyaltyTransactions.idempotencyKey, 'earn-b')),
    ).toEqual([]);
    expect(await db.select().from(schema.operations).where(eq(schema.operations.idempotencyKey, 'earn-b'))).toEqual([]);
    expect(await getOwnership(db, memberId)).toMatchObject({ pendingEarn: 10_000 });
  });

  it('still replays the same key for the order', async () => {
    const { transaction: first } = await earn('earn-a', 'ORDER-7');
    const replay = await earn('earn-a', 'ORDER-7');
    expect(replay).toMatchObject({ isNew: false, transaction: { id: first.id } });
  });

  it('keeps the order taken once the earn is confirmed or reversed, and frees it when the earn failed', async () => {
    const { transaction: first } = await earn('earn-a', 'ORDER-7');
    for (const status of ['CONFIRMED', 'REVERSED'] as const) {
      await db.update(schema.loyaltyTransactions).set({ status }).where(eq(schema.loyaltyTransactions.id, first.id));
      await expect(earn(`earn-${status}`, 'ORDER-7')).rejects.toBeInstanceOf(OrderAlreadyEarnedError);
    }
    await db
      .update(schema.loyaltyTransactions)
      .set({ status: 'FAILED' })
      .where(eq(schema.loyaltyTransactions.id, first.id));
    const { transaction: retry } = await earn('earn-retry', 'ORDER-7');
    expect(retry).toMatchObject({ status: 'PENDING', receiptReference: 'ORDER-7' });
  });

  it('counts a purchase too small for a point as the order’s earn', async () => {
    const { transaction: tiny } = await repo.recordNoPointsEarn({
      organizationId: orgId,
      organizationEndUserId: memberId,
      purchaseAmount: 1,
      idempotencyKey: 'earn-tiny',
      receiptReference: 'ORDER-7',
    });
    await expect(earn('earn-a', 'ORDER-7')).rejects.toMatchObject({ transactionId: tiny.id });
    const { transaction: other } = await earn('earn-b', 'ORDER-8');
    await expect(
      repo.recordNoPointsEarn({
        organizationId: orgId,
        organizationEndUserId: memberId,
        purchaseAmount: 1,
        idempotencyKey: 'earn-tiny-2',
        receiptReference: 'ORDER-8',
      }),
    ).rejects.toMatchObject({ transactionId: other.id });
  });

  it('lets another organization, and earns without an order number, through', async () => {
    await earn('earn-a', 'ORDER-7');
    const otherOrg = (await seedOrganization(db)).id;
    const otherMember = (await seedMember(db, otherOrg)).memberId;
    await expect(earn('earn-a', 'ORDER-7', otherOrg, otherMember)).resolves.toMatchObject({ isNew: true });
    await earn('earn-x', undefined);
    await expect(earn('earn-y', undefined)).resolves.toMatchObject({ isNew: true });
  });

  it('refuses the loser of two earns racing for one order with the winner', async () => {
    const results = await Promise.allSettled([earn('earn-a', 'ORDER-9'), earn('earn-b', 'ORDER-9')]);
    const won = results.filter((result) => result.status === 'fulfilled');
    const lost = results.filter((result) => result.status === 'rejected');
    expect(won).toHaveLength(1);
    expect(lost).toHaveLength(1);
    expect((lost[0] as PromiseRejectedResult).reason).toMatchObject({
      name: 'OrderAlreadyEarnedError',
      transactionId: (won[0] as PromiseFulfilledResult<Awaited<ReturnType<typeof earn>>>).value.transaction.id,
    });
  });
});

describe('POS redemption', () => {
  beforeEach(async () => {
    await confirmedEarn(100);
    const ownership = await getOwnership(db, memberId);
    await repo.setSuiCreditAccountId(ownership.id, '0xacc');
  });

  const reserve = (pointsAmount: number, idempotencyKey = 'pos-1') =>
    repo.reservePosRedemption({
      organizationId: orgId,
      organizationEndUserId: memberId,
      pointsAmount,
      idempotencyKey,
      benefit: POS_BENEFIT,
    });

  it('holds the amount in pendingRedemption and records a PENDING redeem + command', async () => {
    const { transaction, accountId, isNew } = await reserve(30);

    expect(isNew).toBe(true);
    expect(accountId).toBe('0xacc');
    expect(transaction).toMatchObject({ status: 'PENDING', transactionType: 'REDEEM', pointsAmount: 30 });
    // The on-chain reference binds the order and discount; the indexer finds the hold from it.
    expect(transaction.receiptReference).toBe(posRedemptionReference(transaction.id, 30, POS_BENEFIT));
    expect(parsePosRedemptionReference(transaction.receiptReference)).toBe(transaction.id);
    expect(transaction.metadata).toEqual(POS_BENEFIT);
    expect(await getOwnership(db, memberId)).toMatchObject({ confirmedBalance: 100, pendingRedemption: 30 });
    const [operation] = await db
      .select()
      .from(schema.operations)
      .where(and(eq(schema.operations.tenantId, orgId), eq(schema.operations.idempotencyKey, 'pos-1')));
    expect(operation.commandType).toBe('CREDIT_POS_REDEEM_RESERVE');
  });

  it('replays the same key+payload without a second hold, and rejects a changed payload', async () => {
    const first = await reserve(30);
    const replay = await reserve(30);

    expect(replay).toMatchObject({ isNew: false, accountId: '0xacc' });
    expect(replay.transaction.id).toBe(first.transaction.id);
    expect((await getOwnership(db, memberId)).pendingRedemption).toBe(30);
    await expect(reserve(31)).rejects.toThrow(OperationPayloadConflictError);
    await expect(
      repo.reservePosRedemption({
        organizationId: orgId,
        organizationEndUserId: memberId,
        pointsAmount: 30,
        idempotencyKey: 'pos-1',
        benefit: { ...POS_BENEFIT, discountAmount: 30000 },
      }),
    ).rejects.toThrow(OperationPayloadConflictError);
  });

  it('a replay reports the digest a finalize already sent for the hold (OCT-52), so no fresh bytes are sponsored', async () => {
    expect((await reserve(30)).submittedDigest).toBeNull();
    expect((await reserve(30)).submittedDigest).toBeNull();

    await db
      .update(schema.operations)
      .set({ suiTxDigest: 'D-SENT' })
      .where(and(eq(schema.operations.tenantId, orgId), eq(schema.operations.idempotencyKey, 'pos-1')));

    expect(await reserve(30)).toMatchObject({ isNew: false, submittedDigest: 'D-SENT' });
  });

  it('the same key+payload sent twice at once makes one hold and answers both with it (DEF-003)', async () => {
    // One pair rarely overlaps closely enough to race, so send several.
    for (let round = 0; round < 10; round++) {
      const key = `pos-twice-${round}`;
      const [a, b] = await Promise.all([reserve(1, key), reserve(1, key)]);

      expect(b.transaction.id).toBe(a.transaction.id);
      expect([a.isNew, b.isNew].sort()).toEqual([false, true]);
      const accepted = await db
        .select()
        .from(schema.operations)
        .where(and(eq(schema.operations.tenantId, orgId), eq(schema.operations.idempotencyKey, key)));
      expect(accepted).toHaveLength(1);
    }
    expect((await getOwnership(db, memberId)).pendingRedemption).toBe(10);
  });

  it('available = confirmed - already held; concurrent reserves can’t both spend the same points', async () => {
    const results = await Promise.allSettled([reserve(60, 'pos-a'), reserve(60, 'pos-b')]);

    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(results.find((r) => r.status === 'rejected')).toMatchObject({
      reason: { message: expect.stringMatching(/Insufficient points: required 60, available 40/) },
    });
    expect((await getOwnership(db, memberId)).pendingRedemption).toBe(60);
  });

  it('rejects a member without an on-chain account, or with no ownership at all', async () => {
    const { memberId: fresh } = await seedMember(db, orgId);
    await expect(
      repo.reservePosRedemption({
        organizationId: orgId,
        organizationEndUserId: fresh,
        pointsAmount: 1,
        idempotencyKey: 'x',
        benefit: POS_BENEFIT,
      }),
    ).rejects.toThrow(/available 0/);

    await setOwnership(db, fresh, { confirmedBalance: 10 });
    await expect(
      repo.reservePosRedemption({
        organizationId: orgId,
        organizationEndUserId: fresh,
        pointsAmount: 1,
        idempotencyKey: 'y',
        benefit: POS_BENEFIT,
      }),
    ).rejects.toThrow(/no on-chain CreditAccount yet/);
  });

  it('a replay whose loyalty row went missing is reported, not silently re-held', async () => {
    const { transaction } = await reserve(10);
    await db.delete(schema.loyaltyTransactions).where(eq(schema.loyaltyTransactions.id, transaction.id));

    await expect(reserve(10)).rejects.toThrow(/already accepted but its loyalty transaction is missing/);
  });

  describe('abandoned hold expiry (OCT-244)', () => {
    const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60 * 1000);
    const setCommand = (idempotencyKey: string, set: { updatedAt?: Date; suiTxDigest?: string }) =>
      db
        .update(schema.operations)
        .set(set)
        .where(and(eq(schema.operations.tenantId, orgId), eq(schema.operations.idempotencyKey, idempotencyKey)));
    const command = async (idempotencyKey: string) =>
      (
        await db
          .select()
          .from(schema.operations)
          .where(and(eq(schema.operations.tenantId, orgId), eq(schema.operations.idempotencyKey, idempotencyKey)))
      )[0];

    it('the next reserve releases a never-finalized hold past the grace period, and uses its points', async () => {
      const abandoned = await reserve(80, 'pos-old');
      await setCommand('pos-old', { updatedAt: minutesAgo(31) });

      const next = await reserve(90, 'pos-new');

      expect(next.isNew).toBe(true);
      expect(await getOwnership(db, memberId)).toMatchObject({ confirmedBalance: 100, pendingRedemption: 90 });
      const [released] = await db
        .select()
        .from(schema.loyaltyTransactions)
        .where(eq(schema.loyaltyTransactions.id, abandoned.transaction.id));
      expect(released).toMatchObject({ status: 'FAILED', failureCode: 'NOT_SIGNED' });
      expect(await command('pos-old')).toMatchObject({
        status: 'FAILED',
        errorMessage: expect.stringMatching(/abandoned/),
      });
      // A finalize arriving after the release can't record a digest, so it has nothing to settle.
      expect(
        await new OperationsRepository(db).recordSubmitDigestForCommand({
          tenantId: orgId,
          idempotencyKey: 'pos-old',
          suiTxDigest: 'D-LATE',
          expirationEpoch: null,
        }),
      ).toBeNull();
    });

    it('reads what a pending hold waits for from its command, and names the held points in a refusal', async () => {
      const held = await reserve(80, 'pos-waiting');

      const [waiting] = await repo.findTransactionsWithLedger(orgId, [held.transaction.id]);
      expect(waiting.command).toMatchObject({ status: 'PENDING', commandType: 'CREDIT_POS_REDEEM_RESERVE' });
      // Another key's command is never this transaction's.
      expect(await repo.findTransactionsWithLedger(orgId, ['00000000-0000-4000-8000-000000000000'])).toEqual([]);

      await expect(reserve(30, 'pos-new')).rejects.toThrow(
        /^Insufficient points: required 30, available 20; 80 more are held by a redemption not finished yet/,
      );

      await setCommand('pos-waiting', { suiTxDigest: 'D-SENT' });
      const [sent] = await repo.findTransactionsWithLedger(orgId, [held.transaction.id]);
      expect(sent.command).toMatchObject({ status: 'PENDING', suiTxDigest: 'D-SENT' });
    });

    it('never touches a hold whose finalize recorded a digest, however old', async () => {
      await reserve(80, 'pos-sent');
      await setCommand('pos-sent', { updatedAt: minutesAgo(120), suiTxDigest: 'D-SENT' });

      await expect(reserve(30, 'pos-new')).rejects.toThrow(/Insufficient points: required 30, available 20/);
      expect(await command('pos-sent')).toMatchObject({ status: 'PENDING', suiTxDigest: 'D-SENT' });
      expect((await getOwnership(db, memberId)).pendingRedemption).toBe(80);
    });

    it('leaves a hold inside the grace period alone', async () => {
      await reserve(80, 'pos-recent');
      await setCommand('pos-recent', { updatedAt: minutesAgo(29) });

      await expect(reserve(30, 'pos-new')).rejects.toThrow(/available 20/);
      expect((await command('pos-recent')).status).toBe('PENDING');
    });

    it('a retry under the same key restarts the clock, so a hold still being worked on is kept', async () => {
      await reserve(80, 'pos-retried');
      await setCommand('pos-retried', { updatedAt: minutesAgo(31) });

      expect(await reserve(80, 'pos-retried')).toMatchObject({ isNew: false, transaction: { status: 'PENDING' } });
      await expect(reserve(30, 'pos-new')).rejects.toThrow(/available 20/);
      expect((await command('pos-retried')).status).toBe('PENDING');
    });

    it('a retry of an already-released key reports it FAILED instead of re-holding', async () => {
      await reserve(80, 'pos-old');
      await setCommand('pos-old', { updatedAt: minutesAgo(31) });
      await reserve(10, 'pos-new');

      const retry = await reserve(80, 'pos-old');

      expect(retry).toMatchObject({ isNew: false, transaction: { status: 'FAILED' } });
      expect((await getOwnership(db, memberId)).pendingRedemption).toBe(10);
    });

    it('the release commits even when the reserve that triggered it then fails its balance check', async () => {
      await reserve(80, 'pos-old');
      await setCommand('pos-old', { updatedAt: minutesAgo(31) });

      await expect(reserve(150, 'pos-too-big')).rejects.toThrow(/Insufficient points: required 150, available 100/);

      expect((await command('pos-old')).status).toBe('FAILED');
      expect((await getOwnership(db, memberId)).pendingRedemption).toBe(0);
    });

    it('a balance read releases abandoned holds too (releaseAbandonedPosHoldsForMember)', async () => {
      await reserve(80, 'pos-old');
      await setCommand('pos-old', { updatedAt: minutesAgo(31) });

      expect(
        await repo.releaseAbandonedPosHoldsForMember({ organizationId: orgId, organizationEndUserId: memberId }),
      ).toBe(80);
      expect((await getOwnership(db, memberId)).pendingRedemption).toBe(0);
      // The customer never signed it (OCT-429).
      expect((await eventsOfType(db, 'credits.redemption.failed')).map((e) => e.payload)).toEqual([
        {
          transactionId: expect.any(String),
          organizationEndUserId: memberId,
          pointsAmount: 80,
          failureCode: 'NOT_SIGNED',
        },
      ]);
    });

    it('a retry racing a release ends consistent: a hold reported PENDING is never one that was released', async () => {
      for (let round = 0; round < 5; round += 1) {
        const key = `pos-race-${round}`;
        await reserve(10, key);
        await setCommand(key, { updatedAt: minutesAgo(31) });

        const [retry] = await Promise.all([
          reserve(10, key),
          repo.releaseAbandonedPosHoldsForMember({ organizationId: orgId, organizationEndUserId: memberId }),
        ]);

        const settled = await command(key);
        expect([retry.transaction.status, settled.status]).toEqual(
          retry.transaction.status === 'PENDING' ? ['PENDING', 'PENDING'] : ['FAILED', 'FAILED'],
        );
      }
    });

    it("only releases the reserving member's own holds", async () => {
      const { memberId: other } = await seedMember(db, orgId);
      await setOwnership(db, other, { confirmedBalance: 50, suiCreditAccountId: '0xother' });
      await repo.reservePosRedemption({
        organizationId: orgId,
        organizationEndUserId: other,
        pointsAmount: 50,
        idempotencyKey: 'pos-other',
        benefit: POS_BENEFIT,
      });
      await setCommand('pos-other', { updatedAt: minutesAgo(31) });

      await reserve(10, 'pos-mine');

      expect((await command('pos-other')).status).toBe('PENDING');
      expect((await getOwnership(db, other)).pendingRedemption).toBe(50);
    });
  });

  it('confirm moves the hold out of the balance once and consumes buckets', async () => {
    const { transaction } = await reserve(30);
    const confirm = (digest: string) =>
      repo.confirmPosRedemptionOnChain({
        loyaltyTransactionId: transaction.id,
        organizationEndUserId: memberId,
        pointsAmount: 30,
        digest,
        sender: '0xbeneficiary',
      });

    expect(await confirm('D-POS')).toMatchObject({ digest: 'D-POS', sender: '0xbeneficiary' });
    expect(await confirm('D-POS-2')).toBeNull();

    expect(await getLoyaltyTransaction(db, transaction.id)).toMatchObject({ status: 'CONFIRMED' });
    expect(await getOwnership(db, memberId)).toMatchObject({
      confirmedBalance: 70,
      pendingRedemption: 0,
      lifetimeRedeemed: 30,
    });
    expect((await bucketsOf())[0].remaining).toBe(70);
  });

  it('a second confirm with the same digest hits the unique index (what finalize maps to CONFIRMED)', async () => {
    const a = await reserve(10, 'pos-a');
    const b = await reserve(10, 'pos-b');
    await repo.confirmPosRedemptionOnChain({
      loyaltyTransactionId: a.transaction.id,
      organizationEndUserId: memberId,
      pointsAmount: 10,
      digest: 'SAME',
      sender: 's',
    });

    await expect(
      repo.confirmPosRedemptionOnChain({
        loyaltyTransactionId: b.transaction.id,
        organizationEndUserId: memberId,
        pointsAmount: 10,
        digest: 'SAME',
        sender: 's',
      }),
    ).rejects.toMatchObject({ cause: { code: '23505' } });
  });

  it('fail releases the hold once, leaving the balance untouched', async () => {
    const { transaction } = await reserve(30);
    const fail = () =>
      repo.failPosRedemptionOnChain({
        loyaltyTransactionId: transaction.id,
        organizationEndUserId: memberId,
        pointsAmount: 30,
      });

    await fail();
    await fail();

    expect(await getLoyaltyTransaction(db, transaction.id)).toMatchObject({
      status: 'FAILED',
      failureCode: 'REJECTED',
    });
    expect(await getOwnership(db, memberId)).toMatchObject({ confirmedBalance: 100, pendingRedemption: 0 });
    // Once, with the chain's refusal (OCT-429).
    expect((await eventsOfType(db, 'credits.redemption.failed')).map((e) => e.payload)).toEqual([
      { transactionId: transaction.id, organizationEndUserId: memberId, pointsAmount: 30, failureCode: 'REJECTED' },
    ]);
  });
});

describe('bucket expiry', () => {
  it('forfeits due buckets, records one EXPIRY row, and is idempotent', async () => {
    await confirmedEarn(40, { expiresInMs: -2000 });
    await confirmedEarn(60, { expiresInMs: -1000 });
    await confirmedEarn(25, { expiresInMs: DAY_MS });

    expect(await repo.expireDueBucketsForMember({ organizationId: orgId, organizationEndUserId: memberId })).toBe(100);
    expect(await repo.expireDueBucketsForMember({ organizationId: orgId, organizationEndUserId: memberId })).toBe(0);

    expect((await getOwnership(db, memberId)).confirmedBalance).toBe(25);
    const expiries = await db
      .select()
      .from(schema.loyaltyTransactions)
      .where(eq(schema.loyaltyTransactions.transactionType, 'EXPIRY'));
    expect(expiries).toHaveLength(1);
    expect(expiries[0]).toMatchObject({ pointsAmount: 100, status: 'CONFIRMED', organizationId: orgId });
    expect((expiries[0].metadata as { bucketIds: string[] }).bucketIds).toHaveLength(2);
  });

  it('never forfeits more than the balance (no expiry debt), even with a negative balance', async () => {
    await confirmedEarn(100, { expiresInMs: -1000 });
    await setOwnership(db, memberId, { confirmedBalance: 30 });
    expect(await repo.expireDueBucketsForMember({ organizationId: orgId, organizationEndUserId: memberId })).toBe(30);
    expect((await getOwnership(db, memberId)).confirmedBalance).toBe(0);

    await confirmedEarn(10, { expiresInMs: -1000 });
    await setOwnership(db, memberId, { confirmedBalance: -5 });
    expect(await repo.expireDueBucketsForMember({ organizationId: orgId, organizationEndUserId: memberId })).toBe(0);
    expect((await getOwnership(db, memberId)).confirmedBalance).toBe(-5);
  });

  it('is a no-op for a member with no ownership row', async () => {
    const { memberId: fresh } = await seedMember(db, orgId);
    expect(
      await db.transaction((tx) => expireDueBuckets(tx, { organizationId: orgId, organizationEndUserId: fresh })),
    ).toBe(0);
  });

  it('ensureEarnBucket backfills a missing bucket and trims buckets down to the balance', async () => {
    // Two earns confirmed before buckets existed; 120 of their 150 points were spent since.
    const old = await confirmedEarn(100, { expiresInMs: null as unknown as number });
    const newer = await confirmedEarn(50, { expiresInMs: null as unknown as number });
    await setOwnership(db, memberId, { confirmedBalance: 30 });

    await repo.ensureEarnBucket({
      organizationEndUserId: memberId,
      earnTransactionId: newer.id,
      amount: 50,
      expiresAtMs: Date.now() + 2 * DAY_MS,
    });
    await repo.ensureEarnBucket({
      organizationEndUserId: memberId,
      earnTransactionId: old.id,
      amount: 100,
      expiresAtMs: Date.now() + DAY_MS,
    });
    // Replaying the same event is a no-op.
    await repo.ensureEarnBucket({
      organizationEndUserId: memberId,
      earnTransactionId: old.id,
      amount: 100,
      expiresAtMs: Date.now() + DAY_MS,
    });

    // Excess is trimmed nearest-expiry first, so the remaining 30 sit in the later bucket.
    expect((await bucketsOf()).map((b) => [b.earnTransactionId, b.remaining])).toEqual([
      [old.id, 0],
      [newer.id, 30],
    ]);
  });

  it('ensureEarnBucket is a no-op for a member with no ownership row', async () => {
    const { memberId: fresh } = await seedMember(db, orgId);
    await repo.ensureEarnBucket({
      organizationEndUserId: fresh,
      earnTransactionId: '00000000-0000-0000-0000-000000000000',
      amount: 1,
      expiresAtMs: 1,
    });
    expect(await db.select().from(schema.creditBuckets)).toEqual([]);
  });
});

describe('reversal', () => {
  it('reverses an unspent earn and zeroes its bucket', async () => {
    const earn = await confirmedEarn(100);
    const original = await getLoyaltyTransaction(db, earn.id);

    const { reversal, reversedOriginal, newBalance } = await repo.recordReversalTransaction({
      evaluateRefund: evaluateVoucherRefund,
      organizationId: orgId,
      original,
      idempotencyKey: 'rev-1',
      reason: 'chargeback',
    });

    expect(newBalance).toBe(0);
    expect(reversedOriginal.status).toBe('REVERSED');
    expect(reversal).toMatchObject({
      transactionType: 'REVERSAL',
      pointsAmount: 100,
      reversesTransactionId: earn.id,
      receiptReference: 'chargeback',
      metadata: { reversedTransactionType: 'EARN' },
    });
    expect((await bucketsOf()).map((b) => b.remaining)).toEqual([0]);
    expect((await repo.findReversalOf(earn.id))?.id).toBe(reversal.id);
  });

  it.each([
    [
      'partly spent',
      async () => {
        const earn = await confirmedEarn(100);
        await confirmedPosRedeem({
          organizationId: orgId,
          organizationEndUserId: memberId,
          pointsAmount: 80,
          idempotencyKey: 'r',
        });
        return earn;
      },
      /already spent/,
    ],
    ['expired', async () => confirmedEarn(100, { expiresInMs: -1000 }), /expired/],
    // The chain checks expiry when the worker submits, later than now.
    ['nearly expired', async () => confirmedEarn(100, { expiresInMs: 5 * 60 * 1000 }), /within 10 minutes/],
    [
      'held (a reserved, unsigned redemption)',
      async () => {
        const earn = await confirmedEarn(100);
        const ownership = await repo.getOrCreateCreditOwnership(orgId, memberId);
        await repo.setSuiCreditAccountId(ownership.id, '0xacc');
        // Buckets are consumed at finalize, so the earn's bucket still looks whole.
        await repo.reservePosRedemption({
          organizationId: orgId,
          organizationEndUserId: memberId,
          pointsAmount: 100,
          idempotencyKey: 'hold',
          benefit: POS_BENEFIT,
        });
        return earn;
      },
      /held by a redemption in progress/,
    ],
  ])('refuses to reverse a %s earn, as the chain would, and writes nothing', async (_label, setup, reason) => {
    const earn = await setup();
    const before = await getOwnership(db, memberId);
    const original = await getLoyaltyTransaction(db, earn.id);

    await expect(
      repo.recordReversalTransaction({
        evaluateRefund: evaluateVoucherRefund,
        organizationId: orgId,
        original,
        idempotencyKey: 'rev-1',
        reason: 'chargeback',
      }),
    ).rejects.toThrow(reason);

    expect((await getLoyaltyTransaction(db, earn.id)).status).toBe('CONFIRMED');
    expect((await getOwnership(db, memberId)).confirmedBalance).toBe(before.confirmedBalance);
    expect(await repo.findReversalOf(earn.id)).toBeFalsy();
  });

  it('reversing a redeem adds the points back', async () => {
    await confirmedEarn(100);
    const { transaction } = await confirmedPosRedeem({
      organizationId: orgId,
      organizationEndUserId: memberId,
      pointsAmount: 40,
      idempotencyKey: 'r',
    });

    const { newBalance } = await repo.recordReversalTransaction({
      evaluateRefund: evaluateVoucherRefund,
      organizationId: orgId,
      original: transaction,
      idempotencyKey: 'rev',
    });

    expect(newBalance).toBe(100);
  });

  it('the unique index rejects a second reversal of the same original', async () => {
    const earn = await getLoyaltyTransaction(db, (await confirmedEarn(10)).id);
    await repo.recordReversalTransaction({
      evaluateRefund: evaluateVoucherRefund,
      organizationId: orgId,
      original: earn,
      idempotencyKey: 'rev-1',
    });

    await expect(
      repo.recordReversalTransaction({
        evaluateRefund: evaluateVoucherRefund,
        organizationId: orgId,
        original: earn,
        idempotencyKey: 'rev-2',
      }),
    ).rejects.toThrow();
  });

  it('reversing a chain-confirmed earn queues its on-chain mirror in the same transaction (OCT-50)', async () => {
    const earn = await confirmedEarn(100, { key: 'earn-mirror' });
    const original = await getLoyaltyTransaction(db, earn.id);

    const { reversal } = await repo.recordReversalTransaction({
      evaluateRefund: evaluateVoucherRefund,
      organizationId: orgId,
      original,
      idempotencyKey: 'rev',
    });

    const commands = await db
      .select()
      .from(schema.operations)
      .where(eq(schema.operations.commandType, 'CREDIT_REVERSAL_CHAIN_SUBMIT'));
    expect(commands).toHaveLength(1);
    expect(commands[0]).toMatchObject({
      tenantId: orgId,
      idempotencyKey: `reversal:${reversal.id}`,
      status: 'PENDING',
      payload: {
        reversalTransactionId: reversal.id,
        reversedTransactionId: earn.id,
        reversedTransactionType: 'EARN',
        organizationEndUserId: memberId,
        // The earn's on-chain operation_key is its idempotency key.
        chainKey: 'earn-mirror',
      },
    });
  });

  it('keeps reversal support for historical ledger-only redemptions', async () => {
    await confirmedEarn(100);
    const transaction = await insertLoyaltyTransaction(db, {
      organizationId: orgId,
      organizationCustomerId: memberId,
      transactionType: 'REDEEM',
      pointsAmount: 40,
      status: 'CONFIRMED',
      idempotencyKey: 'legacy-redeem',
    });
    await repo.recordReversalTransaction({
      evaluateRefund: evaluateVoucherRefund,
      organizationId: orgId,
      original: transaction,
      idempotencyKey: 'rev',
    });
    expect(
      await db
        .select()
        .from(schema.operations)
        .where(eq(schema.operations.commandType, 'CREDIT_REVERSAL_CHAIN_SUBMIT')),
    ).toEqual([]);
  });

  it('recordReversalOnChain links the mirror digest to the reversal exactly once', async () => {
    const earn = await confirmedEarn(100);
    const { reversal } = await repo.recordReversalTransaction({
      evaluateRefund: evaluateVoucherRefund,
      organizationId: orgId,
      original: await getLoyaltyTransaction(db, earn.id),
      idempotencyKey: 'rev',
    });

    const linked = await repo.recordReversalOnChain({
      reversalTransactionId: reversal.id,
      digest: 'D-REV',
      sender: '0xissuer',
    });
    expect(linked).toMatchObject({ digest: 'D-REV', status: 'CONFIRMED', sender: '0xissuer' });
    expect((await getLoyaltyTransaction(db, reversal.id)).blockchainTransactionId).toBe(linked?.id);

    // The worker and the reconciler can both get here: the second call changes nothing.
    await expect(
      repo.recordReversalOnChain({ reversalTransactionId: reversal.id, digest: 'D-REV-2', sender: '0xissuer' }),
    ).resolves.toBeNull();
    await expect(
      repo.recordReversalOnChain({
        reversalTransactionId: '00000000-0000-0000-0000-000000000000',
        digest: 'D-X',
        sender: '0xissuer',
      }),
    ).resolves.toBeNull();
  });

  it('fails cleanly when the member has no ownership row', async () => {
    const { memberId: fresh } = await seedMember(db, orgId);
    const orphan = await insertLoyaltyTransaction(db, {
      organizationId: orgId,
      organizationCustomerId: fresh,
      // A REDEEM: an EARN without a bucket is already refused before the ownership is looked up.
      transactionType: 'REDEEM',
      pointsAmount: 5,
      idempotencyKey: 'orphan',
      status: 'CONFIRMED',
    });

    await expect(
      repo.recordReversalTransaction({
        evaluateRefund: evaluateVoucherRefund,
        organizationId: orgId,
        original: orphan,
        idempotencyKey: 'rev',
      }),
    ).rejects.toThrow(/Credit ownership not found/);
  });
});

describe('tenant scoping', () => {
  it('lookups by id and history are scoped to the organization', async () => {
    const earn = await confirmedEarn(10);
    const other = await seedOrganization(db);

    expect((await repo.findTransactionByIdForOrganization(orgId, earn.id))?.id).toBe(earn.id);
    expect(await repo.findTransactionByIdForOrganization(other.id, earn.id)).toBeUndefined();
    expect(await repo.findTransactionByIdempotency(other.id, earn.idempotencyKey)).toBeUndefined();
    expect(await repo.listTransactionPageByMember(other.id, memberId, 10)).toEqual({ rows: [], nextCursor: null });
    expect(await repo.listTransactionPageByMember(other.id, memberId, 10, earn.id)).toBeNull();
    expect((await repo.getLoyaltyTransactionById(earn.id))?.id).toBe(earn.id);
  });

  it('history is newest-first and pages by cursor', async () => {
    await confirmedEarn(1, { key: 'a' });
    await confirmedEarn(2, { key: 'b' });
    await confirmedEarn(3, { key: 'c' });

    const first = (await repo.listTransactionPageByMember(orgId, memberId, 2))!;
    expect(first.rows.map((t) => t.row.idempotencyKey)).toEqual(['c', 'b']);
    const second = (await repo.listTransactionPageByMember(orgId, memberId, 2, first.nextCursor!))!;
    expect(second.rows.map((t) => t.row.idempotencyKey)).toEqual(['a']);
    expect(second.nextCursor).toBeNull();
  });
});

describe('chain-confirmation webhooks (OCT-209 outbox)', () => {
  /** What the chain's outcome queued: an accepted earn's own `credits.earned` is left out (tested below). */
  const deliveries = async () =>
    (await deliveriesWithEvents(db)).filter((delivery) => delivery.eventType !== 'credits.earned');

  it('a reversal queues exactly one credits.reversed in its own transaction; a rejected one queues nothing (OCT-244)', async () => {
    const earn = await getLoyaltyTransaction(db, (await confirmedEarn(100)).id);
    await db.delete(schema.webhookDeliveries);

    const { reversal } = await repo.recordReversalTransaction({
      evaluateRefund: evaluateVoucherRefund,
      organizationId: orgId,
      original: earn,
      idempotencyKey: 'rev-1',
    });
    await expect(
      repo.recordReversalTransaction({
        evaluateRefund: evaluateVoucherRefund,
        organizationId: orgId,
        original: earn,
        idempotencyKey: 'rev-2',
      }),
    ).rejects.toThrow();

    expect(await deliveries()).toMatchObject([
      {
        eventType: 'credits.reversed',
        payload: {
          reversalTransactionId: reversal.id,
          reversedTransactionId: earn.id,
          organizationEndUserId: memberId,
          pointsAmount: 100,
          newBalance: 0,
        },
      },
    ]);
  });

  beforeEach(async () => {
    await new WebhooksRepository(db).createEndpoint({
      organizationId: orgId,
      url: 'https://merchant.example/hooks',
      secret: 'whsec_1',
    });
  });

  const acceptEarn = async (key: string) =>
    (
      await repo.recordEarnTransaction({
        organizationId: orgId,
        organizationEndUserId: memberId,
        purchaseAmount: 10_000,
        estimatedPoints: 10_000,
        idempotencyKey: key,
      })
    ).transaction;
  const confirmEarn = (transactionId: string, digest: string, db_ = db) =>
    repo.confirmEarnOnChain(
      {
        loyaltyTransactionId: transactionId,
        organizationEndUserId: memberId,
        confirmedPointsAmount: 100,
        bucketExpiresAtMs: null,
        digest,
        sender: '0xissuer',
      },
      db_,
    );

  it('an accepted earn records credits.earned in its own transaction, once per key (OCT-325)', async () => {
    const tx = await acceptEarn('accept');
    await acceptEarn('accept');

    const accepted = (await deliveriesWithEvents(db)).filter((delivery) => delivery.eventType === 'credits.earned');
    expect(accepted).toMatchObject([
      {
        payload: {
          transactionId: tx.id,
          organizationEndUserId: memberId,
          purchaseAmount: 10_000,
          estimatedPoints: 10_000,
          newBalance: 0,
        },
      },
    ]);
  });

  it('a confirmed earn queues exactly one credits.earn.confirmed carrying the on-chain amount, balance and digest', async () => {
    const tx = await acceptEarn('e');

    await confirmEarn(tx.id, 'D-EARN');

    expect(await deliveries()).toMatchObject([
      {
        eventType: 'credits.earn.confirmed',
        payload: {
          transactionId: tx.id,
          organizationEndUserId: memberId,
          pointsAmount: 100,
          newBalance: 100,
          blockchainDigest: 'D-EARN',
        },
      },
    ]);
  });

  it('when the sync path and the indexer confirm concurrently, only the winner queues a webhook', async () => {
    const tx = await acceptEarn('e');

    const results = await Promise.all([
      confirmEarn(tx.id, 'D-SYNC'),
      db.transaction((t) => confirmEarn(tx.id, 'D-IDX', t)),
    ]);

    expect(results.filter(Boolean)).toHaveLength(1);
    expect(await deliveries()).toHaveLength(1);
    expect(await confirmEarn(tx.id, 'D-LATE')).toBeNull();
    expect(await deliveries()).toHaveLength(1);
  });

  it('a confirm whose surrounding transaction rolls back (indexer crash mid-page) queues nothing', async () => {
    const tx = await acceptEarn('e');

    await expect(
      db.transaction(async (t) => {
        await confirmEarn(tx.id, 'D-PAGE', t);
        throw new Error('crash mid-page');
      }),
    ).rejects.toThrow('crash mid-page');

    expect(await deliveries()).toEqual([]);
    expect((await getLoyaltyTransaction(db, tx.id))?.status).toBe('PENDING');
    await confirmEarn(tx.id, 'D-PAGE');
    expect(await deliveries()).toHaveLength(1);
  });

  it('a failed earn queues its failure, and no confirmation', async () => {
    const tx = await acceptEarn('e');
    await repo.failEarnOnChain({
      loyaltyTransactionId: tx.id,
      organizationEndUserId: memberId,
      failureCode: 'REJECTED',
    });
    expect((await deliveries()).map((delivery) => delivery.eventType)).toEqual(['credits.earn.failed']);
  });

  it('a confirmed POS redemption queues exactly one credits.redemption.confirmed', async () => {
    await confirmedEarn(100);
    const ownership = await getOwnership(db, memberId);
    await repo.setSuiCreditAccountId(ownership.id, '0xacc');
    await db.delete(schema.webhookDeliveries);
    const { transaction } = await repo.reservePosRedemption({
      organizationId: orgId,
      organizationEndUserId: memberId,
      pointsAmount: 30,
      idempotencyKey: 'pos',
      benefit: POS_BENEFIT,
    });

    const confirm = () =>
      repo.confirmPosRedemptionOnChain({
        loyaltyTransactionId: transaction.id,
        organizationEndUserId: memberId,
        pointsAmount: 30,
        digest: 'D-POS',
        sender: '0xbeneficiary',
      });
    await confirm();
    await expect(confirm()).resolves.toBeNull();

    expect(await deliveries()).toMatchObject([
      {
        eventType: 'credits.redemption.confirmed',
        payload: {
          transactionId: transaction.id,
          organizationEndUserId: memberId,
          pointsAmount: 30,
          newBalance: 70,
          blockchainDigest: 'D-POS',
        },
      },
    ]);
  });
});

it('releases the exact persisted earn estimate on confirmation and failure', async () => {
  const a = await repo.recordEarnTransaction({
    organizationId: orgId,
    organizationEndUserId: memberId,
    purchaseAmount: 100000,
    estimatedPoints: 1000,
    idempotencyKey: 'estimate-a',
  });
  const b = await repo.recordEarnTransaction({
    organizationId: orgId,
    organizationEndUserId: memberId,
    purchaseAmount: 100000,
    estimatedPoints: 1000,
    idempotencyKey: 'estimate-b',
  });
  expect(await getOwnership(db, memberId)).toMatchObject({ pendingEarn: 2000 });
  await repo.confirmEarnOnChain({
    loyaltyTransactionId: a.transaction.id,
    organizationEndUserId: memberId,
    confirmedPointsAmount: 900,
    digest: nextDigest(),
    sender: '0xissuer',
    bucketExpiresAtMs: null,
  });
  expect(await getOwnership(db, memberId)).toMatchObject({ pendingEarn: 1000, confirmedBalance: 900 });
  await repo.failEarnOnChain({
    loyaltyTransactionId: b.transaction.id,
    organizationEndUserId: memberId,
    failureCode: 'REJECTED',
  });
  expect(await getOwnership(db, memberId)).toMatchObject({ pendingEarn: 0, confirmedBalance: 900 });
});
