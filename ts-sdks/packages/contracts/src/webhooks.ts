import type { CancelledBy } from './identity.js';
import type { DisputeKind, DisputeRejectReason, DisputeResolution } from './disputes.js';
import type { ProgramRuleChange, ProgramRulesVersion } from './program-terms.js';
import type {
  LicenseExpiryNoticeEventData,
  LicensePaymentNeedsAttentionEventData,
  LicensePurchasedEventData,
  LicenseUsageThresholdEventData,
} from './licensing.js';
import type { BudgetWarningThreshold } from './loyalty.js';
import type { MembershipChangeCause, MembershipDowngrade, MembershipMode, MembershipRule } from './membership.js';
import type {
  RedeemedVoucher,
  VoucherActorRef,
  VoucherEndedEarly,
  VoucherOwnershipStatus,
  VoucherPublishStatus,
  VoucherStatus,
} from './rewards.js';

export type WebhookEndpointStatus = 'ACTIVE' | 'DISABLED';
export type WebhookDeliveryStatus = 'PENDING' | 'DELIVERED' | 'DEAD_LETTER';

export interface WebhookEndpointDto {
  id: string;
  organizationId: string;
  url: string;
  description?: string | null;
  status: WebhookEndpointStatus;
  /**
   * The event types this endpoint receives; `null` for every type. `webhook.test` always goes through.
   * @TJS-type ["array", "null"]
   */
  eventTypes: WebhookEventType[] | null;
  /**
   * Why it is `DISABLED`: `FAILING` when OctaP turned it off after its deliveries kept failing for
   * `WEBHOOK_AUTO_DISABLE_AFTER_HOURS`; `null` when a person did, or while it is `ACTIVE`.
   */
  disabledReason: 'FAILING' | null;
  /** Since when its deliveries have been failing with no success in between; `null` while they succeed. */
  failingSince: string | null;
  /** Until when the secret before the last rotation still signs deliveries too; `null` when there is none. */
  previousSecretExpiresAt: string | null;
  createdAt: string;
  updatedAt: string;
}

/** Only ever returned on register/rotate — the secret is never included in a list or get. */
export interface WebhookEndpointWithSecretDto extends WebhookEndpointDto {
  secret: string;
}

export interface RegisterWebhookEndpointRequest {
  url: string;
  description?: string;
  /** Only these event types; leave it out, or send `null`, for every type. */
  eventTypes?: WebhookEventType[] | null;
}

/** `PATCH …/webhooks/endpoints/:id`: what to change; a field left out stays as it is. */
export interface UpdateWebhookEndpointRequest {
  /**
   * Only these event types, or `null` for every type.
   * @TJS-type ["array", "null"]
   */
  eventTypes?: WebhookEventType[] | null;
  /** @TJS-type ["string", "null"] */
  description?: string | null;
}

/** `POST …/webhooks/endpoints/:id/replay`: sends again every DEAD_LETTER delivery of this endpoint since `since`. */
export interface ReplayWebhookDeliveriesRequest {
  /** An ISO 8601 time: deliveries created at or after it. */
  since: string;
}

export interface ReplayWebhookDeliveriesResult {
  /** How many deliveries were queued again, at most `WEBHOOK_BULK_REPLAY_LIMIT`. */
  replayed: number;
  /** Whether more were left, past the limit: send the same request again. */
  more: boolean;
}

/** One HTTP attempt of a delivery, newest first in `GET …/deliveries/:id/attempts`. */
export interface WebhookDeliveryAttemptDto {
  id: string;
  deliveryId: string;
  /** 1 for the first attempt; a replay counts from 1 again. */
  attemptNumber: number;
  attemptedAt: string;
  /** The receiver's HTTP status; `null` when no answer came (a timeout, a refused connection). */
  responseStatus: number | null;
  durationMs: number;
  /** The first `WEBHOOK_ATTEMPT_BODY_LIMIT` characters of the receiver's answer, when it gave one. */
  responseBody: string | null;
  /** Why it failed without an answer, or `HTTP <status>`; `null` on success. */
  error: string | null;
}

/** One event as `GET /v1/events` lists it: the same `id`, `type` and `data` its webhook carries. */
export interface OrganizationWebhookEventDto {
  id: string;
  sequence: number;
  type: WebhookEventType;
  data: unknown;
  occurredAt: string;
}

export interface OrganizationWebhookEventPage {
  items: OrganizationWebhookEventDto[];
  /** Pass as `after` for the next page; `null` once you have every event recorded so far. */
  nextAfter: number | null;
  /** Set on a sandbox key's page, which is always empty: events are live data (OCT-297). */
  isSandbox?: true;
}

