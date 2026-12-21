import type { VoucherRefundPolicySnapshot } from './voucher-refunds.js';

/**
 * `PENDING_APPROVAL`: the organization requires approval and someone other than an Owner asked for
 * it to go live (a Business Developer's submission, or an API key asking for `ACTIVE`). An Owner
 * approves it (publishing starts) or rejects it (back to `DRAFT`); it cannot be edited meanwhile.
 *
 * `ARCHIVED`: a draft (or one waiting for approval) of a batch that was archived (OCT-303). It never
 * went live and can't be edited, submitted, approved or claimed. Importing its `code` again in a new
 * batch brings it back as a `DRAFT` there.
 */
export type VoucherStatus = 'DRAFT' | 'PENDING_APPROVAL' | 'ACTIVE' | 'PAUSED' | 'EXPIRED' | 'DEPLETED' | 'ARCHIVED';
export type VoucherApprovalStatus = 'PENDING' | 'APPROVED' | 'REJECTED' | 'WITHDRAWN';

/** Who did something to a voucher: a console user or an API key; `null` once that user or key is deleted. */
export type VoucherActorRef = { type: 'USER' | 'API_CREDENTIAL'; id: string } | null;

/**
 * The terms a voucher had when it was submitted for approval: what the Owner reviews, and what
 * approving publishes. Dates are ISO strings; `discountValue` is Core's decimal string.
 */
export interface VoucherApprovalSnapshot {
  code: string;
  title: string;
  description: string | null;
  pointsCost: number;
  discountType: string | null;
  discountValue: string | null;
  terms: Record<string, unknown> | null;
  totalSupply: number | null;
  perMemberLimit: number | null;
  startsAt: string | null;
  expiresAt: string | null;
  validForDays: number | null;
}

/** The latest request to take a voucher live, when approval was needed. */
export interface VoucherApprovalDto {
  /**
   * This submission. An Owner approves or rejects by sending it back (`approvalRequestId`), so a
   * voucher withdrawn and submitted again since is refused (409) instead of decided unseen (OCT-324).
   */
  id: string;
  status: VoucherApprovalStatus;
  /** A console user (Business Developer) or an API key; `null` once that user or key is deleted. */
  submittedBy: { type: 'USER' | 'API_CREDENTIAL'; id: string } | null;
  submittedAt: string;
  /** The Owner who approved or rejected it, or whoever withdrew it. */
  reviewedById: string | null;
  reviewedAt: string | null;
  /** Why an Owner rejected it. */
  reason: string | null;
  /** The terms as submitted; `null` for a submission made before snapshots were kept. */
  snapshot: VoucherApprovalSnapshot | null;
}
export type VoucherOwnershipStatus = 'AVAILABLE' | 'RESERVED' | 'REDEEMED' | 'EXPIRED' | 'CANCELLED';
export type DiscountType = 'PERCENTAGE' | 'FIXED_AMOUNT' | 'FREE_ITEM';
/** Whether a voucher's terms are on-chain. Only a PUBLISHED voucher can be ACTIVE. */
export type VoucherPublishStatus = 'NOT_PUBLISHED' | 'PUBLISHING' | 'PUBLISHED' | 'FAILED';

/**
 * How long a voucher must stay valid after it is claimed or granted. The contract enforces it, so a
 * voucher with less time than this left before `expiresAt` can't be activated, claimed or granted.
 */
export const VOUCHER_MIN_USE_WINDOW_MS = 24 * 60 * 60 * 1000;

/** The longest `validForDays` a voucher can promise; the contract refuses more. */
export const VOUCHER_MAX_VALID_FOR_DAYS = 3650;

/**
 * `validForDays` as the contract's `use_duration_ms`; 0 means unused. The one place days become
 * milliseconds, so the duration published on-chain and `voucherUseDeadline` can't disagree.
 */
