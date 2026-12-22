import { Inject, Injectable } from '@nestjs/common';
import { createHash, randomUUID } from 'node:crypto';
import {
  EARN_AWAITING_BUDGET_HOURS,
  voucherUseDeadline,
  type CancelledBy,
  type EarnFailureCode,
  type PosRedemptionBenefit,
  type VoucherRefundPolicySnapshot,
} from '@octap/contracts';
import { eq, desc, and, asc, gt, lt, lte, ne, inArray, isNull, or, sql, gte, type SQL } from 'drizzle-orm';
import { DRIZZLE_DB, type DrizzleDb } from '../postgres.provider.js';
import {
  blockchainTransactions,
  creditBuckets,
  creditOwnerships,
  loyaltyTransactions,
} from '../schema/credits.schema.js';
import { operations } from '../schema/operations.schema.js';
import { sandboxLoyaltyTransactions } from '../schema/sandbox.schema.js';
import { vouchers, voucherOwnerships } from '../schema/rewards.schema.js';
import {
  acceptCommand,
  canonicalJson,
  lockIdempotencyKey,
  OperationPayloadConflictError,
} from './operations.repository.js';
import { closeCreditedDisputes, closeDisputesFixedElsewhere, orderKey } from './disputes.repository.js';
import { recordEvent } from './events.repository.js';
import { deadlineBeforeClosing, requireNotClosing } from './organization-closures.repository.js';
import { recordAudit } from './audit.repository.js';
import { auditLog } from '../schema/audit.schema.js';
import { hasRequestActor } from '#observability/request-context.js';
import { requestLevelCheck } from './membership.repository.js';
import { customers, organizationCustomers } from '../schema/members.schema.js';
import { asOwnRole, withRls, withTenant } from '../rls.js';
import { releaseLicenseTransaction, takeLicenseTransaction } from './license-enforcement.js';
import { inTenantOf, tenantOf } from './tenant-lookup.js';
import { withActiveMember } from './member-eligibility.js';

/**
 * Row-locks a loyalty transaction and returns it if it is still PENDING (null otherwise). Every
 * chain-outcome writer (`confirm*OnChain`/`fail*OnChain`) calls this first, so the synchronous
 * path (chain-submit worker, POS finalize, `ChainOutcomeReconciler`) and `domain/indexer` can race
 * on the same row and exactly one resolves it; the loser sees a non-PENDING row and does nothing
 * instead of re-applying the balance effect or queueing a second confirmation webhook.
 */
async function lockPendingTransaction(tx: DrizzleDb, loyaltyTransactionId: string) {
  const [row] = await tx
    .select({
      status: loyaltyTransactions.status,
      organizationId: loyaltyTransactions.organizationId,
      pointsAmount: loyaltyTransactions.pointsAmount,
      purchaseAmount: loyaltyTransactions.purchaseAmount,
      receiptReference: loyaltyTransactions.receiptReference,
      createdAt: loyaltyTransactions.createdAt,
    })
    .from(loyaltyTransactions)
    .where(eq(loyaltyTransactions.id, loyaltyTransactionId))
    .for('update');
  return row?.status === 'PENDING' ? row : null;
}

/** The earn command's type; the chain-submit worker sends commands of it (see `chain-outcome.reconciler.ts`). */
const EARN_COMMAND = 'CREDIT_EARN_CHAIN_SUBMIT';
const AWAITING_BUDGET_MS = EARN_AWAITING_BUDGET_HOURS * 60 * 60 * 1000;

/** When an earn accepted at `createdAt` stops waiting for budget. */
export const awaitingUntil = (createdAt: Date): Date => new Date(createdAt.getTime() + AWAITING_BUDGET_MS);

/** An earn waiting for budget, as the release and expiry need it. */
export interface AwaitingEarn {
  transactionId: string;
  operationId: string;
  organizationEndUserId: string;
  idempotencyKey: string;
  points: number;
  createdAt: Date;
}

/** Row-locks an earn and returns it if it is still AWAITING_BUDGET (null otherwise). */
async function lockAwaitingTransaction(tx: DrizzleDb, loyaltyTransactionId: string) {
  const [row] = await tx
    .select()
    .from(loyaltyTransactions)
    .where(eq(loyaltyTransactions.id, loyaltyTransactionId))
    .for('update');
  return row?.status === 'AWAITING_BUDGET' && row.transactionType === 'EARN' ? row : null;
}

/** Ends a held earn as FAILED: its pending points and license count back, its command FAILED, `credits.earn.failed`. */
async function failHeldEarn(
  tx: DrizzleDb,
  earn: typeof loyaltyTransactions.$inferSelect,
  failureCode: EarnFailureCode,
  reason: string,
) {
  await tx
    .update(loyaltyTransactions)
    .set({ status: 'FAILED', failureCode, updatedAt: new Date() })
    .where(eq(loyaltyTransactions.id, earn.id));
  await releaseLicenseTransaction(tx, earn.organizationId, earn.createdAt);
  const ownership = await lockOwnership(tx, earn.organizationCustomerId);
  if (ownership)
    await tx
      .update(creditOwnerships)
      .set({ pendingEarn: Number(ownership.pendingEarn) - Number(earn.pointsAmount), updatedAt: new Date() })
      .where(eq(creditOwnerships.id, ownership.id));
  await tx
    .update(operations)
    .set({ status: 'FAILED', errorMessage: reason, updatedAt: new Date() })
    .where(
      and(
        eq(operations.tenantId, earn.organizationId),
        eq(operations.idempotencyKey, earn.idempotencyKey),
        eq(operations.status, 'AWAITING_BUDGET'),
      ),
    );
  await recordEvent(tx, {
    organizationId: earn.organizationId,
    type: 'credits.earn.failed',
    payload: {
      transactionId: earn.id,
      organizationEndUserId: earn.organizationCustomerId,
      purchaseAmount: earn.purchaseAmount,
      estimatedPoints: Number(earn.pointsAmount),
      failureCode,
    },
  });
}

/**
 * Row-locks a member's credit ownership. The confirm/fail writers compute absolute balances from
 * this snapshot, so it must be locked: two transactions for the same member resolving at once
 * (chain-submit worker confirming one while the indexer confirms another, or two POS reserves)
 * would otherwise both read the same row and one delta would be lost.
 */
export async function lockOwnership(tx: DrizzleDb, organizationEndUserId: string) {
  const [row] = await tx
    .select()
    .from(creditOwnerships)
    .where(eq(creditOwnerships.organizationCustomerId, organizationEndUserId))
    .for('update');
  return row;
}

/**
 * Records the bucket an EARN created on-chain. No-op if it exists, so indexer replays can backfill.
 * Returns whether a bucket was inserted.
 */
async function insertEarnBucket(
  tx: DrizzleDb,
  params: { creditOwnershipId: string; earnTransactionId: string; amount: number; expiresAtMs: number },
): Promise<boolean> {
  const inserted = await tx
    .insert(creditBuckets)
    .values({ ...params, remaining: params.amount })
    .onConflictDoNothing({ target: creditBuckets.earnTransactionId })
    .returning({ id: creditBuckets.id });
  return inserted.length > 0;
}

/**
 * After a backfill, buckets must not hold more than the balance: points spent before the bucket
 * existed were never debited from it. Trims the excess nearest-expiry first (expired buckets
 * included), which is where FIFO spending would have taken it from, so the next expiry can't
 * forfeit points that belong to a later bucket.
 */
/** A member's confirmed balance, 0 before their first earn. */
async function balanceOf(tx: DrizzleDb, organizationEndUserId: string): Promise<number> {
  const ownership = await tx.query.creditOwnerships.findFirst({
    where: eq(creditOwnerships.organizationCustomerId, organizationEndUserId),
  });
  return Number(ownership?.confirmedBalance ?? 0);
}

async function trimBucketsToBalance(tx: DrizzleDb, ownership: { id: string; confirmedBalance: unknown }) {
  const buckets = await tx
    .select()
    .from(creditBuckets)
    .where(and(eq(creditBuckets.creditOwnershipId, ownership.id), gt(creditBuckets.remaining, 0)))
    .orderBy(asc(creditBuckets.expiresAtMs))
    .for('update');

  let excess =
    buckets.reduce((sum, b) => sum + Number(b.remaining), 0) - Math.max(Number(ownership.confirmedBalance), 0);
  for (const bucket of buckets) {
    if (excess <= 0) {
      break;
    }
    const take = Math.min(excess, Number(bucket.remaining));
    await tx
      .update(creditBuckets)
      .set({ remaining: Number(bucket.remaining) - take })
      .where(eq(creditBuckets.id, bucket.id));
    excess -= take;
  }
}

/**
 * Debits `amount` from live buckets, nearest expiry first (same order as `redeem` on-chain). If
 * buckets run out, the rest came from points that have no bucket (see `creditBuckets`).
 */
export async function consumeBuckets(tx: DrizzleDb, creditOwnershipId: string, amount: number, nowMs = Date.now()) {
  const live = await tx
    .select()
    .from(creditBuckets)
    .where(
      and(
        eq(creditBuckets.creditOwnershipId, creditOwnershipId),
        gt(creditBuckets.remaining, 0),
        gt(creditBuckets.expiresAtMs, nowMs),
      ),
    )
    .orderBy(asc(creditBuckets.expiresAtMs))
    .for('update');

  let left = amount;
  for (const bucket of live) {
    if (left <= 0) {
      break;
    }
    const take = Math.min(left, Number(bucket.remaining));
    await tx
      .update(creditBuckets)
      .set({ remaining: Number(bucket.remaining) - take })
      .where(eq(creditBuckets.id, bucket.id));
    left -= take;
  }
}

/**
 * Lazy expiry: forfeits every bucket of this member whose `expiresAtMs` has passed, takes it off
 * `confirmedBalance`, and records one EXPIRY transaction. Called before anything reads or spends
 * the balance, so a due bucket never counts even before the chain emits `CreditExpired` — no
 * periodic sweep job needed. Idempotent: forfeited buckets are zeroed under a row lock.
 *
 * The forfeit is capped at the current balance (never below zero): a bucket can outlive points
 * spent off-chain without a matching bucket debit (e.g. a voucher claim before buckets existed),
 * and expiry must not invent a negative balance.
 */
export async function expireDueBuckets(
  tx: DrizzleDb,
  member: { organizationId: string; organizationEndUserId: string },
  nowMs = Date.now(),
): Promise<number> {
  const ownership = await lockOwnership(tx, member.organizationEndUserId);
  if (!ownership) {
    return 0;
  }

  const due = await tx
    .select()
    .from(creditBuckets)
    .where(
      and(
        eq(creditBuckets.creditOwnershipId, ownership.id),
        gt(creditBuckets.remaining, 0),
        lte(creditBuckets.expiresAtMs, nowMs),
      ),
    )
    .orderBy(asc(creditBuckets.expiresAtMs))
    .for('update');
  if (due.length === 0) {
    return 0;
  }

  const total = due.reduce((sum, b) => sum + Number(b.remaining), 0);
  const forfeited = Math.min(total, Math.max(Number(ownership.confirmedBalance), 0));
  // Each bucket keeps what it forfeited (Insights counts expiry from buckets): the capped total,
  // nearest expiry first, the order the chain spends them in.
  let left = forfeited;
  for (const bucket of due) {
    const lost = Math.min(left, Number(bucket.remaining));
    left -= lost;
    await tx
      .update(creditBuckets)
      .set({ remaining: 0, expiredAmount: sql`${creditBuckets.expiredAmount} + ${lost}` })
      .where(eq(creditBuckets.id, bucket.id));
  }
  if (forfeited > 0) {
    await tx
      .update(creditOwnerships)
      .set({ confirmedBalance: Number(ownership.confirmedBalance) - forfeited, updatedAt: new Date() })
      .where(eq(creditOwnerships.id, ownership.id));
    await tx.insert(loyaltyTransactions).values({
      organizationId: member.organizationId,
      organizationCustomerId: member.organizationEndUserId,
      transactionType: 'EXPIRY',
      pointsAmount: forfeited,
      // Each bucket is swept exactly once, so the earliest one names this sweep uniquely.
      idempotencyKey: `expiry:${due[0].id}`,
      status: 'CONFIRMED',
      metadata: { bucketIds: due.map((b) => b.id) },
    });
  }
  return forfeited;
}

/**
 * Settle the reserved coupon in the same transaction as the point hold. Lock catalog before balance.
 * Confirming needs `issuedAt`, the chain's `VoucherClaimed.issued_at_ms`: the coupon's own deadline
 * counts from it. Returns the settled coupon, if this transaction bought one.
 */
