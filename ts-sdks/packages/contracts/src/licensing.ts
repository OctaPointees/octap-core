/**
 * Licenses (OCT-329): what an organization may use, and until when. A license plan is a tier in the
 * catalogue the System Admin manages; a license is one organization's copy of a plan's
 * entitlements for a period. Billing never touches customers' points or vouchers.
 */

export type LicenseTier = 'TRIAL' | 'STARTER' | 'GROWTH' | 'ENTERPRISE';
export const LICENSE_TIERS: readonly LicenseTier[] = ['TRIAL', 'STARTER', 'GROWTH', 'ENTERPRISE'];

/**
 * Features a plan switches on. `core` (earn, redeem, vouchers, members, console) is never listed:
 * every license has it.
 */
export type LicenseFeature =
  'voucher.batches' | 'voucher.approval' | 'webhooks' | 'mcp' | 'assistant' | 'sandbox' | 'membership.levels';
export const LICENSE_FEATURES: readonly LicenseFeature[] = [
  'voucher.batches',
  'voucher.approval',
  'webhooks',
  'mcp',
  'assistant',
  'sandbox',
  'membership.levels',
];

/** Caps a plan sets. `null` is no limit. */
export interface LicenseLimits {
  /** Confirmed earns and redeems per license month. */
  transactionsMonthly: number | null;
  /** The organization's members (customers). */
  members: number | null;
  /** ACTIVE API keys. Core's own cap of 25 still applies. */
  apiKeys: number | null;
  /** ACTIVE Owners and Business Developers. */
  teamMembers: number | null;
  /**
   * AI assistant tokens (input and output) per license month (2026-12-20): a ceiling on what each
   * organization's assistant costs OctaP. At the limit new questions wait for the next license month.
   * A license granted before it existed has none (no limit).
   */
  assistantTokensMonthly: number | null;
}
export const LICENSE_LIMIT_KEYS: readonly (keyof LicenseLimits)[] = [
  'transactionsMonthly',
  'members',
  'apiKeys',
  'teamMembers',
  'assistantTokensMonthly',
];

/** What a plan grants, copied onto each license when it is created. */
export interface LicenseEntitlements {
  features: LicenseFeature[];
  limits: LicenseLimits;
}

/** After `endsAt`, new transactions keep working for this many days, then the license is EXPIRED. */
export const LICENSE_GRACE_DAYS = 7;

/**
 * Worked out from the dates, never stored: ACTIVE before `endsAt`, GRACE for
 * `LICENSE_GRACE_DAYS` after it, EXPIRED from then on.
 */
export type LicenseState = 'ACTIVE' | 'GRACE' | 'EXPIRED';

/** How a license came about. */
export type LicenseSource = 'TRIAL' | 'MIGRATION' | 'PURCHASE' | 'ADMIN';

export interface LicensePlanDto {
  id: string;
  tier: LicenseTier;
  name: string;
  /** Price of one month, an integer in VND. An order costs this times the months bought. */
  monthlyPriceVnd: number;
  /**
   * The monthly price to show when it isn't the one charged (a list price while the plans charge a
   * token amount); null: show `monthlyPriceVnd`. Orders and payments always use `monthlyPriceVnd`.
   */
  listPriceVnd: number | null;
  /** The terms, in months, it can be bought for; empty when it isn't bought by the month. */
  termMonthsAllowed: number[];
  /** A fixed length in days instead of months (the trial). */
  durationDays: number | null;
  entitlements: LicenseEntitlements;
  /** Offered to Owners to buy. A plan that isn't (the trial, a contract) is still granted. */
  purchasable: boolean;
  /** Inactive plans are kept for the licenses already on them but are no longer offered. */
  active: boolean;
  createdAt: string;
  updatedAt: string;
}

/**
 * A plan as anyone may read it, with no sign-in (`GET /v1/license-plans`, the octap.biz/plans
 * page): the active catalogue, the trial and plans granted by contract included.
 */
