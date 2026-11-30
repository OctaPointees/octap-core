import { Inject, Injectable, Logger } from '@nestjs/common';
import { and, asc, desc, eq, isNull, lt, ne, or, type SQL } from 'drizzle-orm';
import type {
  LicensePaymentNeedsAttentionEventData,
  LicensePurchasedEventData,
  PaymentTransferStatus,
  PaymentUnmatchedReason,
} from '@octap/contracts';
import { LICENSE_PAYMENT_CODE_PREFIX } from '@octap/contracts';
import { DRIZZLE_DB, type DrizzleDb } from '../postgres.provider.js';
import { licenseOrders, paymentTransferActions, paymentTransfers } from '../schema/licensing.schema.js';
import { organizations } from '../schema/organizations.schema.js';
import { withTenant } from '../rls.js';
import { recordAudit } from './audit.repository.js';
import { recordEvent } from './events.repository.js';
import { isExpired } from './license-orders.repository.js';
import { renewLicenseIn } from './licenses.repository.js';

export type PaymentTransfer = typeof paymentTransfers.$inferSelect;
export type PaymentTransferActionRow = typeof paymentTransferActions.$inferSelect;
type LicenseOrder = typeof licenseOrders.$inferSelect;

/** What SePay's webhook sends for one transfer, checked: the fields processing relies on. */
export interface SepayTransfer {
  id: number;
  gateway: string;
  transactionDate: string;
  accountNumber: string;
  code: string | null;
  content: string;
  transferType: 'in' | 'out';
  transferAmount: number;
  referenceCode: string | null;
}

/** One transfer as SePay's API lists it (`SepayApiClient`), the fields reconciliation records. */
export interface SepayListedTransfer {
  id: string;
  transactionDate: string;
  accountNumber: string;
  transferType: 'in' | 'out';
  amountVnd: number;
  content: string;
  referenceCode: string | null;
  code: string | null;
  gateway: string;
}

/** A transfer about to be recorded, from either source. */
type IncomingTransfer = Omit<
  typeof paymentTransfers.$inferInsert,
  'id' | 'status' | 'reason' | 'organizationId' | 'orderId' | 'overpaidVnd' | 'refundedVnd' | 'receivedAt' | 'raw'
>;

/** A System Admin's action that can't be done: the service turns `kind` into 404, 409 or 400. */
export class PaymentTransferActionError extends Error {
  constructor(
    readonly kind: 'NOT_FOUND' | 'CONFLICT' | 'INVALID',
    message: string,
  ) {
    super(message);
  }
}

/** The event a paid order records, by how its license was placed (see `renewLicenseIn`). */
const PURCHASE_EVENT = {
  NEW: 'license.activated',
  RENEWAL: 'license.renewed',
  UPGRADE: 'license.upgraded',
} as const;

/** A payment code in a transfer's content, as Part 1 issues them: `OCTAP` and 8 digits. */
const CODE_IN_CONTENT = new RegExp(`${LICENSE_PAYMENT_CODE_PREFIX}\\d{8}`, 'i');

/** SePay's `transactionDate` is Vietnam time, `YYYY-MM-DD HH:mm:ss`, without a zone. */
export function parseSepayDate(value: string): Date {
  return new Date(`${value.replace(' ', 'T')}+07:00`);
}

/** SePay's code, or an `OCTAP` code found in the content when SePay extracted none. */
function paymentCode(code: string | null, content: string): string | null {
  return code?.toUpperCase() || content.match(CODE_IN_CONTENT)?.[0].toUpperCase() || null;
}

/**
 * Transfers SePay reported (OCT-330): recorded once, whether by webhook (part 2) or by the daily
 * reconciliation (part 3), then matched to an order; a System Admin resolves what didn't match.
 * Platform data, read and written as the connection owner: an RLS exception, like the outbox trim,
 * because a transfer with a wrong code belongs to no organization.
 */
@Injectable()
export class PaymentTransfersRepository {
  private readonly logger = new Logger(PaymentTransfersRepository.name);

  constructor(@Inject(DRIZZLE_DB) private readonly db: DrizzleDb) {}