async function settleVoucherClaim(
  tx: DrizzleDb,
  loyaltyTransactionId: string,
  outcome: { confirmed: true; issuedAt: Date | undefined } | { confirmed: false },
) {
  const claim = await tx.query.voucherOwnerships.findFirst({
    where: eq(voucherOwnerships.loyaltyTransactionId, loyaltyTransactionId),
  });
  if (!claim || claim.status !== 'RESERVED') return null;
  const [voucher] = await tx
    .select({
      expiresAt: vouchers.expiresAt,
      validForDays: vouchers.validForDays,
      organizationId: vouchers.organizationId,
    })
    .from(vouchers)
    .where(eq(vouchers.id, claim.voucherId))
    .for('update');
  // The foreign key keeps the catalog row; failing loudly beats a TypeError mid-settlement.
  if (!voucher) throw new Error(`voucher ${claim.voucherId} of claim ${claim.id} is missing`);
  if (outcome.confirmed && !outcome.issuedAt) {
    throw new Error(`claim ${claim.id} confirmed without the chain's VoucherClaimed.issued_at_ms`);
  }
  const now = new Date();
  const [changed] = await tx
    .update(voucherOwnerships)
    .set(
      outcome.confirmed
        ? {
            status: 'AVAILABLE',
            // Never after the organization closes (#19).
            ...(await deadlineBeforeClosing(
              tx,
              voucher.organizationId,
              voucherUseDeadline(voucher, outcome.issuedAt!),
            )),
            updatedAt: now,
          }
        : { status: 'CANCELLED', updatedAt: now },
    )
    .where(and(eq(voucherOwnerships.id, claim.id), eq(voucherOwnerships.status, 'RESERVED')))
    .returning();
  if (changed && !outcome.confirmed) await returnVoucherUnit(tx, claim.voucherId);
  return changed ?? null;
}

/** Puts a cancelled coupon's unit back in the catalog; the caller holds the voucher row lock. */
export async function returnVoucherUnit(tx: DrizzleDb, voucherId: string) {
  await tx
    .update(vouchers)
    .set({
      claimedCount: sql`${vouchers.claimedCount} - 1`,
      status: sql`case when ${vouchers.status} = 'DEPLETED' then 'ACTIVE'::voucher_status else ${vouchers.status} end`,
      updatedAt: new Date(),
    })
    .where(eq(vouchers.id, voucherId));
}

/** Thrown by `recordReversalTransaction` for a voucher claim whose coupon can no longer be taken back. */
export class VoucherClaimNotReversibleError extends Error {
  constructor(couponStatus: string, reason: string) {
    super(
      `This voucher claim cannot be reversed: ${reason} (coupon status: ${couponStatus}). ` +
        'Check the coupon refund terms or issue separate compensation.',
    );
    this.name = 'VoucherClaimNotReversibleError';
  }
}

/**
 * An earn is not reversed when its points expire this soon: the chain checks expiry again when the
 * outbox worker submits `reverse_earn`, and a bucket that expired in between would make the mirror
 * fail after the ledger already took the points back.
 */
export const REVERSAL_EXPIRY_MARGIN_MS = 10 * 60 * 1000;

/**
 * Thrown by `recordReversalTransaction` for an earn whose points are no longer all there to take
 * back: part of its bucket was spent, a redemption in progress holds them, or it expired or expires
 * within `REVERSAL_EXPIRY_MARGIN_MS`. The chain's `reverse_earn` refuses these (or would, by the
 * time the worker submits), so the ledger refuses them too instead of drifting from the chain.
 */
export class EarnNotReversibleError extends Error {
  constructor(reason: string) {
    super(`This earn cannot be reversed: ${reason}. Issue a separate adjustment if needed.`);
    this.name = 'EarnNotReversibleError';
  }
}

export interface VoucherRefundContext {
  status: string;
  claimedAt: Date;
  expiresAt: Date | null;
  refundPolicySnapshot: VoucherRefundPolicySnapshot;
}

/** Only allowed decisions carry a new coupon state and stock effect. */
export type VoucherRefundDecision =
  | { allowed: false; couponStatus: string; reason: string }
  | { allowed: true; nextStatus: 'CANCELLED' | 'REDEEMED' | 'EXPIRED'; restock: boolean; reason: string };

/** The durable command a POS reserve is accepted under (OCT-55). */
export const POS_RESERVE_COMMAND_TYPE = 'CREDIT_POS_REDEEM_RESERVE';

/**
 * A paid voucher claim's hold (OCT-231). Signed, finalized and settled exactly like a POS reserve,
 * and it also holds catalog stock. `ChainOutcomeReconciler` releases either once it is abandoned
 * unsigned, without waiting for the member's next balance read.
 */
export const VOUCHER_CLAIM_RESERVE_COMMAND_TYPE = 'VOUCHER_CLAIM_RESERVE';

const VOUCHER_CLAIM_REFERENCE_PREFIX = 'voucher-claim-';

/**
 * A paid claim's receipt reference, also passed as the on-chain `reference` of its
 * `credit_account::redeem`, so the indexer and `reverse_redeem` can find the claim from the chain.
 */
export const voucherClaimReference = (ownershipId: string) => `${VOUCHER_CLAIM_REFERENCE_PREFIX}${ownershipId}`;

/** The claim's ownership id, or null when `reference` is not a voucher claim's. */
export function parseVoucherClaimReference(reference: string | null | undefined): string | null {
  return reference?.startsWith(VOUCHER_CLAIM_REFERENCE_PREFIX)
    ? reference.slice(VOUCHER_CLAIM_REFERENCE_PREFIX.length)
    : null;
}

const POS_REDEMPTION_REFERENCE_PREFIX = 'pos-redeem-';

/**
 * A POS redemption's receipt reference, also passed as the on-chain `reference` of its
 * `credit_account::redeem`: the hold's transaction id, then a SHA-256 of the benefit the customer
 * signs for. The chain then records which order and discount each spend paid for, and the indexer
 * and `reverse_redeem` find the hold from it.
 */
export function posRedemptionReference(
  transactionId: string,
  pointsAmount: number,
  benefit: PosRedemptionBenefit,
): string {
  const digest = createHash('sha256')
    .update(canonicalJson({ version: 1, pointsAmount, ...benefit }))
    .digest('hex');
  return `${POS_REDEMPTION_REFERENCE_PREFIX}${transactionId}:${digest}`;
}

/** The hold's transaction id, or null when `reference` is not a POS redemption's. */
export function parsePosRedemptionReference(reference: string | null | undefined): string | null {
  if (!reference?.startsWith(POS_REDEMPTION_REFERENCE_PREFIX)) return null;
  const [transactionId] = reference.slice(POS_REDEMPTION_REFERENCE_PREFIX.length).split(':');
  return transactionId || null;
}

/**
 * Thrown when an earn names an order number that already earned (one earn per order): another key's
 * earn, PENDING, waiting for budget, CONFIRMED or REVERSED, holds it. Only a FAILED earn frees it.
 */
export class OrderAlreadyEarnedError extends Error {
  constructor(
    readonly receiptReference: string,
    readonly transactionId: string,
  ) {
    super(`Order "${receiptReference}" already earned points in transaction ${transactionId}`);
    this.name = 'OrderAlreadyEarnedError';
  }
}

/** The earn that holds an order number, if any: an EARN row with that reference that did not fail. */
export async function findOrderEarn(
  db: DrizzleDb,
  table: typeof loyaltyTransactions | typeof sandboxLoyaltyTransactions,
  organizationId: string,
  receiptReference: string,
): Promise<string | undefined> {
  const [row] = await db
    .select({ id: table.id })
    .from(table)
    .where(
      and(
        eq(table.organizationId, organizationId),
        eq(table.transactionType, 'EARN'),
        eq(table.receiptReference, receiptReference),
        ne(table.status, 'FAILED'),
      ),
    )
    .limit(1);
  return row?.id;
}

/**
 * Refuses an earn for an order number that already earned. Checked before the insert so the refusal
 * names the earn; the unique index behind it (`orderEarnTaken`) catches two earns racing for one order.
 */
export async function requireOrderFree(
  db: DrizzleDb,
  table: typeof loyaltyTransactions | typeof sandboxLoyaltyTransactions,
  organizationId: string,
  receiptReference: string | undefined,
): Promise<void> {
  if (!receiptReference) return;
  const holder = await findOrderEarn(db, table, organizationId, receiptReference);
  if (holder) throw new OrderAlreadyEarnedError(receiptReference, holder);
  // An earn sent from a member's dispute carries the order as the member typed it ("hd 0012"): the
  // store's own "HD-0012" arriving later is that order, matched as disputes match it. Live only.
  if (table !== loyaltyTransactions) return;
  const [fromDispute] = await db
    .select({ id: table.id })
    .from(table)
    .where(
      and(
        eq(table.organizationId, organizationId),
        eq(table.transactionType, 'EARN'),
        ne(table.status, 'FAILED'),
        sql`${table.metadata} ->> 'disputeId' is not null`,
        eq(orderKey(table.receiptReference), orderKey(receiptReference)),
      ),
    )
    .limit(1);
  if (fromDispute) throw new OrderAlreadyEarnedError(receiptReference, fromDispute.id);
}

/**
 * An earn that lost the race for its order number to another one (the unique index): read the winner
 * and refuse with it. Anything else is rethrown as it was.
 */
export async function orderEarnTaken(
  error: unknown,
  db: DrizzleDb,
  table: typeof loyaltyTransactions | typeof sandboxLoyaltyTransactions,
  organizationId: string,
  receiptReference: string | undefined,
): Promise<never> {
  const pg = (e: unknown) => e as { code?: unknown; constraint_name?: unknown; cause?: unknown } | null;
  const cause = pg(error)?.code === '23505' ? pg(error) : pg(pg(error)?.cause);
  const index = cause?.constraint_name;
  if (
    receiptReference &&
    cause?.code === '23505' &&
    (index === 'loyalty_tx_org_order_earn_idx' || index === 'sandbox_loyalty_tx_org_order_earn_idx')
  ) {
    const holder = await findOrderEarn(db, table, organizationId, receiptReference);
    if (holder) throw new OrderAlreadyEarnedError(receiptReference, holder);
  }
  throw error;
}

/** A redemption's on-chain `reference`. Every redemption is reserved with one. */
export function requireReceiptReference(transaction: { id: string; receiptReference: string | null }): string {
  if (!transaction.receiptReference) throw new Error(`Redemption ${transaction.id} has no on-chain reference`);
  return transaction.receiptReference;
}

const REVERSAL_MIRROR_KEY_PREFIX = 'reversal:';
/** The idempotency key of a reversal's on-chain mirror command (OCT-50). */
export const reversalMirrorKey = (reversalTransactionId: string) =>
  `${REVERSAL_MIRROR_KEY_PREFIX}${reversalTransactionId}`;

/** Every command whose hold settles through a customer-signed `credit_account::redeem`. */
export const CUSTOMER_REDEEM_COMMAND_TYPES = [POS_RESERVE_COMMAND_TYPE, VOUCHER_CLAIM_RESERVE_COMMAND_TYPE];

/**
 * A cancel refused (role gaps): `NOT_FOUND` (no such redemption or use), `SETTLED` (it already
 * ended, `status` says how), `SIGNED` (the customer's signature is on its way to the chain).
 */
export class HoldCancelError extends Error {
  constructor(
    readonly kind: 'NOT_FOUND' | 'SETTLED' | 'SIGNED',
    readonly status?: string,
  ) {
    super(kind);
  }
}

/**
 * Durable commands that change a member's balance once they settle (OCT-334 reconciliation).
 * `VOUCHER_CLAIM` is a claim not yet decided: it becomes a paid `VOUCHER_CLAIM_RESERVE` or a free
 * `VOUCHER_GRANT`.
 */
const BALANCE_COMMAND_TYPES = [
  'CREDIT_EARN_CHAIN_SUBMIT',
  'CREDIT_REVERSAL_CHAIN_SUBMIT',
  'VOUCHER_CLAIM',
  ...CUSTOMER_REDEEM_COMMAND_TYPES,
];

/**
 * How long a POS reserve that was never finalized keeps its points held before the member's next
 * reserve or balance read releases it. Deliberately longer than `PosRedemptionService`'s `RESERVE_TTL_SECONDS`
 * (the sponsored-bytes cache): by the time a hold is released, every digest sponsored for it has
 * left the cache, so no finalize can still land against it.
 */
export const ABANDONED_POS_HOLD_GRACE_MS = 30 * 60 * 1000;

/**
 * The error a hold's command keeps when it is cancelled before the customer signed, by who did it:
 * the trace's timeline reads who cancelled it from this.
 */
export const CANCELLED_BY: Record<CancelledBy, string> = {
  BUSINESS: 'Cancelled by the business before the customer signed',
  CUSTOMER: "Cancelled by the customer in OctaP's confirmation box",
};

/** Who cancelled a hold, from its command's error; null when it wasn't cancelled. */
export function cancelledByOf(errorMessage: string | null | undefined): CancelledBy | null {
  if (errorMessage === CANCELLED_BY.BUSINESS) return 'BUSINESS';
  if (errorMessage === CANCELLED_BY.CUSTOMER) return 'CUSTOMER';
  return null;
}

/**
 * The refusal of a spend the balance can't cover. It keeps its "Insufficient points" start (stores
 * match on it), and names the points other spends hold: a redemption still waiting for the
 * customer's confirmation, or for the chain, holds its points until it is confirmed or released.
 */
export function insufficientPoints(required: number, available: number, held: number): string {
  const base = `Insufficient points: required ${required}, available ${available}`;
  return held > 0
    ? `${base}; ${held} more are held by a redemption not finished yet (released if it isn't confirmed)`
    : base;
}

