/** `POST /v1/me/programs/{membershipId}/disputes`. Fields by `kind`; see `MemberPortalDisputeRequest`. */
export interface MemberPortalDisputeBodyDto {
  kind: 'NOT_CREDITED' | 'RETURNED' | 'VOUCHER_BROKEN' | 'NOT_ME';
  /** `RETURNED`, or `NOT_ME` on a spend or claim. */
  transactionId?: string;
  /** `VOUCHER_BROKEN`, or `NOT_ME` on a voucher use. */
  voucherOwnershipId?: string;
  /** `NOT_CREDITED`: the order number, 1–100 characters. */
  orderReference?: string;
  /** `NOT_CREDITED`: `YYYY-MM-DD`, not in the future. */
  purchasedOn?: string;
  /** `NOT_CREDITED`: whole ₫ above 0. */
  purchaseAmount?: number;
  /** At most 500 characters. */
  note?: string;
}

export interface ConsoleDisputesQueryDto {
  /** `OPEN`, or `CLOSED` (resolved and rejected); omitted: all. */
  status?: 'OPEN' | 'CLOSED';
}

export interface ConsoleRejectDisputeBodyDto {
  reasonCode: 'ORDER_NOT_FOUND' | 'ALREADY_CREDITED' | 'AGAINST_TERMS' | 'SUSPECTED_FRAUD' | 'OTHER';
  /** At most 500 characters; required with `OTHER`. The member never reads it. */
  note?: string;
}

export interface ConsoleResolveDisputeBodyDto {
  /** What was done outside OctaP; at most 500 characters. */
  note?: string;
}

export interface ConsoleReverseDisputeBodyDto {
  idempotencyKey: string;
  reasonCode: 'CUSTOMER_RETURN' | 'ORDER_CANCELLED' | 'WRONG_ORDER' | 'OTHER';
  note?: string;
}

export interface ConsoleReissueDisputeBodyDto {
  idempotencyKey: string;
}

export interface ConsoleCreditDisputeBodyDto {
  /** Whole ₫ above 0. */
  purchaseAmount: number;
  idempotencyKey: string;
}