/** The version of the delivered body's shape, sent as its `apiVersion`. */
export const WEBHOOK_API_VERSION = '2026-12-06';
/** The header with the timestamped signatures: `t=<unix seconds>,v1=<hex>[,v1=<hex>]`. */
export const WEBHOOK_SIGNATURE_HEADER = 'x-octap-webhook-signature';
/** The older header: an HMAC of the body alone, with the current secret. Kept for one release. */
export const WEBHOOK_LEGACY_SIGNATURE_HEADER = 'x-octap-signature';
/** How old a signed timestamp `@octap/sdk` accepts by default. */
export const WEBHOOK_SIGNATURE_TOLERANCE_SECONDS = 300;
/** How long the secret before a rotation keeps signing deliveries, next to the new one. */
export const WEBHOOK_SECRET_GRACE_HOURS = 24;
/** An endpoint whose deliveries fail this long with no success in between is turned off. */
export const WEBHOOK_AUTO_DISABLE_AFTER_HOURS = 72;
/** The most deliveries one bulk replay queues. */
export const WEBHOOK_BULK_REPLAY_LIMIT = 1000;
/** How much of a receiver's answer an attempt keeps. */
export const WEBHOOK_ATTEMPT_BODY_LIMIT = 1024;

/** `POST …/webhooks/endpoints/:id/test`: the text the test event carries, 1–500 characters. */
export interface SendWebhookTestEventRequest {
  message: string;
}

export interface WebhookDeliveryDto {
  /** This delivery (to replay it). Not the event's id: one event goes to every endpoint. */
  id: string;
  /** The event delivered, sent as the body's `id` and `x-octap-event-id`. */
  eventId: string;
  endpointId: string;
  eventType: string;
  status: WebhookDeliveryStatus;
  attemptCount: number;
  nextAttemptAt: string;
  lastResponseStatus?: number | null;
  lastError?: string | null;
  createdAt: string;
  updatedAt: string;
}

/**
 * `organization.suspension_scheduled`: OctaP will suspend the organization at `effectiveAt` (OCT-439).
 * Until then everything works; then its API keys answer 403 `ORGANIZATION_SUSPENDED`. `notice` is
 * what OctaP wrote for the team (null for none), `contactEmail` where to write if it is a mistake.
 */
export interface OrganizationSuspensionScheduledEventData {
  changeRequestId: string;
  effectiveAt: string;
  notice: string | null;
  contactEmail: string | null;
}
/** `organization.suspended`: OctaP suspended the organization, at once or once its notice ran out. */
export interface OrganizationSuspendedEventData {
  changeRequestId: string;
  suspendedAt: string;
  notice: string | null;
  contactEmail: string | null;
}
/**
 * `organization.suspension_cancelled`: a scheduled suspension won't happen. `organization.reinstated`:
 * OctaP lifted a suspension, and the API keys work again.
 */
export interface OrganizationSuspensionEventData {
  changeRequestId: string;
}
/**
 * `organization.closure_scheduled`: OctaP approved the business's request to close, and it closes at
 * `closesAt`. Until then customers use what they hold, but nothing new is earned, created or
 * activated (409 `ORGANIZATION_CLOSING`). Tell your customers now.
 */
export interface OrganizationClosureScheduledEventData {
  changeRequestId: string;
  closesAt: string;
}
/**
 * `organization.closure_cancelled`: an Owner cancelled a scheduled closing; everything works again.
 * Vouchers ended and copies refunded at approval stay so.
 */
export interface OrganizationClosureCancelledEventData {
  changeRequestId: string;
}
/**
 * `organization.closed`: the organization is archived for good. Its API keys are revoked and its
 * webhook endpoints turned off, so this is the last event they receive.
 */
export interface OrganizationClosedEventData {
  changeRequestId: string;
  closedAt: string;
}

/** Every event OctaP delivers; sent as `x-octap-event-type` and as the body's `type`. */
export type WebhookEventType =
  | 'credits.earned'
  | 'credits.earn.confirmed'
  | 'credits.earn.failed'
  | 'credits.earn.awaiting_budget'
  | 'credits.redemption.confirmed'
  | 'credits.reversed'
  | 'activity.unrecognised'
  | 'voucher.granted'
  | 'voucher.redeemed'
  | 'voucher.created'
  | 'voucher.submitted'
  | 'voucher.returned'
  | 'voucher.activated'
  | 'voucher.publish.failed'
  | 'voucher.paused'
  | 'voucher.archived'
  | 'voucher.expired'
  | 'voucher.member_expired'
  | 'budget.low'
  | 'budget.issuance_unusual'
  | 'points.expiring'
  | 'license.usage_threshold'
  | 'license.expiry_notice'
  | 'budget.topped_up'
  | 'budget.top_up.failed'
  | 'program.provisioned'
  | 'program.provision.failed'
  | 'program.earn_rate.changed'
  | 'program.earn_rate.failed'
  | 'program.rules.scheduled'
  | 'program.rules.changed'
  | 'program.rules.failed'
  | 'license.activated'
  | 'license.renewed'
  | 'license.upgraded'
  | 'license.payment_needs_attention'
  | 'organization.suspension_scheduled'
  | 'organization.suspension_cancelled'
  | 'organization.suspended'
  | 'organization.reinstated'
  | 'organization.closure_scheduled'
  | 'organization.closure_cancelled'
  | 'organization.closed'
  | 'membership.level.changed'
  | 'membership.settings.changed'
  | 'member.created'
  | 'member.dispute.opened'
  | 'member.dispute.resolved'
  | 'credits.redemption.failed'
  | 'voucher.member_expiring'
  | 'webhook.test';