/**
 * Lazy hold expiry (OCT-244), same lazy pattern as `expireDueBuckets`: releases this member's POS
 * reserves and paid voucher claims that were never finalized, so an abandoned reserve can't lock
 * points in `pendingRedemption` forever. Each is marked FAILED and its points return to the available
 * balance.
 *
 * Only a hold whose command is still PENDING **with no recorded finalize digest** qualifies: once
 * finalize has recorded a digest (OCT-52) its outcome belongs to `ChainOutcomeReconciler`, however
 * old it is. The command is claimed by one conditional `UPDATE`, which serializes against
 * `recordSubmitDigestForCommand` on the same row, so exactly one of "released" and "finalize
 * recorded a digest" wins.
 *
 * Age is the command's `updatedAt`, which `reservePosRedemption` refreshes on every retry under
 * the same key. `graceMs` must exceed the sponsored-bytes cache TTL: a hold is then released only
 * once no cached bytes for it can still be finalized.
 */
export async function releaseAbandonedPosHolds(
  tx: DrizzleDb,
  member: { organizationId: string; organizationEndUserId: string },
  graceMs: number,
  options: { nowMs?: number; exceptIdempotencyKey?: string } = {},
): Promise<number> {
  const nowMs = options.nowMs ?? Date.now();
  const abandoned = await tx
    .update(operations)
    .set({
      status: 'FAILED',
      errorMessage: 'POS reserve abandoned: never finalized within the hold grace period',
      updatedAt: new Date(nowMs),
    })
    .where(
      and(
        eq(operations.tenantId, member.organizationId),
        inArray(operations.commandType, CUSTOMER_REDEEM_COMMAND_TYPES),
        eq(operations.status, 'PENDING'),
        isNull(operations.suiTxDigest),
        lt(operations.updatedAt, new Date(nowMs - graceMs)),
        sql`${operations.payload} ->> 'organizationEndUserId' = ${member.organizationEndUserId}`,
        ...(options.exceptIdempotencyKey ? [ne(operations.idempotencyKey, options.exceptIdempotencyKey)] : []),
      ),
    )
    .returning({ idempotencyKey: operations.idempotencyKey });
  if (abandoned.length === 0) {
    return 0;
  }

  const released = await tx
    .update(loyaltyTransactions)
    .set({ status: 'FAILED', failureCode: 'NOT_SIGNED', updatedAt: new Date(nowMs) })
    .where(
      and(
        eq(loyaltyTransactions.organizationId, member.organizationId),
        eq(loyaltyTransactions.organizationCustomerId, member.organizationEndUserId),
        eq(loyaltyTransactions.transactionType, 'REDEEM'),
        eq(loyaltyTransactions.status, 'PENDING'),
        inArray(
          loyaltyTransactions.idempotencyKey,
          abandoned.map((op) => op.idempotencyKey),
        ),
      ),
    )
    .returning({
      id: loyaltyTransactions.id,
      pointsAmount: loyaltyTransactions.pointsAmount,
      createdAt: loyaltyTransactions.createdAt,
    });
  // Voucher claims share this command pipeline: release their coupon/stock in the same transaction.
  for (const row of released) await settleVoucherClaim(tx, row.id, { confirmed: false });
  for (const row of released)
    await recordEvent(tx, {
      organizationId: member.organizationId,
      type: 'credits.redemption.failed',
      payload: {
        transactionId: row.id,
        organizationEndUserId: member.organizationEndUserId,
        pointsAmount: Number(row.pointsAmount),
        failureCode: 'NOT_SIGNED',
      },
    });
  // Each abandoned hold gives its count back to the license month (OCT-329).
  for (const row of released) await releaseLicenseTransaction(tx, member.organizationId, row.createdAt);
  const total = released.reduce((sum, row) => sum + Number(row.pointsAmount), 0);
  if (total === 0) {
    return 0;
  }

  const ownership = await lockOwnership(tx, member.organizationEndUserId);
  if (ownership) {
    await tx
      .update(creditOwnerships)
      .set({ pendingRedemption: Number(ownership.pendingRedemption) - total, updatedAt: new Date(nowMs) })
      .where(eq(creditOwnerships.id, ownership.id));
  }
  return total;
}

/**
 * Every method runs under the member's organization's RLS context, except the three marked as RLS
 * exceptions. Methods that start from an id alone (the chain worker, the indexer) first read that
 * row's organization (`tenantOf`).
 */
/**
 * The campaign an earn records (OCT-340): the one it named, or else the one applied on its own
 * (`autoApply`), flagged so it is told apart from a named one.
 */
function appliedCampaign(params: { campaignId?: string; autoCampaignId?: string }) {
  if (params.campaignId !== undefined) return { campaignId: params.campaignId, campaignAutoApplied: false };
  if (params.autoCampaignId !== undefined) return { campaignId: params.autoCampaignId, campaignAutoApplied: true };
  return { campaignId: null, campaignAutoApplied: false };
}

@Injectable()
export class CreditsRepository {
  constructor(@Inject(DRIZZLE_DB) private readonly db: DrizzleDb) {}

  /**
   * Looks up which organization a member belongs to, for tenant-ownership checks.
   * RLS exception: this is the lookup that finds the organization in the first place.
   */
  async findMemberOrganizationId(organizationEndUserId: string): Promise<string | null> {
    const row = await this.db.query.organizationCustomers.findFirst({
      where: eq(organizationCustomers.id, organizationEndUserId),
      columns: { organizationId: true },
    });
    return row?.organizationId ?? null;
  }

  /** An earn's database transaction; losing the race for its order number is refused with the winner. */
  private earnTransaction<T>(
    params: { organizationId: string; receiptReference?: string },
    work: (outer: DrizzleDb) => Promise<T>,
  ): Promise<T> {
    return this.db
      .transaction(work)
      .catch((error: unknown) =>
        orderEarnTaken(error, this.db, loyaltyTransactions, params.organizationId, params.receiptReference),
      );
  }

  /**
   * The member's real zkLogin Sui address, via organization_customers -> customers. Always
   * populated by the time a member can earn or redeem at all: `organization_customers` can only
   * be created by `IdentityService.completeSignIn`, which resolves the end user's address
   * from their id_token first — there is no "enrolled without an address" path in this codebase.
   * A null here is a data integrity problem, not a normal pending state.
   */
  /** Null for a member of another organization: RLS hides its membership row. */
  async findBeneficiaryAddress(organizationId: string, organizationEndUserId: string): Promise<string | null> {
    return withTenant(this.db, organizationId, async (tx) => {
      const [member] = await tx
        .select({ endUserId: organizationCustomers.customerId })
        .from(organizationCustomers)
        .where(eq(organizationCustomers.id, organizationEndUserId));
      if (!member) return null;
      // The member's global user has no tenant policy: read it as the connection's own role, now
      // that the tenant-scoped read above proved the member belongs to this organization.
      const [user] = await asOwnRole(tx, (own) =>
        own.select({ suiAddress: customers.suiAddress }).from(customers).where(eq(customers.id, member.endUserId)),
      );
      return user?.suiAddress ?? null;
    });
  }

  /** Under the caller's organization: creating one for another organization's member is refused. */
  async getOrCreateCreditOwnership(organizationId: string, organizationEndUserId: string) {
    return withTenant(this.db, organizationId, (tx) => this.ownershipFor(tx, organizationEndUserId));
  }

  private async ownershipFor(tx: DrizzleDb, organizationEndUserId: string) {
    const existing = await tx.query.creditOwnerships.findFirst({
      where: eq(creditOwnerships.organizationCustomerId, organizationEndUserId),
    });
    if (existing) {
      return existing;
    }

    const [created] = await tx
      .insert(creditOwnerships)
      .values({
        organizationCustomerId: organizationEndUserId,
        confirmedBalance: 0,
        pendingEarn: 0,
        pendingRedemption: 0,
        lifetimeEarned: 0,
        lifetimeRedeemed: 0,
      })
      .onConflictDoNothing({ target: creditOwnerships.organizationCustomerId })
      .returning();

    return (
      created ??
      (await tx.query.creditOwnerships.findFirst({
        where: eq(creditOwnerships.organizationCustomerId, organizationEndUserId),
      }))!
    );
  }

  async findTransactionByIdempotency(organizationId: string, idempotencyKey: string) {
    return withTenant(this.db, organizationId, (tx) =>
      tx.query.loyaltyTransactions.findFirst({
        where: (t, { and, eq }) => and(eq(t.organizationId, organizationId), eq(t.idempotencyKey, idempotencyKey)),
      }),
    );
  }

  async findTransactionByIdForOrganization(organizationId: string, transactionId: string) {
    return withTenant(this.db, organizationId, (tx) =>
      tx.query.loyaltyTransactions.findFirst({
        where: (t, { and, eq }) => and(eq(t.id, transactionId), eq(t.organizationId, organizationId)),
      }),
    );
  }

  /** Finds the REVERSAL row (if any) that already reverses the given transaction. */
  async findReversalOf(transactionId: string) {
    return inTenantOf(
      this.db,
      (db) => tenantOf.loyaltyTransaction(db, transactionId),
      (tx) =>
        tx.query.loyaltyTransactions.findFirst({
          where: eq(loyaltyTransactions.reversesTransactionId, transactionId),
        }),
    );
  }

  /**
   * Records a purchase too small to earn a whole point as what it is: an EARN of 0 points, CONFIRMED at
   * once, with no chain command (the chain refuses a 0-point earn), no balance change, no event and no
   * license transaction. Its audit row is its own, `credits.earn.accepted`, in the call that recorded
   * it. The same key and purchase returns the original; a different one is a conflict.
   */
  async recordNoPointsEarn(params: {
    organizationId: string;
    organizationEndUserId: string;
    purchaseAmount: number;
    idempotencyKey: string;
    receiptReference?: string;
    metadata?: Record<string, unknown>;
    campaignId?: string;
    /** The campaign applied on its own (`autoApply`) when the request named none. */
    autoCampaignId?: string;
    multiplierBps?: number;
    level?: { levelId: string; name: string; multiplierBps: number };
  }) {
    return this.earnTransaction(params, async (outer) => {
      await lockIdempotencyKey(outer, params.organizationId, params.idempotencyKey);
      const existing = await outer.query.loyaltyTransactions.findFirst({
        where: and(
          eq(loyaltyTransactions.organizationId, params.organizationId),
          eq(loyaltyTransactions.idempotencyKey, params.idempotencyKey),
        ),
      });
      if (existing) {
        if (
          existing.transactionType !== 'EARN' ||
          existing.pointsAmount !== 0 ||
          existing.organizationCustomerId !== params.organizationEndUserId ||
          existing.purchaseAmount !== params.purchaseAmount ||
          // What a normal earn's intent hash also covers, so a changed request conflicts here too.
          (existing.receiptReference ?? null) !== (params.receiptReference ?? null) ||
          canonicalJson(existing.metadata ?? {}) !== canonicalJson(params.metadata ?? {}) ||
          // The campaign the request named; one applied on its own was not.
          (existing.campaignAutoApplied ? null : existing.campaignId) !== (params.campaignId ?? null)
        )
          throw new OperationPayloadConflictError(params.idempotencyKey);
        return { transaction: existing, newBalance: await balanceOf(outer, params.organizationEndUserId) };
      }
      return withActiveMember(outer, params.organizationId, params.organizationEndUserId, async (tx) => {
        // Closing (#19): a purchase too small for a point is refused like any earn.
        await requireNotClosing(tx, params.organizationId);
        await requireOrderFree(tx, loyaltyTransactions, params.organizationId, params.receiptReference);
        const [transaction] = await tx
          .insert(loyaltyTransactions)
          .values({
            organizationId: params.organizationId,
            organizationCustomerId: params.organizationEndUserId,
            transactionType: 'EARN',
            pointsAmount: 0,
            purchaseAmount: params.purchaseAmount,
            idempotencyKey: params.idempotencyKey,
            receiptReference: params.receiptReference,
            status: 'CONFIRMED',
            metadata: params.metadata ?? {},
            ...appliedCampaign(params),
            multiplierBps: params.multiplierBps ?? 10_000,
            levelId: params.level?.levelId ?? null,
            levelName: params.level?.name ?? null,
            levelMultiplierBps: params.level?.multiplierBps ?? null,
          })
          .returning();
        // Confirmed at once, never on chain, so the confirm never closes the member's open "not
        // credited" dispute for the order: close it here. One sent from a dispute is closed by its sender.
        if (params.receiptReference)
          await closeCreditedDisputes(tx, {
            organizationId: params.organizationId,
            organizationCustomerId: params.organizationEndUserId,
            orderReference: params.receiptReference,
            transactionId: transaction.id,
            ...(typeof params.metadata?.disputeId === 'string' ? { exceptDisputeId: params.metadata.disputeId } : {}),
          });
        // No event to audit it, so its own row: who recorded the purchase, in which call. A retry
        // returns above, so it is recorded once.
        if (hasRequestActor())
          await recordAudit(tx, {
            organizationId: params.organizationId,
            action: 'credits.earn.accepted',
            targetType: 'loyalty_transaction',
            targetId: transaction.id,
            changes: { pointsAmount: 0 },
          });
        return { transaction, newBalance: await balanceOf(tx, params.organizationEndUserId) };
      });
    });
  }