export function voucherUseDurationMs(voucher: { validForDays?: number | null }): number {
  return (voucher.validForDays ?? 0) * 86_400_000;
}

/**
 * When one customer's voucher stops being usable, as the contract computes it
 * (`voucher_terms::use_deadline_ms`): `issuedAt + validForDays`, capped by the catalog's
 * `expiresAt`, or `expiresAt` alone without `validForDays`. `null` means it never expires.
 * `issuedAt` should be the chain's `issued_at_ms` (on `VoucherGranted`/`VoucherClaimed`) once known.
 */
export function voucherUseDeadline(
  voucher: { expiresAt: Date | null; validForDays?: number | null },
  issuedAt: Date,
): Date | null {
  const duration = voucherUseDurationMs(voucher);
  if (!duration) return voucher.expiresAt;
  const own = issuedAt.getTime() + duration;
  return new Date(voucher.expiresAt === null ? own : Math.min(own, voucher.expiresAt.getTime()));
}

export interface CreateVoucherRequest {
  code: string;
  title: string;
  description?: string;
  pointsCost?: number;
  /** Required unless `terms` describes the benefit. */
  discountType?: DiscountType;
  discountValue?: string;
  /**
   * Your own description of the promise, in any shape. It is published on-chain with the rest of the
   * voucher's terms and cannot change afterwards, so it must hold no personal data.
   */
  terms?: Record<string, unknown>;
  /**
   * How many can be issued in all. `null`, or omitting it on create, is no limit.
   * @TJS-type ["integer", "null"]
   * @minimum 1
   * @maximum 2147483647
   */
  totalSupply?: number | null;
  /**
   * How many vouchers of this kind one member may hold. Used and expired ones count, even when
   * refunded later; cancelled ones (including an unused one that was refunded) don't. `null`, or
   * omitting it on create, is no limit. Stays editable after publishing,
   * like supply; lowering it never takes back vouchers already issued.
   * @TJS-type ["integer", "null"]
   * @minimum 1
   * @maximum 2147483647
   */
  perMemberLimit?: number | null;
  /**
   * When claims open. A new or changed value can't be in the past (a few minutes are allowed for
   * clock differences); a saved one sent back unchanged is kept.
   */
  startsAt?: string | null;
  /**
   * When claims close. A new or changed value must be in the future, and at least
   * `VOUCHER_MIN_USE_WINDOW_MS` away when the voucher is activated.
   * Without `validForDays` it is also when every customer's voucher expires; with it, the cap on
   * each customer's own deadline.
   */
  expiresAt?: string | null;
  /**
   * Each customer's voucher stays usable this many days from when it is issued to them, capped by
   * `expiresAt`. 1 to `VOUCHER_MAX_VALID_FOR_DAYS`, or omit/`null` so every voucher expires at
   * `expiresAt`. Part of the on-chain promise: it cannot change once publishing starts.
   */
  validForDays?: number | null;
  metadata?: Record<string, unknown>;
  status?: 'DRAFT' | 'ACTIVE' | 'PAUSED';
  /**
   * The campaign it belongs to (OCT-340): one of this organization's that is not ENDED or ARCHIVED.
   * Set on create; later the console moves it (`CampaignVouchersRequest`), not a voucher update.
   */
  campaignId?: string;
}

export type UpdateVoucherRequest = Partial<Omit<CreateVoucherRequest, 'campaignId'>>;