  /**
   * Records a transfer as SePay's webhook sent it. One already recorded (the same SePay `id`
   * resent, or the same transfer the reconciliation found first) is left as it is: `false`.
   * Processing happens later, in the worker.
   */
  record(transfer: SepayTransfer, raw: Record<string, unknown>): Promise<boolean> {
    return this.recordOnce(
      {
        sepayId: transfer.id,
        source: 'WEBHOOK',
        gateway: transfer.gateway,
        accountNumber: transfer.accountNumber,
        transferType: transfer.transferType,
        amountVnd: transfer.transferAmount,
        code: paymentCode(transfer.code, transfer.content),
        content: transfer.content,
        referenceCode: transfer.referenceCode,
        transactionAt: parseSepayDate(transfer.transactionDate),
      },
      raw,
    );
  }

  /** Records a transfer the reconciliation found, unless it is already recorded: `false` then. */
  recordReconciled(transfer: SepayListedTransfer, raw: Record<string, unknown>): Promise<boolean> {
    return this.recordOnce(
      {
        sepayTransactionId: transfer.id,
        source: 'RECONCILE',
        gateway: transfer.gateway,
        accountNumber: transfer.accountNumber,
        transferType: transfer.transferType,
        amountVnd: transfer.amountVnd,
        code: paymentCode(transfer.code, transfer.content),
        content: transfer.content,
        referenceCode: transfer.referenceCode,
        transactionAt: parseSepayDate(transfer.transactionDate),
      },
      raw,
    );
  }

  /**
   * The webhook and SePay's API name a transfer with different ids (a number, a UUID), so a transfer
   * recorded one way is found the other way by the bank's reference (or, without one, by its time,
   * amount and code), and the id it lacked is added. Otherwise it is inserted. Two recordings of one
   * transfer at the same moment both find nothing, but the unique indexes (the ids, and the bank's
   * reference) let only one in: `onConflictDoNothing()` covers any of them, and the loser is `false`,
   * recorded already. A transfer with no reference stays guarded by the lookup alone; processing
   * locks the order and pays only a PENDING one, so it can't pay twice.
   */
  private async recordOnce(incoming: IncomingTransfer, raw: Record<string, unknown>): Promise<boolean> {
    return this.db.transaction(async (tx) => {
      const sameId = incoming.sepayId
        ? eq(paymentTransfers.sepayId, incoming.sepayId)
        : eq(paymentTransfers.sepayTransactionId, incoming.sepayTransactionId!);
      const sameTransfer = and(
        eq(paymentTransfers.accountNumber, incoming.accountNumber),
        eq(paymentTransfers.transferType, incoming.transferType),
        eq(paymentTransfers.amountVnd, incoming.amountVnd),
        incoming.referenceCode
          ? eq(paymentTransfers.referenceCode, incoming.referenceCode)
          : and(
              isNull(paymentTransfers.referenceCode),
              eq(paymentTransfers.transactionAt, incoming.transactionAt),
              incoming.code ? eq(paymentTransfers.code, incoming.code) : isNull(paymentTransfers.code),
            ),
      );
      const [existing] = await tx
        .select()
        .from(paymentTransfers)
        .where(or(sameId, sameTransfer))
        .limit(1)
        .for('update');
      if (existing) {
        const missing = incoming.sepayId
          ? existing.sepayId === null && { sepayId: incoming.sepayId }
          : existing.sepayTransactionId === null && { sepayTransactionId: incoming.sepayTransactionId };
        if (missing) await tx.update(paymentTransfers).set(missing).where(eq(paymentTransfers.id, existing.id));
        return false;
      }
      const [row] = await tx
        .insert(paymentTransfers)
        .values({ ...incoming, raw })
        .onConflictDoNothing()
        .returning({ id: paymentTransfers.id });
      return row !== undefined;
    });
  }