  /**
   * Durably accepts an earn command: inserts the loyalty transaction as PENDING, moves
   * `estimatedPoints` into `pendingEarn` (not `confirmedBalance` — Sui is authoritative for
   * confirmed points, see docs/architecture.md), and enqueues a `CREDIT_EARN_CHAIN_SUBMIT`
   * operation in the same transaction so command acceptance and chain dispatch commit atomically.
   * `ChainSubmitProcessor` (domain/credits/chain-submit.processor.ts) resolves it later via
   * `confirmEarnOnChain`/`failEarnOnChain`.
   *
   * Same key and request returns the original transaction with `isNew: false`, even when another
   * request is accepting it right now. A changed request throws `OperationPayloadConflictError`.
   * Only new work checks eligibility: a retry reports what was already accepted.
   */
  async recordEarnTransaction(params: {
    organizationId: string;
    organizationEndUserId: string;
    purchaseAmount: number;
    estimatedPoints: number;
    /** The whole ₫ a point was worth when the earn was accepted; new work only. Omitted is 1. */
    pointValueVnd?: number;
    idempotencyKey: string;
    receiptReference?: string;
    metadata?: Record<string, unknown>;
    /** The campaign the request named (OCT-340); validated by the caller for new work. */
    campaignId?: string;
    /**
     * The campaign applied on its own (`autoApply`) when the request named none: recorded, sent to the
     * chain and in the event, but not in the intent, so a retry that names none still matches.
     */
    autoCampaignId?: string;
    /** The campaign's own boost, sent to the chain; omitted is none (10000, 1x). */
    campaignMultiplierBps?: number;
    /** The whole boost: the campaign's and the level's extras added, capped at 10x. Omitted is 1x. */
    multiplierBps?: number;
    /** The customer's level whose extra points boost this earn (OCT-411); omitted when none does. */
    level?: { levelId: string; name: string; multiplierBps: number };
    /** Of `estimatedPoints`, those only the level gave (OCT-411). */
    levelBonusPoints?: number;
    /**
     * Runs inside the transaction before new work is written (never on a replay); a throw rolls the
     * earn back. The earn re-checks its campaign (under a share lock) and the customer's level here.
     */
    gate?: (tx: DrizzleDb) => Promise<unknown>;
    /**
     * The budget can't cover it now: accept it as AWAITING_BUDGET, its command held until a top-up
     * covers it, and send `credits.earn.awaiting_budget` instead of `credits.earned`.
     */
    awaitingBudget?: boolean;
  }) {
    return this.earnTransaction(params, async (outer) => {
      await lockIdempotencyKey(outer, params.organizationId, params.idempotencyKey);
      const loyaltyTransactionId = randomUUID();
      const { isNew } = await acceptCommand(outer, {
        tenantId: params.organizationId,
        idempotencyKey: params.idempotencyKey,
        commandType: 'CREDIT_EARN_CHAIN_SUBMIT',
        payload: {
          loyaltyTransactionId,
          organizationEndUserId: params.organizationEndUserId,
          purchaseAmount: params.purchaseAmount,
          // Fixed at acceptance like the boosts: the worker sends the chain the purchase counted in whole
          // point-values, so a point-value change in between cannot change the points. Only when above 1,
          // so an ordinary earn's payload is what it was before point values.
          ...(params.pointValueVnd !== undefined && params.pointValueVnd > 1
            ? { pointValueVnd: params.pointValueVnd }
            : {}),
          // Fixed at acceptance: the campaign may close, or the level change, before the worker submits.
          // `multiplierBps` is the campaign's own boost (its name from before levels); the chain adds the
          // level's to it.
          multiplierBps: params.campaignMultiplierBps ?? 10_000,
          // Named on-chain with the boost, so the ledger ties a boosted earn to its campaign.
          ...(appliedCampaign(params).campaignId ? { campaignId: appliedCampaign(params).campaignId } : {}),
          ...(params.level ? { levelId: params.level.levelId, levelMultiplierBps: params.level.multiplierBps } : {}),
        },
        intent: {
          organizationEndUserId: params.organizationEndUserId,
          purchaseAmount: params.purchaseAmount,
          receiptReference: params.receiptReference ?? null,
          metadata: params.metadata ?? {},
          // Only when sent, so an ordinary earn hashes as it did before campaigns.
          ...(params.campaignId !== undefined ? { campaignId: params.campaignId } : {}),
        },
      });
      const existing = await outer.query.loyaltyTransactions.findFirst({
        where: and(
          eq(loyaltyTransactions.organizationId, params.organizationId),
          eq(loyaltyTransactions.idempotencyKey, params.idempotencyKey),
        ),
      });
      // A key another operation used, such as a reversal, which has no durable command.
      if (existing && (isNew || existing.transactionType !== 'EARN')) {
        throw new OperationPayloadConflictError(params.idempotencyKey);
      }
      if (!isNew && !existing) {
        throw new Error(`Earn command ${params.idempotencyKey} was already accepted but its transaction is missing`);
      }
      if (existing) {
        const ownership = await outer.query.creditOwnerships.findFirst({
          where: eq(creditOwnerships.organizationCustomerId, params.organizationEndUserId),
        });
        return { transaction: existing, newBalance: Number(ownership?.confirmedBalance ?? 0), isNew: false };
      }

      return withActiveMember(outer, params.organizationId, params.organizationEndUserId, async (tx) => {
        // Closing (#19): no new earns; redemptions and confirmations go on.
        await requireNotClosing(tx, params.organizationId);
        await requireOrderFree(tx, loyaltyTransactions, params.organizationId, params.receiptReference);
        await params.gate?.(tx);
        let ownership = await tx.query.creditOwnerships.findFirst({
          where: eq(creditOwnerships.organizationCustomerId, params.organizationEndUserId),
        });

        if (!ownership) {
          const [newOwnership] = await tx
            .insert(creditOwnerships)
            .values({
              organizationCustomerId: params.organizationEndUserId,
              confirmedBalance: 0,
              pendingEarn: 0,
              pendingRedemption: 0,
              lifetimeEarned: 0,
              lifetimeRedeemed: 0,
            })
            .onConflictDoNothing({ target: creditOwnerships.organizationCustomerId })
            .returning();
          ownership =
            newOwnership ??
            (await tx.query.creditOwnerships.findFirst({
              where: eq(creditOwnerships.organizationCustomerId, params.organizationEndUserId),
            }));
        }

        const [transaction] = await tx
          .insert(loyaltyTransactions)
          .values({
            id: loyaltyTransactionId,
            organizationId: params.organizationId,
            organizationCustomerId: params.organizationEndUserId,
            transactionType: 'EARN',
            pointsAmount: params.estimatedPoints,
            purchaseAmount: params.purchaseAmount,
            idempotencyKey: params.idempotencyKey,
            receiptReference: params.receiptReference,
            status: params.awaitingBudget ? 'AWAITING_BUDGET' : 'PENDING',
            metadata: params.metadata ?? {},
            ...appliedCampaign(params),
            multiplierBps: params.multiplierBps ?? 10_000,
            levelId: params.level?.levelId ?? null,
            levelName: params.level?.name ?? null,
            levelMultiplierBps: params.level?.multiplierBps ?? null,
            levelBonusPoints: params.level ? (params.levelBonusPoints ?? 0) : 0,
          })
          .returning();

        await tx
          .update(creditOwnerships)
          .set({ pendingEarn: sql`${creditOwnerships.pendingEarn} + ${params.estimatedPoints}`, updatedAt: new Date() })
          .where(eq(creditOwnerships.id, ownership.id));

        // Counted against the license month last, to hold its counter's row briefly (OCT-329).
        await takeLicenseTransaction(tx, params.organizationId, transaction.createdAt);
        // Unchanged until chain confirmation; see pendingEarn above for the in-flight amount.
        const newBalance = Number(ownership.confirmedBalance);
        if (params.awaitingBudget) {
          // Held: the chain-submit worker takes only PENDING commands.
          await tx
            .update(operations)
            .set({ status: 'AWAITING_BUDGET', errorMessage: 'Waiting for budget', updatedAt: new Date() })
            .where(
              and(
                eq(operations.tenantId, params.organizationId),
                eq(operations.idempotencyKey, params.idempotencyKey),
                eq(operations.status, 'PENDING'),
              ),
            );
          await recordEvent(tx, {
            organizationId: params.organizationId,
            type: 'credits.earn.awaiting_budget',
            payload: {
              transactionId: transaction.id,
              organizationEndUserId: params.organizationEndUserId,
              purchaseAmount: params.purchaseAmount,
              estimatedPoints: params.estimatedPoints,
              awaitingUntil: awaitingUntil(transaction.createdAt).toISOString(),
            },
          });
          return { transaction, newBalance, isNew: true };
        }
        // Outbox (OCT-325): accepted exactly when the earn is; a retry under the same key never gets here.
        await recordEvent(tx, {
          organizationId: params.organizationId,
          type: 'credits.earned',
          payload: {
            transactionId: transaction.id,
            organizationEndUserId: params.organizationEndUserId,
            purchaseAmount: params.purchaseAmount,
            estimatedPoints: params.estimatedPoints,
            newBalance,
            ...(transaction.campaignId
              ? { campaignId: transaction.campaignId, campaignAutoApplied: transaction.campaignAutoApplied }
              : {}),
            multiplierBps: params.multiplierBps ?? 10_000,
            ...(params.level
              ? {
                  level: {
                    id: params.level.levelId,
                    name: params.level.name,
                    multiplierBps: params.level.multiplierBps,
                  },
                }
              : {}),
          },
        });
        return { transaction, newBalance, isNew: true };
      });
    });
  }

  async getLoyaltyTransactionById(id: string) {
    return inTenantOf(
      this.db,
      (db) => tenantOf.loyaltyTransaction(db, id),
      (tx) => tx.query.loyaltyTransactions.findFirst({ where: eq(loyaltyTransactions.id, id) }),
    );
  }

  async getCreditOwnershipByEndUserId(organizationId: string, organizationEndUserId: string) {
    return withTenant(this.db, organizationId, (tx) =>
      tx.query.creditOwnerships.findFirst({
        where: eq(creditOwnerships.organizationCustomerId, organizationEndUserId),
      }),
    );
  }

  /**
   * Maps an on-chain `CreditAccount` id (from an event's `account_id`) back to its member.
   * RLS exception: the indexer only has the chain account, which is what finds the member and so the
   * organization.
   */
  async findCreditOwnershipBySuiAccountId(suiCreditAccountId: string) {
    return this.db.query.creditOwnerships.findFirst({
      where: eq(creditOwnerships.suiCreditAccountId, suiCreditAccountId),
    });
  }

  /**
   * Whether this environment has ever recorded a loyalty transaction — the signal
   * `checkpoint-indexer.processor.ts` uses to tell a genuinely fresh environment (safe to start
   * indexing at the chain head) from a wiped/deleted cursor sitting next to data this stream
   * already produced (not safe: jumping to head would silently skip every event in between).
   * RLS exception: a question about the whole environment, not about any one organization.
   */
  async hasAnyLoyaltyTransactions(): Promise<boolean> {
    const row = await this.db.query.loyaltyTransactions.findFirst({ columns: { id: true } });
    return row !== undefined;
  }

  /**
   * Idempotency keys are only unique per organization; scoping by member (which belongs to exactly
   * one organization) is at least as narrow, and is what a chain event identifies via its account.
   */
  async findTransactionByMemberAndIdempotency(organizationEndUserId: string, idempotencyKey: string) {
    return inTenantOf(
      this.db,
      (db) => tenantOf.member(db, organizationEndUserId),
      (tx) =>
        tx.query.loyaltyTransactions.findFirst({
          where: and(
            eq(loyaltyTransactions.organizationCustomerId, organizationEndUserId),
            eq(loyaltyTransactions.idempotencyKey, idempotencyKey),
          ),
        }),
    );
  }

  /** `releaseAbandonedPosHolds` in its own transaction, for a balance read. */
  async releaseAbandonedPosHoldsForMember(member: {
    organizationId: string;
    organizationEndUserId: string;
  }): Promise<number> {
    return withRls(this.db, { tenantId: member.organizationId, role: 'authenticated' }, (tx) =>
      releaseAbandonedPosHolds(tx, member, ABANDONED_POS_HOLD_GRACE_MS),
    );
  }

  /** `expireDueBuckets` in its own transaction (or the caller's, as a savepoint, via `db`). */
  async expireDueBucketsForMember(
    member: { organizationId: string; organizationEndUserId: string },
    db: DrizzleDb = this.db,
  ): Promise<number> {
    return withTenant(db, member.organizationId, (tx) => expireDueBuckets(tx, member));
  }

  /**
   * Indexer backfill: an EARN confirmed before buckets existed has none, so replaying its
   * `CreditEarned` creates it. A no-op for every earn confirmed since (bucket already there).
   */
  async ensureEarnBucket(
    params: { organizationEndUserId: string; earnTransactionId: string; amount: number; expiresAtMs: number },
    db: DrizzleDb = this.db,
  ): Promise<void> {
    await inTenantOf(
      db,
      (lookup) => tenantOf.member(lookup, params.organizationEndUserId),
      async (tx) => {
        const ownership = await lockOwnership(tx, params.organizationEndUserId);
        if (!ownership) {
          return;
        }
        const inserted = await insertEarnBucket(tx, {
          creditOwnershipId: ownership.id,
          earnTransactionId: params.earnTransactionId,
          amount: params.amount,
          expiresAtMs: params.expiresAtMs,
        });
        if (inserted) {
          await trimBucketsToBalance(tx, ownership);
        }
      },
    );
  }