export interface VoucherDto {
  id: string;
  organizationId: string;
  code: string;
  title: string;
  description?: string | null;
  pointsCost: number;
  discountType?: string | null;
  discountValue?: string | null;
  terms?: Record<string, unknown> | null;
  publishStatus: VoucherPublishStatus;
  /** The frozen on-chain `VoucherTerms`, once published. */
  suiTermsId?: string | null;
  /** The refund policy published with the terms. */
  refundPolicy?: VoucherRefundPolicySnapshot | null;
  totalSupply?: number | null;
  /** `null` is no limit. */
  perMemberLimit: number | null;
  claimedCount: number;
  status: VoucherStatus;
  startsAt?: string | null;
  expiresAt?: string | null;
  /** `null`: every customer's voucher expires at `expiresAt`. */
  validForDays: number | null;
  metadata?: Record<string, unknown> | null;
  /** On every catalog response (not a member's vouchers): the latest approval request, `null` if there never was one. */
  approval?: VoucherApprovalDto | null;
  /** The batch it was created or last imported in (`createVoucherBatch`), `null` if created on its own. */
  batchId?: string | null;
  /** The campaign it belongs to (OCT-340), `null` if none. */
  campaignId?: string | null;
  /** Who created it (or last replaced it by importing its code again); `null` if not recorded. */
  createdBy: VoucherActorRef;
  /**
   * Who took it live: whoever activated it, or the Owner who approved it. Set when publishing starts
   * (again on a retry after a failed publish); `null` until then, or when not recorded.
   */
  activatedBy: VoucherActorRef;
  activatedAt: string | null;
  /** Set when the Owner ended it early ("End now", `status: 'EXPIRED'`); `null` otherwise. */
  endedEarly: VoucherEndedEarly | null;
  createdAt: string;
  updatedAt: string;
  /** Catalog reads only (list and detail): how many copies members hold, by status. */
  copyCounts?: VoucherCopyCounts;
}

/**
 * The Owner ended a published voucher before its claim window closed (`POST …/vouchers/:id/end`). It
 * is `EXPIRED` from then on, like a voucher whose window closed: nobody can claim or be given it, and it
 * can't come back. Its terms on-chain stay as published, and copies members hold keep their own
 * deadline. To offer it again, duplicate it under a new code.
 */
export interface VoucherEndedEarly {
  endedAt: string;
  /** The Owner who ended it; `null` when that account was deleted since. */
  endedBy: VoucherActorRef;
}

/**
 * Every copy of a voucher ever issued, by status, for its whole life (not a time window). An
 * `AVAILABLE` copy already past its deadline counts as expired.
 */
export interface VoucherCopyCounts {
  reserved: number;
  available: number;
  redeemed: number;
  expired: number;
  cancelled: number;
  /** Copies bought with points, not cancelled and not refunded: `paid × pointsCost` is the points it took in. */
  paid: number;
  /** Available copies whose deadline falls within the next 7 days. */
  expiringSoon: number;
}

export interface ClaimVoucherRequest {
  organizationEndUserId: string;
  /** Persist the same key across retries. Use a new key only after a claim is CANCELLED. */
  idempotencyKey: string;
}

export interface ClaimVoucherResponse {
  /** Present, and true, only on what a sandbox key made or reads (role gaps). */
  isSandbox?: true;
  refundPolicy?: VoucherRefundPolicySnapshot;
  voucherOwnershipId: string;
  voucherId: string;
  organizationEndUserId: string;
  serialCode: string;
  status: VoucherOwnershipStatus;
  /** Zero until the customer-signed debit is confirmed on-chain. */
  pointsDeducted: number;
  pointsCost?: number;
  transactionId?: string | null;
  /** Every claim is RESERVED until the chain confirms it. Only a paid claim has bytes to sign. */
  digest?: string | null;
  transactionBytes?: string | null;
  claimedAt: string;
  /**
   * This customer's own deadline (`voucherUseDeadline`). While RESERVED it is provisional: it is set
   * again from the chain's issue time, so time spent waiting for a signature doesn't count. The
   * final value arrives on `voucher.granted` or `credits.redemption.confirmed`.
   */
  expiresAt?: string | null;
  /**
   * The used voucher this one was reissued for (OCT-263, `reissueVoucher`); `null` for any other claim
   * or grant.
   */
  reissuedFromOwnershipId?: string | null;
}