export interface PublicLicensePlanDto {
  tier: LicenseTier;
  name: string;
  /**
   * The monthly price the console shows, an integer in VND: the list price when the plan has one,
   * else the price charged. 0 for the trial and for a plan that isn't bought by the month.
   */
  monthlyPriceVnd: number;
  /** The terms, in months, it can be bought for; empty when it isn't bought by the month. */
  termMonthsAllowed: number[];
  /** A fixed length in days instead of months (the trial). */
  durationDays: number | null;
  entitlements: LicenseEntitlements;
  /** Bought from the console. The trial is granted on approval; a plan that isn't otherwise is by contract. */
  purchasable: boolean;
}

export interface LicenseDto {
  id: string;
  organizationId: string;
  planId: string;
  tier: LicenseTier;
  planName: string;
  /** The plan's entitlements as they were when this license was created. */
  entitlements: LicenseEntitlements;
  source: LicenseSource;
  startsAt: string;
  endsAt: string;
  graceEndsAt: string;
  state: LicenseState;
  /** Whole days until `endsAt`, 0 once it has passed. */
  daysLeft: number;
}

/**
 * How much of each limit is in use. `transactionsMonthly` counts the current license month, which
 * runs from `periodStart` to `periodEnd`; the last month ends at the license's `endsAt`, and once that
 * has passed it stays the last month.
 */
export interface LicenseUsage {
  periodStart: string;
  periodEnd: string;
  transactionsMonthly: number;
  /** ACTIVE members who aren't blocked or unverified. */
  members: number;
  /** ACTIVE API keys, sandbox ones included. */
  apiKeys: number;
  /** ACTIVE Owners and Business Developers. */
  teamMembers: number;
  /** AI assistant tokens used this license month. */
  assistantTokensMonthly: number;
}

/** `GET …/license`: the organization's current license and usage; `null` when it has none. */
export interface OrganizationLicenseDto {
  organizationId: string;
  license: LicenseDto | null;
  usage: LicenseUsage | null;
}

/** One license month's counted transactions, from `license_usage`. */
export interface LicenseHistoryMonth {
  periodStart: string;
  periodEnd: string;
  /** Accepted, less the ones that failed after: the same count the limit uses. */
  transactions: number;
  /** When the 80% and 100% warnings went out that month, if they did. */
  warned80At: string | null;
  warned100At: string | null;
  /** Requests refused with 402 that month (OCT-346). */
  refused: LicenseRefusalCounts;
  lastRefusedAt: string | null;
}

/**
 * Requests refused with 402 in one license month (OCT-346), by what they stopped. A missing feature
 * isn't a used-up quota and isn't counted.
 */
export interface LicenseRefusalCounts {
  /** Transactions turned away: earns, POS redeems or paid claims at 110% of the limit, or past an expired license's grace. */
  transactions: number;
  /** One more member, API key or team member refused at 100% of its limit. */
  resources: number;
}

/** One license an organization had, newest first, with the months it counted transactions in. */
export interface LicenseHistoryEntry {
  id: string;
  planId: string;
  tier: LicenseTier;
  planName: string;
  source: LicenseSource;
  entitlements: LicenseEntitlements;
  startsAt: string;
  endsAt: string;
  state: LicenseState;
  /** The license that replaced this one on an upgrade; it stopped counting then. */
  replacedByLicenseId: string | null;
  /**
   * Newest first. A month appears once a transaction was counted or a request refused in it, so a
   * quiet month has none.
   * Members, API keys and team members are counted live, so they have no history.
   */
  months: LicenseHistoryMonth[];
}

/** `GET /v1/platform/organizations/:organizationId/license/history` (OCT-346). */
export interface OrganizationLicenseHistoryDto {
  organizationId: string;
  licenses: LicenseHistoryEntry[];
}

/** A license's state for the System Admin's list; `NONE` is an organization that never had one. */
export type PlatformLicenseState = LicenseState | 'NONE';
export const PLATFORM_LICENSE_STATES: readonly PlatformLicenseState[] = ['ACTIVE', 'GRACE', 'EXPIRED', 'NONE'];

