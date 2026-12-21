import type { ReasonInput, ReversalReason } from './reasons.js';
import type { LedgerRecord, LedgerWaiting } from './ledger.js';
import type { EarnFailureCode, RedemptionFailureCode } from './webhooks.js';

/**
 * Why a FAILED transaction failed, as its `credits.earn.failed` or `credits.redemption.failed`
 * event said:
 * - `BUDGET_EXHAUSTED`: an earn found the program's budget used up.
 * - `REJECTED`: the chain refused the write.
 * - `NOT_SIGNED`: the customer never signed a redemption or voucher claim, and its hold ran out.
 */
export type TransactionFailureCode = EarnFailureCode | RedemptionFailureCode;

/**
 * A points transaction as it stands now, read live next to the request or the audit row that made
 * it, so a still-pending redemption says it waits for the customer there too. The audit row itself
 * never changes; Trace (searched by `transactionId`) has the full story.
 */
export interface TransactionNow {
  transactionId: string;
  transactionType: LoyaltyTxType;
  status: LoyaltyTxStatus;
  /** Set when `status` is `FAILED` and the reason was kept. */
  failureCode: TransactionFailureCode | null;
  /** What it waits for while its chain write is pending (`LedgerRecord.waiting`). */
  waiting: LedgerWaiting | null;
}

/** Draft boundary types from the knowledge base; wire schemas remain to be designed. */
export type Points = string; // Decimal u64 string; validation is not implemented.
export interface BalanceSnapshot {
  confirmed_balance: Points;
  pending_earn: Points;
  pending_redemption: Points;
  as_of_checkpoint: string;
  observed_at: string;
  stale: boolean;
}

export type LoyaltyTxType = 'EARN' | 'REDEEM' | 'REVERSAL' | 'TRANSFER' | 'EXPIRY' | 'ADJUSTMENT';
/**
 * - `AWAITING_BUDGET`: an earn the program's budget could not cover. It holds no budget and credits
 *   nothing; OctaP sends it once a top-up covers it, in the order earns arrived, or fails it
 *   (`BUDGET_EXHAUSTED`) `EARN_AWAITING_BUDGET_HOURS` after it was accepted.
 */
export type LoyaltyTxStatus = 'PENDING' | 'AWAITING_BUDGET' | 'CONFIRMED' | 'FAILED' | 'REVERSED';

/** How long an earn waits for a top-up before it fails with `BUDGET_EXHAUSTED`. */
export const EARN_AWAITING_BUDGET_HOURS = 72;

export interface EarnPointsRequest {
  organizationEndUserId: string;
  /** Purchase amount in the program currency minor unit; the chain applies earn_bps. */
  purchaseAmount: number;
  idempotencyKey: string;
  /**
   * The store's order number. One earn per order number: an earn with another key for an order that
   * already earned (pending, confirmed or reversed) is a 409 `ORDER_ALREADY_EARNED` naming that
   * transaction (`transactionId`). Only a FAILED earn frees it. The same `idempotencyKey` still
   * replays the first earn.
   */
  receiptReference?: string;
  metadata?: Record<string, unknown>;
  /**
   * A campaign of this organization whose earn boost applies to this purchase (OCT-340). It must be
   * ACTIVE, within its window and have a multiplier, or the earn is refused (422): it is never earned
   * at the base rate instead. One campaign per earn: a campaign named here applies instead of one
   * that applies on its own, even one with a higher multiplier. Omitted: the live campaign the
   * business set to apply on its own (`autoApply`), with the highest multiplier, or an ordinary earn
   * when none is.
   */
  campaignId?: string;
}

export interface EarnPointsResponse {
  /** Present, and true, only on what a sandbox key made or reads (OCT-297). */
  isSandbox?: true;