/**
 * `credits.earned`: an earn was *accepted* and is on its way to the chain (status PENDING).
 * `newBalance` is the confirmed balance, which does not include it yet; wait for
 * `credits.earn.confirmed` before treating the points as spendable.
 */
export interface CreditsEarnedEventData {
  transactionId: string;
  organizationEndUserId: string;
  purchaseAmount: number;
  estimatedPoints: number;
  newBalance: number;
  /** The campaign whose multiplier boosted it (OCT-340); absent for an ordinary earn. */
  campaignId?: string;
  /** With `campaignId`: true when the campaign applied on its own (`autoApply`), the earn naming none. */
  campaignAutoApplied?: boolean;
  /**
   * The whole boost, in basis points: `10000` (1x) for none. A campaign's and the customer's level's
   * extras are added, capped at 10x.
   */
  multiplierBps: number;
  /** The membership level whose extra points boosted it (OCT-411); absent when none did. */
  level?: { id: string; name: string; multiplierBps: number };
}

/**
 * `credits.earn.confirmed` / `credits.redemption.confirmed`: the chain confirmed the transaction.
 * Sent exactly once per transaction, however it was confirmed (the submitting worker, POS
 * finalize, or the indexer catching up).
 */
export interface CreditsChainConfirmedEventData {
  transactionId: string;
  organizationEndUserId: string;
  /** For an earn, the amount actually credited on-chain, not the requested purchase amount. */
  pointsAmount: number;
  /** The confirmed balance right after this transaction. */
  newBalance: number;
  blockchainDigest: string;
  /**
   * Only on `credits.redemption.confirmed` for a paid voucher claim: the voucher it bought, now
   * AVAILABLE, with its final `expiresAt` counted from the chain's issue time. The claim response's
   * `expiresAt` was provisional.
   */
  voucher?: { voucherOwnershipId: string; expiresAt: string | null };
}

/**
 * Why an accepted earn failed:
 * - `BUDGET_EXHAUSTED`: the program's budget could not cover it, and no top-up came within
 *   `EARN_AWAITING_BUDGET_HOURS` (or, before earns waited, at once).
 * - `REJECTED`: the chain refused it, or it was waiting for budget when the program, organization or
 *   license stopped accepting earns.
 * - `CANCELLED`: the business reversed it while it was waiting for budget.
 */
export type EarnFailureCode = 'BUDGET_EXHAUSTED' | 'REJECTED' | 'CANCELLED';

/**
 * `credits.earn.awaiting_budget`: an accepted earn the program's budget can't cover now. Nothing is
 * credited and no budget is used. OctaP sends it once a top-up covers it, in the order earns arrived:
 * then `credits.earn.confirmed` follows as usual. If none comes by `awaitingUntil`,
 * `credits.earn.failed` follows with `BUDGET_EXHAUSTED`. Reversing it meanwhile cancels it
 * (`credits.earn.failed` with `CANCELLED`). A retry under the same key returns it, still waiting.
 */
export interface CreditsEarnAwaitingBudgetEventData {
  transactionId: string;
  organizationEndUserId: string;
  purchaseAmount: number | null;
  estimatedPoints: number;
  /** When it fails if no top-up covers it first. */
  awaitingUntil: string;
}

/**
 * `credits.earn.failed`: an accepted earn definitely failed. Its hold was released and nothing was
 * credited. Its key stays used, so a new attempt needs a new key.
 */
export interface CreditsEarnFailedEventData {
  transactionId: string;
  organizationEndUserId: string;
  purchaseAmount: number | null;
  estimatedPoints: number;
  failureCode: EarnFailureCode;
}

/**
 * Why a spend of points failed:
 * - `REJECTED`: the chain refused the customer-signed transaction.
 * - `NOT_SIGNED`: the customer never signed it, and its hold ran out.
 * - `CANCELLED`: the business cancelled it before the customer signed (`cancelRedemption`).
 */
export type RedemptionFailureCode = 'REJECTED' | 'NOT_SIGNED' | 'CANCELLED';

/**
 * `credits.redemption.failed`: a spend of points (a checkout redemption or a paid voucher claim) will
 * never be confirmed. Its hold was released, so the points are spendable again, and nothing was
 * debited. A paid claim's voucher goes back to the stock.
 */
