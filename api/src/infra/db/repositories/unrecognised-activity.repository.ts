import { Inject, Injectable } from '@nestjs/common';
import { and, asc, eq, lte, or, sql } from 'drizzle-orm';
import { DRIZZLE_DB, type DrizzleDb } from '../postgres.provider.js';
import { withTenant } from '../rls.js';
import { creditOwnerships, loyaltyTransactions } from '../schema/credits.schema.js';
import { operations } from '../schema/operations.schema.js';
import { unrecognisedActivities, type UnrecognisedActivityKind } from '../schema/unrecognised-activity.schema.js';
import { consumeBuckets, lockOwnership } from './credits.repository.js';
import { recordEvent } from './events.repository.js';
import { VOUCHER_USE_COMMAND_TYPE } from './rewards.repository.js';

export type UnrecognisedActivity = typeof unrecognisedActivities.$inferSelect;

/** What the indexer saw, for one event on one of this deployment's accounts. */
export interface UnrecognisedSighting {
  organizationId: string;
  organizationEndUserId: string;
  kind: UnrecognisedActivityKind;
  digest: string;
  eventIndex: number;
  reference: string;
  pointsAmount: number;
  voucherOwnershipId: string | null;
  sender: string;
  /** Who paid its gas, from the transaction itself. */
  gasOwner: string | null;
}

/** How long a claimed row stays the worker's before another may try it. */
const REFUND_LEASE_MS = 5 * 60 * 1000;

/**
 * Activity on a customer's account that OctaP never prepared (T-L2): recorded by the indexer, given
 * back by `UnrecognisedRefundProcessor`. Rows of this table are written on the connection's own
 * role (the indexer's page transaction, the worker); the member's ledger lines go through the
 * organization's tenant context like every other ledger write.
 */
@Injectable()
export class UnrecognisedActivityRepository {
  constructor(@Inject(DRIZZLE_DB) private readonly db: DrizzleDb) {}

  /**
   * Whether OctaP prepared a use of this voucher copy, in any state: a use command names it. A use
   * that lands after OctaP gave up on it is still OctaP's, not unrecognised.
   */
  async isPreparedUse(tx: DrizzleDb, organizationId: string, voucherOwnershipId: string): Promise<boolean> {
    const [found] = await tx
      .select({ id: operations.id })
      .from(operations)
      .where(
        and(
          eq(operations.tenantId, organizationId),
          eq(operations.commandType, VOUCHER_USE_COMMAND_TYPE),
          or(
            sql`${operations.payload} ->> 'voucherOwnershipId' = ${voucherOwnershipId}`,
            sql`${operations.payload} -> 'voucherOwnershipIds' ? ${voucherOwnershipId}`,
          ),
        ),
      )
      .limit(1);
    return Boolean(found);
  }

  /**
   * Records it on the indexer's page transaction, once per on-chain event: a replayed page finds
   * the row and changes nothing. A spend or claim also takes the points off the recorded balance
   * as the chain did (nearest expiry first), as a confirmed negative ADJUSTMENT line. The business is told
   * (`activity.unrecognised`, audited). Returns null when the event was already recorded.
   */
  async record(tx: DrizzleDb, sighting: UnrecognisedSighting): Promise<UnrecognisedActivity | null> {
    const [activity] = await tx
      .insert(unrecognisedActivities)
      .values({
        organizationId: sighting.organizationId,
        organizationCustomerId: sighting.organizationEndUserId,
        kind: sighting.kind,
        digest: sighting.digest,
        eventIndex: sighting.eventIndex,
        reference: sighting.reference,
        pointsAmount: sighting.pointsAmount,
        voucherOwnershipId: sighting.voucherOwnershipId,
        sender: sighting.sender,
        gasOwner: sighting.gasOwner,
      })
      .onConflictDoNothing({ target: [unrecognisedActivities.digest, unrecognisedActivities.eventIndex] })
      .returning();
    if (!activity) return null;

    const takenTransactionId =
      activity.kind === 'USE'
        ? null
        : await withTenant(tx, activity.organizationId, async (ttx) => {
            const ownership = await lockOwnership(ttx, activity.organizationCustomerId);
            if (!ownership) throw new Error(`No credit ownership for member ${activity.organizationCustomerId}`);
            await consumeBuckets(ttx, ownership.id, activity.pointsAmount);
            await ttx
              .update(creditOwnerships)
              .set({
                confirmedBalance: Number(ownership.confirmedBalance) - activity.pointsAmount,
                updatedAt: new Date(),
              })
              .where(eq(creditOwnerships.id, ownership.id));
            const [taken] = await ttx
              .insert(loyaltyTransactions)
              .values({
                organizationId: activity.organizationId,
                organizationCustomerId: activity.organizationCustomerId,
                transactionType: 'ADJUSTMENT',
                // An adjustment carries its sign: these points left the balance.
                pointsAmount: -activity.pointsAmount,
                idempotencyKey: `unrecognised:${activity.id}:taken`,
                status: 'CONFIRMED',
                metadata: { unrecognised: 'TAKEN', unrecognisedActivityId: activity.id, digest: activity.digest },
              })
              .returning({ id: loyaltyTransactions.id });
            return taken.id;
          });

    await withTenant(tx, activity.organizationId, (ttx) =>
      recordEvent(
        ttx,
        {
          organizationId: activity.organizationId,
          type: 'activity.unrecognised',
          payload: {
            unrecognisedActivityId: activity.id,
            kind: activity.kind,
            organizationEndUserId: activity.organizationCustomerId,
            pointsAmount: activity.pointsAmount,
            voucherOwnershipId: activity.voucherOwnershipId,
            digest: activity.digest,
            sender: activity.sender,
            gasOwner: activity.gasOwner,
          },
        },
        { audit: 'always' },
      ),
    );
    if (!takenTransactionId) return activity;
    const [updated] = await tx
      .update(unrecognisedActivities)
      .set({ takenTransactionId })
      .where(eq(unrecognisedActivities.id, activity.id))
      .returning();
    return updated;
  }