  /**
   * Processes the oldest RECEIVED transfer no other worker holds, in one transaction, and says what
   * became of it; `undefined` when none is waiting. `FOR UPDATE SKIP LOCKED`, so several workers
   * never take the same transfer, and a crash leaves it RECEIVED for the next run.
   */
  async processNext(now = new Date()): Promise<PaymentTransfer | undefined> {
    return this.db.transaction(async (tx) => {
      const [transfer] = await tx
        .select()
        .from(paymentTransfers)
        .where(eq(paymentTransfers.status, 'RECEIVED'))
        .orderBy(asc(paymentTransfers.receivedAt))
        .limit(1)
        .for('update', { skipLocked: true });
      if (!transfer) return undefined;
      try {
        // A savepoint: a failure undoes this transfer's work only, not the claim on it.
        return await tx.transaction((inner) => this.process(inner, transfer, now));
      } catch (error) {
        // Left RECEIVED, it would be taken again on every pass and hold up those behind it.
        this.logger.error(
          `SePay transfer ${transferLabel(transfer)} failed: ${error instanceof Error ? error.message : String(error)}`,
        );
        return this.settle(tx, transfer, { status: 'UNMATCHED', reason: 'PROCESSING_ERROR' }, now);
      }
    });
  }

  private async settle(
    tx: DrizzleDb,
    transfer: PaymentTransfer,
    values: Partial<
      Pick<PaymentTransfer, 'status' | 'reason' | 'organizationId' | 'orderId' | 'overpaidVnd' | 'refundedVnd'>
    >,
    now: Date,
  ): Promise<PaymentTransfer> {
    const [settled] = await tx
      .update(paymentTransfers)
      .set({ ...values, processedAt: now })
      .where(eq(paymentTransfers.id, transfer.id))
      .returning();
    return settled;
  }

  /**
   * Locks the order's organization, then the order: the order placing one takes them in (the Owner
   * check locks the organization), so the two never deadlock. The renewal locks it again, a no-op.
   */
  private async lockOrder(tx: DrizzleDb, found: LicenseOrder): Promise<LicenseOrder> {
    await tx
      .select({ id: organizations.id })
      .from(organizations)
      .where(eq(organizations.id, found.organizationId))
      .for('update');
    return withTenant(tx, found.organizationId, async (inner) => {
      const [row] = await inner.select().from(licenseOrders).where(eq(licenseOrders.id, found.id)).for('update');
      return row;
    });
  }

  /**
   * One transfer against its order. Only a PENDING, unexpired order is paid, once: a second
   * transfer for it is UNMATCHED.
   */
  private async process(tx: DrizzleDb, transfer: PaymentTransfer, now: Date): Promise<PaymentTransfer> {
    if (transfer.transferType !== 'in')
      return this.settle(tx, transfer, { status: 'IGNORED', reason: 'OUTGOING' }, now);
    const unmatched = (reason: PaymentUnmatchedReason, extra: Partial<PaymentTransfer> = {}) =>
      this.settle(tx, transfer, { status: 'UNMATCHED', reason, ...extra }, now);
    if (!transfer.code) return unmatched('NO_CODE');
    const [found] = await tx.select().from(licenseOrders).where(eq(licenseOrders.paymentCode, transfer.code));
    if (!found) return unmatched('UNKNOWN_CODE');

    const order = await this.lockOrder(tx, found);
    const attention = async (reason: LicensePaymentNeedsAttentionEventData['reason']) => {
      const settled = await unmatched(reason, { organizationId: order.organizationId, orderId: order.id });
      const payload: LicensePaymentNeedsAttentionEventData = {
        transferId: transfer.id,
        orderId: order.id,
        paymentCode: order.paymentCode,
        reason,
        receivedVnd: transfer.amountVnd,
        expectedVnd: order.amountVnd,
      };
      await recordEvent(tx, { organizationId: order.organizationId, type: 'license.payment_needs_attention', payload });
      return settled;
    };
    if (order.status === 'PAID') return attention('ORDER_ALREADY_PAID');
    if (order.status === 'CANCELED') return attention('ORDER_CANCELED');
    // Judged at the moment the money moved, not when the worker gets to it.
    if (isExpired(order, transfer.transactionAt)) return attention('ORDER_EXPIRED');
    if (transfer.amountVnd < order.amountVnd) {
      // Short: the Owner may be topping up an earlier short transfer with the same code.
      const earlier = await this.earlierUnderpaid(tx, transfer, order);
      const paidVnd = earlier.reduce((sum, old) => sum + old.amountVnd - old.refundedVnd, transfer.amountVnd);
      if (paidVnd < order.amountVnd) return attention('UNDERPAID');
      const paid = await this.payOrder(tx, transfer, order, now, paidVnd);
      if (!paid) return unmatched('UNKNOWN_CODE');
      // The earlier ones are part of the payment now; their reason stays as history. Any extra
      // money is on the transfer that completed the payment, so a refund looks at one place.
      for (const old of earlier)
        await tx
          .update(paymentTransfers)
          .set({ status: 'MATCHED', organizationId: order.organizationId, orderId: order.id, processedAt: now })
          .where(eq(paymentTransfers.id, old.id));
      return paid;
    }

    return (await this.payOrder(tx, transfer, order, now)) ?? unmatched('UNKNOWN_CODE');
  }