export interface CreditsRedemptionFailedEventData {
  transactionId: string;
  organizationEndUserId: string;
  /** The points that were held, and are back in the balance. */
  pointsAmount: number;
  failureCode: RedemptionFailureCode;
  /**
   * Who cancelled it, when `failureCode` is `CANCELLED`: the business (through the API) or the
   * customer (Cancel in OctaP's confirmation box). Absent otherwise.
   */
  cancelledBy?: CancelledBy;
}

/** A membership level as an event carries it: its name and extra points when the event was recorded. */
export interface MembershipLevelRef {
  id: string;
  name: string;
  /** `10000` (1x) when the level gives no extra points. */
  multiplierBps: number;
}

/**
 * `membership.level.changed`: a customer's membership level changed (OCT-408). Sent once per change,
 * never when a check keeps the customer where they are, and not while the levels are `OFF`.
 * - `cause`: `MOVED_UP` / `MOVED_DOWN` by OctaP's rules, `SET_BY_OWNER` / `SET_BY_SERVER` by hand or by
 *   the business's server, `LEVEL_REMOVED` when the Owner removed the customer's level.
 * - `reversedTransactionId`: set when a refund (a reversed earn) lowered the level.
 */
export interface MembershipLevelChangedEventData {
  organizationEndUserId: string;
  /** `null`: the customer had no level. */
  from: MembershipLevelRef | null;
  /** `null`: the customer has no level now. */
  to: MembershipLevelRef | null;
  /** By the order of the levels: `UP` toward the highest. */
  direction: 'UP' | 'DOWN';
  cause: MembershipChangeCause;
  reversedTransactionId: string | null;
}

/**
 * `membership.settings.changed`: an Owner saved the membership settings. Customers it moves each get
 * their own `membership.level.changed`: right away for a removed level, and after OctaP checks them
 * again when the rules changed.
 */
export interface MembershipSettingsChangedEventData {
  mode: MembershipMode;
  rule: MembershipRule | null;
  downgrade: MembershipDowngrade;
  /** Lowest first, as saved. */
  levels: (MembershipLevelRef & { target: number | null })[];
  /** The levels this change removed. */
  removedLevelIds: string[];
}

/**
 * `member.created`: a customer joined the organization's program for the first time, by signing in to
 * it. Sent once per customer; signing in again sends nothing.
 */
export interface MemberCreatedEventData {
  organizationEndUserId: string;
  /** Whether the customer agreed to share their phone number with the business as they joined (OCT-424). */
  phoneShared: boolean;
  joinedAt: string;
}

/**
 * `member.dispute.opened` (role gaps): a member filed a dispute on the member portal. For
 * `NOT_CREDITED`, re-send the earn for `orderReference` if your system missed it: the dispute closes
 * once its points are confirmed. Answer the others in the console.
 */
export interface MemberDisputeOpenedEventData {
  disputeId: string;
  organizationEndUserId: string;
  kind: DisputeKind;
  transactionId: string | null;
  voucherOwnershipId: string | null;
  orderReference: string | null;
  purchasedOn: string | null;
  purchaseAmount: number | null;
}

/** `member.dispute.resolved` (role gaps): a dispute was closed, fixed (`RESOLVED`) or `REJECTED`. */
export interface MemberDisputeResolvedEventData {
  disputeId: string;
  organizationEndUserId: string;
  kind: DisputeKind;
  status: 'RESOLVED' | 'REJECTED';
  resolution: DisputeResolution | null;
  /**
   * Why it was rejected. Show a member only `DISPUTE_REJECT_REASONS_SHOWN`: `SUSPECTED_FRAUD` and
   * `OTHER` are the shop's own, and the member portal shows no reason for them.
   */
  rejectReason: DisputeRejectReason | null;
  /** The reversal or the earn that fixed it. */
  resultTransactionId: string | null;
  /** The new voucher copy that fixed it. */
  resultVoucherOwnershipId: string | null;
}

/**
 * `voucher.member_expiring`: a customer's voucher is unused and expires within
 * `VOUCHER_EXPIRING_NOTICE_DAYS` (3 days). Sent once per voucher, to remind the customer.
 * `voucher.member_expired` follows if it is still unused at `expiresAt`.
 */
export interface VoucherMemberExpiringEventData {
  voucherOwnershipId: string;
  voucherId: string;
  organizationEndUserId: string;
  serialCode: string;
  expiresAt: string;
}

/** How long before a customer's voucher expires `voucher.member_expiring` is sent. */
export const VOUCHER_EXPIRING_NOTICE_DAYS = 3;

/**
 * `budget.low`, by `trigger`:
 * - `USED_PERCENT`: the fullest budget shard rose past one of the Owner's `usedPercents`. Sent once per
 *   crossing; a top-up that brings usage back below it lets it fire again.
 * - `DAYS_LEFT`: at the last 30 days' pace the budget lasts fewer than the Owner's `daysLeft`. At most
 *   once a day.
 * Checked every 5 minutes, not on each earn.
 */
