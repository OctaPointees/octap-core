import { Inject, Injectable } from '@nestjs/common';
import { and, count, desc, eq, inArray, isNull, ne } from 'drizzle-orm';
import {
  MEMBER_DISPUTE_OPEN_LIMIT,
  type DisputeKind,
  type DisputeRejectReason,
  type DisputeResolution,
  type DisputeStatus,
} from '@octap/contracts';
import { DRIZZLE_DB, type DrizzleDb } from '../postgres.provider.js';
import { auditLog } from '../schema/audit.schema.js';
import { loyaltyTransactions } from '../schema/credits.schema.js';
import { memberDisputes } from '../schema/disputes.schema.js';
import { organizationCustomers } from '../schema/members.schema.js';
import { voucherOwnerships } from '../schema/rewards.schema.js';
import { unrecognisedActivities } from '../schema/unrecognised-activity.schema.js';
import { recordEvent } from './events.repository.js';

function isUniqueViolation(error: unknown): boolean {
  const e = error as { code?: string; cause?: { code?: string } } | null;
  return e?.code === '23505' || e?.cause?.code === '23505';
}

export type DisputeRow = typeof memberDisputes.$inferSelect;

/** Why a member can't file a dispute. */
export type DisputeFileProblem =
  'NOT_MEMBER' | 'NO_SUBJECT' | 'NOT_DISPUTABLE' | 'ALREADY_RETURNED' | 'ALREADY_CREDITED' | 'ALREADY_OPEN' | 'LIMIT';

export class DisputeFileError extends Error {
  constructor(readonly problem: DisputeFileProblem) {
    super(problem);
  }
}

export interface DisputeFiling {
  kind: DisputeKind;
  transactionId?: string;
  voucherOwnershipId?: string;
  orderReference?: string;
  purchasedOn?: string;
  purchaseAmount?: number;
  note?: string;
}

export interface DisputeClosing {
  status: Exclude<DisputeStatus, 'OPEN'>;
  resolution?: DisputeResolution;
  rejectReason?: DisputeRejectReason;
  rejectNote?: string | null;
  resolveNote?: string | null;
  resultTransactionId?: string | null;
  resultVoucherOwnershipId?: string | null;
  closedById?: string | null;
}

const openedPayload = (row: DisputeRow) => ({
  disputeId: row.id,
  organizationEndUserId: row.organizationCustomerId,
  kind: row.kind,
  transactionId: row.transactionId,
  voucherOwnershipId: row.voucherOwnershipId,
  orderReference: row.orderReference,
  purchasedOn: row.purchasedOn,
  purchaseAmount: row.purchaseAmount,
});

/**
 * Closes one open dispute on the caller's transaction and queues `member.dispute.resolved`. Undefined
 * when it is no longer open (someone else closed it first).
 */
export async function closeDispute(
  tx: DrizzleDb,
  organizationId: string,
  disputeId: string,
  closing: DisputeClosing,
  options: { auditAlways?: boolean } = {},
): Promise<DisputeRow | undefined> {
  const [row] = await tx
    .update(memberDisputes)
    .set({
      status: closing.status,
      resolution: closing.resolution ?? null,
      rejectReason: closing.rejectReason ?? null,
      rejectNote: closing.rejectNote ?? null,
      resolveNote: closing.resolveNote ?? null,
      ...(closing.resultTransactionId !== undefined ? { resultTransactionId: closing.resultTransactionId } : {}),
      ...(closing.resultVoucherOwnershipId !== undefined
        ? { resultVoucherOwnershipId: closing.resultVoucherOwnershipId }
        : {}),
      closedById: closing.closedById ?? null,
      closedAt: new Date(),
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(memberDisputes.id, disputeId),
        eq(memberDisputes.organizationId, organizationId),
        eq(memberDisputes.status, 'OPEN'),
      ),
    )
    .returning();
  if (!row) return undefined;
  await recordEvent(
    tx,
    {
      organizationId,
      type: 'member.dispute.resolved',
      payload: {
        disputeId: row.id,
        organizationEndUserId: row.organizationCustomerId,
        kind: row.kind,
        status: closing.status,
        resolution: row.resolution,
        rejectReason: row.rejectReason,
        resultTransactionId: row.resultTransactionId,
        resultVoucherOwnershipId: row.resultVoucherOwnershipId,
      },
    },
    options.auditAlways ? { audit: 'always' } : {},
  );
  return row;
}

/**
 * An earn for an order was confirmed: the member's open `NOT_CREDITED` disputes for that order are
 * fixed, whoever sent it (the store re-sending it, or the Owner from the dispute). On the confirm's
 * own transaction, so they close with it or not at all.
 */