  /**
   * The order's earlier transfers that were short (UNMATCHED, UNDERPAID), oldest first. Locked with
   * `SKIP LOCKED`: the worker holds the current transfer, then the organization and the order, while a
   * System Admin's action locks its transfer first. Waiting for one the admin holds could deadlock, so
   * it is left out (not added up) and the admin deals with it.
   */
  private earlierUnderpaid(tx: DrizzleDb, transfer: PaymentTransfer, order: LicenseOrder): Promise<PaymentTransfer[]> {
    return tx
      .select()
      .from(paymentTransfers)
      .where(
        and(
          eq(paymentTransfers.orderId, order.id),
          eq(paymentTransfers.status, 'UNMATCHED'),
          eq(paymentTransfers.reason, 'UNDERPAID'),
          ne(paymentTransfers.id, transfer.id),
        ),
      )
      .orderBy(asc(paymentTransfers.receivedAt), asc(paymentTransfers.id))
      .for('update', { skipLocked: true });
  }

  /**
   * Pays a locked, PENDING `order` with `transfer`: grants the license (`renewLicenseIn`) from the
   * plan as the order froze it, marks the order PAID and the transfer MATCHED, and records
   * `license.activated`, `.renewed` or `.upgraded`. `undefined` when the organization is gone.
   * `paidVnd` is all that was paid for the order (the transfer alone unless earlier short ones are
   * added in); anything above the order's amount is `overpaidVnd` of `transfer`.
   */
  private async payOrder(
    tx: DrizzleDb,
    transfer: PaymentTransfer,
    order: LicenseOrder,
    now: Date,
    paidVnd = transfer.amountVnd,
  ): Promise<PaymentTransfer | undefined> {
    const granted = await renewLicenseIn(tx, {
      organizationId: order.organizationId,
      plan: {
        id: order.planId,
        tier: order.tier,
        name: order.planName,
        monthlyPriceVnd: order.monthlyPriceVnd,
        entitlements: order.entitlements,
      },
      months: order.termMonths,
      source: 'PURCHASE',
      now,
    });
    if (!granted) return undefined;
    await withTenant(tx, order.organizationId, (inner) =>
      inner
        .update(licenseOrders)
        .set({ status: 'PAID', paidAt: now, licenseId: granted.license.id, updatedAt: now })
        .where(eq(licenseOrders.id, order.id)),
    );
    const overpaidVnd = Math.max(0, paidVnd - order.amountVnd);
    const payload: LicensePurchasedEventData = {
      licenseId: granted.license.id,
      orderId: order.id,
      paymentCode: order.paymentCode,
      tier: granted.license.tier,
      planName: granted.license.planName,
      termMonths: order.termMonths,
      amountVnd: order.amountVnd,
      overpaidVnd,
      startsAt: granted.license.startsAt.toISOString(),
      endsAt: granted.license.endsAt.toISOString(),
      bonusDays: granted.bonusDays,
    };
    await recordEvent(tx, {
      organizationId: order.organizationId,
      type: PURCHASE_EVENT[granted.kind],
      payload,
    });
    return this.settle(
      tx,
      transfer,
      { status: 'MATCHED', organizationId: order.organizationId, orderId: order.id, overpaidVnd },
      now,
    );
  }