  async setSuiCreditAccountId(ownershipId: string, suiCreditAccountId: string) {
    await inTenantOf(
      this.db,
      (db) => tenantOf.creditOwnership(db, ownershipId),
      (tx) =>
        tx
          .update(creditOwnerships)
          .set({ suiCreditAccountId, updatedAt: new Date() })
          .where(eq(creditOwnerships.id, ownershipId)),
    );
  }

  /**
   * Records the on-chain receipt and resolves the pending reservation.
   *
   * The locked PENDING row holds the exact point estimate added at acceptance. Release that
   * amount and replace it with the actual CreditEarned amount; Sui is authoritative for
   * confirmed points.
   *
   * Returns null (and writes nothing) if the row is no longer PENDING — the other of
   * chain-submit worker / `domain/indexer` already resolved it. Pass `db` to run inside a
   * caller's transaction (it becomes a savepoint there).
   */
  async confirmEarnOnChain(
    params: {
      loyaltyTransactionId: string;
      organizationEndUserId: string;
      confirmedPointsAmount: number;
      digest: string;
      sender: string;
      /** The `CreditEarned` event's `bucket_expires_at_ms`; null skips the bucket (no expiry tracked). */
      bucketExpiresAtMs: number | null;
    },
    db: DrizzleDb = this.db,
  ) {
    return inTenantOf(
      db,
      (lookup) => tenantOf.loyaltyTransaction(lookup, params.loyaltyTransactionId),
      async (tx) => {
        const pending = await lockPendingTransaction(tx, params.loyaltyTransactionId);
        if (!pending) {
          return null;
        }

        const [blockchainTx] = await tx
          .insert(blockchainTransactions)
          .values({ digest: params.digest, sender: params.sender, status: 'CONFIRMED', confirmedAt: new Date() })
          .returning();

        await tx
          .update(loyaltyTransactions)
          .set({
            status: 'CONFIRMED',
            pointsAmount: params.confirmedPointsAmount,
            // The chain credits what Core estimated; if it ever credits less, the level's share can't be more.
            levelBonusPoints: sql`least(${loyaltyTransactions.levelBonusPoints}, ${params.confirmedPointsAmount})`,
            blockchainTransactionId: blockchainTx.id,
            updatedAt: new Date(),
          })
          .where(eq(loyaltyTransactions.id, params.loyaltyTransactionId));

        const ownership = await lockOwnership(tx, params.organizationEndUserId);
        if (ownership) {
          const newBalance = Number(ownership.confirmedBalance) + params.confirmedPointsAmount;
          await tx
            .update(creditOwnerships)
            .set({
              confirmedBalance: newBalance,
              pendingEarn: Number(ownership.pendingEarn) - Number(pending.pointsAmount),
              lifetimeEarned: Number(ownership.lifetimeEarned) + params.confirmedPointsAmount,
              updatedAt: new Date(),
            })
            .where(eq(creditOwnerships.id, ownership.id));
          if (params.bucketExpiresAtMs !== null) {
            await insertEarnBucket(tx, {
              creditOwnershipId: ownership.id,
              earnTransactionId: params.loyaltyTransactionId,
              amount: params.confirmedPointsAmount,
              expiresAtMs: params.bucketExpiresAtMs,
            });
          }
          // Outbox (OCT-209): commits or rolls back with the confirm itself, and only the one caller
          // that got past the PENDING guard above ever reaches it.
          await recordEvent(tx, {
            organizationId: pending.organizationId,
            type: 'credits.earn.confirmed',
            payload: {
              transactionId: params.loyaltyTransactionId,
              organizationEndUserId: params.organizationEndUserId,
              pointsAmount: params.confirmedPointsAmount,
              newBalance,
              blockchainDigest: params.digest,
            },
          });
        }
        // Role gaps: the member's open "not credited" disputes for this order are fixed now.
        if (pending.receiptReference)
          await closeCreditedDisputes(tx, {
            organizationId: pending.organizationId,
            organizationCustomerId: params.organizationEndUserId,
            orderReference: pending.receiptReference,
            transactionId: params.loyaltyTransactionId,
          });
        // Last, so an earn's locks are always taken before its customer's level row (OCT-408).
        await requestLevelCheck(tx, pending.organizationId, params.organizationEndUserId);

        return blockchainTx;
      },
    );
  }

  /** Reverts the optimistic `pendingEarn` bump, marks the command FAILED and queues `credits.earn.failed`. */
  async failEarnOnChain(params: {
    loyaltyTransactionId: string;
    organizationEndUserId: string;
    failureCode: EarnFailureCode;
  }) {
    return inTenantOf(
      this.db,
      (db) => tenantOf.loyaltyTransaction(db, params.loyaltyTransactionId),
      async (tx) => {
        const pending = await lockPendingTransaction(tx, params.loyaltyTransactionId);
        if (!pending) {
          return;
        }

        await tx
          .update(loyaltyTransactions)
          .set({ status: 'FAILED', failureCode: params.failureCode, updatedAt: new Date() })
          .where(eq(loyaltyTransactions.id, params.loyaltyTransactionId));
        // A failed earn gives its count back to the license month (OCT-329).
        await releaseLicenseTransaction(tx, pending.organizationId, pending.createdAt);

        const ownership = await lockOwnership(tx, params.organizationEndUserId);
        if (ownership) {
          await tx
            .update(creditOwnerships)
            .set({ pendingEarn: Number(ownership.pendingEarn) - Number(pending.pointsAmount), updatedAt: new Date() })
            .where(eq(creditOwnerships.id, ownership.id));
        }

        await recordEvent(tx, {
          organizationId: pending.organizationId,
          type: 'credits.earn.failed',
          payload: {
            transactionId: params.loyaltyTransactionId,
            organizationEndUserId: params.organizationEndUserId,
            purchaseAmount: pending.purchaseAmount,
            estimatedPoints: Number(pending.pointsAmount),
            failureCode: params.failureCode,
          },
        });
      },
    );
  }

  /**
   * The chain refused an earn because its budget shard ran dry (`BUDGET_EXHAUSTED`): instead of failing
   * it, hold it for budget. Nothing landed, so its digest is forgotten and the command can be sent
   * again once a top-up covers it. Its points stay pending and its license count stays taken. Returns
   * whether it was held, and whether it is the only earn of its organization waiting now (the first
   * one tells the Owners).
   */
  async holdEarnForBudget(params: {
    loyaltyTransactionId: string;
    operationId: string;
  }): Promise<{ held: boolean; firstWaiting: boolean }> {
    return inTenantOf(
      this.db,
      (db) => tenantOf.loyaltyTransaction(db, params.loyaltyTransactionId),
      async (tx) => {
        const pending = await lockPendingTransaction(tx, params.loyaltyTransactionId);
        if (!pending) return { held: false, firstWaiting: false };
        const [earn] = await tx
          .update(loyaltyTransactions)
          .set({ status: 'AWAITING_BUDGET', updatedAt: new Date() })
          .where(eq(loyaltyTransactions.id, params.loyaltyTransactionId))
          .returning();
        await tx
          .update(operations)
          .set({
            status: 'AWAITING_BUDGET',
            suiTxDigest: null,
            suiTxExpirationEpoch: null,
            errorMessage: 'Waiting for budget',
            updatedAt: new Date(),
          })
          .where(
            and(
              eq(operations.id, params.operationId),
              inArray(operations.status, ['PENDING', 'PROCESSING', 'UNKNOWN']),
            ),
          );
        await recordEvent(tx, {
          organizationId: earn.organizationId,
          type: 'credits.earn.awaiting_budget',
          payload: {
            transactionId: earn.id,
            organizationEndUserId: earn.organizationCustomerId,
            purchaseAmount: earn.purchaseAmount,
            estimatedPoints: Number(earn.pointsAmount),
            awaitingUntil: awaitingUntil(earn.createdAt).toISOString(),
          },
        });
        const [{ waiting }] = await tx
          .select({ waiting: sql<number>`count(*)::int` })
          .from(loyaltyTransactions)
          .where(
            and(
              eq(loyaltyTransactions.organizationId, earn.organizationId),
              eq(loyaltyTransactions.status, 'AWAITING_BUDGET'),
            ),
          );
        return { held: true, firstWaiting: waiting === 1 };
      },
    );
  }

  /** The organization's earns waiting for budget, oldest first: the order they are sent in. */
  async listAwaitingBudget(organizationId: string): Promise<AwaitingEarn[]> {
    return withTenant(this.db, organizationId, async (tx) => {
      const rows = await tx
        .select({
          transactionId: loyaltyTransactions.id,
          operationId: operations.id,
          organizationEndUserId: loyaltyTransactions.organizationCustomerId,
          idempotencyKey: loyaltyTransactions.idempotencyKey,
          points: loyaltyTransactions.pointsAmount,
          createdAt: loyaltyTransactions.createdAt,
        })
        .from(operations)
        .innerJoin(
          loyaltyTransactions,
          and(
            eq(loyaltyTransactions.organizationId, operations.tenantId),
            eq(loyaltyTransactions.idempotencyKey, operations.idempotencyKey),
          ),
        )
        .where(
          and(
            eq(operations.tenantId, organizationId),
            eq(operations.status, 'AWAITING_BUDGET'),
            eq(operations.commandType, EARN_COMMAND),
            eq(loyaltyTransactions.status, 'AWAITING_BUDGET'),
          ),
        )
        .orderBy(asc(operations.createdAt), asc(operations.id));
      return rows.map((row) => ({ ...row, points: Number(row.points) }));
    });
  }

  /** How many earns wait for budget, their points, and the oldest one's acceptance. */
  async awaitingBudgetSummary(
    organizationId: string,
  ): Promise<{ earns: number; points: number; oldestCreatedAt: Date | null }> {
    return withTenant(this.db, organizationId, async (tx) => {
      const [row] = await tx
        .select({
          earns: sql<number>`count(*)::int`,
          points: sql<string>`coalesce(sum(${loyaltyTransactions.pointsAmount}), 0)`,
          oldest: sql<string | null>`min(${loyaltyTransactions.createdAt})`,
        })
        // Through the waiting commands (`operations_awaiting_budget_idx`): loyalty_transactions has no
        // index on status, and scanning a busy organization's whole history on each read is too slow.
        .from(operations)
        .innerJoin(
          loyaltyTransactions,
          and(
            eq(loyaltyTransactions.organizationId, operations.tenantId),
            eq(loyaltyTransactions.idempotencyKey, operations.idempotencyKey),
          ),
        )
        .where(
          and(
            eq(operations.tenantId, organizationId),
            eq(operations.status, 'AWAITING_BUDGET'),
            eq(operations.commandType, EARN_COMMAND),
            eq(loyaltyTransactions.status, 'AWAITING_BUDGET'),
          ),
        );
      return {
        earns: row.earns,
        points: Number(row.points),
        oldestCreatedAt: row.oldest ? new Date(row.oldest) : null,
      };
    });
  }

  /** Organizations with an earn waiting for budget. Platform-wide, as the connection's own role (worker only). */
  async organizationsAwaitingBudget(): Promise<string[]> {
    const rows = await this.db
      .selectDistinct({ organizationId: operations.tenantId })
      .from(operations)
      .where(and(eq(operations.status, 'AWAITING_BUDGET'), eq(operations.commandType, EARN_COMMAND)));
    return rows.map((row) => row.organizationId);
  }

  /**
   * A top-up covers this earn: back to PENDING with its command, which the chain-submit worker then
   * sends as any other earn. Its points, fixed at acceptance, don't change. Only while it still waits.
   */
  async releaseAwaitingEarn(earn: Pick<AwaitingEarn, 'transactionId' | 'operationId'>): Promise<boolean> {
    return inTenantOf(
      this.db,
      (db) => tenantOf.loyaltyTransaction(db, earn.transactionId),
      async (tx) => {
        if (!(await lockAwaitingTransaction(tx, earn.transactionId))) return false;
        await tx
          .update(loyaltyTransactions)
          .set({ status: 'PENDING', updatedAt: new Date() })
          .where(eq(loyaltyTransactions.id, earn.transactionId));
        const released = await tx
          .update(operations)
          .set({ status: 'PENDING', errorMessage: null, updatedAt: new Date() })
          .where(and(eq(operations.id, earn.operationId), eq(operations.status, 'AWAITING_BUDGET')))
          .returning({ id: operations.id });
        if (released.length === 0) throw new Error(`earn ${earn.transactionId} waits, but its command does not`);
        return true;
      },
    );
  }

  /**
   * An earn stops waiting without being sent: `BUDGET_EXHAUSTED` when no top-up came in time,
   * `REJECTED` when its program, organization or license stopped accepting earns. Only while it waits.
   */
  async failAwaitingEarn(params: { loyaltyTransactionId: string; failureCode: EarnFailureCode; reason: string }) {
    return inTenantOf(
      this.db,
      (db) => tenantOf.loyaltyTransaction(db, params.loyaltyTransactionId),
      async (tx) => {
        const earn = await lockAwaitingTransaction(tx, params.loyaltyTransactionId);
        if (!earn) return false;
        await failHeldEarn(tx, earn, params.failureCode, params.reason);
        return true;
      },
    );
  }