/** Gives a customer a voucher without spending their points. */
export interface GrantVoucherRequest {
  organizationEndUserId: string;
  /** Persist the same key across retries. */
  idempotencyKey: string;
}

/** The longest `reason` a reissue takes, after trimming. */
export const VOUCHER_REISSUE_MAX_REASON_LENGTH = 500;

/**
 * Gives a customer a used voucher's benefit back as a new voucher of the same kind (OCT-263), for
 * example when the booking it paid for was cancelled in time. The used voucher stays used.
 */
export interface ReissueVoucherRequest {
  /** Persist the same key across retries. */
  idempotencyKey: string;
  /**
   * Why, in 1–500 characters, such as your booking reference. Kept with the new voucher. No personal
   * data.
   */
  reason: string;
}

/** Asks the customer to use a voucher. Only their signature marks it used. */
/**
 * One voucher, by `serialCode`. To use several of one customer's vouchers with one signature, send
 * `PrepareVoucherUsesRequest` instead. How vouchers combine, and the discount, stay with you.
 */
export interface PrepareVoucherUseRequest {
  serialCode: string;
  /** Persist the same key across retries. */
  idempotencyKey: string;
  /** Your order, echoed on the response and on each `voucher.redeemed`. 1–100 characters, no personal data. */
  orderReference?: string;
}

/**
 * Several vouchers of one customer, used in one transaction they sign once: the chain marks all of
 * them used, or none. 1–5 serials, no duplicates. If any one can't be used, nothing is prepared and
 * the error names its serial. The same key with another set or `orderReference` is a 409.
 */
export interface PrepareVoucherUsesRequest {
  serialCodes: string[];
  /** Persist the same key across retries. */
  idempotencyKey: string;
  /** Your order, echoed on the response and on each `voucher.redeemed`. 1–100 characters, no personal data. */
  orderReference?: string;
}

/** One voucher of a use, as prepared. */
export interface VoucherUseItem {
  voucherOwnershipId: string;
  voucherId: string;
  serialCode: string;
  /** AVAILABLE until the chain confirms the use. */
  status: VoucherOwnershipStatus;
  voucherTitle: string;
  discountType?: string | null;
  discountValue?: string | null;
}

/** What `POST /v1/rewards/vouchers/use` answers to `serialCodes`. */
export interface PrepareVoucherUsesResponse {
  /** Present, and true, only on what a sandbox key made or reads (role gaps). */
  isSandbox?: true;
  /** Every voucher of the use, in `serialCode` order. */
  vouchers: VoucherUseItem[];
  /** For the customer's device to sign, once for all of them. Null once the use has settled. */
  digest: string | null;
  transactionBytes: string | null;
  orderReference: string | null;
}

/** What `POST /v1/rewards/vouchers/use` answers to one `serialCode`: the voucher's fields at the top level too. */
export interface PrepareVoucherUseResponse extends VoucherUseItem, PrepareVoucherUsesResponse {}

/**
 * `POST /v1/rewards/vouchers/use/cancel`: a prepared use the customer hasn't signed ends now; its
 * vouchers can be used again at once. Named by the key it was prepared under. Once the customer has
 * signed it is a 409. Cancelling again answers the same.
 */
export interface CancelVoucherUseRequest {
  idempotencyKey: string;
}

export interface CancelVoucherUseResponse {
  /** Present, and true, only on a sandbox cancel. */
  isSandbox?: true;
  idempotencyKey: string;
  status: 'CANCELLED';
}

export interface FinalizeVoucherUseRequest {
  digest: string;
  signature: string;
}

/** One voucher the chain marked used. */
export interface RedeemedVoucher {
  voucherOwnershipId: string;
  voucherId: string;
  serialCode: string;
  status: VoucherOwnershipStatus;
  redeemedAt: string;
  voucherTitle: string;
  discountType?: string | null;
  discountValue?: string | null;
  /** The customer-signed transaction that marked it used, shared by every voucher of the use. */
  blockchainDigest: string;
}