/**
 * One limit's use. `percent` is `floor(used × 100 / allowed)`: rounded down, so 80 is reached exactly
 * when the 80% warning goes out. Transactions can reach 110 (a month may go 10% over); the others
 * stop at 100. `allowed` and `percent` are `null` for no limit, or for an organization without a
 * license (it is never limited).
 */
export interface LicenseLimitUsage {
  used: number;
  allowed: number | null;
  percent: number | null;
}

/** The license in force, as `GET /v1/platform/licenses` shows it: `LicenseDto` without the entitlements. */
export interface PlatformLicenseSummary {
  id: string;
  planId: string;
  tier: LicenseTier;
  planName: string;
  source: LicenseSource;
  startsAt: string;
  endsAt: string;
  graceEndsAt: string;
  /** Whole days until `endsAt`, 0 once it has passed. */
  daysLeft: number;
}

/** Each limit's use, by limit. */
export interface PlatformLicenseUsage {
  transactionsMonthly: LicenseLimitUsage;
  members: LicenseLimitUsage;
  apiKeys: LicenseLimitUsage;
  teamMembers: LicenseLimitUsage;
  assistantTokensMonthly: LicenseLimitUsage;
}

/** One organization in `GET /v1/platform/licenses` (OCT-346). */
export interface PlatformLicenseListItem {
  organizationId: string;
  organizationName: string;
  /** The license in force, or `null` when the organization never had one. */
  license: PlatformLicenseSummary | null;
  state: PlatformLicenseState;
  /** The license month `usage.transactionsMonthly` counts; `null` without a license. */
  periodStart: string | null;
  periodEnd: string | null;
  /**
   * Transactions are this license month's counted ones: accepted, less those that failed after.
   * Members, API keys and team members are counted as they stand.
   */
  usage: PlatformLicenseUsage;
  /** The highest `percent` of the four limits; `null` when none has one. */
  usagePercent: number | null;
  /**
   * Requests refused with 402 in this license month, by what they stopped. An expired license keeps
   * counting on its last month.
   */
  refusedThisMonth: LicenseRefusalCounts;
}

/** `GET /v1/platform/licenses`. Archived organizations are left out. */
export interface PlatformLicenseListQuery {
  state?: PlatformLicenseState;
  tier?: LicenseTier;
  /** ACTIVE licenses that end within this many days (`daysLeft` at most this). */
  expiresWithinDays?: number;
  /** At least one limit at or above this percentage. */
  minUsagePercent?: number;
  /** `daysLeft` (soonest end first, the default) or `usage` (highest `usagePercent` first). */
  sort?: 'daysLeft' | 'usage';
  /** 1 to 100, 50 by default. */
  limit?: number;
  offset?: number;
}

export interface PlatformLicensePage {
  items: PlatformLicenseListItem[];
  /** Organizations matching the filters, across all pages. */
  total: number;
  limit: number;
  offset: number;
}

/** `POST /v1/platform/license-plans`. */
export interface CreateLicensePlanRequest {
  tier: LicenseTier;
  name: string;
  monthlyPriceVnd: number;
  listPriceVnd?: number | null;
  termMonthsAllowed?: number[];
  durationDays?: number | null;
  entitlements: LicenseEntitlements;
  purchasable?: boolean;
  active?: boolean;
}

/**
 * `PATCH /v1/platform/license-plans/:id`. Licenses already granted keep their own copy. A named
 * interface, not `Partial<Omit<…>>`: the OpenAPI generator names an inline generic after the file's
 * absolute path.
 */
export interface UpdateLicensePlanRequest {
  name?: string;
  monthlyPriceVnd?: number;
  listPriceVnd?: number | null;
  termMonthsAllowed?: number[];
  durationDays?: number | null;
  entitlements?: LicenseEntitlements;
  purchasable?: boolean;
  active?: boolean;
}

/**
 * Why a request was refused with 402 (OCT-329): the license doesn't include the feature, or the
 * organization has used up a limit. 403 stays for "not allowed whatever the plan".
 */
/**
 * Why a 402 refused the request. `LICENSE_EXPIRED`: the license is past its grace period, so new
 * transactions (earn, POS reserve, paid voucher claims) are refused until it is renewed.
 */