export async function closeCreditedDisputes(
  tx: DrizzleDb,
  params: { organizationId: string; organizationCustomerId: string; orderReference: string; transactionId: string },
) {
  const open = await tx
    .select({ id: memberDisputes.id })
    .from(memberDisputes)
    .where(
      and(
        eq(memberDisputes.organizationId, params.organizationId),
        eq(memberDisputes.organizationCustomerId, params.organizationCustomerId),
        eq(memberDisputes.kind, 'NOT_CREDITED'),
        eq(memberDisputes.status, 'OPEN'),
        eq(memberDisputes.orderReference, params.orderReference),
      ),
    );
  for (const { id } of open)
    await closeDispute(
      tx,
      params.organizationId,
      id,
      { status: 'RESOLVED', resolution: 'CREDITED', resultTransactionId: params.transactionId },
      { auditAlways: true },
    );
}

@Injectable()
export class DisputesRepository {
  constructor(@Inject(DRIZZLE_DB) private readonly db: DrizzleDb) {}

  /** The membership, when it is this customer's. */
  private async membership(tx: DrizzleDb, endUserId: string, membershipId: string) {
    const [row] = await tx
      .select({ organizationId: organizationCustomers.organizationId })
      .from(organizationCustomers)
      .where(and(eq(organizationCustomers.id, membershipId), eq(organizationCustomers.customerId, endUserId)))
      // Not FOR UPDATE: that waits on, and can deadlock with, the key-share locks this member's earns
      // take on the row. Enough to queue two filings by one member behind each other.
      .for('no key update');
    return row;
  }

  /**
   * Files a member's dispute: checks the line is theirs and can be disputed, the open limit, and one
   * open per line or order (the partial unique indexes decide a race). Queues `member.dispute.opened`
   * and audits it as the member.
   */
  async file(endUserId: string, membershipId: string, filing: DisputeFiling): Promise<DisputeRow> {
    try {
      return await this.db.transaction(async (tx) => {
        // Locked, so two filings by one member count their open disputes one after the other.
        const membership = await this.membership(tx, endUserId, membershipId);
        if (!membership) throw new DisputeFileError('NOT_MEMBER');
        if (filing.transactionId) await this.requireDisputableTransaction(tx, membershipId, filing.transactionId);
        if (filing.voucherOwnershipId) await this.requireDisputableVoucher(tx, membershipId, filing.voucherOwnershipId);
        if (filing.orderReference) await this.requireOrderNotEarned(tx, membershipId, filing.orderReference);
        const [open] = await tx
          .select({ n: count() })
          .from(memberDisputes)
          .where(and(eq(memberDisputes.organizationCustomerId, membershipId), eq(memberDisputes.status, 'OPEN')));
        if (Number(open?.n ?? 0) >= MEMBER_DISPUTE_OPEN_LIMIT) throw new DisputeFileError('LIMIT');
        const [row] = await tx
          .insert(memberDisputes)
          .values({
            organizationId: membership.organizationId,
            organizationCustomerId: membershipId,
            kind: filing.kind,
            transactionId: filing.transactionId ?? null,
            voucherOwnershipId: filing.voucherOwnershipId ?? null,
            orderReference: filing.orderReference ?? null,
            purchasedOn: filing.purchasedOn ?? null,
            purchaseAmount: filing.purchaseAmount ?? null,
            note: filing.note ?? null,
          })
          .returning();
        await recordEvent(
          tx,
          { organizationId: membership.organizationId, type: 'member.dispute.opened', payload: openedPayload(row!) },
          { audit: 'own' },
        );
        await tx.insert(auditLog).values({
          organizationId: membership.organizationId,
          actorType: 'MEMBER',
          actorId: membershipId,
          action: 'member.dispute.opened',
          targetType: 'member',
          targetId: membershipId,
          changes: { disputeId: row!.id, kind: row!.kind },
        });
        return row!;
      });
    } catch (error) {
      if (isUniqueViolation(error)) throw new DisputeFileError('ALREADY_OPEN');
      throw error;
    }
  }

  /** A confirmed spend or paid claim of this member's that nothing reversed yet. */
  private async requireDisputableTransaction(tx: DrizzleDb, membershipId: string, transactionId: string) {
    const [line] = await tx
      .select({ type: loyaltyTransactions.transactionType, status: loyaltyTransactions.status })
      .from(loyaltyTransactions)
      .where(
        and(eq(loyaltyTransactions.id, transactionId), eq(loyaltyTransactions.organizationCustomerId, membershipId)),
      );
    if (!line) throw new DisputeFileError('NO_SUBJECT');
    if (line.type !== 'REDEEM' || line.status !== 'CONFIRMED') throw new DisputeFileError('NOT_DISPUTABLE');
    const [reversal] = await tx
      .select({ id: loyaltyTransactions.id })
      .from(loyaltyTransactions)
      .where(
        and(eq(loyaltyTransactions.reversesTransactionId, transactionId), ne(loyaltyTransactions.status, 'FAILED')),
      );
    if (reversal) throw new DisputeFileError('ALREADY_RETURNED');
  }