/** What finalize answers for a use of several vouchers. */
export interface RedeemVouchersResponse {
  /** Present, and true, only on what a sandbox key made or reads (role gaps). */
  isSandbox?: true;
  /** Every voucher of the use, in `serialCode` order. */
  vouchers: RedeemedVoucher[];
  blockchainDigest: string;
  orderReference: string | null;
}

/** What finalize answers for a use of one voucher: its fields at the top level too. */
export interface RedeemVoucherResponse extends RedeemedVoucher, RedeemVouchersResponse {}

export interface VoucherOwnershipDto {
  /** Present, and true, only on what a sandbox key made or reads (role gaps). */
  isSandbox?: true;
  refundPolicy?: VoucherRefundPolicySnapshot;
  id: string;
  voucherId: string;
  organizationEndUserId: string;
  serialCode: string;
  status: VoucherOwnershipStatus;
  claimedAt: string;
  redeemedAt?: string | null;
  /**
   * This customer's own deadline (`voucherUseDeadline`). While RESERVED it is provisional: it is set
   * again from the chain's issue time, so time spent waiting for a signature doesn't count. The
   * final value arrives on `voucher.granted` or `credits.redemption.confirmed`.
   */
  expiresAt?: string | null;
  /**
   * The used voucher this one was reissued for (OCT-263, `reissueVoucher`); `null` for any other claim
   * or grant.
   */
  reissuedFromOwnershipId?: string | null;
  voucher?: VoucherDto;
}

/**
 * How a member got a copy: bought with points, claimed for free, given by the business
 * (`grantVoucher`), or given back for a used one (`reissueVoucher`).
 */
export type VoucherCopyIssuedVia = 'PAID_CLAIM' | 'FREE_CLAIM' | 'GRANT' | 'REISSUE';

/**
 * `GET …/vouchers/{id}/copies`: newest first. `status` is a comma-separated list of
 * `VoucherOwnershipStatus` (default all), `serial` a serial code prefix (any case), `limit` 1–100
 * (default 25), `cursor` the last page's `nextCursor`.
 */
export interface VoucherCopyQuery {
  status?: string;
  serial?: string;
  limit?: number;
  cursor?: string;
}

/** One member's copy of a voucher, as the business sees it. Never the member's contact details. */
export interface VoucherCopyDto {
  id: string;
  voucherId: string;
  serialCode: string;
  status: VoucherOwnershipStatus;
  refundPolicy: VoucherRefundPolicySnapshot;
  claimedAt: string;
  redeemedAt: string | null;
  expiresAt: string | null;
  /** The used copy this one was given back for (`reissueVoucher`), `null` otherwise. */
  reissuedFromOwnershipId: string | null;
  member: { id: string; displayName: string | null };
  /** `null` for a copy of a free voucher issued before this was recorded: a grant and a free claim looked alike. */
  issuedVia: VoucherCopyIssuedVia | null;
  /**
   * Points the member paid when they got it, 0 for every other way. A later refund doesn't change it:
   * the copy's ledger evidence shows the refund, and `VoucherCopyCounts.paid` leaves refunded copies out.
   */
  pointsPaid: number;
  /** The business's order on the use, `null` if unused or used without one. */
  orderReference: string | null;
  /** The Sui transaction that issued it to the member; `null` until the chain has it. */
  claimDigest: string | null;
  /** The Sui transaction the member used it in; `null` until the chain has it. */
  useDigest: string | null;
  /**
   * Why the business gave it: the Owner's reason for a give from the console, or a reissue's. Kept by
   * OctaP only, never on chain. Null for a claim or an API grant.
   */
  reason: string | null;
}

export interface VoucherCopyPage {
  items: VoucherCopyDto[];
  nextCursor: string | null;
}

