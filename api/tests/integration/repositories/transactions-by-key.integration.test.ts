import { randomUUID } from 'node:crypto';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { and, eq } from 'drizzle-orm';
import { evaluateVoucherRefund } from '#domain/rewards/refund-policy.js';
import { runInRequestContext, setRequestActor } from '#observability/request-context.js';
import { CreditsRepository } from '#infra/db/repositories/credits.repository.js';
import {
  connectTestDb,
  getLoyaltyTransaction,
  getOwnership,
  insertLoyaltyTransaction,
  resetDb,
  schema,
  seedCredential,
  seedMember,
  seedOrganization,
} from '../support/db.js';
import { POS_BENEFIT } from '../../helpers/fixtures.js';

const { db, client } = connectTestDb();
const repo = new CreditsRepository(db);

let orgId: string;
let otherOrgId: string;
let alice: string;
let keyA: string;
let keyB: string;
let digests = 0;

beforeEach(async () => {
  await resetDb(client);
  orgId = (await seedOrganization(db)).id;
  otherOrgId = (await seedOrganization(db)).id;
  alice = (await seedMember(db, orgId, { suiAddress: '0xbeneficiary' })).memberId;
  keyA = (await seedCredential(db, orgId)).credential.id;
  keyB = (await seedCredential(db, orgId)).credential.id;
});

afterAll(async () => {
  await client.end();
});

/** Runs `work` as one API call made with this key, as `ApiKeyGuard` leaves the request. */
function withKey<T>(credentialId: string, work: () => Promise<T>): Promise<T> {
  return runInRequestContext(randomUUID(), () => {
    setRequestActor({ type: 'CREDENTIAL', id: credentialId });
    return work();
  });
}

/** An earn made with a key, then confirmed by the worker (no caller). */
async function earnWith(credentialId: string, points: number) {
  const { transaction } = await withKey(credentialId, () =>
    repo.recordEarnTransaction({
      organizationId: orgId,
      organizationEndUserId: alice,
      purchaseAmount: points,
      estimatedPoints: points,
      idempotencyKey: `earn-${randomUUID()}`,
    }),
  );
  await repo.confirmEarnOnChain({
    loyaltyTransactionId: transaction.id,
    organizationEndUserId: alice,
    confirmedPointsAmount: points,
    bucketExpiresAtMs: Date.now() + 30 * 86_400_000,
    digest: `DIGEST-${++digests}`,
    sender: '0xissuer',
  });
  return transaction;
}

/** A voucher copy whose points `paidBy` took, claimed in a call made with `claimedWith`. */
async function paidClaim(claimedWith: string) {
  const [voucher] = await db
    .insert(schema.vouchers)
    .values({ organizationId: orgId, code: `V-${randomUUID()}`, title: 'Free latte' })
    .returning();
  const payment = await insertLoyaltyTransaction(db, {
    organizationId: orgId,
    organizationCustomerId: alice,
    transactionType: 'REDEEM',
    pointsAmount: 30,
    idempotencyKey: `claim-${randomUUID()}`,
    status: 'CONFIRMED',
  });
  const [copy] = await db
    .insert(schema.voucherOwnerships)
    .values({
      voucherId: voucher.id,
      organizationCustomerId: alice,
      serialCode: randomUUID(),
      loyaltyTransactionId: payment.id,
    })
    .returning();
  await db.insert(schema.auditLog).values({
    organizationId: orgId,
    actorType: 'CREDENTIAL',
    actorId: claimedWith,
    action: 'voucher.claim.accepted',
    targetType: 'voucher_ownership',
    targetId: copy.id,
    requestId: randomUUID(),
    changes: { voucherId: voucher.id },
  });
  return { payment, copy };
}

async function idsWrittenBy(credentialId: string, organizationId = orgId) {
  const page = await repo.listTransactionPageByOrganization(organizationId, { credentialId }, 100);
  return new Set(page!.rows.map(({ row }) => row.id));
}

