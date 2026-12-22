import { Inject, Injectable } from '@nestjs/common';
import { and, count, desc, eq, inArray, ne, notInArray, sql, type AnyColumn, type SQL } from 'drizzle-orm';
import {
  MEMBER_DISPUTE_OPEN_LIMIT,
  type DisputeKind,
  type DisputeRejectReason,
  type DisputeResolution,
  type DisputeStatus,
} from '@octap/contracts';
import { DRIZZLE_DB, type DrizzleDb } from '../postgres.provider.js';
import { auditLog } from '../schema/audit.schema.js';
import { systemUsers } from '../schema/auth.schema.js';
import { loyaltyTransactions } from '../schema/credits.schema.js';
import { memberDisputes } from '../schema/disputes.schema.js';
import { organizationCustomers } from '../schema/members.schema.js';
import { organizations } from '../schema/organizations.schema.js';
import { voucherOwnerships, vouchers } from '../schema/rewards.schema.js';
import { unrecognisedActivities } from '../schema/unrecognised-activity.schema.js';
import { recordEvent } from './events.repository.js';

function isUniqueViolation(error: unknown): boolean {
  const e = error as { code?: string; cause?: { code?: string } } | null;
  return e?.code === '23505' || e?.cause?.code === '23505';
}

export type DisputeRow = typeof memberDisputes.$inferSelect;

/**
 * An order number as disputes compare it: its letters and digits, lower case. A member types "hd 0012"
 * or "HD0012" for the store's "HD-0012". Earns themselves still match exactly.
 */
export const orderKey = (value: AnyColumn | SQL | string): SQL =>
  sql`regexp_replace(lower(${value}), '[^[:alnum:]]', '', 'g')`;

/** An earn for an order that may still credit it: not failed, confirmed or reversed yet. */
const ON_THE_WAY = ['PENDING', 'AWAITING_BUDGET'] as const;

/** The earn (that didn't fail) holding an order number at a shop, matched as disputes do. */
async function findDisputedOrderEarn(db: DrizzleDb, organizationId: string, orderReference: string) {
  const [row] = await db
    .select({ id: loyaltyTransactions.id, receiptReference: loyaltyTransactions.receiptReference })
    .from(loyaltyTransactions)
    .where(
      and(
        eq(loyaltyTransactions.organizationId, organizationId),
        eq(loyaltyTransactions.transactionType, 'EARN'),
        eq(orderKey(loyaltyTransactions.receiptReference), orderKey(orderReference)),
        ne(loyaltyTransactions.status, 'FAILED'),
      ),
    )
    .limit(1);
  return row;
}

/** Why a member can't file a dispute. */
export type DisputeFileProblem =
  | 'NOT_MEMBER'
  | 'NO_SUBJECT'
  | 'NOT_DISPUTABLE'
  | 'ALREADY_RETURNED'
  | 'ALREADY_CREDITED'
  | 'ALREADY_OPEN'
  | 'LIMIT'
  | 'SHOP_NOT_ACTIVE';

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
  params: {
    organizationId: string;
    organizationCustomerId: string;
    orderReference: string;
    transactionId: string;
    /** The dispute the earn was sent from, which its sender closes itself (as the Owner who fixed it). */
    exceptDisputeId?: string;
  },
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
        eq(orderKey(memberDisputes.orderReference), orderKey(params.orderReference)),
        ...(params.exceptDisputeId ? [ne(memberDisputes.id, params.exceptDisputeId)] : []),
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

/**
 * The line was reversed, or the used voucher reissued, outside its dispute (the transactions page, the
 * API, a refund): the member's open dispute about it is fixed too, on the fix's own transaction. Runs
 * after a dispute's own fix closed that one, so it only finds the others.
 */