export interface BudgetLowEventData {
  /** The highest `usedPercents` value reached now; 0 when none is (only on a `DAYS_LEFT` alert). */
  threshold: BudgetWarningThreshold;
  remaining: number;
  capacity: number;
  trigger: 'USED_PERCENT' | 'DAYS_LEFT';
  /** At the last 30 days' pace; null when nothing was issued in them. */
  daysLeft: number | null;
  /** The Owner's `daysLeft` setting the alert compared against; null when it is off. */
  daysLeftThreshold: number | null;
  /** Earns waiting for a top-up, and their points. */
  awaitingEarns: number;
  awaitingPoints: number;
}

/**
 * `budget.issuance_unusual`: points are being issued unusually, by the Owner's own settings:
 * - `DAILY_ABOVE`: the points issued since midnight (the organization's time zone) passed
 *   `threshold`, the Owner's `dailyPoints`. Once a day. A leaked API key or a store sending wrong
 *   earns looks like this.
 * - `NO_EARNS`: no earn came in for `threshold` hours, the Owner's `quietHours`. Once per quiet
 *   spell: the next earn starts a new one. A store that stopped sending earns looks like this.
 */
export interface BudgetIssuanceUnusualEventData {
  trigger: 'DAILY_ABOVE' | 'NO_EARNS';
  /** `DAILY_ABOVE`: the points issued today. `NO_EARNS`: 0. */
  points: number;
  /** The setting it passed: points a day, or hours. */
  threshold: number;
  /** The organization's day it was checked on, `YYYY-MM-DD`. */
  date: string;
  /** The last earn accepted before it was checked; null before the first. */
  lastEarnAt: string | null;
}

/** How long before a customer's points expire `points.expiring` is sent: once at 30 days, once at 7. */
export const POINTS_EXPIRING_NOTICE_DAYS = [30, 7] as const;

/**
 * `points.expiring`: some of a customer's points expire within `daysBefore` days unless they spend
 * them. Sent at most once per customer for each of `POINTS_EXPIRING_NOTICE_DAYS` for the same points:
 * points already within 7 days when first seen get only the 7-day one.
 */
export interface PointsExpiringEventData {
  organizationEndUserId: string;
  /** The points that expire within `daysBefore` days and were not in an earlier notice of this step. */
  points: number;
  /** When the first of them expires. */
  expiresAt: string;
  daysBefore: (typeof POINTS_EXPIRING_NOTICE_DAYS)[number];
}

/**
 * How a program change the Owner requested ended without being applied:
 * - `FAILED`: nothing reached the chain (the program or organization was not in a state to apply
 *   it). The Owner may request it again.
 * - `UNKNOWN`: the change may have reached the chain. OctaP never retries it; an operator checks
 *   the chain and settles it, and no other change of the same kind is approved until then.
 */
export type ProgramChangeFailureOutcome = 'FAILED' | 'UNKNOWN';

/** `program.provisioned`: the program an approved `PROVISION_PROGRAM` request set up is live; earns can start. */
export interface ProgramProvisionedEventData {
  /** The approved request; null only for a program set up before requests carried it. */
  changeRequestId: string | null;
  /** % back in basis points of the purchase value. */
  earnBps: number;
  /** Whole ₫ one point is worth. */
  pointValueVnd: number;
  /** Months until earned points expire; null when they never do, or when set in days (below). */
  expiryMonths: number | null;
  /** Only for a program set up in days; otherwise null. Both null: points never expire. */
  expiryDays: number | null;
  initialBudget: number;
}

/** `program.provision.failed`: an approved `PROVISION_PROGRAM` request was not applied. */
export interface ProgramProvisionFailedEventData {
  changeRequestId: string | null;
  outcome: ProgramChangeFailureOutcome;
  reason: string;
}

/** `program.earn_rate.changed`: an approved `UPDATE_EARN_RATE` request is live; new earns use `earnBps`. */
export interface ProgramEarnRateChangedEventData {
  changeRequestId: string | null;
  earnBps: number;
  previousEarnBps: number | null;
  policyVersion: number;
}

/** `program.earn_rate.failed`: an approved `UPDATE_EARN_RATE` request was not applied; the old rate stays. */
export interface ProgramEarnRateFailedEventData {
  changeRequestId: string | null;
  earnBps: number;
  outcome: ProgramChangeFailureOutcome;
  reason: string;
}

/**
 * `program.rules.scheduled`: the Owner announced a change that gives members less, taking effect at
 * `rules.effectiveAt` (`rules` is the whole rules it leads to). Tell your members before then.
 * `program.rules.changed`: a version of the rules is in force now, a change good for members at once or
 * an announced one on its date. Earn-rate changes also send `program.earn_rate.changed` as before.
 */
export interface ProgramRulesEventData {
  rules: ProgramRulesVersion;
}

