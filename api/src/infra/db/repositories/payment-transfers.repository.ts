import { Inject, Injectable, Logger } from '@nestjs/common';
import { asc, eq } from 'drizzle-orm';
import type {
  LicensePaymentNeedsAttentionEventData,
  LicensePurchasedEventData,
  PaymentUnmatchedReason,
} from '@octap/contracts';
import { LICENSE_PAYMENT_CODE_PREFIX } from '@octap/contracts';
import { DRIZZLE_DB, type DrizzleDb } from '../postgres.provider.js';
import { licenseOrders, licensePlans, paymentTransfers } from '../schema/licensing.schema.js';
import { organizations } from '../schema/organizations.schema.js';
import { withTenant } from '../rls.js';
import { recordEvent } from './events.repository.js';
import { isExpired } from './license-orders.repository.js';
import { renewLicenseIn } from './licenses.repository.js';

export type PaymentTransfer = typeof paymentTransfers.$inferSelect;

/** What SePay sends for one transfer, checked: the fields processing relies on. */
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

/**
 * Transfers SePay reported (OCT-330 part 2): recorded once, then matched to an order. Platform
 * data, read and written as the connection owner: an RLS exception, like the outbox trim, because a
 * transfer with a wrong code belongs to no organization.
 */
@Injectable()
export class PaymentTransfersRepository {
  private readonly logger = new Logger(PaymentTransfersRepository.name);

  constructor(@Inject(DRIZZLE_DB) private readonly db: DrizzleDb) {}

  /**
   * Records a transfer as SePay sent it. A transfer already recorded (the same SePay `id`, resent
   * or reconciled) is left as it is: `false`. Processing happens later, in the worker.
   */
  async record(
    transfer: SepayTransfer,
    raw: Record<string, unknown>,
    source: 'WEBHOOK' | 'RECONCILE',
  ): Promise<boolean> {
    const code = transfer.code?.toUpperCase() || transfer.content.match(CODE_IN_CONTENT)?.[0].toUpperCase() || null;
    const [row] = await this.db
      .insert(paymentTransfers)
      .values({
        sepayId: transfer.id,
        source,
        gateway: transfer.gateway,
        accountNumber: transfer.accountNumber,
        transferType: transfer.transferType,
        amountVnd: transfer.transferAmount,
        code,
        content: transfer.content,
        referenceCode: transfer.referenceCode,
        transactionAt: parseSepayDate(transfer.transactionDate),
        raw,
      })
      .onConflictDoNothing({ target: paymentTransfers.sepayId })
      .returning({ id: paymentTransfers.id });
    return row !== undefined;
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
          `SePay transfer ${transfer.sepayId} failed: ${error instanceof Error ? error.message : String(error)}`,
        );
        return this.settle(tx, transfer, { status: 'UNMATCHED', reason: 'PROCESSING_ERROR' }, now);
      }
    });
  }

  private async settle(
    tx: DrizzleDb,
    transfer: PaymentTransfer,
    values: Partial<Pick<PaymentTransfer, 'status' | 'reason' | 'organizationId' | 'orderId' | 'overpaidVnd'>>,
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
   * One transfer against its order. Locks the organization before the order, the same order as
   * placing one (the Owner check locks the organization first), so the two never deadlock. Only a
   * PENDING, unexpired order is paid, once: a second transfer for it is UNMATCHED.
   */
  private async process(tx: DrizzleDb, transfer: PaymentTransfer, now: Date): Promise<PaymentTransfer> {
    if (transfer.transferType !== 'in')
      return this.settle(tx, transfer, { status: 'IGNORED', reason: 'OUTGOING' }, now);
    const unmatched = (reason: PaymentUnmatchedReason, extra: Partial<PaymentTransfer> = {}) =>
      this.settle(tx, transfer, { status: 'UNMATCHED', reason, ...extra }, now);
    if (!transfer.code) return unmatched('NO_CODE');
    const [found] = await tx.select().from(licenseOrders).where(eq(licenseOrders.paymentCode, transfer.code));
    if (!found) return unmatched('UNKNOWN_CODE');

    // Organization first, then the order: the order placing one takes them in (the Owner check
    // locks the organization), so the two never deadlock. The renewal locks it again, a no-op.
    await tx
      .select({ id: organizations.id })
      .from(organizations)
      .where(eq(organizations.id, found.organizationId))
      .for('update');
    const order = await withTenant(tx, found.organizationId, async (inner) => {
      const [row] = await inner.select().from(licenseOrders).where(eq(licenseOrders.id, found.id)).for('update');
      return row;
    });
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
    if (transfer.amountVnd < order.amountVnd) return attention('UNDERPAID');

    const [plan] = await tx.select().from(licensePlans).where(eq(licensePlans.id, order.planId));
    const granted = await renewLicenseIn(tx, {
      organizationId: order.organizationId,
      plan,
      months: order.termMonths,
      source: 'PURCHASE',
      now,
    });
    if (!granted) return unmatched('UNKNOWN_CODE');
    await withTenant(tx, order.organizationId, (inner) =>
      inner
        .update(licenseOrders)
        .set({ status: 'PAID', paidAt: now, licenseId: granted.license.id, updatedAt: now })
        .where(eq(licenseOrders.id, order.id)),
    );
    const overpaidVnd = transfer.amountVnd - order.amountVnd;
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
}