export type LicenseErrorCode = 'LICENSE_FEATURE_NOT_INCLUDED' | 'LICENSE_LIMIT_REACHED' | 'LICENSE_EXPIRED';

/** The body of a 402. `feature` or `limit` says which; `used` and `allowed` come with a limit. */
export interface LicenseErrorBody {
  statusCode: 402;
  code: LicenseErrorCode;
  message: string;
  feature?: LicenseFeature;
  limit?: keyof LicenseLimits;
  used?: number;
  /** The plan's limit. For transactions, `used` can be past it by the extra 10% a month may go over. */
  allowed?: number;
}

/**
 * New transactions are refused once a license month's count reaches this share of
 * `transactionsMonthly`: the 10% above the limit gives the partner time to upgrade or renew.
 */
export const LICENSE_TRANSACTION_HARD_LIMIT_PERCENT = 110;

/**
 * The shares of `transactionsMonthly` and `assistantTokensMonthly` that send a warning, once each
 * per license month.
 */
export type LicenseUsageThreshold = 80 | 100;
export const LICENSE_USAGE_THRESHOLDS: readonly LicenseUsageThreshold[] = [80, 100];

/**
 * `license.usage_threshold`: this license month's transactions, or AI assistant tokens, reached 80%
 * or 100% of the limit.
 */
export interface LicenseUsageThresholdEventData {
  limit: 'transactionsMonthly' | 'assistantTokensMonthly';
  threshold: LicenseUsageThreshold;
  used: number;
  /**
   * The plan's limit. New transactions stop at 110% of it; new assistant questions at 100%, until
   * the next license month.
   */
  allowed: number;
  periodStart: string;
  periodEnd: string;
}

/**
 * `license.limit_refused` (internal, OCT-346): the first transaction of a license month refused with
 * 402, at 110% of the limit (`LICENSE_LIMIT_REACHED`) or past an expired license's grace
 * (`LICENSE_EXPIRED`): the business is turning customers away. Later ones that month only add to
 * `license_usage.refused_transactions`, so the feed isn't flooded. A refused member, API key or team
 * member is only counted (`refused_resources`): whoever tried got the 402 in the console already.
 */
export interface LicenseLimitRefusedEventData {
  licenseId: string;
  tier: LicenseTier;
  planName: string;
  code: 'LICENSE_LIMIT_REACHED' | 'LICENSE_EXPIRED';
  /** `transactionsMonthly` when it was full; `null` for an expired license. */
  limit: 'transactionsMonthly' | null;
  used: number | null;
  allowed: number | null;
  periodStart: string;
  periodEnd: string;
}

/** Days before `endsAt` that send a reminder, latest first. */
export const LICENSE_EXPIRY_REMINDER_DAYS = [30, 7, 1] as const;

/**
 * A step of a license's end, in order: reminders before `endsAt`, then `GRACE` once it has passed
 * (still working), then `EXPIRED` once the grace period is over (new transactions refused).
 */
export type LicenseExpiryStage = 'DAYS_30' | 'DAYS_7' | 'DAYS_1' | 'GRACE' | 'EXPIRED';
export const LICENSE_EXPIRY_STAGES: readonly LicenseExpiryStage[] = ['DAYS_30', 'DAYS_7', 'DAYS_1', 'GRACE', 'EXPIRED'];

/**
 * `license.expiry_notice`: the organization's license reached a step of its end. Sent once per step.
 * A license already renewed sends nothing more, unless the next license lacks some of its features:
 * then it still sends the 30, 7 and 1 days reminders, with `featuresLost`, but never `GRACE` or
 * `EXPIRED`, since the next license starts on time. When several steps passed unseen (no worker ran),
 * only the current one is sent.
 */
export interface LicenseExpiryNoticeEventData {
  licenseId: string;
  stage: LicenseExpiryStage;
  tier: LicenseTier;
  planName: string;
  endsAt: string;
  graceEndsAt: string;
  /** Whole days until `endsAt`, 0 once it has passed. */
  daysLeft: number;
  /** The features of this license that the next one lacks: they stop when it starts. `[]` without a next one. */
  featuresLost: LicenseFeature[];
  /** The plan of the license that follows this one, or `null` when none does yet. */
  nextPlanName: string | null;
}

