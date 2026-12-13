import type { VoucherEndCopies } from '@octap/contracts';

/** The voucher statuses "End now" takes: live, paused or sold out. */
export const ENDABLE_VOUCHER_STATUSES = ['ACTIVE', 'PAUSED', 'DEPLETED'] as const;

/**
 * Why "End now" can't take this voucher, or `null` when it can: it must be live, paused or sold out,
 * with its terms on-chain and its claim window still open. One the Owner already ended is not refused
 * here: ending it again changes nothing, so a retry can finish its refunds.
 */
export function endRefusal(
  voucher: { status: string; publishStatus: string; expiresAt: Date | null; endedEarly: boolean },
  now: Date,
): string | null {
  if (voucher.endedEarly) return null;
  if (voucher.status === 'EXPIRED') return 'This voucher has already ended';
  // Checked first: one being published is still a DRAFT until the chain confirms it.
  if (voucher.publishStatus === 'PUBLISHING')
    return 'This voucher is not live on-chain yet; pause it or wait until it is published';
  if (!(ENDABLE_VOUCHER_STATUSES as readonly string[]).includes(voucher.status))
    return 'Only a live, paused or sold-out voucher can be ended';
  if (voucher.publishStatus !== 'PUBLISHED')
    return 'This voucher is not live on-chain yet; pause it or wait until it is published';
  if (voucher.expiresAt && voucher.expiresAt.getTime() <= now.getTime()) return 'This voucher has already ended';
  return null;
}

/** One copy of a voucher, as much of it as ending the voucher needs. */
export interface EndCopyRow {
  id: string;
  serialCode: string;
  status: string;
  loyaltyTransactionId: string | null;
  pendingOperationId: string | null;
  expiresAt: Date | null;
}

/** A copy bought with points that `refundUnused` may refund, through the reversal of its claim. */
export interface RefundableCopy {
  id: string;
  serialCode: string;
  loyaltyTransactionId: string;
}

/**
 * Sorts a voucher's copies by what ending it does to them. A copy bought with points has the claim's
 * transaction; a given, free or reissued one has none, and nothing to refund. One still settling
 * on-chain (`RESERVED`, or a grant or use in flight) is `pending`, left alone. One past its own deadline,
 * cancelled or already expired is none of these: it's done.
 */
export function classifyEndCopies(
  rows: EndCopyRow[],
  now: Date,
): { copies: VoucherEndCopies; refundable: RefundableCopy[] } {
  const copies: VoucherEndCopies = { paidUnused: 0, freeUnused: 0, used: 0, pending: 0 };
  const refundable: RefundableCopy[] = [];
  for (const row of rows) {
    if (row.status === 'REDEEMED') copies.used += 1;
    else if (row.status === 'RESERVED' || (row.status === 'AVAILABLE' && row.pendingOperationId)) copies.pending += 1;
    else if (row.status === 'AVAILABLE' && (!row.expiresAt || row.expiresAt.getTime() > now.getTime())) {
      if (row.loyaltyTransactionId) {
        copies.paidUnused += 1;
        refundable.push({ id: row.id, serialCode: row.serialCode, loyaltyTransactionId: row.loyaltyTransactionId });
      } else copies.freeUnused += 1;
    }
  }
  return { copies, refundable };
}