describe("one API key's transactions", () => {
  it('lists only what the key wrote: earns, redemptions, 0-point earns, paid claims and its reversals', async () => {
    const earnA = await earnWith(keyA, 500);
    const earnB = await earnWith(keyB, 200);
    const ownership = await getOwnership(db, alice);
    await repo.setSuiCreditAccountId(ownership!.id, '0xaccount');

    // Key A reverses key B's earn: the reversal is A's, the earn stays B's.
    const { reversal } = await withKey(keyA, async () =>
      repo.recordReversalTransaction({
        evaluateRefund: evaluateVoucherRefund,
        organizationId: orgId,
        original: (await getLoyaltyTransaction(db, earnB.id))!,
        idempotencyKey: `rev-${randomUUID()}`,
        reason: 'chargeback',
      }),
    );
    const { transaction: redemption } = await withKey(keyA, () =>
      repo.reservePosRedemption({
        organizationId: orgId,
        organizationEndUserId: alice,
        pointsAmount: 50,
        idempotencyKey: `pos-${randomUUID()}`,
        benefit: POS_BENEFIT,
      }),
    );
    const { transaction: noPoints } = await withKey(keyA, () =>
      repo.recordNoPointsEarn({
        organizationId: orgId,
        organizationEndUserId: alice,
        purchaseAmount: 1,
        idempotencyKey: `small-${randomUUID()}`,
      }),
    );
    const claimA = await paidClaim(keyA);
    const claimB = await paidClaim(keyB);
    // Key A uses B's copy: a use is not a claim, so B's payment stays B's.
    await db.insert(schema.auditLog).values({
      organizationId: orgId,
      actorType: 'CREDENTIAL',
      actorId: keyA,
      action: 'voucher.use.accepted',
      targetType: 'voucher_ownership',
      targetId: claimB.copy.id,
      requestId: randomUUID(),
    });

    expect(await idsWrittenBy(keyA)).toEqual(
      new Set([earnA.id, reversal.id, redemption.id, noPoints.id, claimA.payment.id]),
    );
    expect(await idsWrittenBy(keyB)).toEqual(new Set([earnB.id, claimB.payment.id]));
    // The other filters still narrow it.
    const reversals = await repo.listTransactionPageByOrganization(
      orgId,
      { credentialId: keyA, type: 'REVERSAL' },
      100,
    );
    expect(reversals!.rows.map(({ row }) => row.id)).toEqual([reversal.id]);
  });

  it('records the call that opened a redemption or a 0-point earn, once, for Trace and the audit log', async () => {
    await earnWith(keyA, 500);
    const ownership = await getOwnership(db, alice);
    await repo.setSuiCreditAccountId(ownership!.id, '0xaccount');
    const reserve = {
      organizationId: orgId,
      organizationEndUserId: alice,
      pointsAmount: 50,
      idempotencyKey: 'pos-1',
      benefit: POS_BENEFIT,
    };
    const { transaction: redemption } = await withKey(keyA, () => repo.reservePosRedemption(reserve));
    await withKey(keyA, () => repo.reservePosRedemption(reserve)); // a retry
    const small = { organizationId: orgId, organizationEndUserId: alice, purchaseAmount: 1, idempotencyKey: 's-1' };
    const { transaction: noPoints } = await withKey(keyA, () => repo.recordNoPointsEarn(small));
    await withKey(keyA, () => repo.recordNoPointsEarn(small)); // a retry

    const rows = async (targetId: string) =>
      db
        .select({
          action: schema.auditLog.action,
          actorType: schema.auditLog.actorType,
          actorId: schema.auditLog.actorId,
        })
        .from(schema.auditLog)
        .where(and(eq(schema.auditLog.targetType, 'loyalty_transaction'), eq(schema.auditLog.targetId, targetId)));
    expect(await rows(redemption.id)).toEqual([
      { action: 'credits.redemption.accepted', actorType: 'CREDENTIAL', actorId: keyA },
    ]);
    expect(await rows(noPoints.id)).toEqual([
      { action: 'credits.earn.accepted', actorType: 'CREDENTIAL', actorId: keyA },
    ]);

    // Outside a request (a script, a worker), nobody did it: no row.
    const { transaction: unattended } = await repo.recordNoPointsEarn({ ...small, idempotencyKey: 's-2' });
    expect(await rows(unattended.id)).toEqual([]);
  });

  it("never lists another organization's transactions, whatever key id is asked for", async () => {
    await earnWith(keyA, 500);
    expect(await idsWrittenBy(keyA, otherOrgId)).toEqual(new Set());
    const otherKey = (await seedCredential(db, otherOrgId)).credential.id;
    expect(await idsWrittenBy(otherKey)).toEqual(new Set());
  });
});
