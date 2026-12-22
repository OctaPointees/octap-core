export interface EarnPointsBodyDto {
  organizationEndUserId: string;
  purchaseAmount: number;
  idempotencyKey: string;
  /**
   * The store's order number. One earn per order number: an earn with another key for an order that
   * already earned (pending, confirmed or reversed) is a 409 `ORDER_ALREADY_EARNED` naming that
   * transaction (`transactionId`). Only a FAILED earn frees it. The same `idempotencyKey` still
   * replays the first earn. An order the Owner already earned for from a member's dispute counts
   * whatever its case, spaces or punctuation ("hd 0012" holds "HD-0012").
   */
  receiptReference?: string;
  metadata?: Record<string, unknown>;
  /**
   * A campaign whose earn boost applies (OCT-340): ACTIVE, within its window, with a multiplier, or
   * the earn is refused (422). Omit for an ordinary earn.
   */
  campaignId?: string;
}

export interface ReverseTransactionBodyDto {
  idempotencyKey: string;
  reason: string;
}

/** An Owner reverses a transaction from the console: why, from `REVERSAL_REASONS`, and a note (`OTHER` needs it). */
export interface ConsoleReverseTransactionBodyDto {
  /** Any unique string, so a retry reverses once. */
  idempotencyKey: string;
  reasonCode: 'CUSTOMER_RETURN' | 'ORDER_CANCELLED' | 'WRONG_ORDER' | 'OTHER';
  /** At most 500 characters. The member never reads it. */
  note?: string;
}

export interface ReservePosRedemptionBodyDto {
  organizationEndUserId: string;
  pointsAmount: number;
  idempotencyKey: string;
  orderReference: string;
  discountAmount: number;
  currency: string;
}

export interface FinalizePosRedemptionBodyDto {
  digest: string;
  signature: string;
}

/** `GET /v1/credits/transactions` and the console's organization history. See `OrganizationTransactionQuery`. */
export interface OrganizationTransactionQueryDto {
  limit?: string;
  cursor?: string;
  type?: 'EARN' | 'REDEEM' | 'REVERSAL' | 'TRANSFER' | 'EXPIRY' | 'ADJUSTMENT';
  status?: 'PENDING' | 'AWAITING_BUDGET' | 'CONFIRMED' | 'FAILED' | 'REVERSED';
  memberId?: string;
  /** One campaign's transactions: the earns it boosted (OCT-340), named or applied on its own; sandbox ones with a sandbox key. */
  campaignId?: string;
  /**
   * One API key's writes: its earns, redemptions, paid voucher claims and reversals, from the audit log.
   * With a sandbox key, the sandbox rows made under that key.
   */
  credentialId?: string;
  /** One order number: the transactions whose `receiptReference` is exactly this (the earn of that order). */
  receiptReference?: string;
  /** ISO 8601 date-time with an offset or Z: only transactions created at or after it. */
  from?: string;
  /** ISO 8601 date-time with an offset or Z: only transactions created before it. */
  to?: string;
}

/** The console's sandbox history. As `OrganizationTransactionQueryDto`, less `campaignId`: a sandbox row keeps none (400). */
export interface SandboxTransactionQueryDto {
  limit?: string;
  cursor?: string;
  type?: 'EARN' | 'REDEEM' | 'REVERSAL' | 'TRANSFER' | 'EXPIRY' | 'ADJUSTMENT';
  status?: 'PENDING' | 'AWAITING_BUDGET' | 'CONFIRMED' | 'FAILED' | 'REVERSED';
  memberId?: string;
  /** One sandbox key's earns and redemptions. */
  credentialId?: string;
  /** One order number: the transactions whose `receiptReference` is exactly this (the earn of that order). */
  receiptReference?: string;
  /** ISO 8601 date-time with an offset or Z: only transactions created at or after it. */
  from?: string;
  /** ISO 8601 date-time with an offset or Z: only transactions created before it. */
  to?: string;
}
