import type { CancelledBy } from './identity.js';
import type { EvidencePeriodStatus } from './evidence.js';
import type { LedgerRecord } from './ledger.js';
import type { LoyaltyTxStatus, LoyaltyTxType, TransactionFailureCode } from './loyalty.js';
import type { VoucherOwnershipStatus } from './rewards.js';
import type { WebhookDeliveryStatus } from './webhooks.js';

/**
 * Trace by one key (T-C4): one business fact followed from the API call that made it to the chain
 * and to its webhooks. `GET /v1/console/organizations/{organizationId}/trace?key=`, for the
 * organization's Owner and Business Developers. Read-only, and only ever within the caller's
 * organization: another organization's key gets the same `NOT_FOUND` as a key nobody has.
 */

/** The longest key the trace takes. */
export const TRACE_KEY_MAX_LENGTH = 200;

/** What the key turned out to be. */
export type TraceKeyKind = 'requestId' | 'transactionId' | 'voucherCopyId' | 'serial' | 'digest' | 'orderReference';

/** The fact a trace follows: a points transaction, or one member's copy of a voucher. */
export type TraceSubject = { type: 'transaction'; id: string } | { type: 'voucherCopy'; id: string; voucherId: string };

/**
 * One write to the chain. A transaction has one, named after its type (`earn`, `redeem`,
 * `reversal`…). A voucher copy has one per thing done to it: `claim` (paid with points) or `grant`
 * (free), then `use`, and `refund` for a paid claim given back.
 */
export type TraceStep =
  'earn' | 'redeem' | 'reversal' | 'transfer' | 'expiry' | 'adjustment' | 'claim' | 'grant' | 'use' | 'refund';

/**
 * Why a write has no API call to show:
 * - `CONSOLE`: someone did it in the console, not through the API (`TraceWrite.actor` names them).
 * - `MCP`: someone asked an AI app connected over MCP, which made it with a console tool call
 *   (`TraceWrite.via` names the app, the tool and the person). The dashboard assistant is one too.
 * - `PORTAL`: the member did it themselves, in the member portal.
 * - `WORKER`: OctaP did it by itself (an expiry, a scheduled job).
 * - `EXPIRED`: an API call made it, but the request log keeps calls for 30 days only.
 * - `NOT_LOGGED`: nothing recorded which call made it (no audit row links it, or the call's log
 *   write failed).
 */
export type TraceRequestAbsent = 'CONSOLE' | 'MCP' | 'PORTAL' | 'WORKER' | 'EXPIRED' | 'NOT_LOGGED';

/** A team member who did a write. */
export interface TraceActor {
  id: string;
  /**
   * Their name as it is now, or "Team member" when they gave none (never an email). It stays after
   * they leave the organization; null only once their account is deleted.
   */
  label: string | null;
}

/**
 * The AI app behind a write made over MCP, from the `mcp.tool_call_made` row of its request (kept
 * and sealed with the write's own audit row). Search Trace by the request id MCP → Activity shows.
 */
export interface TraceVia {
  /** The name the app registered with, e.g. "Claude Code"; "Dashboard assistant" for the assistant. Show as text. */
  clientName: string;
  /** The MCP tool it called, e.g. `grant_voucher`. */
  tool: string;
  /** The person whose connection made the call. */
  user: TraceActor;
}

/** Why a fact has no webhook deliveries: no endpoint took its events when it happened. */
export type TraceDeliveriesAbsent = 'NO_ENDPOINT';

/** The API call behind a write, from the request log. */
export interface TraceRequest {
  requestId: string;
  method: string;
  path: string;
  statusCode: number;
  latencyMs: number;
  credential: { id: string; name: string; keyPrefix: string };
  createdAt: string;
}

/**
 * An API call past the request log's 30 days: which key made it, in which request, and when. The
 * audit log keeps these for good; only the HTTP details (path, status, latency) are gone. The key
 * is named even when it has been revoked since.
 */
export interface TraceExpiredRequest {
  requestId: string;
  credential: { id: string; name: string; keyPrefix: string };
  occurredAt: string;
}

/**
 * The sealed day a write belongs to: the organization's evidence period its chain confirmation
 * falls in (`Audit → Sealed records`). Periods cover `[periodStart, periodEnd)`, a UTC day unless
 * the deployment seals shorter ones. `SEALING` while the seal is on its way to Sui, then `SEALED`.
 */
export interface TraceSealedIn {
  periodId: string;
  periodStart: string;
  periodEnd: string;
  status: EvidencePeriodStatus;
}

/**
 * Why a write has no sealed day to show:
 * - `NOT_CONFIRMED`: its chain write is not queued yet, pending or failed. Only confirmed writes
 *   are sealed.
 * - `NOT_SEALED_YET`: confirmed, but its day has not been sealed yet. A day is sealed shortly after
 *   it ends.
 * - `NOT_IN_LEDGER`: the sealed record does not hold this write, as it never goes to the chain. An
 *   expiry: the chain's own clock applies it, and the points it takes were sealed when they were
 *   earned. A 0-point earn moves no points. A reversal of a transaction that never reached the chain.
 *   A voucher grant or use confirmed on a day sealed before vouchers were (evidence format v1) is
 *   not in that day's record either.
 *   The audit row of the call that asked for it, if any, is sealed with its own day.
 */