  /** An order this member already earned on (an earn that didn't fail) is not "not credited". */
  private async requireOrderNotEarned(tx: DrizzleDb, membershipId: string, orderReference: string) {
    const [earn] = await tx
      .select({ id: loyaltyTransactions.id })
      .from(loyaltyTransactions)
      .where(
        and(
          eq(loyaltyTransactions.organizationCustomerId, membershipId),
          eq(loyaltyTransactions.transactionType, 'EARN'),
          eq(loyaltyTransactions.receiptReference, orderReference),
          ne(loyaltyTransactions.status, 'FAILED'),
        ),
      )
      .limit(1);
    if (earn) throw new DisputeFileError('ALREADY_CREDITED');
  }

  /** A used voucher of this member's that has no replacement yet (a reissue, or OctaP's own after T-L2). */
  private async requireDisputableVoucher(tx: DrizzleDb, membershipId: string, voucherOwnershipId: string) {
    const [copy] = await tx
      .select({ status: voucherOwnerships.status, reissuedFrom: voucherOwnerships.reissuedFromOwnershipId })
      .from(voucherOwnerships)
      .where(
        and(eq(voucherOwnerships.id, voucherOwnershipId), eq(voucherOwnerships.organizationCustomerId, membershipId)),
      );
    if (!copy) throw new DisputeFileError('NO_SUBJECT');
    // A copy that is itself a reissue can't be reissued again, so it isn't disputed either.
    if (copy.status !== 'REDEEMED' || copy.reissuedFrom) throw new DisputeFileError('NOT_DISPUTABLE');
    const [replacement] = await tx
      .select({ id: voucherOwnerships.id })
      .from(voucherOwnerships)
      .where(
        and(
          eq(voucherOwnerships.reissuedFromOwnershipId, voucherOwnershipId),
          ne(voucherOwnerships.status, 'CANCELLED'),
        ),
      );
    if (replacement) throw new DisputeFileError('ALREADY_RETURNED');
    // OctaP is already replacing it after activity it didn't prepare (T-L2), or did.
    const [unrecognised] = await tx
      .select({ id: unrecognisedActivities.id })
      .from(unrecognisedActivities)
      .where(
        and(
          eq(unrecognisedActivities.voucherOwnershipId, voucherOwnershipId),
          inArray(unrecognisedActivities.refundStatus, ['PENDING', 'DONE']),
        ),
      )
      .limit(1);
    if (unrecognised) throw new DisputeFileError('ALREADY_RETURNED');
  }

  /** This customer's disputes at one shop, newest first; undefined when the membership isn't theirs. */
  async forMember(endUserId: string, membershipId: string): Promise<DisputeRow[] | undefined> {
    const [membership] = await this.db
      .select({ id: organizationCustomers.id })
      .from(organizationCustomers)
      .where(and(eq(organizationCustomers.id, membershipId), eq(organizationCustomers.customerId, endUserId)));
    if (!membership) return undefined;
    return this.db
      .select()
      .from(memberDisputes)
      .where(eq(memberDisputes.organizationCustomerId, membershipId))
      .orderBy(desc(memberDisputes.createdAt))
      .limit(100);
  }

  /** The organization's disputes, newest first, on the caller's access-checked transaction. */
  async forOrganization(tx: DrizzleDb, organizationId: string, statuses: DisputeStatus[]) {
    return tx
      .select({ dispute: memberDisputes, memberName: organizationCustomers.displayName })
      .from(memberDisputes)
      .innerJoin(organizationCustomers, eq(organizationCustomers.id, memberDisputes.organizationCustomerId))
      .where(and(eq(memberDisputes.organizationId, organizationId), inArray(memberDisputes.status, statuses)))
      .orderBy(desc(memberDisputes.createdAt))
      .limit(200);
  }

  /** One of the organization's disputes with its member's name. */
  async find(organizationId: string, disputeId: string) {
    const [row] = await this.db
      .select({ dispute: memberDisputes, memberName: organizationCustomers.displayName })
      .from(memberDisputes)
      .innerJoin(organizationCustomers, eq(organizationCustomers.id, memberDisputes.organizationCustomerId))
      .where(and(eq(memberDisputes.id, disputeId), eq(memberDisputes.organizationId, organizationId)));
    return row;
  }

  /** One of the organization's disputes, locked, on the caller's transaction. */
  async lock(tx: DrizzleDb, organizationId: string, disputeId: string): Promise<DisputeRow | undefined> {
    const [row] = await tx
      .select()
      .from(memberDisputes)
      .where(and(eq(memberDisputes.id, disputeId), eq(memberDisputes.organizationId, organizationId)))
      .for('update');
    return row;
  }

  /** Records the earn the Owner sent from a dispute, which stays open until that earn is confirmed. */
  async noteCreditSent(organizationId: string, disputeId: string, transactionId: string) {
    await this.db
      .update(memberDisputes)
      .set({ resultTransactionId: transactionId, updatedAt: new Date() })
      .where(
        and(
          eq(memberDisputes.id, disputeId),
          eq(memberDisputes.organizationId, organizationId),
          eq(memberDisputes.status, 'OPEN'),
          isNull(memberDisputes.resultTransactionId),
        ),
      );
  }
}