  // --- The System Admin's resolution (part 3) ---

  /** Transfers newest first, `status` ones only when given; `cursor` is the last id of the previous page. */
  async list(query: {
    status?: PaymentTransferStatus;
    cursor?: string;
    limit: number;
  }): Promise<{ items: PaymentTransfer[]; nextCursor: string | null }> {
    const conditions: (SQL | undefined)[] = [query.status ? eq(paymentTransfers.status, query.status) : undefined];
    if (query.cursor) {
      const [after] = await this.db
        .select({ receivedAt: paymentTransfers.receivedAt, id: paymentTransfers.id })
        .from(paymentTransfers)
        .where(eq(paymentTransfers.id, query.cursor));
      if (!after) throw new PaymentTransferActionError('INVALID', 'cursor is not a transfer of this list');
      conditions.push(
        or(
          lt(paymentTransfers.receivedAt, after.receivedAt),
          and(eq(paymentTransfers.receivedAt, after.receivedAt), lt(paymentTransfers.id, after.id)),
        ),
      );
    }
    const rows = await this.db
      .select()
      .from(paymentTransfers)
      .where(and(...conditions))
      .orderBy(desc(paymentTransfers.receivedAt), desc(paymentTransfers.id))
      .limit(query.limit + 1);
    const more = rows.length > query.limit;
    const items = rows.slice(0, query.limit);
    return { items, nextCursor: more ? items.at(-1)!.id : null };
  }

  /** One transfer and every action taken on it, oldest first. */
  async find(id: string): Promise<{ transfer: PaymentTransfer; actions: PaymentTransferActionRow[] } | undefined> {
    const [transfer] = await this.db.select().from(paymentTransfers).where(eq(paymentTransfers.id, id));
    if (!transfer) return undefined;
    const actions = await this.db
      .select()
      .from(paymentTransferActions)
      .where(eq(paymentTransferActions.transferId, id))
      .orderBy(asc(paymentTransferActions.createdAt), asc(paymentTransferActions.id));
    return { transfer, actions };
  }

  /**
   * A System Admin pays an order with an UNMATCHED transfer: the order named, or the one it was
   * matched to (past its 24 hours, or short and accepted anyway). Locks the transfer, then the
   * organization, then the order, the worker's order, so the two never deadlock; the order must
   * still be PENDING, so it is paid once whoever gets there first.
   */
  async pay(
    id: string,
    actorId: string,
    input: { orderId?: string; reason: string },
    now = new Date(),
  ): Promise<PaymentTransfer> {
    return this.db.transaction(async (tx) => {
      const transfer = await this.lockUnmatched(tx, id, 'paid');
      const orderId = input.orderId ?? transfer.orderId;
      if (!orderId)
        throw new PaymentTransferActionError('INVALID', 'This transfer has no order: name the order to pay (orderId)');
      const [found] = await tx.select().from(licenseOrders).where(eq(licenseOrders.id, orderId));
      if (!found) throw new PaymentTransferActionError('NOT_FOUND', 'License order not found');
      const order = await this.lockOrder(tx, found);
      if (order.status !== 'PENDING')
        throw new PaymentTransferActionError(
          'CONFLICT',
          order.status === 'PAID'
            ? 'This order is already paid'
            : 'This order was canceled: pay the order the Owner placed instead',
        );
      const paid = await this.payOrder(tx, transfer, order, now);
      if (!paid) throw new PaymentTransferActionError('NOT_FOUND', "The order's organization no longer exists");
      await this.recordAction(tx, paid, actorId, { action: 'PAY', reason: input.reason, orderId: order.id });
      return paid;
    });
  }