  transactionId: string;
  organizationEndUserId: string;
  purchaseAmount: number | null;
  /** Estimate at acceptance, never spendable before chain confirmation. */
  estimatedPoints: number | null;
  /** Actual chain-confirmed points, null while pending or failed. */
  pointsEarned: number | null;
  newBalance: number;
  status: LoyaltyTxStatus;
  idempotencyKey: string;
  /**
   * The whole boost this earn got, in basis points: `10000` (1x) for none. A campaign's and the
   * customer's membership level's extras are added, capped at 10x (`100000`).
   */
  multiplierBps?: number;
  /** The membership level whose extra points boosted this earn (OCT-411); `null` when none did. */
  level?: LoyaltyTransactionLevel | null;
}

/** The level behind an earn's extra points, as it was when the earn was accepted. */
export interface LoyaltyTransactionLevel {
  id: string;
  name: string;
  /** The level's own boost, in basis points (above `10000`). */
  multiplierBps: number;
}

/**
 * What the customer gets for the points: a discount on one of your orders. It is hashed into the
 * on-chain redemption the customer signs, so the chain records what each spend paid for.
 */
export interface PosRedemptionBenefit {
  /** Your own order id. Must hold no personal data. */
  orderReference: string;
  /** The discount on that order, in `currency`'s major units (e.g. 25000 for 25.000 VND). */
  discountAmount: number;
  /** ISO 4217 code, e.g. `VND`. */
  currency: string;
}

export interface ReservePosRedemptionRequest extends PosRedemptionBenefit {
  organizationEndUserId: string;
  pointsAmount: number;
  idempotencyKey: string;
}

export interface ReservePosRedemptionResponse {
  /** Present, and true, only on what a sandbox key made or reads (OCT-297). */
  isSandbox?: true;

  transactionId: string;
  /** Null only when `status` isn't PENDING — the command already settled on an earlier call. */
  digest: string | null;
  /** Base64 full transaction bytes for the member's device to sign. Null alongside `digest`. */
  transactionBytes: string | null;
  status: LoyaltyTxStatus;
  idempotencyKey: string;
}

export interface FinalizePosRedemptionRequest {
  digest: string;
  signature: string;
}

export interface FinalizePosRedemptionResponse {
  /** Present, and true, only on what a sandbox key made or reads (OCT-297). */
  isSandbox?: true;

  transactionId: string;
  organizationEndUserId: string;
  pointsRedeemed: number;
  newBalance: number;
  status: LoyaltyTxStatus;
  blockchainDigest: string;
}

export interface CreditBalanceSnapshot {
  /** Present, and true, only on what a sandbox key made or reads (OCT-297). */
  isSandbox?: true;

  organizationEndUserId: string;
  confirmedBalance: number;
  pendingEarn: number;
  pendingRedemption: number;
  lifetimeEarned: number;
  lifetimeRedeemed: number;
  /** Last Sui checkpoint the indexer has projected; null until the indexer has seen any event. */
  asOfCheckpoint: string | null;
  /** When this snapshot was read (ISO 8601). */
  observedAt: string;
  /** True while `pendingEarn`/`pendingRedemption` is nonzero: part of this balance can still change. */
  stale: boolean;
  /**
   * The member's `CreditAccount` object on Sui; null until their first earn opens it. A sandbox
   * balance has `sandbox_…` after the first sandbox earn: no object on-chain, only "open" for your checks.
   */
  creditAccountId: string | null;
}

export interface ReverseTransactionRequest {
  transactionId: string;
  idempotencyKey: string;
  reason: string;
}

/**
 * `POST /v1/console/organizations/{organizationId}/transactions/{transactionId}/reverse`: an Owner
 * reverses one transaction from the console, by the same rules as `POST /v1/credits/transactions/{id}/reverse`
 * (a whole earn or redemption, once). A reason from `REVERSAL_REASONS` (`OTHER` needs the note) and a
 * code from the Owner's sign-in email (`EMAIL_CODE_REQUIRED`). The member is told the reason only when
 * it is one of `REVERSAL_REASONS_SHOWN`; the note stays the business's.
 */
export interface ConsoleReverseTransactionRequest extends ReasonInput<ReversalReason> {
  /** Any unique string, so a retry reverses once. */
  idempotencyKey: string;
}