/** `program.rules.failed`: an announced change could not be applied; the rules in force did not change. */
export interface ProgramRulesFailedEventData {
  version: number;
  change: ProgramRuleChange;
  outcome: ProgramChangeFailureOutcome;
  reason: string;
}

/** `budget.topped_up`: an approved `BUDGET_TOP_UP` request added `amount` points to the issuance budget. */
export interface BudgetToppedUpEventData {
  changeRequestId: string | null;
  amount: number;
}

/** `budget.top_up.failed`: an approved `BUDGET_TOP_UP` request was not applied. */
export interface BudgetTopUpFailedEventData {
  changeRequestId: string | null;
  amount: number;
  outcome: ProgramChangeFailureOutcome;
  reason: string;
}

/**
 * `webhook.test`: sent on request from the console to one endpoint only, to check that it receives
 * and verifies OctaP's deliveries. Signed like any other event, but tried once, never retried: the
 * sender sends another to try again. Nothing happened in the organization: ignore it beyond
 * acknowledging it.
 */
export interface WebhookTestEventData {
  endpointId: string;
  /** The text the sender typed in the console. */
  message: string;
}

/**
 * `credits.reversed`: a CONFIRMED earn or redemption was reversed in the ledger. Settled
 * immediately; a chain-confirmed original is also mirrored on-chain afterwards, which sends no
 * separate event.
 */
export interface ReversalEventData {
  reversalTransactionId: string;
  reversedTransactionId: string;
  organizationEndUserId: string;
  pointsAmount: number;
  newBalance: number;
}

/**
 * `activity.unrecognised` (T-L2): a customer's account spent points, claimed a voucher or used one,
 * signed by the customer but not prepared by OctaP, so not by this business's OctaP integration.
 * OctaP gives back what was taken on its own: the points (`SPEND`, `CLAIM`), or a replacement copy
 * of the voucher (`USE`). Ids only, like every event.
 */
export interface ActivityUnrecognisedEventData {
  unrecognisedActivityId: string;
  kind: 'SPEND' | 'CLAIM' | 'USE';
  organizationEndUserId: string;
  /** Points taken; 0 for a `USE`. */
  pointsAmount: number;
  /** The voucher copy that was used (`USE`). */
  voucherOwnershipId: string | null;
  /** The transaction that did it. */
  digest: string;
  /** The address that signed it: the customer's own. */
  sender: string;
  /** The address that paid its gas: whoever submitted it, to follow up. Null if it couldn't be read. */
  gasOwner: string | null;
}

/**
 * `voucher.granted`: the chain recorded a voucher given without spending points, through a grant,
 * a free claim or a reissue. A paid claim reports through `credits.redemption.confirmed` instead.
 */
export interface VoucherGrantedEventData {
  voucherOwnershipId: string;
  voucherId: string;
  organizationEndUserId: string;
  serialCode: string;
  status: VoucherOwnershipStatus;
  /**
   * This customer's final use deadline, counted from the chain's issue time; `null` never expires.
   * The grant response's `expiresAt` was provisional.
   */
  expiresAt: string | null;
  blockchainDigest: string;
  /** Set when this voucher was reissued for a used one (OCT-263): that voucher's id. */
  reissuedFromOwnershipId?: string;
}

/**
 * `voucher.member_expired`: a customer's voucher reached its own deadline (`expiresAt`) unused, so it
 * is `EXPIRED` and can no longer be used. Sent once, within about a minute of the deadline (the
 * expiry sweep), or sooner when the voucher is read first.
 */
export interface VoucherMemberExpiredEventData {
  voucherOwnershipId: string;
  voucherId: string;
  organizationEndUserId: string;
  serialCode: string;
  status: VoucherOwnershipStatus;
  expiresAt: string | null;
}

/**
 * `voucher.redeemed`: the customer signed and the chain marked their voucher used. Deliver the benefit
 * on this event. No points move here; a paid claim already sent `credits.redemption.confirmed`.
 */
/**
 * One per voucher, also when several were used with one signature: those share `blockchainDigest`
 * and `orderReference`, so wait for each voucher of the order before delivering its benefit.
 */
export interface VoucherRedeemedEventData extends RedeemedVoucher {
  organizationEndUserId: string;
  /** The `orderReference` sent when preparing the use; null without one, or when no prepared use is behind it. */
  orderReference: string | null;
}