// ---------------------------------------------------------------------------------------------------
// Voucher batches (OCT-303): create many vouchers as one DRAFT batch, review them, then activate the
// whole batch at once, or archive it.
// ---------------------------------------------------------------------------------------------------

/** The most items one `createVoucherBatch` call takes; more is a 400 for the whole request. */
export const VOUCHER_BATCH_MAX_ITEMS = 100;

/** The longest batch `name`, after trimming. */
export const VOUCHER_BATCH_MAX_NAME_LENGTH = 120;

/** Where a batch came from: the console, or a merchant API key. */
export type VoucherBatchSource = 'CONSOLE' | 'API';

/**
 * One voucher of a batch: what `createVoucher` takes, without `status`. A batch is always DRAFT; it
 * goes live with `activateVoucherBatch`. Sending `status` makes that item an `INVALID` error.
 */
export type VoucherBatchItem = Omit<CreateVoucherRequest, 'status'>;

export interface CreateVoucherBatchRequest {
  /**
   * A label to tell batches apart, such as the CSV file's name or "nightly-sync 2026-11-22". Up to
   * `VOUCHER_BATCH_MAX_NAME_LENGTH` characters; it doesn't have to be unique. Left out or blank: none.
   */
  name?: string;
  /** 1 to `VOUCHER_BATCH_MAX_ITEMS` items. Each one is handled on its own: a bad item fails alone. */
  items: VoucherBatchItem[];
  /** Run every check and report each item's result, but write nothing. */
  dryRun?: boolean;
  /**
   * A campaign (OCT-340), not ENDED or ARCHIVED, that every voucher this batch creates (or brings back
   * from ARCHIVED) joins. A voucher the batch leaves as it is keeps its own campaign.
   */
  campaignId?: string;
}

/** Machine-readable reason an item was not written. */
export type VoucherBatchItemErrorCode =
  /** A field is wrong; `field` names it when Core can tell which one. */
  | 'INVALID'
  /** An earlier item of the same request has the same `code`. */
  | 'DUPLICATE_IN_BATCH';

/** One field where the stored voucher and the sent item differ, after normalizing both. */
export interface VoucherFieldDifference {
  field: string;
  stored: unknown;
  sent: unknown;
}

/**
 * What happened to one item, matched by its `index` in `items`. `code` is the natural key, unique
 * per organization:
 * - `created`: a new DRAFT voucher (`voucherId` is `null` on a dry run).
 * - `unchanged`: a voucher with this `code` already holds exactly these values; nothing is written.
 *   `movedToBatch` is `true` when it was a DRAFT of an archived batch and now belongs to this one.
 * - `conflict`: a voucher with this `code` holds other values and may not be overwritten (it is or
 *   was live, it is a DRAFT of an open batch, or a DRAFT created on its own). Nothing is written; use
 *   a new `code` to offer different terms.
 * - `replaced`: it was a DRAFT of an archived batch: it now holds the sent values and belongs to
 *   this batch.
 * - `error`: the item was not written; see `error`.
 */
export type VoucherBatchItemResult =
  | { index: number; code: string; status: 'created'; voucherId: string | null }
  | { index: number; code: string; status: 'unchanged'; voucherId: string; movedToBatch: boolean }
  | { index: number; code: string; status: 'conflict'; voucherId: string; differences: VoucherFieldDifference[] }
  | { index: number; code: string; status: 'replaced'; voucherId: string | null; differences: VoucherFieldDifference[] }
  | {
      index: number;
      /** `null` when the item has no usable `code`. */
      code: string | null;
      status: 'error';
      error: { code: VoucherBatchItemErrorCode; field: string | null; message: string };
    };