/**
 * `POST /v1/credits/redeem/{transactionId}/cancel`: a redemption still waiting for the customer's
 * signature (a checkout redemption or a paid voucher claim) ends now instead of after 30 minutes: its
 * points are spendable again, a paid claim's voucher goes back to the stock, and
 * `credits.redemption.failed` fires with `failureCode: "CANCELLED"`. Once the customer has signed,
 * it is a 409: reverse it after it settles instead. Cancelling again answers the same.
 */
export interface CancelRedemptionResponse {
  /** Present, and true, only on a sandbox cancel. */
  isSandbox?: true;
  transactionId: string;
  idempotencyKey: string;
  status: 'FAILED';
  failureCode: 'CANCELLED';
}

export interface ReverseTransactionResponse {
  /** Present, and true, only on a sandbox reversal (role gaps). */
  isSandbox?: true;
  reversalTransactionId: string;
  reversedTransactionId: string;
  organizationEndUserId: string;
  pointsAmount: number;
  newBalance: number;
  idempotencyKey: string;
}

export interface LoyaltyTransactionDto {
  /** Present, and true, only on what a sandbox key made or reads (OCT-297). */
  isSandbox?: true;

  id: string;
  organizationId: string;
  organizationEndUserId: string;
  createdByMembershipId?: string | null;
  blockchainTransactionId?: string | null;
  /** The Sui transaction digest, once `blockchainTransactionId` resolves on-chain. */
  blockchainDigest?: string | null;
  /** When the chain confirmed it; null until then. */
  confirmedAt?: string | null;
  transactionType: LoyaltyTxType;
  /** Actual points; null for an unconfirmed earn. */
  pointsAmount: number | null;
  purchaseAmount?: number | null;
  estimatedPoints?: number | null;
  idempotencyKey: string;
  receiptReference?: string | null;
  status: LoyaltyTxStatus;
  /**
   * Why it failed, on a FAILED earn, redemption or voucher claim; null otherwise, and on one that
   * failed before OctaP kept the reason.
   */
  failureCode: TransactionFailureCode | null;
  /**
   * Where its write to the chain stands, decided by OctaP rather than read off `status`: a reversal
   * is CONFIRMED here before its mirror reaches the chain. Null when nothing goes to the chain for
   * it (an expiry, which the chain applies by its own clock; a reversal of something never on the
   * chain; anything from a sandbox key).
   */
  ledger: LedgerRecord | null;
  metadata?: Record<string, unknown> | null;
  /** On an EARN: the campaign whose boost applied (OCT-340), or `null`. */
  campaignId?: string | null;
  /** On an EARN: the campaign applied on its own (`autoApply`), the earn having named none. */
  campaignAutoApplied?: boolean;
  /** On an EARN: the whole boost, in basis points; `10000` (1x) for none and for other types. */
  multiplierBps?: number;
  /** On an EARN: the membership level whose extra points boosted it (OCT-411), or `null`. */
  level?: LoyaltyTransactionLevel | null;
  createdAt: string;
  updatedAt: string;
}

/** A page of a member's history, newest first. Pass `nextCursor` back as `cursor` for the next page. */
export interface LoyaltyTransactionPage {
  items: LoyaltyTransactionDto[];
  nextCursor: string | null;
}

/** A percentage of the budget used, 1–99: one of the Owner's `BudgetAlertSettings.usedPercents`. */
export type BudgetWarningThreshold = number;

export interface IssuanceBudgetShard {
  shardId: string;
  remaining: number;
}

export interface IssuanceBudgetTopUp {
  operationId: string;
  amount: number;
  /** PENDING or PROCESSING until the chain answers; UNKNOWN needs an operator and is never retried. */
  status: string;
  /** Its write to the chain. */
  ledger: LedgerRecord;
  createdAt: string;
}

