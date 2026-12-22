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
import type { TraceMoment, TraceStep } from './trace.js';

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
 * The reject reasons that fit each kind: an order not found or already credited only fits a purchase
 * (`ALREADY_CREDITED` only one that earned nothing), never a voucher that didn't work or a line the
 * member didn't make. Any other reason for the kind is a 400.
 */
export const DISPUTE_REJECT_REASONS_BY_KIND = {
  NOT_CREDITED: ['ORDER_NOT_FOUND', 'ALREADY_CREDITED', 'AGAINST_TERMS', 'SUSPECTED_FRAUD', 'OTHER'],
  RETURNED: ['ORDER_NOT_FOUND', 'AGAINST_TERMS', 'SUSPECTED_FRAUD', 'OTHER'],
  VOUCHER_BROKEN: ['AGAINST_TERMS', 'SUSPECTED_FRAUD', 'OTHER'],
  NOT_ME: ['AGAINST_TERMS', 'SUSPECTED_FRAUD', 'OTHER'],
} as const satisfies Record<DisputeKind, readonly DisputeRejectReason[]>;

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
 * already given back, the order already earned, one is already open, the member has
 * `MEMBER_DISPUTE_OPEN_LIMIT` open here, or the shop is paused or closed (nobody there can answer).
 * Order numbers match on their letters and digits, ignoring case.
 */
export const DISPUTE_FILE_CONFLICTS = [
  'DISPUTE_NOT_DISPUTABLE',
  'DISPUTE_ALREADY_RETURNED',
  'DISPUTE_ALREADY_CREDITED',
  'DISPUTE_ALREADY_OPEN',
  'DISPUTE_LIMIT',
  'DISPUTE_SHOP_NOT_ACTIVE',
] as const;

/**
 * The 409 `code` of reject and resolve while points for the disputed order are on their way (an earn
 * pending or waiting for budget): the dispute closes itself once they are confirmed. Cancel a waiting
 * earn first to answer it another way.
 */
export const DISPUTE_POINTS_ON_THE_WAY = 'DISPUTE_POINTS_ON_THE_WAY';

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

/**
 * Where a step of the disputed line came from, at the level the member may know: the store's website
 * or systems (an API key: which one is the store's), an AI app the store's team used, the store's team
 * in its console, the member themselves, or OctaP on its own (an expiry, a refund it sent).
 */
export type MemberDisputeChannel = 'STORE_SYSTEM' | 'AI_APP' | 'SHOP_TEAM' | 'YOU' | 'OCTAP';

/** One step of the disputed line, as the store's Trace shows it, with only what the member may see. */
export interface MemberDisputeEvidenceStep {
  step: TraceStep;
  /** Held, asked, signed or sent, then confirmed, released, cancelled or failed, oldest first. */
  timeline: TraceMoment[];
  /** Null when nothing recorded where it came from. */
  channel: MemberDisputeChannel | null;
  /** Verified: the step is confirmed in OctaP's tamper-evident record. */
  verified: boolean;
}

/**
 * `GET /v1/me/programs/{membershipId}/disputes/{disputeId}/evidence`: the same timeline the store's
 * Owner reads in Trace for what the dispute is about (the spend or claim, the voucher copy, or the
 * earn sent for the order), so both sides look at one record. Empty `steps` when there is nothing to
 * follow yet (a purchase that earned nothing, before any earn).
 */
export interface MemberDisputeEvidence {
  disputeId: string;
  steps: MemberDisputeEvidenceStep[];
}

/** `GET /v1/me/programs/{membershipId}/disputes`: newest first. */
export interface MemberPortalDisputesResponse {
  disputes: MemberPortalDispute[];
}

/** The disputed spend or claim, as OctaP holds it now. */
export interface ConsoleDisputeTransaction {
  id: string;
  /** Points it took (a spend or a paid claim). */
  pointsAmount: number;
  /** `REVERSED` once it was given back, here or elsewhere. */
  status: 'PENDING' | 'CONFIRMED' | 'FAILED' | 'REVERSED' | 'AWAITING_BUDGET';
  receiptReference: string | null;
  /** The voucher it bought, for a paid claim; null for a spend. */
  voucherTitle: string | null;
  createdAt: string;
}

/** The disputed used voucher copy, as OctaP holds it now. */
export interface ConsoleDisputeVoucher {
  id: string;
  title: string;
  serialCode: string;
  status: 'AVAILABLE' | 'RESERVED' | 'REDEEMED' | 'EXPIRED' | 'CANCELLED';
  redeemedAt: string | null;
  /** The copy that replaced it, once reissued (from this dispute or elsewhere). */
  reissuedOwnershipId: string | null;
}

/**
 * `NOT_CREDITED`: the earn OctaP holds for the dispute's order number at this shop, by any member
 * (case, spaces and punctuation ignored), that didn't fail. One earn per order: when it is another member's, an
 * earn from the dispute is refused.
 */
export interface ConsoleDisputeOrderEarn {
  transactionId: string;
  organizationEndUserId: string;
  memberName: string | null;
  /** The disputing member's own earn. */
  sameMember: boolean;
  status: 'PENDING' | 'CONFIRMED' | 'FAILED' | 'REVERSED' | 'AWAITING_BUDGET';
  pointsAmount: number;
  receiptReference: string;
  createdAt: string;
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
  /** The status of `resultTransactionId`: an earn sent from the dispute is `FAILED` when it didn't go through. */
  resultTransactionStatus: ConsoleDisputeTransaction['status'] | null;
  /**
   * Who closed it in the console; null while open, or when it closed on its own: the store's earn for
   * the order confirmed, or the line was reversed or the voucher reissued outside the dispute.
   */
  closedBy: string | null;
  /** That staff member's name. */
  closedByName: string | null;
  /** What OctaP holds about what was disputed, to check before answering. */
  transaction: ConsoleDisputeTransaction | null;
  voucher: ConsoleDisputeVoucher | null;
  orderEarn: ConsoleDisputeOrderEarn | null;
}

/** `GET /v1/console/organizations/{organizationId}/disputes`: newest first, at most 200. */
export interface ConsoleDisputesResponse {
  items: ConsoleDispute[];
}

/**
 * `POST .../disputes/{id}/reject`: Owner or Business Developer, with a reason that fits the kind
 * (`DISPUTE_REJECT_REASONS_BY_KIND`). A 409 `DISPUTE_POINTS_ON_THE_WAY` while points for it are on their way.
 */
export type ConsoleRejectDisputeRequest = ReasonInput<DisputeRejectReason>;

/**
 * `POST .../disputes/{id}/resolve`: Owner or Business Developer, for a fix made outside OctaP: nothing
 * changes in OctaP. A 409 `DISPUTE_POINTS_ON_THE_WAY` while points for it are on their way.
 */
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
 * order number (case, spaces and punctuation ignored, so a member's "hd 0012" is the store's "HD-0012"): a 409
 * `ORDER_ALREADY_EARNED` naming that earn otherwise. The dispute closes when the points are confirmed.
 */
export interface ConsoleCreditDisputeRequest {
  /** Whole ₫; the member's amount by default in the console. */
  purchaseAmount: number;
  idempotencyKey: string;
}