  /**
   * Records money a System Admin sent back outside OctaP: at most what is left of an UNMATCHED
   * transfer (all of it makes it REFUNDED), or of what a MATCHED one paid above its order.
   */
  async refund(
    id: string,
    actorId: string,
    input: { amountVnd: number; reason: string; bankReference?: string },
    now = new Date(),
  ): Promise<PaymentTransfer> {
    return this.db.transaction(async (tx) => {
      const transfer = await this.lockTransfer(tx, id);
      if (transfer.status !== 'UNMATCHED' && transfer.status !== 'MATCHED')
        throw new PaymentTransferActionError('CONFLICT', `A ${transfer.status} transfer has nothing to refund`);
      const refundable =
        (transfer.status === 'MATCHED' ? transfer.overpaidVnd : transfer.amountVnd) - transfer.refundedVnd;
      if (refundable <= 0)
        throw new PaymentTransferActionError('CONFLICT', 'Nothing is left to refund on this transfer');
      if (input.amountVnd > refundable)
        throw new PaymentTransferActionError('INVALID', `At most ${refundable} VND is left to refund on this transfer`);
      const refundedVnd = transfer.refundedVnd + input.amountVnd;
      const [refunded] = await tx
        .update(paymentTransfers)
        .set({
          refundedVnd,
          ...(transfer.status === 'UNMATCHED' && refundedVnd === transfer.amountVnd
            ? { status: 'REFUNDED' as const, processedAt: now }
            : {}),
        })
        .where(eq(paymentTransfers.id, transfer.id))
        .returning();
      await this.recordAction(tx, refunded, actorId, {
        action: 'REFUND',
        reason: input.reason,
        amountVnd: input.amountVnd,
        bankReference: input.bankReference ?? null,
      });
      return refunded;
    });
  }

  /** Sets an UNMATCHED transfer aside as not OctaP's (money that has nothing to do with an order). */
  async ignore(id: string, actorId: string, input: { reason: string }, now = new Date()): Promise<PaymentTransfer> {
    return this.db.transaction(async (tx) => {
      const transfer = await this.lockUnmatched(tx, id, 'ignored');
      const ignored = await this.settle(tx, transfer, { status: 'IGNORED' }, now);
      await this.recordAction(tx, ignored, actorId, { action: 'IGNORE', reason: input.reason });
      return ignored;
    });
  }

  private async lockTransfer(tx: DrizzleDb, id: string): Promise<PaymentTransfer> {
    const [transfer] = await tx.select().from(paymentTransfers).where(eq(paymentTransfers.id, id)).for('update');
    if (!transfer) throw new PaymentTransferActionError('NOT_FOUND', 'Payment transfer not found');
    return transfer;
  }

  private async lockUnmatched(tx: DrizzleDb, id: string, verb: string): Promise<PaymentTransfer> {
    const transfer = await this.lockTransfer(tx, id);
    if (transfer.status !== 'UNMATCHED')
      throw new PaymentTransferActionError(
        'CONFLICT',
        `Only an UNMATCHED transfer can be ${verb}; this one is ${transfer.status}`,
      );
    return transfer;
  }

  /**
   * The action, in `payment_transfer_actions` always, and in the organization's audit log when the
   * transfer has one (a transfer with a wrong code has none, which `audit_log` can't hold).
   */
  private async recordAction(
    tx: DrizzleDb,
    transfer: PaymentTransfer,
    actorId: string,
    action: Pick<PaymentTransferActionRow, 'action' | 'reason'> &
      Partial<Pick<PaymentTransferActionRow, 'amountVnd' | 'orderId' | 'bankReference'>>,
  ): Promise<void> {
    await tx.insert(paymentTransferActions).values({ transferId: transfer.id, actorId, ...action });
    if (!transfer.organizationId) return;
    await recordAudit(tx, {
      organizationId: transfer.organizationId,
      action: `payment_transfer.${{ PAY: 'paid', REFUND: 'refunded', IGNORE: 'ignored' }[action.action]}`,
      targetType: 'payment_transfer',
      targetId: transfer.id,
      changes: {
        reason: action.reason,
        status: transfer.status,
        ...(action.orderId ? { orderId: action.orderId } : {}),
        ...(action.amountVnd ? { amountVnd: action.amountVnd } : {}),
        ...(action.bankReference ? { bankReference: action.bankReference } : {}),
      },
    });
  }
}

/** How a transfer is named in logs: SePay's webhook id, or its API id. */
export function transferLabel(transfer: Pick<PaymentTransfer, 'sepayId' | 'sepayTransactionId'>): string {
  return String(transfer.sepayId ?? transfer.sepayTransactionId);
}