  /**
   * The business reversed an earn still waiting for budget (an order cancelled): it is cancelled
   * instead, with nothing to take back, as a 0-point REVERSAL so a retry under the same key answers the
   * same. The earn ends FAILED (`CANCELLED`).
   */
  async cancelAwaitingEarn(params: {
    organizationId: string;
    loyaltyTransactionId: string;
    idempotencyKey: string;
    reason: string;
    /** A cancel from the console's reversal (role gaps): its reason code and note, kept in its metadata. */
    reasonCode?: string;
    note?: string | null;
  }) {
    return withTenant(this.db, params.organizationId, async (tx) => {
      const earn = await lockAwaitingTransaction(tx, params.loyaltyTransactionId);
      if (!earn) return null;
      await failHeldEarn(tx, earn, 'CANCELLED', 'Cancelled while waiting for budget');
      const [reversal] = await tx
        .insert(loyaltyTransactions)
        .values({
          organizationId: params.organizationId,
          organizationCustomerId: earn.organizationCustomerId,
          transactionType: 'REVERSAL',
          pointsAmount: 0,
          idempotencyKey: params.idempotencyKey,
          receiptReference: params.reason,
          status: 'CONFIRMED',
          reversesTransactionId: earn.id,
          metadata: {
            reversedTransactionType: 'EARN',
            cancelledAwaitingBudget: true,
            ...(params.reasonCode ? { reasonCode: params.reasonCode, note: params.note ?? null } : {}),
          },
        })
        .returning();
      await recordAudit(tx, {
        organizationId: params.organizationId,
        action: 'credits.earn_cancelled',
        targetType: 'loyalty_transaction',
        targetId: earn.id,
        changes: { reason: params.reason, points: Number(earn.pointsAmount) },
      });
      return { reversal, newBalance: await balanceOf(tx, earn.organizationCustomerId) };
    });
  }

  async findOperationForClaim(organizationId: string, idempotencyKey: string) {
    return withTenant(this.db, organizationId, (tx) =>
      tx.query.operations.findFirst({
        where: and(eq(operations.tenantId, organizationId), eq(operations.idempotencyKey, idempotencyKey)),
      }),
    );
  }

  async findVoucherClaimTransaction(ownershipId: string) {
    return inTenantOf(
      this.db,
      (db) => tenantOf.voucherOwnership(db, ownershipId),
      async (tx) => {
        const claim = await tx.query.voucherOwnerships.findFirst({ where: eq(voucherOwnerships.id, ownershipId) });
        if (!claim?.loyaltyTransactionId) return undefined;
        return tx.query.loyaltyTransactions.findFirst({
          where: eq(loyaltyTransactions.id, claim.loyaltyTransactionId),
        });
      },
    );
  }

  /**
   * The hold behind a paid voucher claim, in the shape `PosRedemptionService.sponsorReservation`
   * takes: its REDEEM row, the member's on-chain account and any digest finalize already pinned.
   */
  async findVoucherClaimHold(organizationId: string, idempotencyKey: string) {
    return withTenant(this.db, organizationId, (tx) => this.readVoucherClaimHold(tx, organizationId, idempotencyKey));
  }

  private async readVoucherClaimHold(tx: DrizzleDb, organizationId: string, idempotencyKey: string) {
    const [hold] = await tx
      .select({
        transaction: loyaltyTransactions,
        accountId: creditOwnerships.suiCreditAccountId,
        submittedDigest: operations.suiTxDigest,
      })
      .from(loyaltyTransactions)
      .innerJoin(
        operations,
        and(
          eq(operations.tenantId, loyaltyTransactions.organizationId),
          eq(operations.idempotencyKey, loyaltyTransactions.idempotencyKey),
        ),
      )
      .leftJoin(
        creditOwnerships,
        eq(creditOwnerships.organizationCustomerId, loyaltyTransactions.organizationCustomerId),
      )
      .where(
        and(
          eq(loyaltyTransactions.organizationId, organizationId),
          eq(loyaltyTransactions.idempotencyKey, idempotencyKey),
        ),
      );
    return hold;
  }

  /**
   * Durably accepts a POS redemption request (OCT-55): moves `pointsAmount` into
   * `pendingRedemption` rather than deducting `confirmedBalance` yet — Sui is authoritative for
   * whether `credit_account::redeem` actually lands, not this request. Gated by OCT-43's
   * `acceptCommand`, checked *before* any balance/account read, so a reused idempotency key with
   * a different `organizationEndUserId`/`pointsAmount` is a clean conflict and never touches a
   * balance. `isNew: false` means this exact command was already accepted in a prior call — the
   * caller must not sponsor a new on-chain transaction for it, only resume reporting on the
   * existing one.
   */
  async reservePosRedemption(params: {
    organizationId: string;
    organizationEndUserId: string;
    pointsAmount: number;
    idempotencyKey: string;
    benefit: PosRedemptionBenefit;
    /** Age past which this reserve releases the member's never-finalized holds first. */
    abandonedHoldGraceMs?: number;
  }): Promise<{
    transaction: typeof loyaltyTransactions.$inferSelect;
    accountId: string | null;
    isNew: boolean;
    /** Digest a finalize already tried to execute for this hold (OCT-52), if any. */
    submittedDigest: string | null;
  }> {
    // Its own transaction, committed whatever happens to this reserve: a release must not roll back
    // just because the reserve below then fails its balance check. The caller's own key is left to
    // the retry path, which restarts that hold's clock instead.
    await withRls(this.db, { tenantId: params.organizationId, role: 'authenticated' }, (tx) =>
      releaseAbandonedPosHolds(tx, params, params.abandonedHoldGraceMs ?? ABANDONED_POS_HOLD_GRACE_MS, {
        exceptIdempotencyKey: params.idempotencyKey,
      }),
    );

    return withActiveMember(this.db, params.organizationId, params.organizationEndUserId, async (tx) => {
      // As in earn: two reserves under one key at once would both find no command and both insert
      // it, and the second would fail the unique index (DEF-003). Locked, the second waits, then
      // finds the first's command and replays its hold.
      await lockIdempotencyKey(tx, params.organizationId, params.idempotencyKey);
      const { operation, isNew } = await acceptCommand(tx, {
        tenantId: params.organizationId,
        idempotencyKey: params.idempotencyKey,
        commandType: POS_RESERVE_COMMAND_TYPE,
        payload: {
          organizationEndUserId: params.organizationEndUserId,
          pointsAmount: params.pointsAmount,
          ...params.benefit,
        },
      });

      if (!isNew) {
        const findExisting = () =>
          tx.query.loyaltyTransactions.findFirst({
            where: and(
              eq(loyaltyTransactions.organizationId, params.organizationId),
              eq(loyaltyTransactions.idempotencyKey, params.idempotencyKey),
            ),
          });
        let existing = await findExisting();
        if (!existing) {
          throw new Error(`Operation ${operation.id} was already accepted but its loyalty transaction is missing`);
        }
        if (existing.status === 'PENDING' && !operation.suiTxDigest) {
          // A retry is the caller still working on this hold: restart its abandonment clock. Under
          // the same conditions the release checks, so the two serialize on this row: if another
          // reserve released the hold first, nothing is touched and the retry reports it settled
          // instead of sponsoring fresh bytes for a hold that no longer exists.
          const touched = await tx
            .update(operations)
            .set({ updatedAt: new Date() })
            .where(
              and(eq(operations.id, operation.id), eq(operations.status, 'PENDING'), isNull(operations.suiTxDigest)),
            )
            .returning({ id: operations.id });
          if (touched.length === 0) {
            existing = (await findExisting()) ?? existing;
          }
        }
        const ownership = await tx.query.creditOwnerships.findFirst({
          where: eq(creditOwnerships.organizationCustomerId, params.organizationEndUserId),
        });
        return {
          transaction: existing,
          accountId: ownership?.suiCreditAccountId ?? null,
          isNew: false,
          submittedDigest: operation.suiTxDigest,
        };
      }

      // A bucket past its expiry is already gone on-chain; holding against it would only fail at `redeem`.
      await expireDueBuckets(tx, params);
      // Locked: the balance check and the hold below must see every concurrent reserve's hold.
      const ownership = await lockOwnership(tx, params.organizationEndUserId);

      const available = ownership ? Number(ownership.confirmedBalance) - Number(ownership.pendingRedemption) : 0;
      if (!ownership || available < params.pointsAmount) {
        throw new Error(insufficientPoints(params.pointsAmount, available, Number(ownership?.pendingRedemption ?? 0)));
      }
      if (!ownership.suiCreditAccountId) {
        throw new Error(`Member ${params.organizationEndUserId} has no on-chain CreditAccount yet (no prior earn)`);
      }

      const transactionId = randomUUID();
      const [transaction] = await tx
        .insert(loyaltyTransactions)
        .values({
          id: transactionId,
          organizationId: params.organizationId,
          organizationCustomerId: params.organizationEndUserId,
          transactionType: 'REDEEM',
          pointsAmount: params.pointsAmount,
          idempotencyKey: params.idempotencyKey,
          receiptReference: posRedemptionReference(transactionId, params.pointsAmount, params.benefit),
          status: 'PENDING',
          metadata: { ...params.benefit },
        })
        .returning();

      await tx
        .update(creditOwnerships)
        .set({ pendingRedemption: Number(ownership.pendingRedemption) + params.pointsAmount, updatedAt: new Date() })
        .where(eq(creditOwnerships.id, ownership.id));
      // The redemption in the call that opened it: its confirmation comes later, from the member's
      // signed finalize, with no caller, so this row is what ties it to the key and the call (Trace,
      // a key's transactions). A retry returns above, so it is recorded once.
      if (hasRequestActor())
        await recordAudit(tx, {
          organizationId: params.organizationId,
          action: 'credits.redemption.accepted',
          targetType: 'loyalty_transaction',
          targetId: transaction.id,
          changes: { pointsAmount: params.pointsAmount },
        });
      // Counted against the license month last, to hold its counter's row briefly (OCT-329).
      await takeLicenseTransaction(tx, params.organizationId, transaction.createdAt);

      return { transaction, accountId: ownership.suiCreditAccountId, isNew: true, submittedDigest: null };
    });
  }

  /**
   * Records a POS redemption's on-chain receipt and resolves its pending hold: moves
   * `pointsAmount` out of `pendingRedemption` into `confirmedBalance`/`lifetimeRedeemed`. Unlike
   * earn, the confirmed amount always equals what was reserved — `credit_account::redeem` debits
   * exactly `cost` on-chain or aborts outright, there is no policy-derived conversion.
   *
   * Same null-if-already-resolved and `db` contract as `confirmEarnOnChain`.
   */
  async confirmPosRedemptionOnChain(
    params: {
      loyaltyTransactionId: string;
      organizationEndUserId: string;
      pointsAmount: number;
      digest: string;
      sender: string;
      /** A paid voucher claim's `VoucherClaimed.issued_at_ms`; required when the debit bought one. */
      voucherIssuedAt?: Date;
    },
    db: DrizzleDb = this.db,
  ) {
    return inTenantOf(
      db,
      (lookup) => tenantOf.loyaltyTransaction(lookup, params.loyaltyTransactionId),
      async (tx) => {
        const pending = await lockPendingTransaction(tx, params.loyaltyTransactionId);
        if (!pending) {
          return null;
        }

        const coupon = await settleVoucherClaim(tx, params.loyaltyTransactionId, {
          confirmed: true,
          issuedAt: params.voucherIssuedAt,
        });
        const [blockchainTx] = await tx
          .insert(blockchainTransactions)
          .values({ digest: params.digest, sender: params.sender, status: 'CONFIRMED', confirmedAt: new Date() })
          .returning();

        await tx
          .update(loyaltyTransactions)
          .set({ status: 'CONFIRMED', blockchainTransactionId: blockchainTx.id, updatedAt: new Date() })
          .where(eq(loyaltyTransactions.id, params.loyaltyTransactionId));

        const ownership = await lockOwnership(tx, params.organizationEndUserId);
        if (ownership) {
          const newBalance = Number(ownership.confirmedBalance) - params.pointsAmount;
          await tx
            .update(creditOwnerships)
            .set({
              confirmedBalance: newBalance,
              pendingRedemption: Number(ownership.pendingRedemption) - params.pointsAmount,
              lifetimeRedeemed: Number(ownership.lifetimeRedeemed) + params.pointsAmount,
              updatedAt: new Date(),
            })
            .where(eq(creditOwnerships.id, ownership.id));
          await consumeBuckets(tx, ownership.id, params.pointsAmount);
          // Same outbox contract as `confirmEarnOnChain`.
          await recordEvent(tx, {
            organizationId: pending.organizationId,
            type: 'credits.redemption.confirmed',
            payload: {
              transactionId: params.loyaltyTransactionId,
              organizationEndUserId: params.organizationEndUserId,
              pointsAmount: params.pointsAmount,
              newBalance,
              blockchainDigest: params.digest,
              ...(coupon && {
                voucher: { voucherOwnershipId: coupon.id, expiresAt: coupon.expiresAt?.toISOString() ?? null },
              }),
            },
          });
        }

        return blockchainTx;
      },
    );
  }