/**
 * `POST /v1/platform/organizations/:organizationId/license`, System Admin: grants `months` of
 * `planId`. It follows the current license (from its `endsAt`) while that is active or in grace,
 * and starts now once it has expired or when there is none.
 */
export interface RenewLicenseRequest {
  planId: string;
  months: number;
}

/**
 * An order to buy or renew a license (OCT-330), paid by bank transfer. `PAID` once the money
 * arrived, `CANCELED` when the Owner dropped it or chose another plan. `EXPIRED` is never stored:
 * it is a `PENDING` order past `expiresAt`, and a transfer for it is no longer accepted.
 */
export type LicenseOrderStatus = 'PENDING' | 'PAID' | 'CANCELED';
export type LicenseOrderState = LicenseOrderStatus | 'EXPIRED';

/** How long an order can be paid. */
export const LICENSE_ORDER_TTL_HOURS = 24;

/** Every payment code starts with this, then 8 digits; SePay finds it in the transfer content. */
export const LICENSE_PAYMENT_CODE_PREFIX = 'OCTAP';

/** `POST /v1/console/organizations/:organizationId/license/orders`, Owner only. */
export interface CreateLicenseOrderRequest {
  planId: string;
  /** One of the plan's `termMonthsAllowed`. */
  termMonths: number;
}

/** An order and how to pay it. The amount is always the plan's monthly price times the term. */
export interface LicenseOrderDto {
  id: string;
  organizationId: string;
  planId: string;
  tier: LicenseTier;
  planName: string;
  termMonths: number;
  amountVnd: number;
  /** Put it in the transfer content as is: that is how the payment is matched to this order. */
  paymentCode: string;
  state: LicenseOrderState;
  /** VietQR image for exactly `amountVnd`, with `paymentCode` as the transfer content. */
  qrUrl: string;
  bankAccount: string;
  bankCode: string;
  expiresAt: string;
  paidAt: string | null;
  createdAt: string;
}

/**
 * A bank transfer SePay reported (OCT-330): `RECEIVED` until the worker processes it, then `MATCHED`
 * (it paid an order, by itself or by a System Admin's `pay`), `UNMATCHED` (a System Admin decides),
 * `IGNORED` (money going out, or set aside by a System Admin) or `REFUNDED` (sent back in full).
 */
export type PaymentTransferStatus = 'RECEIVED' | 'MATCHED' | 'UNMATCHED' | 'IGNORED' | 'REFUNDED';

/** How Core learned of a transfer: SePay's webhook, or the daily reconciliation with SePay's API. */
export type PaymentTransferSource = 'WEBHOOK' | 'RECONCILE';

/** Why a transfer was not matched to an order. */
export type PaymentUnmatchedReason =
  | 'NO_CODE'
  | 'UNKNOWN_CODE'
  | 'UNDERPAID'
  | 'ORDER_EXPIRED'
  | 'ORDER_CANCELED'
  | 'ORDER_ALREADY_PAID'
  /** Processing failed unexpectedly; the transfer waits for a System Admin. */
  | 'PROCESSING_ERROR';

/**
 * A transfer paid an order: `license.activated` (bought while none was in force, or after one
 * expired), `license.renewed` (the same or a lower tier: it follows the license still active or in
 * grace) or `license.upgraded` (a higher tier: it starts now, and replaces the license in force and
 * any queued after it, whose days left are added as `bonusDays`).
 */
export interface LicensePurchasedEventData {
  licenseId: string;
  orderId: string;
  paymentCode: string;
  tier: LicenseTier;
  planName: string;
  termMonths: number;
  amountVnd: number;
  /** What came in above the order's amount, to refund; 0 when exact. */
  overpaidVnd: number;
  startsAt: string;
  /** On an upgrade, `bonusDays` past the term. */
  endsAt: string;
  /**
   * `license.upgraded` only: the days the replaced licenses had left, added at the new plan's price
   * (whole days, rounded down). 0 otherwise.
   */
  bonusDays: number;
}