export type TraceSealedAbsent = 'NOT_CONFIRMED' | 'NOT_SEALED_YET' | 'NOT_IN_LEDGER';

/**
 * One moment in a write's life, oldest first (`TraceWrite.timeline`):
 * - `HELD`: a customer-signed write was accepted; its points (or the voucher) are held for it.
 * - `ACCEPTED`: a write OctaP sends itself (an earn, a grant, a reversal…) was accepted.
 * - `ASKED`: OctaP's confirmation box asked Core to approve it, to show it to the customer (with
 *   several at once, all are approved just before the box opens).
 * - `SIGNED`: the customer confirmed it, and it was sent.
 * - `SENT`: OctaP sent a write of its own.
 * - `CONFIRMED`: the chain confirmed it.
 * - `RELEASED`: the customer never confirmed it; what was held went back.
 * - `CANCELLED`: it was cancelled before the customer confirmed; what was held went back.
 * - `FAILED`: it ended without landing (refused, or out of budget).
 * Only what OctaP recorded is listed: a write from before these were kept has fewer moments.
 */
export type TraceMomentKind =
  'HELD' | 'ACCEPTED' | 'ASKED' | 'SIGNED' | 'SENT' | 'CONFIRMED' | 'RELEASED' | 'CANCELLED' | 'FAILED';

export interface TraceMoment {
  kind: TraceMomentKind;
  at: string;
  /** On `CANCELLED`: who cancelled it, when OctaP knows. */
  by?: CancelledBy;
}

export interface TraceWrite {
  step: TraceStep;
  /** What happened to it and when, oldest first. Where it stands now is `record`. */
  timeline: TraceMoment[];
  /**
   * Where the chain write stands; null when there is no chain write for it (an expiry, a grant not yet
   * queued). A `PENDING` one says what it waits for (`record.waiting`): the customer, its turn, the
   * chain, or budget.
   */
  record: LedgerRecord | null;
  /**
   * Why a failed points write failed (an earn, a redemption, a paid claim): `NOT_SIGNED` when the
   * customer never confirmed and the hold ran out, `REJECTED`, `BUDGET_EXHAUSTED` or `CANCELLED`.
   * Null otherwise, and on one that failed before reasons were kept.
   */
  failureCode: TransactionFailureCode | null;
  request: TraceRequest | null;
  /** Set exactly when `request` is null. */
  requestAbsent: TraceRequestAbsent | null;
  /**
   * Set when `requestAbsent` is `EXPIRED` and the key's record is found (Core never deletes a key,
   * only revokes it). Null otherwise.
   */
  expiredRequest: TraceExpiredRequest | null;
  /** Set when `requestAbsent` is `CONSOLE`: who did it. Null otherwise. */
  actor: TraceActor | null;
  /** Set exactly when `requestAbsent` is `MCP`. */
  via: TraceVia | null;
  sealedIn: TraceSealedIn | null;
  /** Set exactly when `sealedIn` is null. */
  sealedAbsent: TraceSealedAbsent | null;
}

export interface TraceTransaction {
  id: string;
  organizationEndUserId: string;
  transactionType: LoyaltyTxType;
  pointsAmount: number;
  status: LoyaltyTxStatus;
  receiptReference: string | null;
  createdAt: string;
}

export interface TraceVoucherCopy {
  id: string;
  voucherId: string;
  voucherTitle: string;
  serialCode: string;
  status: VoucherOwnershipStatus;
  organizationEndUserId: string;
  claimedAt: string;
}

export interface TraceDelivery {
  id: string;
  endpointId: string;
  eventType: string;
  status: WebhookDeliveryStatus;
  attemptCount: number;
  lastResponseStatus: number | null;
  createdAt: string;
}

export interface Trace {
  subject: TraceSubject;
  /** Set when the subject is a transaction. */
  transaction: TraceTransaction | null;
  /** Set when the subject is a voucher copy. */
  voucherCopy: TraceVoucherCopy | null;
  /** The chain writes, in the order they happened. */
  ledger: TraceWrite[];
  /** Every delivery of every event about the subject, oldest first. */
  deliveries: TraceDelivery[];
  deliveriesAbsent: TraceDeliveriesAbsent | null;
}

/** One of several facts a key matched, newest first. */
export interface TraceChoice {
  subject: TraceSubject;
  at: string;
  /** A one-line description, e.g. "Earn of 400 points". */
  summary: string;
}

export type TraceResult =
  | { status: 'NOT_FOUND'; key: string }
  | { status: 'CHOOSE'; key: string; matchedAs: TraceKeyKind; choices: TraceChoice[] }
  | { status: 'FOUND'; key: string; matchedAs: TraceKeyKind; trace: Trace };

export interface TraceQuery {
  /** A request id, transaction id, voucher copy id, serial, Sui digest or order reference. */
  key: string;
}