/**
 * The voucher as it is right after the change. Every voucher lifecycle event carries it: fetch the
 * voucher for anything else. `updatedAt` is the value an Owner's activation or review sends back.
 *
 * - `voucher.created`: created on its own or by a batch, or an archived code imported again (back as
 *   `DRAFT` in the new batch). Created with `status: 'ACTIVE'` it is followed by `voucher.submitted`,
 *   or by `voucher.activated` once the chain holds its terms.
 * - `voucher.activated`: it is `ACTIVE` and claimable: the chain confirmed its terms, or a paused one
 *   was resumed. Not sent while publishing; one paused while publishing waits until it is resumed.
 * - `voucher.publish.failed`: its terms never reached the chain (`publishStatus: 'FAILED'`). Fix it and
 *   activate it again.
 * - `voucher.paused`: an Owner or an API key paused it; claims stop.
 * - `voucher.archived`: its batch was archived before it went live; it can no longer be used.
 * - `voucher.expired`: its claim window (`expiresAt`) closed while it was live, paused or sold out, or
 *   the Owner ended it early (`VoucherExpiredEventData.endedEarly`), so it is `EXPIRED` and nobody can
 *   claim it any more. Vouchers customers already hold keep their own deadline (`voucher.member_expired`).
 */
export interface VoucherLifecycleEventData {
  voucherId: string;
  code: string;
  title: string;
  batchId: string | null;
  status: VoucherStatus;
  publishStatus: VoucherPublishStatus;
  /** The on-chain `VoucherTerms`, once published. */
  suiTermsId: string | null;
  createdBy: VoucherActorRef;
  activatedBy: VoucherActorRef;
  activatedAt: string | null;
  updatedAt: string;
}

/**
 * `voucher.submitted`: a Business Developer's (or an API key's) activation is waiting for an Owner,
 * because the organization requires approval. Status `PENDING_APPROVAL`.
 */
export interface VoucherSubmittedEventData extends VoucherLifecycleEventData {
  /** The submission an Owner approves or rejects. */
  approvalRequestId: string;
  submittedBy: VoucherActorRef;
}

/** `voucher.expired`: status `EXPIRED`. */
export interface VoucherExpiredEventData extends VoucherLifecycleEventData {
  /** Set when the Owner ended it early; `null` when its claim window closed by itself. */
  endedEarly: VoucherEndedEarly | null;
}

/**
 * `voucher.returned`: a submission left the approval queue without going live: an Owner rejected it
 * (`reason` says why) or it was withdrawn. The voucher is back to `DRAFT`. An approval sends no
 * `voucher.returned`; it starts publishing, and `voucher.activated` follows.
 */

export interface VoucherReturnedEventData extends VoucherLifecycleEventData {
  approvalRequestId: string;
  outcome: 'REJECTED' | 'WITHDRAWN';
  reason: string | null;
  /** The user who rejected or withdrew it. */
  reviewedById: string | null;
}

interface WebhookEventOf<T extends WebhookEventType, D> {
  /** Stable across retries and replays (`x-octap-event-id`): dedupe on it. */
  id: string;
  type: T;
  data: D;
  /** When it happened, not when it was delivered. */
  occurredAt: string;
  /**
   * Orders the organization's events: a higher one happened later. Not gapless: an event another
   * endpoint subscribes to, or an internal one, takes a number too. `GET /v1/events?after=` resumes from it.
   */
  sequence: number;
  organizationId: string;
  /** `WEBHOOK_API_VERSION` when it was sent. */
  apiVersion: string;
}