/**
 * `license.payment_needs_attention`: a transfer for one of the organization's orders couldn't pay it
 * (too little, or the order had expired, was canceled or was already paid). OctaP reviews it.
 */
export interface LicensePaymentNeedsAttentionEventData {
  transferId: string;
  orderId: string;
  paymentCode: string;
  reason: Exclude<PaymentUnmatchedReason, 'NO_CODE' | 'UNKNOWN_CODE' | 'PROCESSING_ERROR'>;
  receivedVnd: number;
  expectedVnd: number;
}

/** What a System Admin did to a transfer (OCT-330 part 3). */
export type PaymentTransferAction = 'PAY' | 'REFUND' | 'IGNORE';

/** One System Admin action on a transfer, as recorded: never edited or removed. */
export interface PaymentTransferActionDto {
  id: string;
  action: PaymentTransferAction;
  reason: string;
  /** `REFUND`: the amount sent back. */
  amountVnd: number | null;
  /** `PAY`: the order it paid. */
  orderId: string | null;
  /** `REFUND`: the bank's reference of the transfer back, when given. */
  bankReference: string | null;
  /** The System Admin, a console user id. */
  actorId: string | null;
  createdAt: string;
}

/** A transfer, for the System Admin (`GET /v1/platform/payment-transfers`). */
export interface PaymentTransferDto {
  id: string;
  source: PaymentTransferSource;
  /** SePay's id from the webhook; null for one found by reconciliation only. */
  sepayId: number | null;
  /** SePay's API id (a UUID), for one found by reconciliation. */
  sepayTransactionId: string | null;
  gateway: string;
  accountNumber: string;
  transferType: 'in' | 'out';
  amountVnd: number;
  /** The `OCTAP` payment code found, or null. */
  code: string | null;
  content: string;
  /** The bank's reference of the transfer. */
  referenceCode: string | null;
  /** When the money moved. */
  transactionAt: string;
  status: PaymentTransferStatus;
  /** Why it was not matched (`PaymentUnmatchedReason`), or `OUTGOING`. Kept after a System Admin pays it. */
  reason: string | null;
  organizationId: string | null;
  orderId: string | null;
  /** What came in above the order's amount. */
  overpaidVnd: number;
  /** What was sent back, recorded by `refund`. */
  refundedVnd: number;
  receivedAt: string;
  processedAt: string | null;
}

/** One transfer with SePay's payload as sent and every System Admin action on it. */
export interface PaymentTransferDetailDto extends PaymentTransferDto {
  raw: Record<string, unknown>;
  actions: PaymentTransferActionDto[];
}

/**
 * `GET /v1/platform/payment-transfers`: `status` defaults to `UNMATCHED`, the ones waiting for a
 * System Admin; `ALL` lists every status. `limit` is 1 to 100, 50 by default.
 */
export interface PaymentTransferListQuery {
  status?: PaymentTransferStatus | 'ALL';
  cursor?: string;
  limit?: number;
}

/** Newest first; pass `nextCursor` back as `cursor` for the next page. */
export interface PaymentTransferPage {
  items: PaymentTransferDto[];
  nextCursor: string | null;
}

/**
 * `POST /v1/platform/payment-transfers/:id/pay`: pays an order with an `UNMATCHED` transfer, as if
 * it had matched. `orderId` names another order (a wrong code in the content); without it, the
 * order the transfer was matched to (past its 24 hours, or short and accepted anyway).
 */
export interface PayPaymentTransferRequest {
  orderId?: string;
  reason: string;
}

/**
 * `POST /v1/platform/payment-transfers/:id/refund`: records money sent back outside OctaP (SePay
 * can't refund a bank transfer). At most what is left of an `UNMATCHED` transfer, or of what a
 * `MATCHED` one paid above its order.
 */
export interface RefundPaymentTransferRequest {
  amountVnd: number;
  reason: string;
  bankReference?: string;
}

/** `POST /v1/platform/payment-transfers/:id/ignore`: sets an `UNMATCHED` transfer aside as not OctaP's. */
export interface IgnorePaymentTransferRequest {
  reason: string;
}