/** How many more points a program may issue. Points, not money: no payment is involved. */
export interface IssuanceBudgetDto {
  organizationId: string;
  /** Live from the chain. Earns still in flight are not subtracted yet. */
  remaining: number;
  /** The figure set at provisioning, before any top-up. */
  initialBudget: number;
  /** `initialBudget` plus every applied top-up. */
  capacity: number;
  /** The most the program may ever be funded with, top-ups included (see `ProgramTerms.budgetCap`). */
  budgetCap: number;
  /**
   * How many points a top-up may add right now without review: `budgetCap` minus `initialBudget` and
   * every top-up not known to have failed (queued and unsettled ones count). A larger top-up is
   * refused until a `PROGRAM_CAP_CHANGE` raises the cap.
   */
  topUpHeadroom: number;
  /**
   * The highest of the Owner's `usedPercents` the fullest shard has reached, otherwise null. With
   * the default settings, 80 or 95.
   */
  warningThreshold: BudgetWarningThreshold | null;
  /** How much of its share the fullest shard has used, 0–100, rounded down: what `usedPercents` are judged on. */
  usedPercent: number;
  /** Earns waiting for a top-up (`AWAITING_BUDGET`). */
  awaiting: IssuanceBudgetAwaiting;
  /** A shard never borrows from another, so an earn can fail while the total is above zero. */
  shards: IssuanceBudgetShard[];
  /** Latest first, at most 20. */
  recentTopUps: IssuanceBudgetTopUp[];
  observedAt: string;
}

/** The earns waiting for budget, and what it takes to send them all. */
export interface IssuanceBudgetAwaiting {
  earns: number;
  points: number;
  /** The smallest top-up that covers every waiting earn now: `points` less what the shards still hold, at least 0. */
  topUpNeeded: number;
  /** How far `budgetCap` must rise first for that top-up to fit (`topUpNeeded` less `topUpHeadroom`), at least 0. */
  capRaiseNeeded: number;
  /** When the oldest waiting earn fails if no top-up covers it; null when none waits. */
  oldestExpiresAt: string | null;
}

/** Default `BudgetAlertSettings`: what a program has until its Owner changes them. */
export const BUDGET_ALERT_DEFAULTS: BudgetAlertSettings = {
  usedPercents: [80, 95],
  daysLeft: 14,
  dailyPoints: null,
  quietHours: null,
  email: true,
};

/** The bounds `PUT …/budget/alerts` enforces. */
export const BUDGET_ALERT_LIMITS = {
  /** At least one, at most five percentages, each 1–99. */
  usedPercents: { min: 1, max: 99, count: 5 },
  daysLeft: { min: 1, max: 365 },
  dailyPoints: { min: 1, max: Number.MAX_SAFE_INTEGER },
  quietHours: { min: 1, max: 168 },
} as const;

/**
 * When OctaP warns an Owner about the issuance budget. Every alert is a `budget.low` or
 * `budget.issuance_unusual` event: in the console's notifications, by email to every Owner while
 * `email` is on, and to webhooks subscribed to it. Checked every 5 minutes; "today" is the
 * organization's own day (`timeZone`).
 */
export interface BudgetAlertSettings {
  /**
   * Percentages of the budget used, lowest first, judged on the fullest shard (a dry shard refuses
   * earns while others still have budget). One alert each time usage rises past a higher one; a
   * top-up that brings usage back under one lets it alert again.
   */
  usedPercents: number[];
  /**
   * Alert when the budget would last this many days or fewer at the last 30 days' pace, at most once a
   * day; null is off. Insights' `BUDGET_LOW` signal uses the same number (14 when off).
   */
  daysLeft: number | null;
  /** Alert when the points issued since midnight pass this, once a day; null is off. */
  dailyPoints: number | null;
  /** Alert when no earn has come in for this many hours, once per quiet spell; null is off. */
  quietHours: number | null;
  /** Email the Owners each alert, with a link to top up. */
  email: boolean;
}

/** `GET /v1/console/organizations/{organizationId}/budget/alerts`: Owners and Business Developers read it. */
export interface BudgetAlertsDto extends BudgetAlertSettings {
  organizationId: string;
  /** When an Owner last changed them; null while they are the defaults set at provisioning. */
  updatedAt: string | null;
}

/** `PUT /v1/console/organizations/{organizationId}/budget/alerts`: Owner only, every field required. */
export type UpdateBudgetAlertsRequest = BudgetAlertSettings;