export async function closeDisputesFixedElsewhere(
  tx: DrizzleDb,
  organizationId: string,
  fixed: { transactionId: string; reversalId: string } | { voucherOwnershipId: string; newOwnershipId: string },
) {
  const open = await tx
    .select({ id: memberDisputes.id })
    .from(memberDisputes)
    .where(
      and(
        eq(memberDisputes.organizationId, organizationId),
        eq(memberDisputes.status, 'OPEN'),
        'transactionId' in fixed
          ? eq(memberDisputes.transactionId, fixed.transactionId)
          : eq(memberDisputes.voucherOwnershipId, fixed.voucherOwnershipId),
      ),
    );
  for (const { id } of open)
    await closeDispute(
      tx,
      organizationId,
      id,
      'transactionId' in fixed
        ? { status: 'RESOLVED', resolution: 'REVERSED', resultTransactionId: fixed.reversalId }
        : { status: 'RESOLVED', resolution: 'REISSUED', resultVoucherOwnershipId: fixed.newOwnershipId },
      { auditAlways: true },
    );
}

/** What OctaP holds about what a dispute is about, for the console to check before answering. */
export interface DisputeContext {
  transaction: {
    id: string;
    pointsAmount: number;
    status: (typeof loyaltyTransactions.$inferSelect)['status'];
    receiptReference: string | null;
    voucherTitle: string | null;
    createdAt: Date;
  } | null;
  voucher: {
    id: string;
    title: string;
    serialCode: string;
    status: (typeof voucherOwnerships.$inferSelect)['status'];
    redeemedAt: Date | null;
    reissuedOwnershipId: string | null;
  } | null;
  orderEarn: {
    transactionId: string;
    organizationEndUserId: string;
    memberName: string | null;
    sameMember: boolean;
    status: (typeof loyaltyTransactions.$inferSelect)['status'];
    pointsAmount: number;
    receiptReference: string;
    createdAt: Date;
  } | null;
  resultTransactionStatus: (typeof loyaltyTransactions.$inferSelect)['status'] | null;
  closedByName: string | null;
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
        // A paused or closed shop answers nobody: its staff can't act there (OCT-439, #19).
        const [shop] = await tx
          .select({ status: organizations.status })
          .from(organizations)
          .where(eq(organizations.id, membership.organizationId));
        if (shop?.status !== 'ACTIVE') throw new DisputeFileError('SHOP_NOT_ACTIVE');
        if (filing.transactionId) await this.requireDisputableTransaction(tx, membershipId, filing.transactionId);
        if (filing.voucherOwnershipId) await this.requireDisputableVoucher(tx, membershipId, filing.voucherOwnershipId);
        if (filing.orderReference) {
          await this.requireOrderNotEarned(tx, membershipId, filing.orderReference);
          await this.requireNoOpenOrderDispute(tx, membershipId, filing.orderReference);
        }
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
          eq(orderKey(loyaltyTransactions.receiptReference), orderKey(orderReference)),
          ne(loyaltyTransactions.status, 'FAILED'),
        ),
      )
      .limit(1);
    if (earn) throw new DisputeFileError('ALREADY_CREDITED');
  }

  /** One open dispute per order, "HD-1" and "hd 1" alike (the unique index only sees the exact text). */
  private async requireNoOpenOrderDispute(tx: DrizzleDb, membershipId: string, orderReference: string) {
    const [open] = await tx
      .select({ id: memberDisputes.id })
      .from(memberDisputes)
      .where(
        and(
          eq(memberDisputes.organizationCustomerId, membershipId),
          eq(memberDisputes.kind, 'NOT_CREDITED'),
          eq(memberDisputes.status, 'OPEN'),
          eq(orderKey(memberDisputes.orderReference), orderKey(orderReference)),
        ),
      )
      .limit(1);
    if (open) throw new DisputeFileError('ALREADY_OPEN');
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

  /** One of this customer's disputes at one shop; undefined when it, or the membership, isn't theirs. */
  async findForMember(endUserId: string, membershipId: string, disputeId: string): Promise<DisputeRow | undefined> {
    const [row] = await this.db
      .select({ dispute: memberDisputes })
      .from(memberDisputes)
      .innerJoin(organizationCustomers, eq(organizationCustomers.id, memberDisputes.organizationCustomerId))
      .where(
        and(
          eq(memberDisputes.id, disputeId),
          eq(memberDisputes.organizationCustomerId, membershipId),
          eq(organizationCustomers.customerId, endUserId),
        ),
      );
    return row?.dispute;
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

  /**
   * Records the earn the Owner sent from a dispute, which stays open until that earn is confirmed. A
   * later one replaces it: a second earn for the order is refused, so it only follows one that failed.
   */
  async noteCreditSent(organizationId: string, disputeId: string, transactionId: string) {
    await this.db
      .update(memberDisputes)
      .set({ resultTransactionId: transactionId, updatedAt: new Date() })
      .where(
        and(
          eq(memberDisputes.id, disputeId),
          eq(memberDisputes.organizationId, organizationId),
          eq(memberDisputes.status, 'OPEN'),
        ),
      );
  }

  /** The earn holding a disputed order number at the shop, case, spaces and punctuation ignored. */
  orderEarn(organizationId: string, orderReference: string) {
    return findDisputedOrderEarn(this.db, organizationId, orderReference);
  }

  /**
   * A not-credited dispute's order has points on their way to its member (an earn pending or waiting
   * for budget, sent from the dispute or by the store): it closes itself when they are confirmed, so
   * nobody rejects or resolves it meanwhile. On the closing transaction, with the dispute locked.
   */
  async pointsOnTheWay(tx: DrizzleDb, organizationId: string, disputeId: string): Promise<boolean> {
    const dispute = await this.lock(tx, organizationId, disputeId);
    if (!dispute || dispute.kind !== 'NOT_CREDITED' || !dispute.orderReference) return false;
    const [earn] = await tx
      .select({ id: loyaltyTransactions.id })
      .from(loyaltyTransactions)
      .where(
        and(
          eq(loyaltyTransactions.organizationCustomerId, dispute.organizationCustomerId),
          eq(loyaltyTransactions.transactionType, 'EARN'),
          eq(orderKey(loyaltyTransactions.receiptReference), orderKey(dispute.orderReference)),
          inArray(loyaltyTransactions.status, [...ON_THE_WAY]),
        ),
      )
      .limit(1);
    return !!earn;
  }

  /** What OctaP holds about each dispute's line, voucher or order, read in a few queries for the list. */
  async context(organizationId: string, rows: DisputeRow[]): Promise<Map<string, DisputeContext>> {
    const ids = <K extends keyof DisputeRow>(key: K) =>
      [...new Set(rows.map((row) => row[key]).filter((v): v is NonNullable<DisputeRow[K]> => !!v))] as string[];
    const transactionIds = [...new Set([...ids('transactionId'), ...ids('resultTransactionId')])];
    const copyIds = ids('voucherOwnershipId');
    const closerIds = ids('closedById');
    const orders = rows.filter((row) => row.kind === 'NOT_CREDITED' && row.orderReference);

    const lines = transactionIds.length
      ? await this.db
          .select({
            id: loyaltyTransactions.id,
            pointsAmount: loyaltyTransactions.pointsAmount,
            status: loyaltyTransactions.status,
            receiptReference: loyaltyTransactions.receiptReference,
            createdAt: loyaltyTransactions.createdAt,
            voucherTitle: vouchers.title,
          })
          .from(loyaltyTransactions)
          .leftJoin(voucherOwnerships, eq(voucherOwnerships.loyaltyTransactionId, loyaltyTransactions.id))
          .leftJoin(vouchers, eq(vouchers.id, voucherOwnerships.voucherId))
          .where(
            and(
              eq(loyaltyTransactions.organizationId, organizationId),
              inArray(loyaltyTransactions.id, transactionIds),
            ),
          )
      : [];
    const copies = copyIds.length
      ? await this.db
          .select({
            id: voucherOwnerships.id,
            title: vouchers.title,
            serialCode: voucherOwnerships.serialCode,
            status: voucherOwnerships.status,
            redeemedAt: voucherOwnerships.redeemedAt,
          })
          .from(voucherOwnerships)
          .innerJoin(vouchers, eq(vouchers.id, voucherOwnerships.voucherId))
          .where(and(eq(vouchers.organizationId, organizationId), inArray(voucherOwnerships.id, copyIds)))
      : [];
    const replacements = copyIds.length
      ? await this.db
          .select({ id: voucherOwnerships.id, from: voucherOwnerships.reissuedFromOwnershipId })
          .from(voucherOwnerships)
          .where(
            and(
              inArray(voucherOwnerships.reissuedFromOwnershipId, copyIds),
              notInArray(voucherOwnerships.status, ['CANCELLED']),
            ),
          )
      : [];
    const earns = orders.length
      ? await this.db
          .select({
            transactionId: loyaltyTransactions.id,
            organizationEndUserId: loyaltyTransactions.organizationCustomerId,
            memberName: organizationCustomers.displayName,
            status: loyaltyTransactions.status,
            pointsAmount: loyaltyTransactions.pointsAmount,
            receiptReference: loyaltyTransactions.receiptReference,
            createdAt: loyaltyTransactions.createdAt,
            key: orderKey(loyaltyTransactions.receiptReference).mapWith(String),
          })
          .from(loyaltyTransactions)
          .innerJoin(organizationCustomers, eq(organizationCustomers.id, loyaltyTransactions.organizationCustomerId))
          .where(
            and(
              eq(loyaltyTransactions.organizationId, organizationId),
              eq(loyaltyTransactions.transactionType, 'EARN'),
              ne(loyaltyTransactions.status, 'FAILED'),
              inArray(
                orderKey(loyaltyTransactions.receiptReference),
                orders.map((row) => orderKey(row.orderReference!)),
              ),
            ),
          )
          .orderBy(desc(loyaltyTransactions.createdAt))
      : [];
    // The disputes' own keys from the same SQL as the earns', so both sides normalise one way.
    const keys = orders.length
      ? await this.db
          .select({ id: memberDisputes.id, key: orderKey(memberDisputes.orderReference).mapWith(String) })
          .from(memberDisputes)
          .where(
            inArray(
              memberDisputes.id,
              orders.map((row) => row.id),
            ),
          )
      : [];
    const keyOf = new Map(keys.map((row) => [row.id, row.key]));
    const closers = closerIds.length
      ? await this.db
          .select({ id: systemUsers.id, fullName: systemUsers.fullName })
          .from(systemUsers)
          .where(inArray(systemUsers.id, closerIds))
      : [];

    const lineOf = new Map(lines.map((line) => [line.id, line]));
    const copyOf = new Map(copies.map((copy) => [copy.id, copy]));
    const replacementOf = new Map(replacements.map((copy) => [copy.from!, copy.id]));
    const nameOf = new Map(closers.map((user) => [user.id, user.fullName]));
    const context = new Map<string, DisputeContext>();
    for (const row of rows) {
      const line = row.transactionId ? lineOf.get(row.transactionId) : undefined;
      const copy = row.voucherOwnershipId ? copyOf.get(row.voucherOwnershipId) : undefined;
      // Several earns may share a key ("HD-1", "hd-1"): the member's own first, else the newest.
      const matching =
        row.kind === 'NOT_CREDITED' && row.orderReference ? earns.filter((earn) => earn.key === keyOf.get(row.id)) : [];
      const earn =
        matching.find((candidate) => candidate.organizationEndUserId === row.organizationCustomerId) ?? matching[0];
      context.set(row.id, {
        transaction: line
          ? {
              id: line.id,
              pointsAmount: Number(line.pointsAmount),
              status: line.status,
              receiptReference: line.receiptReference,
              voucherTitle: line.voucherTitle ?? null,
              createdAt: line.createdAt,
            }
          : null,
        voucher: copy
          ? {
              id: copy.id,
              title: copy.title,
              serialCode: copy.serialCode,
              status: copy.status,
              redeemedAt: copy.redeemedAt,
              reissuedOwnershipId: replacementOf.get(copy.id) ?? null,
            }
          : null,
        orderEarn: earn
          ? {
              transactionId: earn.transactionId,
              organizationEndUserId: earn.organizationEndUserId,
              memberName: earn.memberName,
              sameMember: earn.organizationEndUserId === row.organizationCustomerId,
              status: earn.status,
              pointsAmount: Number(earn.pointsAmount),
              receiptReference: earn.receiptReference ?? '',
              createdAt: earn.createdAt,
            }
          : null,
        resultTransactionStatus: row.resultTransactionId ? (lineOf.get(row.resultTransactionId)?.status ?? null) : null,
        closedByName: row.closedById ? (nameOf.get(row.closedById) ?? null) : null,
      });
    }
    return context;
  }
}