  /**
   * The business cancels a redemption still waiting for the customer's signature (role gaps, Hiếu
   * 2026-12-21): a checkout redemption or a paid voucher claim. The same release as an abandoned hold
   * (`releaseAbandonedPosHolds`), now instead of after 30 minutes, with failure code `CANCELLED`. The
   * command is taken only while it is PENDING with no recorded digest, under its row lock, and
   * `recordSubmitDigestForCommand` needs it open: so exactly one of "cancelled" and "the customer's
   * signature is on its way" wins, and a finalize after the cancel is refused before anything is sent.
   * Nothing about how a hold is reserved, signed or settled changes.
   */
  async cancelPendingRedemption(params: {
    organizationId: string;
    transactionId: string;
    /** The business through the API (the default), or the customer in OctaP's box. */
    by?: CancelledBy;
  }): Promise<{ transaction: typeof loyaltyTransactions.$inferSelect; replayed: boolean }> {
    return withTenant(this.db, params.organizationId, async (tx) => {
      const [hold] = await tx
        .select()
        .from(loyaltyTransactions)
        .where(
          and(
            eq(loyaltyTransactions.organizationId, params.organizationId),
            eq(loyaltyTransactions.id, params.transactionId),
          ),
        );
      if (!hold || hold.transactionType !== 'REDEEM') throw new HoldCancelError('NOT_FOUND');
      if (hold.status === 'FAILED' && hold.failureCode === 'CANCELLED') return { transaction: hold, replayed: true };
      if (hold.status !== 'PENDING') throw new HoldCancelError('SETTLED', hold.status);
      const [command] = await tx
        .select()
        .from(operations)
        .where(
          and(
            eq(operations.tenantId, params.organizationId),
            eq(operations.idempotencyKey, hold.idempotencyKey),
            inArray(operations.commandType, CUSTOMER_REDEEM_COMMAND_TYPES),
          ),
        )
        .for('update');
      if (command?.suiTxDigest) throw new HoldCancelError('SIGNED');
      if (!command || command.status !== 'PENDING') {
        // Something settled it before this cancel got the lock: another cancel, the 30-minute release or
        // the reconciler. Read the hold again to say which.
        const [now] = await tx.select().from(loyaltyTransactions).where(eq(loyaltyTransactions.id, hold.id));
        if (now.status === 'FAILED' && now.failureCode === 'CANCELLED') return { transaction: now, replayed: true };
        throw new HoldCancelError('SETTLED', now.status);
      }
      const pending = await lockPendingTransaction(tx, hold.id);
      if (!pending) throw new HoldCancelError('SETTLED', hold.status);
      const now = new Date();
      await tx
        .update(operations)
        .set({ status: 'FAILED', errorMessage: CANCELLED_BY[params.by ?? 'BUSINESS'], updatedAt: now })
        .where(eq(operations.id, command.id));
      await settleVoucherClaim(tx, hold.id, { confirmed: false });
      const [cancelled] = await tx
        .update(loyaltyTransactions)
        .set({ status: 'FAILED', failureCode: 'CANCELLED', updatedAt: now })
        .where(eq(loyaltyTransactions.id, hold.id))
        .returning();
      await releaseLicenseTransaction(tx, pending.organizationId, pending.createdAt);
      await recordEvent(tx, {
        organizationId: params.organizationId,
        type: 'credits.redemption.failed',
        payload: {
          transactionId: hold.id,
          organizationEndUserId: hold.organizationCustomerId,
          pointsAmount: Number(hold.pointsAmount),
          failureCode: 'CANCELLED',
          cancelledBy: params.by ?? 'BUSINESS',
        },
      });
      const ownership = await lockOwnership(tx, hold.organizationCustomerId);
      if (ownership)
        await tx
          .update(creditOwnerships)
          .set({ pendingRedemption: Number(ownership.pendingRedemption) - Number(hold.pointsAmount), updatedAt: now })
          .where(eq(creditOwnerships.id, ownership.id));
      return { transaction: cancelled, replayed: false };
    });
  }

  /**
   * Releases a POS hold and marks it FAILED. Returns false when abandonment must yield to
   * finalize, and 'already-settled' when a previous attempt has already settled the loyalty row.
   */
  async failPosRedemptionOnChain(params: {
    loyaltyTransactionId: string;
    organizationEndUserId: string;
    pointsAmount: number;
    onlyIfUnsubmitted?: boolean;
  }) {
    return inTenantOf(
      this.db,
      (db) => tenantOf.loyaltyTransaction(db, params.loyaltyTransactionId),
      async (tx) => {
        let abandonedCommandId: string | undefined;
        if (params.onlyIfUnsubmitted) {
          const hold = await tx.query.loyaltyTransactions.findFirst({
            columns: { organizationId: true, idempotencyKey: true },
            where: eq(loyaltyTransactions.id, params.loyaltyTransactionId),
          });
          const [command] = hold
            ? await tx
                .select()
                .from(operations)
                .where(
                  and(
                    eq(operations.tenantId, hold.organizationId),
                    eq(operations.idempotencyKey, hold.idempotencyKey),
                    eq(operations.commandType, VOUCHER_CLAIM_RESERVE_COMMAND_TYPE),
                  ),
                )
                .for('update')
            : [];
          if (!command || command.suiTxDigest) return false;
          abandonedCommandId = command.id;
        }
        const pending = await lockPendingTransaction(tx, params.loyaltyTransactionId);
        if (!pending) {
          return 'already-settled' as const;
        }

        if (abandonedCommandId) {
          await tx
            .update(operations)
            .set({ status: 'FAILED', errorMessage: 'Unsigned voucher claim expired', updatedAt: new Date() })
            .where(eq(operations.id, abandonedCommandId));
        }
        // Released before the customer signed: the claim expired unsigned. Otherwise the chain refused it.
        const failureCode = params.onlyIfUnsubmitted ? 'NOT_SIGNED' : 'REJECTED';
        await settleVoucherClaim(tx, params.loyaltyTransactionId, { confirmed: false });
        await tx
          .update(loyaltyTransactions)
          .set({ status: 'FAILED', failureCode, updatedAt: new Date() })
          .where(eq(loyaltyTransactions.id, params.loyaltyTransactionId));
        // A failed redeem or voucher claim gives its count back to the license month (OCT-329).
        await releaseLicenseTransaction(tx, pending.organizationId, pending.createdAt);
        await recordEvent(tx, {
          organizationId: pending.organizationId,
          type: 'credits.redemption.failed',
          payload: {
            transactionId: params.loyaltyTransactionId,
            organizationEndUserId: params.organizationEndUserId,
            pointsAmount: params.pointsAmount,
            failureCode,
          },
        });

        const ownership = await lockOwnership(tx, params.organizationEndUserId);
        if (ownership) {
          await tx
            .update(creditOwnerships)
            .set({
              pendingRedemption: Number(ownership.pendingRedemption) - params.pointsAmount,
              updatedAt: new Date(),
            })
            .where(eq(creditOwnerships.id, ownership.id));
        }
        return true;
      },
    );
  }

  /**
   * Reverses a CONFIRMED EARN or REDEEM: marks the original REVERSED, inserts a REVERSAL row
   * linked to it via `reversesTransactionId`, and applies the opposite balance effect. An EARN is
   * reversible only while its bucket is whole, not held by a pending redemption, and more than
   * `REVERSAL_EXPIRY_MARGIN_MS` from expiry, the chain's `reverse_earn` rule with room for the
   * worker's delay; otherwise `EarnNotReversibleError`, with no writes. So a reversal never drives
   * `confirmedBalance` negative, and the ledger never records a reversal the chain will refuse.
   *
   * `original` must already be loaded and verified (right organization, CONFIRMED, EARN or
   * REDEEM) by the caller; the unique index on `reversesTransactionId` is the atomic backstop
   * if two reversal requests for the same original race each other.
   *
   * A paid voucher claim's points and coupon move together: reversing it cancels the coupon and
   * returns stock when the coupon's claim-time policy permits it. The domain evaluator runs under
   * catalog/ownership locks; denied refunds throw `VoucherClaimNotReversibleError` without writes.
   * An explicitly allowed used/expired refund preserves benefit history and never returns stock.
   */
  async recordReversalTransaction(params: {
    organizationId: string;
    original: typeof loyaltyTransactions.$inferSelect;
    idempotencyKey: string;
    reason?: string;
    evaluateRefund: (coupon: VoucherRefundContext, nowMs: number) => VoucherRefundDecision;
    refundedByCredentialId?: string;
    /** A reversal from the console (role gaps): its reason from `REVERSAL_REASONS` and the Owner's note, kept in its metadata. */
    reasonCode?: string;
    note?: string | null;
    /**
     * Runs in the reversal's own transaction, after it is recorded: a console caller rechecks the
     * Owner and closes a member's dispute there, so both commit or neither does (role gaps).
     */
    inTransaction?: (tx: DrizzleDb, reversalId: string) => Promise<void>;
  }) {
    return withRls(this.db, { tenantId: params.organizationId, role: 'authenticated' }, async (tx) => {
      const found = await tx.query.voucherOwnerships.findFirst({
        where: eq(voucherOwnerships.loyaltyTransactionId, params.original.id),
      });
      let refundAudit: Record<string, unknown> = {};
      let voucherAction: 'CANCEL' | undefined;
      if (found) {
        await tx.select({ id: vouchers.id }).from(vouchers).where(eq(vouchers.id, found.voucherId)).for('update');
        const [coupon] = await tx
          .select()
          .from(voucherOwnerships)
          .where(eq(voucherOwnerships.id, found.id))
          .for('update');
        // A use the customer may already have signed would land after this refund.
        if (coupon.pendingOperationId)
          throw new VoucherClaimNotReversibleError(coupon.status, 'a use of this voucher is still in progress');
        // A used voucher given back as a new one (OCT-263) was already compensated. Under the voucher's
        // lock, which a reissue takes too, so a refund and a reissue of it can't both win.
        if (coupon.status === 'REDEEMED') {
          const [reissue] = await tx
            .select({ serialCode: voucherOwnerships.serialCode })
            .from(voucherOwnerships)
            .where(
              and(eq(voucherOwnerships.reissuedFromOwnershipId, coupon.id), ne(voucherOwnerships.status, 'CANCELLED')),
            );
          if (reissue)
            throw new VoucherClaimNotReversibleError(coupon.status, `it was reissued as ${reissue.serialCode}`);
        }
        const nowMs = Date.now();
        const decision = params.evaluateRefund(coupon, nowMs);
        if (!decision.allowed) throw new VoucherClaimNotReversibleError(decision.couponStatus, decision.reason);
        // The chain only lets a used voucher be refunded on its own; an unused one is cancelled with it.
        voucherAction = coupon.status === 'REDEEMED' ? undefined : 'CANCEL';
        await tx
          .update(voucherOwnerships)
          .set({ status: decision.nextStatus, updatedAt: new Date(nowMs) })
          .where(eq(voucherOwnerships.id, coupon.id));
        if (decision.restock) await returnVoucherUnit(tx, coupon.voucherId);
        refundAudit = {
          voucherRefund: {
            policy: coupon.refundPolicySnapshot,
            couponStatus: coupon.status,
            restocked: decision.restock,
            decision: decision.reason,
            refundedByCredentialId: params.refundedByCredentialId,
          },
        };
      }

      // Ownership before bucket, the same lock order as a redemption's finalize.
      const ownership = await lockOwnership(tx, params.original.organizationCustomerId);
      if (!ownership) {
        throw new Error('Credit ownership not found for this member');
      }
      const magnitude = Number(params.original.pointsAmount);

      if (params.original.transactionType === 'EARN') {
        const [bucket] = await tx
          .select()
          .from(creditBuckets)
          .where(eq(creditBuckets.earnTransactionId, params.original.id))
          .for('update');
        if (!bucket) throw new EarnNotReversibleError('it has no points bucket');
        // The chain checks expiry when the worker submits `reverse_earn`, not now: leave it room.
        if (Number(bucket.expiresAtMs) - Date.now() <= REVERSAL_EXPIRY_MARGIN_MS)
          throw new EarnNotReversibleError('its points have expired or expire within 10 minutes');
        if (Number(bucket.remaining) !== Number(bucket.amount))
          throw new EarnNotReversibleError('some of its points were already spent');
        // A reserved redemption consumes buckets only at finalize, so a held bucket still looks
        // whole. Taking these points back must not leave the hold uncovered.
        if (Number(ownership.confirmedBalance) - Number(ownership.pendingRedemption) < magnitude)
          throw new EarnNotReversibleError('its points are held by a redemption in progress');
      }

      const [reversedOriginal] = await tx
        .update(loyaltyTransactions)
        .set({ status: 'REVERSED', updatedAt: new Date() })
        .where(eq(loyaltyTransactions.id, params.original.id))
        .returning();

      // EARN added to confirmedBalance -> reversing subtracts its whole, unspent bucket.
      // REDEEM subtracted from confirmedBalance -> reversing adds it back.
      const balanceDelta = params.original.transactionType === 'EARN' ? -magnitude : magnitude;
      const newConfirmedBalance = Number(ownership.confirmedBalance) + balanceDelta;

      await tx
        .update(creditOwnerships)
        .set({ confirmedBalance: newConfirmedBalance, updatedAt: new Date() })
        .where(eq(creditOwnerships.id, ownership.id));
      if (params.original.transactionType === 'EARN') {
        // The reversed points must not be forfeited again when the bucket's expiry comes.
        // A reversed REDEEM's add-back gets no bucket: like the chain's `non_expiring`, it never expires.
        await tx
          .update(creditBuckets)
          .set({ remaining: 0 })
          .where(eq(creditBuckets.earnTransactionId, params.original.id));
      }

      const [reversal] = await tx
        .insert(loyaltyTransactions)
        .values({
          organizationId: params.organizationId,
          organizationCustomerId: params.original.organizationCustomerId,
          transactionType: 'REVERSAL',
          pointsAmount: magnitude,
          idempotencyKey: params.idempotencyKey,
          receiptReference: params.reason,
          status: 'CONFIRMED',
          reversesTransactionId: params.original.id,
          metadata: {
            reversedTransactionType: params.original.transactionType,
            ...refundAudit,
            ...(params.reasonCode ? { reasonCode: params.reasonCode, note: params.note ?? null } : {}),
          },
        })
        .returning();

      // Mirror it on-chain (OCT-50) only if the original reached the chain: a chain-dispatched earn
      // POS redemption or a customer-signed voucher claim.
      if (params.original.blockchainTransactionId) {
        await acceptCommand(tx, {
          tenantId: params.organizationId,
          idempotencyKey: reversalMirrorKey(reversal.id),
          commandType: 'CREDIT_REVERSAL_CHAIN_SUBMIT',
          payload: {
            reversalTransactionId: reversal.id,
            reversedTransactionId: params.original.id,
            reversedTransactionType: params.original.transactionType,
            organizationEndUserId: params.original.organizationCustomerId,
            ...(voucherAction ? { voucherAction } : {}),
            // The original's on-chain handle: an earn's `operation_key` is its idempotency key, a
            // redemption's `reference` is its receipt reference (`posRedemptionReference` or
            // `voucherClaimReference`).
            chainKey:
              params.original.transactionType === 'EARN'
                ? params.original.idempotencyKey
                : requireReceiptReference(params.original),
          },
        });
      }

      // A refunded purchase stops counting toward the customer's level, and may lower it at once (OCT-408).
      if (params.original.transactionType === 'EARN')
        await requestLevelCheck(tx, params.organizationId, params.original.organizationCustomerId, params.original.id);

      // Outbox (OCT-244), same contract as the `*.confirmed` events: queued in this transaction, so
      // the webhook exists exactly when the reversal does. A replayed key never reaches here.
      await recordEvent(tx, {
        organizationId: params.organizationId,
        type: 'credits.reversed',
        payload: {
          reversalTransactionId: reversal.id,
          reversedTransactionId: params.original.id,
          organizationEndUserId: params.original.organizationCustomerId,
          pointsAmount: magnitude,
          newBalance: newConfirmedBalance,
        },
      });

      await params.inTransaction?.(tx, reversal.id);
      // Reversed outside its dispute (the transactions page, the API, a refund): that dispute is fixed too.
      await closeDisputesFixedElsewhere(tx, params.organizationId, {
        transactionId: params.original.id,
        reversalId: reversal.id,
      });
      return { reversal, reversedOriginal, newBalance: newConfirmedBalance };
    });
  }