/**
 * `GET /v1/credits/transactions` and `GET /v1/console/organizations/{organizationId}/transactions`:
 * the organization's points history, newest first. `limit` 1–100 (default 25), `cursor` from the
 * last page's `nextCursor`; `type`, `status`, `memberId`, `campaignId`, `credentialId`, `receiptReference` and the
 * `from`/`to` window narrow it. The console's sandbox history (`GET …/sandbox/transactions`) takes the same.
 */
export interface OrganizationTransactionQuery {
  limit?: number;
  cursor?: string;
  type?: LoyaltyTxType;
  status?: LoyaltyTxStatus;
  memberId?: string;
  /** Only the earns this campaign boosted. */
  campaignId?: string;
  /**
   * Only what this API key wrote: its earns, the redemptions it opened, the points its voucher
   * claims took, and the reversals it made, also of another key's transaction. Read from the audit
   * log, so a revoked key still has its history. Another organization's key matches nothing.
   */
  credentialId?: string;
  /** Only the transactions of this order number: `receiptReference` exactly as the earn sent it. */
  receiptReference?: string;
  /** Only transactions created at or after this moment. ISO 8601 date-time with an offset or Z. */
  from?: string;
  /** Only transactions created before this moment (excluded), after `from`. ISO 8601 date-time with an offset or Z. */
  to?: string;
}

/**
 * How a member's recorded balance compares with their `CreditAccount` on Sui, read live from the
 * chain's own `credit_account::spendable`:
 * - `MATCH`: the two are equal.
 * - `PENDING`: something for this member is still on its way to the chain (a pending earn or
 *   redemption, or a reversal not yet mirrored), so they cannot be compared yet. Ask again shortly.
 * - `MISMATCH`: nothing is in flight and they differ.
 * - `UNAVAILABLE`: the chain could not be read just now.
 */
export type BalanceReconciliationStatus = 'MATCH' | 'PENDING' | 'MISMATCH' | 'UNAVAILABLE';

/** `GET …/members/{memberId}/reconciliation`. Cached for up to 30 seconds. */
export interface BalanceReconciliation {
  organizationEndUserId: string;
  status: BalanceReconciliationStatus;
  /** The member's `CreditAccount` object; null before their first earn (the ledger then holds 0). */
  creditAccountId: string | null;
  /** OctaP's `confirmedBalance`. */
  recordedBalance: number;
  /** What the chain says is spendable now; null when `UNAVAILABLE`. */
  ledgerBalance: number | null;
  /** `ledgerBalance - recordedBalance`; null when `UNAVAILABLE`. */
  difference: number | null;
  checkedAt: string;
}

/** The program's published rules as the chain holds them, beside what OctaP applies. */
export interface ProgramPolicyEvidence {
  policyVersionId: string;
  version: number;
  earnBps: number;
  expiryMs: number;
  /** The transaction that published the policy; null if the chain did not report one. */
  publishedDigest: string | null;
  publishedAt: string | null;
}

/**
 * `GET /v1/credits/program` and `GET /v1/console/organizations/{organizationId}/program`: the
 * loyalty program and the on-chain policy behind it. `policyStatus` is `MATCH` when the chain's
 * rules are the ones OctaP applies, `MISMATCH` otherwise, `UNAVAILABLE` when the chain could not be
 * read (then `policy` is null).
 */
export interface ProgramEvidence {
  programId: string;
  status: string;
  programControlId: string;
  /** % back in basis points of the purchase value, as the on-chain policy holds it. */
  earnBps: number;
  expiryMs: number;
  /**
   * Whole ₫ off one point is worth now. Core-only: the chain counts purchases in whole point-values,
   * so a store computes a discount as points × `pointValueVnd`.
   */
  pointValueVnd: number;
  /** A point-value decrease the Owner scheduled; null when none is. */
  pendingPointValue: { vnd: number; effectiveAt: string } | null;
  provisionedAt: string;
  policyStatus: 'MATCH' | 'MISMATCH' | 'UNAVAILABLE';
  policy: ProgramPolicyEvidence | null;
}
