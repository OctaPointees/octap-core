/**
 * A member's dispute about their points or vouchers (role gaps, Hiếu 2026-12-21). The member files it
 * on the member portal; the business's Owner or Business Developers answer it in the console.
 *
 * - `NOT_CREDITED`: a purchase that earned nothing. Filed with the order number, the purchase date and
 *   the amount. The store re-sending the earn for that order closes it once the points are confirmed;
 *   the Owner can also earn for the order from the dispute.
 * - `RETURNED`: a spend or paid claim whose order the customer returned. The Owner reverses it.
 * - `VOUCHER_BROKEN`: a used voucher that didn't work. The Owner reissues it.
 * - `NOT_ME`: a spend, paid claim or voucher use the customer didn't make. The Owner reverses or
 *   reissues it. One OctaP already gave back on its own (`activity.unrecognised`) can't be filed.
 *
 * One open dispute per line or order number, and at most `MEMBER_DISPUTE_OPEN_LIMIT` open per member
 * at one shop. A rejected one can be filed again. No deadline and no escalation.
 */
import type { ReasonInput } from './reasons.js';
import type { ConsoleReverseTransactionRequest } from './loyalty.js';

export const DISPUTE_KINDS = ['NOT_CREDITED', 'RETURNED', 'VOUCHER_BROKEN', 'NOT_ME'] as const;
export type DisputeKind = (typeof DISPUTE_KINDS)[number];

export type DisputeStatus = 'OPEN' | 'RESOLVED' | 'REJECTED';

/**
 * How a resolved dispute was fixed: `REVERSED` (the line reversed), `REISSUED` (a new copy of the
 * voucher), `CREDITED` (an earn for the order confirmed, from the store or from the dispute), `HANDLED`
 * (fixed outside OctaP, marked by hand).
 */
export type DisputeResolution = 'REVERSED' | 'REISSUED' | 'CREDITED' | 'HANDLED';

/** At most this many open disputes per member at one shop. */
export const MEMBER_DISPUTE_OPEN_LIMIT = 5;
/** The longest note a member adds to a dispute. */
export const MEMBER_DISPUTE_NOTE_MAX_LENGTH = 500;

/** Why a business rejects a dispute. */
export const DISPUTE_REJECT_REASONS = [
  'ORDER_NOT_FOUND',
  'ALREADY_CREDITED',
  'AGAINST_TERMS',
  'SUSPECTED_FRAUD',
  'OTHER',
] as const;
export type DisputeRejectReason = (typeof DISPUTE_REJECT_REASONS)[number];

/**
 * The reject reasons the member is told, because they can act on them. `SUSPECTED_FRAUD` and `OTHER`
 * stay the business's: the member reads one plain sentence instead.
 */
export const DISPUTE_REJECT_REASONS_SHOWN = [
  'ORDER_NOT_FOUND',
  'ALREADY_CREDITED',
  'AGAINST_TERMS',
] as const satisfies readonly DisputeRejectReason[];

/**
 * The 409 `code`s of `POST /v1/me/programs/{membershipId}/disputes`: the line can't be disputed, it was
 * already given back, the order already earned, one is already open, or the member has `MEMBER_DISPUTE_OPEN_LIMIT` open here.
 */
export const DISPUTE_FILE_CONFLICTS = [
  'DISPUTE_NOT_DISPUTABLE',
  'DISPUTE_ALREADY_RETURNED',
  'DISPUTE_ALREADY_CREDITED',
  'DISPUTE_ALREADY_OPEN',
  'DISPUTE_LIMIT',
] as const;

/** `POST /v1/me/programs/{membershipId}/disputes`. */
export interface MemberPortalDisputeRequest {
  kind: DisputeKind;
  /** `RETURNED`, or `NOT_ME` on a spend or claim: the line. */
  transactionId?: string;
  /** `VOUCHER_BROKEN`, or `NOT_ME` on a voucher use: the used copy. */
  voucherOwnershipId?: string;
  /** `NOT_CREDITED`: the store's order number, as on the receipt. */
  orderReference?: string;
  /** `NOT_CREDITED`: the purchase date, `YYYY-MM-DD`, not in the future. */
  purchasedOn?: string;
  /** `NOT_CREDITED`: the amount paid, in whole ₫. */
  purchaseAmount?: number;
  note?: string;
}

/** One dispute as its member sees it. */
export interface MemberPortalDispute {
  id: string;
  kind: DisputeKind;
  status: DisputeStatus;
  transactionId: string | null;
  voucherOwnershipId: string | null;
  orderReference: string | null;
  purchasedOn: string | null;
  purchaseAmount: number | null;
  note: string | null;
  resolution: DisputeResolution | null;
  /** Only a reason in `DISPUTE_REJECT_REASONS_SHOWN`; otherwise null, even when rejected. */
  rejectReason: DisputeRejectReason | null;
  createdAt: string;
  closedAt: string | null;
}

/** `GET /v1/me/programs/{membershipId}/disputes`: newest first. */
export interface MemberPortalDisputesResponse {
  disputes: MemberPortalDispute[];
}

/** One dispute in the console's inbox. */
export interface ConsoleDispute extends Omit<MemberPortalDispute, 'rejectReason'> {
  organizationEndUserId: string;
  /** The member's name, when they gave one. */
  memberName: string | null;
  /** The reject reason and its note, whatever it is. */
  rejectReason: DisputeRejectReason | null;
  rejectNote: string | null;
  /** The resolve note, for `HANDLED`. */
  resolveNote: string | null;
  /** The transaction or copy that fixed it: the reversal, the earn or the new voucher. */
  resultTransactionId: string | null;
  resultVoucherOwnershipId: string | null;
  /** Who closed it in the console; null while open or when the store's earn closed it. */
  closedBy: string | null;
}

/** `GET /v1/console/organizations/{organizationId}/disputes`: newest first, at most 200. */
export interface ConsoleDisputesResponse {
  items: ConsoleDispute[];
}

/** `POST .../disputes/{id}/reject`: Owner or Business Developer. */
export type ConsoleRejectDisputeRequest = ReasonInput<DisputeRejectReason>;

/** `POST .../disputes/{id}/resolve`: Owner or Business Developer, for a fix made outside OctaP. */
export interface ConsoleResolveDisputeRequest {
  note?: string;
}

/** `POST .../disputes/{id}/reverse`: the Owner, with an email code. The line is reversed. */
export type ConsoleReverseDisputeRequest = ConsoleReverseTransactionRequest;

/** `POST .../disputes/{id}/reissue`: the Owner, with an email code. The used voucher is reissued. */
export interface ConsoleReissueDisputeRequest {
  idempotencyKey: string;
}

/**
 * `POST .../disputes/{id}/credit` (`NOT_CREDITED`): the Owner, with an email code. An earn for the
 * dispute's order, as an API earn: the current earn rate, levels, campaigns and budget, and one earn per
 * order number. The dispute closes when the points are confirmed.
 */
export interface ConsoleCreditDisputeRequest {
  /** Whole ₫; the member's amount by default in the console. */
  purchaseAmount: number;
  idempotencyKey: string;
}