/** A delivered webhook body, discriminated on `type`. */
export type WebhookEvent =
  | WebhookEventOf<'credits.earned', CreditsEarnedEventData>
  | WebhookEventOf<'credits.earn.confirmed', CreditsChainConfirmedEventData>
  | WebhookEventOf<'credits.earn.failed', CreditsEarnFailedEventData>
  | WebhookEventOf<'credits.earn.awaiting_budget', CreditsEarnAwaitingBudgetEventData>
  | WebhookEventOf<'credits.redemption.confirmed', CreditsChainConfirmedEventData>
  | WebhookEventOf<'credits.reversed', ReversalEventData>
  | WebhookEventOf<'activity.unrecognised', ActivityUnrecognisedEventData>
  | WebhookEventOf<'voucher.granted', VoucherGrantedEventData>
  | WebhookEventOf<'voucher.redeemed', VoucherRedeemedEventData>
  | WebhookEventOf<'voucher.created', VoucherLifecycleEventData>
  | WebhookEventOf<'voucher.submitted', VoucherSubmittedEventData>
  | WebhookEventOf<'voucher.returned', VoucherReturnedEventData>
  | WebhookEventOf<'voucher.activated', VoucherLifecycleEventData>
  | WebhookEventOf<'voucher.publish.failed', VoucherLifecycleEventData>
  | WebhookEventOf<'voucher.paused', VoucherLifecycleEventData>
  | WebhookEventOf<'voucher.archived', VoucherLifecycleEventData>
  | WebhookEventOf<'voucher.expired', VoucherExpiredEventData>
  | WebhookEventOf<'voucher.member_expired', VoucherMemberExpiredEventData>
  | WebhookEventOf<'budget.low', BudgetLowEventData>
  | WebhookEventOf<'budget.issuance_unusual', BudgetIssuanceUnusualEventData>
  | WebhookEventOf<'points.expiring', PointsExpiringEventData>
  | WebhookEventOf<'license.usage_threshold', LicenseUsageThresholdEventData>
  | WebhookEventOf<'license.expiry_notice', LicenseExpiryNoticeEventData>
  | WebhookEventOf<'budget.topped_up', BudgetToppedUpEventData>
  | WebhookEventOf<'budget.top_up.failed', BudgetTopUpFailedEventData>
  | WebhookEventOf<'program.provisioned', ProgramProvisionedEventData>
  | WebhookEventOf<'program.provision.failed', ProgramProvisionFailedEventData>
  | WebhookEventOf<'program.earn_rate.changed', ProgramEarnRateChangedEventData>
  | WebhookEventOf<'program.earn_rate.failed', ProgramEarnRateFailedEventData>
  | WebhookEventOf<'program.rules.scheduled', ProgramRulesEventData>
  | WebhookEventOf<'program.rules.changed', ProgramRulesEventData>
  | WebhookEventOf<'program.rules.failed', ProgramRulesFailedEventData>
  | WebhookEventOf<'license.activated', LicensePurchasedEventData>
  | WebhookEventOf<'license.renewed', LicensePurchasedEventData>
  | WebhookEventOf<'license.upgraded', LicensePurchasedEventData>
  | WebhookEventOf<'license.payment_needs_attention', LicensePaymentNeedsAttentionEventData>
  | WebhookEventOf<'organization.suspension_scheduled', OrganizationSuspensionScheduledEventData>
  | WebhookEventOf<'organization.suspension_cancelled', OrganizationSuspensionEventData>
  | WebhookEventOf<'organization.suspended', OrganizationSuspendedEventData>
  | WebhookEventOf<'organization.reinstated', OrganizationSuspensionEventData>
  | WebhookEventOf<'organization.closure_scheduled', OrganizationClosureScheduledEventData>
  | WebhookEventOf<'organization.closure_cancelled', OrganizationClosureCancelledEventData>
  | WebhookEventOf<'organization.closed', OrganizationClosedEventData>
  | WebhookEventOf<'membership.level.changed', MembershipLevelChangedEventData>
  | WebhookEventOf<'membership.settings.changed', MembershipSettingsChangedEventData>
  | WebhookEventOf<'member.created', MemberCreatedEventData>
  | WebhookEventOf<'member.dispute.opened', MemberDisputeOpenedEventData>
  | WebhookEventOf<'member.dispute.resolved', MemberDisputeResolvedEventData>
  | WebhookEventOf<'credits.redemption.failed', CreditsRedemptionFailedEventData>
  | WebhookEventOf<'voucher.member_expiring', VoucherMemberExpiringEventData>
  | WebhookEventOf<'webhook.test', WebhookTestEventData>;

/** Every event type OctaP delivers, for validating a subscription. */
export const WEBHOOK_EVENT_TYPES = [
  'credits.earned',
  'credits.earn.confirmed',
  'credits.earn.failed',
  'credits.earn.awaiting_budget',
  'credits.redemption.confirmed',
  'credits.redemption.failed',
  'credits.reversed',
  'activity.unrecognised',
  'voucher.granted',
  'voucher.redeemed',
  'voucher.created',
  'voucher.submitted',
  'voucher.returned',
  'voucher.activated',
  'voucher.publish.failed',
  'voucher.paused',
  'voucher.archived',
  'voucher.expired',
  'voucher.member_expired',
  'voucher.member_expiring',
  'budget.low',
  'budget.issuance_unusual',
  'points.expiring',
  'budget.topped_up',
  'budget.top_up.failed',
  'program.provisioned',
  'program.provision.failed',
  'program.earn_rate.changed',
  'program.earn_rate.failed',
  'program.rules.scheduled',
  'program.rules.changed',
  'program.rules.failed',
  'license.usage_threshold',
  'license.expiry_notice',
  'license.activated',
  'license.renewed',
  'license.upgraded',
  'license.payment_needs_attention',
  'organization.suspension_scheduled',
  'organization.suspension_cancelled',
  'organization.suspended',
  'organization.reinstated',
  'organization.closure_scheduled',
  'organization.closure_cancelled',
  'organization.closed',
  'membership.level.changed',
  'membership.settings.changed',
  'member.created',
  'member.dispute.opened',
  'member.dispute.resolved',
  'webhook.test',
] as const satisfies readonly WebhookEventType[];

// Fails to compile when a type is added to `WebhookEventType` but not to the list above.
type MissingFromList = Exclude<WebhookEventType, (typeof WEBHOOK_EVENT_TYPES)[number]>;
const everyTypeListed: [MissingFromList] extends [never] ? true : MissingFromList = true;
void everyTypeListed;

/** The `data` of each event type. */
export type WebhookEventData<T extends WebhookEventType> = Extract<WebhookEvent, { type: T }>['data'];