export interface VoucherBatchDto {
  id: string;
  organizationId: string;
  /** `null` when it was created without one. */
  name: string | null;
  source: VoucherBatchSource;
  /** A console user or an API key; `null` once that user or key is deleted. */
  createdBy: { type: 'USER' | 'API_CREDENTIAL'; id: string } | null;
  createdAt: string;
  /** Set once archived: the batch is hidden from the default list and can no longer be activated. */
  archivedAt: string | null;
  /** How many of its vouchers are in each status, e.g. `{ DRAFT: 98, ACTIVE: 2 }`. */
  statusCounts: VoucherBatchStatusCounts;
}

/**
 * How many of a batch's vouchers are in each status; a status with none is left out. A named type,
 * not `Partial<Record<VoucherStatus, number>>`: the OpenAPI generator names an inline generic after the
 * file's absolute path, which differs per machine.
 */
export interface VoucherBatchStatusCounts {
  DRAFT?: number;
  PENDING_APPROVAL?: number;
  ACTIVE?: number;
  PAUSED?: number;
  EXPIRED?: number;
  DEPLETED?: number;
  ARCHIVED?: number;
}

/** A batch with its vouchers. */
export interface VoucherBatchDetailDto extends VoucherBatchDto {
  vouchers: VoucherDto[];
}

export interface CreateVoucherBatchResponse {
  dryRun: boolean;
  /** `null` on a dry run, and when no item landed in the batch (all unchanged, conflict or error). */
  batch: VoucherBatchDto | null;
  items: VoucherBatchItemResult[];
}

export interface ListVoucherBatchesRequest {
  /** Include archived batches. Defaults to `false`. */
  includeArchived?: boolean;
}

/**
 * What a batch action did to one voucher of the batch. Every action handles each voucher on its own,
 * with the checks of the same action on a single voucher, made now.
 * - `publishing`: activate: its terms are on the way on-chain; ACTIVE once confirmed. An Owner's
 *   activation also approves the vouchers waiting for approval (OCT-59).
 * - `pendingApproval`: activate: the organization requires approval and the caller is not an Owner,
 *   so it waits for an Owner.
 * - `paused` / `resumed`: pause or resume took effect.
 * - `archived`: archive: a draft, or one waiting for approval (its request is withdrawn), is now
 *   `ARCHIVED`.
 * - `skipped`: nothing to do for this action, such as activating one already published, archiving
 *   one that is live, or pausing a draft. `status` says where it is. Calling the action again is safe.
 * - `failed`: the action didn't apply to it; `reason` says why (for example less than 24 hours left
 *   before `expiresAt`, or no supply left).
 */
export type VoucherBatchOutcome =
  'publishing' | 'pendingApproval' | 'paused' | 'resumed' | 'archived' | 'skipped' | 'failed';

/** The outcomes `activateVoucherBatch` can report. */
export type VoucherBatchActivationOutcome = 'publishing' | 'pendingApproval' | 'skipped' | 'failed';

export interface VoucherBatchActionResult {
  voucherId: string;
  code: string;
  outcome: VoucherBatchOutcome;
  /** The voucher's status after the action, e.g. why a `skipped` one was skipped. */
  status: VoucherStatus;
  /** Set when `outcome` is `failed`. */
  reason: string | null;
}

/** A voucher as an Owner reviewed it: its `updatedAt` at the time. */
export interface VoucherSeen {
  voucherId: string;
  updatedAt: string;
}

/**
 * `POST …/voucher-batches/:batchId/activate` from the console. `seen` lists the vouchers as the Owner
 * reviewed them (OCT-324). An Owner's activation approves a voucher waiting for approval, and, while
 * the organization requires approval, publishes a draft, only when it is listed with its current
 * `updatedAt`: one changed since (edited, or withdrawn and submitted again) or not listed is `failed`,
 * with the reason. Business Developers don't send it: their activation is a submission.
 */
export interface ActivateVoucherBatchRequest {
  seen?: VoucherSeen[];
}

/** The result of activate, pause, resume or archive on a batch. */
export interface VoucherBatchActionResponse {
  batch: VoucherBatchDto;
  vouchers: VoucherBatchActionResult[];
}