  /**
   * Records the transaction that mirrored a reversal on-chain and links it to the REVERSAL row.
   * The reversal itself was already CONFIRMED in Postgres when it was accepted; this only adds its
   * chain proof. Returns null (and writes nothing) if a digest is already linked — the worker and
   * `ChainOutcomeReconciler` can both get here for the same command.
   */
  async recordReversalOnChain(params: { reversalTransactionId: string; digest: string; sender: string }) {
    return inTenantOf(
      this.db,
      (db) => tenantOf.loyaltyTransaction(db, params.reversalTransactionId),
      async (tx) => {
        const [reversal] = await tx
          .select()
          .from(loyaltyTransactions)
          .where(eq(loyaltyTransactions.id, params.reversalTransactionId))
          .for('update');
        if (!reversal || reversal.blockchainTransactionId) {
          return null;
        }
        const [blockchainTx] = await tx
          .insert(blockchainTransactions)
          .values({ digest: params.digest, sender: params.sender, status: 'CONFIRMED', confirmedAt: new Date() })
          .returning();
        await tx
          .update(loyaltyTransactions)
          .set({ blockchainTransactionId: blockchainTx.id, updatedAt: new Date() })
          .where(eq(loyaltyTransactions.id, reversal.id));
        return blockchainTx;
      },
    );
  }

  /**
   * One page of a member's history, newest first, keyed on (`created_at`, `id`). The cursor is the
   * last row's id; the database compares against that row's own timestamp, so a JS `Date` never
   * truncates the microseconds and skips or repeats a row. Null when the cursor is not one of this
   * member's transactions. `range` keeps the rows created from `range.from` (included) to `range.to`
   * (excluded).
   */
  async listTransactionPageByMember(
    organizationId: string,
    organizationEndUserId: string,
    limit: number,
    cursor?: string,
    range: TransactionWindow = {},
    options: { hideZeroEarns?: boolean } = {},
  ) {
    return this.transactionPage(
      organizationId,
      organizationEndUserId,
      [
        ...windowOf(range),
        // P5: a purchase too small to earn a point gave the customer nothing to show.
        options.hideZeroEarns
          ? sql`not (${loyaltyTransactions.transactionType} = 'EARN' and ${loyaltyTransactions.pointsAmount} = 0)`
          : undefined,
      ],
      limit,
      cursor,
    );
  }

  /**
   * The organization's whole points history, newest first (OCT-334), narrowed by type, status,
   * member, the campaign that boosted it, the API key that wrote it (`credentialsWrites`) or the order number
   * (`receiptReference`, exact). `null` for a cursor that is not one of the organization's (or that member's)
   * transactions. The type and status filters do not apply to the cursor: a row that changed
   * status after it ended a page (a PENDING earn the worker confirmed) still anchors the next one.
   * `from` (included) and `to` (excluded) keep the rows created in that window.
   */
  async listTransactionPageByOrganization(
    organizationId: string,
    filters: {
      type?: (typeof loyaltyTransactions.$inferSelect)['transactionType'];
      status?: (typeof loyaltyTransactions.$inferSelect)['status'];
      memberId?: string;
      campaignId?: string;
      credentialId?: string;
      receiptReference?: string;
    } & TransactionWindow,
    limit: number,
    cursor?: string,
  ) {
    return this.transactionPage(
      organizationId,
      filters.memberId,
      [
        filters.type ? eq(loyaltyTransactions.transactionType, filters.type) : undefined,
        filters.status ? eq(loyaltyTransactions.status, filters.status) : undefined,
        filters.campaignId ? eq(loyaltyTransactions.campaignId, filters.campaignId) : undefined,
        filters.credentialId ? credentialsWrites(organizationId, filters.credentialId) : undefined,
        filters.receiptReference ? eq(loyaltyTransactions.receiptReference, filters.receiptReference) : undefined,
        ...windowOf(filters),
      ],
      limit,
      cursor,
    );
  }

  /** One of the organization's transactions, with what its ledger record is read from; null if not its. */
  async findTransactionWithLedger(organizationId: string, transactionId: string) {
    return withTenant(this.db, organizationId, async (tx) => {
      const [row] = await transactionsWithLedger(tx).where(
        and(eq(loyaltyTransactions.organizationId, organizationId), eq(loyaltyTransactions.id, transactionId)),
      );
      return row ?? null;
    });
  }

  /**
   * The organization's transactions among `ids`, with what their ledger record is read from: how
   * they stand now, for the request log and the audit log. Ids not its are left out.
   */
  async findTransactionsWithLedger(organizationId: string, ids: string[]) {
    if (!ids.length) return [];
    return withTenant(this.db, organizationId, (tx) =>
      transactionsWithLedger(tx).where(
        and(eq(loyaltyTransactions.organizationId, organizationId), inArray(loyaltyTransactions.id, ids)),
      ),
    );
  }

  /**
   * True while a durable command that changes this member's balance is still on its way to the
   * chain (PENDING, PROCESSING or UNKNOWN): an earn, a POS or paid voucher hold, a reversal mirror,
   * or a voucher claim not yet decided paid or free. Until it settles, the recorded balance and the
   * chain are not comparable. A voucher use or a free grant never changes the balance, so it does
   * not count. A claim is first recorded with `memberId` only, so both payload keys are matched.
   */
  async hasUnsettledChainWork(organizationId: string, organizationEndUserId: string): Promise<boolean> {
    return withTenant(this.db, organizationId, async (tx) => {
      const [row] = await tx
        .select({ id: operations.id })
        .from(operations)
        .where(
          and(
            eq(operations.tenantId, organizationId),
            inArray(operations.status, ['PENDING', 'PROCESSING', 'UNKNOWN']),
            inArray(operations.commandType, BALANCE_COMMAND_TYPES),
            or(
              sql`${operations.payload} ->> 'organizationEndUserId' = ${organizationEndUserId}`,
              sql`${operations.payload} ->> 'memberId' = ${organizationEndUserId}`,
            ),
          ),
        )
        .limit(1);
      return Boolean(row);
    });
  }

  private async transactionPage(
    organizationId: string,
    memberId: string | undefined,
    filters: (SQL | undefined)[],
    limit: number,
    cursor?: string,
  ) {
    return withTenant(this.db, organizationId, async (tx) => {
      // The cursor is checked against whose history this is, never against the filters.
      const owner = and(
        eq(loyaltyTransactions.organizationId, organizationId),
        memberId ? eq(loyaltyTransactions.organizationCustomerId, memberId) : undefined,
      );
      const scope = and(owner, ...filters);
      if (cursor) {
        const [anchor] = await tx
          .select({ id: loyaltyTransactions.id })
          .from(loyaltyTransactions)
          .where(and(owner, eq(loyaltyTransactions.id, cursor)));
        if (!anchor) return null;
      }
      const rows = await transactionsWithLedger(tx)
        .where(
          and(
            scope,
            cursor
              ? sql`(${loyaltyTransactions.createdAt}, ${loyaltyTransactions.id}) < (select a.created_at, a.id from ${loyaltyTransactions} a where a.id = ${cursor})`
              : undefined,
          ),
        )
        .orderBy(desc(loyaltyTransactions.createdAt), desc(loyaltyTransactions.id))
        .limit(limit + 1);
      const more = rows.length > limit;
      if (more) rows.pop();
      return { rows, nextCursor: more ? rows.at(-1)!.row.id : null };
    });
  }
}

/**
 * The durable command behind a transaction, found by its key (unique per tenant): a reversal's
 * chain mirror, or the command an earn or a redemption was accepted with (same idempotency key).
 */
export const commandOfTransaction = and(
  eq(operations.tenantId, loyaltyTransactions.organizationId),
  eq(
    operations.idempotencyKey,
    sql`case when ${loyaltyTransactions.transactionType} = 'REVERSAL' then ${REVERSAL_MIRROR_KEY_PREFIX} || ${loyaltyTransactions.id}::text else ${loyaltyTransactions.idempotencyKey} end`,
  ),
);

/** A command's progress, as `ledger-record` reads it. */
export const commandProgressColumns = {
  status: operations.status,
  suiTxDigest: operations.suiTxDigest,
  updatedAt: operations.updatedAt,
  confirmedAt: operations.confirmedAt,
  commandType: operations.commandType,
  createdAt: operations.createdAt,
  customerAskedAt: operations.customerAskedAt,
  digestRecordedAt: operations.digestRecordedAt,
  errorMessage: operations.errorMessage,
};

/**
 * Transactions with what their ledger record is read from (OCT-328): the chain transaction that
 * confirmed them, and their command (`commandOfTransaction`): a reversal's chain mirror, or what a
 * pending earn or redemption waits for.
 */
function transactionsWithLedger(tx: DrizzleDb) {
  return tx
    .select({
      row: loyaltyTransactions,
      digest: blockchainTransactions.digest,
      confirmedAt: blockchainTransactions.confirmedAt,
      command: commandProgressColumns,
    })
    .from(loyaltyTransactions)
    .leftJoin(blockchainTransactions, eq(blockchainTransactions.id, loyaltyTransactions.blockchainTransactionId))
    .leftJoin(operations, commandOfTransaction);
}

/**
 * The transactions one API key wrote, from the audit rows its calls left (actor `CREDENTIAL`):
 * those about a transaction (an earn, a redemption it opened, a reversal), and the points a voucher
 * claim of its took (the claim's row is about the copy, which names its transaction). Both read the
 * audit log's `(organization, actor)` index; the audit row of another organization never matches.
 */
function credentialsWrites(organizationId: string, credentialId: string): SQL {
  const byKey = and(
    eq(auditLog.organizationId, organizationId),
    eq(auditLog.actorType, 'CREDENTIAL'),
    eq(auditLog.actorId, credentialId),
  );
  return or(
    inArray(
      loyaltyTransactions.id,
      sql`(select ${auditLog.targetId}::uuid from ${auditLog} where ${and(byKey, eq(auditLog.targetType, 'loyalty_transaction'))})`,
    ),
    inArray(
      loyaltyTransactions.id,
      sql`(select ${voucherOwnerships.loyaltyTransactionId} from ${voucherOwnerships} where ${inArray(
        voucherOwnerships.id,
        sql`(select ${auditLog.targetId}::uuid from ${auditLog} where ${and(byKey, eq(auditLog.action, 'voucher.claim.accepted'))})`,
      )})`,
    ),
  )!;
}

/** A time window on `created_at`: `from` included, `to` excluded. */
export interface TransactionWindow {
  from?: Date;
  to?: Date;
}

function windowOf(range: TransactionWindow): (SQL | undefined)[] {
  return [
    range.from ? gte(loyaltyTransactions.createdAt, range.from) : undefined,
    range.to ? lt(loyaltyTransactions.createdAt, range.to) : undefined,
  ];
}