  /**
   * Claims refunds that are due, and leases them: a claimed row is not due again for
   * `REFUND_LEASE_MS`, so a second worker skips it and a crashed one's rows come back on their own.
   * Retrying is safe because the chain refuses a second refund of the same thing.
   */
  async claimDue(now: Date, limit: number): Promise<UnrecognisedActivity[]> {
    const due = await this.db
      .select({ id: unrecognisedActivities.id })
      .from(unrecognisedActivities)
      .where(
        and(eq(unrecognisedActivities.refundStatus, 'PENDING'), lte(unrecognisedActivities.refundNextAttemptAt, now)),
      )
      .orderBy(asc(unrecognisedActivities.refundNextAttemptAt))
      .limit(limit);
    const claimed: UnrecognisedActivity[] = [];
    for (const { id } of due) {
      const [row] = await this.db
        .update(unrecognisedActivities)
        .set({
          refundAttempts: sql`${unrecognisedActivities.refundAttempts} + 1`,
          refundNextAttemptAt: new Date(now.getTime() + REFUND_LEASE_MS),
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(unrecognisedActivities.id, id),
            eq(unrecognisedActivities.refundStatus, 'PENDING'),
            lte(unrecognisedActivities.refundNextAttemptAt, now),
          ),
        )
        .returning();
      if (row) claimed.push(row);
    }
    return claimed;
  }

  /**
   * The points are back on the chain (or the chain shows they already were, `digest` null): the
   * recorded balance follows, as a confirmed ADJUSTMENT with no bucket, since the chain returns them
   * as `non_expiring`. Once only: a row already DONE is left alone.
   */
  async completePointsRefund(id: string, digest: string | null): Promise<boolean> {
    return this.db.transaction(async (tx) => {
      const [activity] = await tx
        .select()
        .from(unrecognisedActivities)
        .where(eq(unrecognisedActivities.id, id))
        .for('update');
      if (!activity || activity.refundStatus === 'DONE' || activity.refundTransactionId) return false;
      const refundTransactionId = await withTenant(tx, activity.organizationId, async (ttx) => {
        const ownership = await lockOwnership(ttx, activity.organizationCustomerId);
        if (!ownership) throw new Error(`No credit ownership for member ${activity.organizationCustomerId}`);
        await ttx
          .update(creditOwnerships)
          .set({ confirmedBalance: Number(ownership.confirmedBalance) + activity.pointsAmount, updatedAt: new Date() })
          .where(eq(creditOwnerships.id, ownership.id));
        const [returned] = await ttx
          .insert(loyaltyTransactions)
          .values({
            organizationId: activity.organizationId,
            organizationCustomerId: activity.organizationCustomerId,
            transactionType: 'ADJUSTMENT',
            pointsAmount: activity.pointsAmount,
            idempotencyKey: `unrecognised:${activity.id}:returned`,
            status: 'CONFIRMED',
            metadata: { unrecognised: 'RETURNED', unrecognisedActivityId: activity.id, digest },
          })
          .returning({ id: loyaltyTransactions.id });
        return returned.id;
      });
      await tx
        .update(unrecognisedActivities)
        .set({
          refundStatus: 'DONE',
          refundDigest: digest,
          refundTransactionId,
          refundError: null,
          refundedAt: new Date(),
          updatedAt: new Date(),
        })
        .where(eq(unrecognisedActivities.id, id));
      return true;
    });
  }

  /** The member's on-chain account, which the refund is sent to. */
  async creditAccountId(organizationEndUserId: string): Promise<string | null> {
    const [row] = await this.db
      .select({ id: creditOwnerships.suiCreditAccountId })
      .from(creditOwnerships)
      .where(eq(creditOwnerships.organizationCustomerId, organizationEndUserId));
    return row?.id ?? null;
  }

  /** The used voucher was replaced. */
  async completeReplacement(id: string, replacementOwnershipId: string): Promise<void> {
    await this.db
      .update(unrecognisedActivities)
      .set({
        refundStatus: 'DONE',
        replacementOwnershipId,
        refundError: null,
        refundedAt: new Date(),
        updatedAt: new Date(),
      })
      .where(and(eq(unrecognisedActivities.id, id), eq(unrecognisedActivities.refundStatus, 'PENDING')));
  }

  /**
   * This attempt failed: try again after `retryAt`, or give up (FAILED) when `final`. The row stays
   * for a System Admin either way.
   */
  async failAttempt(id: string, error: string, retryAt: Date, final: boolean): Promise<void> {
    await this.db
      .update(unrecognisedActivities)
      .set({
        refundStatus: final ? 'FAILED' : 'PENDING',
        refundError: error,
        refundNextAttemptAt: retryAt,
        updatedAt: new Date(),
      })
      .where(and(eq(unrecognisedActivities.id, id), eq(unrecognisedActivities.refundStatus, 'PENDING')));
  }
}
