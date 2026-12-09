import type { OrganizationIdentityInput, OrganizationType } from './console.js';
import type { ProgramFlagReasons } from './program-terms.js';

export type GovernanceRequestType =
  | 'UPDATE_PROFILE'
  | 'TRANSFER_OWNERSHIP'
  | 'DEACTIVATE'
  | 'BUDGET_TOP_UP'
  | 'SUSPEND'
  | 'REINSTATE'
  | 'UPDATE_IDENTITY'
  | 'UPDATE_EARN_RATE'
  | 'PROVISION_PROGRAM'
  | 'PROGRAM_CAP_CHANGE'
  | 'UPDATE_POINT_VALUE'
  | 'UPDATE_POINT_EXPIRY'
  | 'UPDATE_NOTICE_PERIOD';
/**
 * `UPDATE_IDENTITY` replaces an organization's legal details once a System Admin approves it. Send
 * at least one field; `organizationType` only classifies an organization that has none yet. The
 * stored request keeps only the CCCD's last four digits, never the number.
 */
export interface IdentityChangePayload extends OrganizationIdentityInput {
  organizationType?: OrganizationType;
}
export interface GovernanceProposal {
  requestType: GovernanceRequestType;
  reason: string;
  /**
   * The program terms are the merchant's to choose and are proposed by the organization's Owner
   * only; a System Admin approves or rejects them with a reason, and never proposes them:
   * - `PROVISION_PROGRAM`: `{ earnBps, pointValueVnd?, expiryMonths, noticeDays?, totalBudget, budgetCap?,
   *   expectedMonthlySales?, flagReasons? }` sets up the organization's loyalty program. `earnBps` is the
   *   % back in basis points (1–5000, i.e. above 0% and at most 50%), `pointValueVnd` the whole ₫ one
   *   point is worth (1–1,000,000, default 1), `expiryMonths` 6–36 or `null` for points that never
   *   expire, `noticeDays` the notice period for changes that give members less (30–90 days, default
   *   30), `totalBudget` a positive whole number of points it may issue, `budgetCap` the most it may
   *   ever be funded with, top-ups included: at least `totalBudget`, which it defaults to.
   *   `expectedMonthlySales` is the Owner's estimate of members' sales a month in ₫, kept on the request
   *   only (never on the program) so the reviewer can judge the budget. Numbers outside the bands of
   *   `checkProgramTerms` are refused; each warning it raises needs the Owner's reason in
   *   `flagReasons`, keyed by its code. `expiryDays` is still accepted in place of `expiryMonths`
   *   from older consoles: it counts as the nearest whole number of months, through the same bands.
   * - `BUDGET_TOP_UP`: `{ amount }`, a positive whole number of points. The budget only grows. Needs
   *   no review: it is created `APPROVED` and applied at once when it fits within `budgetCap`, and
   *   refused with 409 otherwise (raise the cap first). One runs at a time: while the last is still
   *   being applied, or ended UNKNOWN, another is a 409. A repeat sent after the first has finished
   *   is a new top-up, still bounded by `budgetCap`.
   * - `UPDATE_EARN_RATE`: `{ earnBps, flagReasons? }`, 1–5000, which replaces the base % back. The
   *   same bands as at set-up apply: a warning needs the Owner's reason in `flagReasons`, kept in the
   *   request. Needs no review once `confirmation` holds the organization's slug: it is created
   *   `APPROVED` and queued at once. One runs at a time: while the last is still being applied, or
   *   ended UNKNOWN, another is a 409.
   * - `PROGRAM_CAP_CHANGE`: `{ budgetCap }`, a positive whole number of points, up or down, but never
   *   below what the program is already funded with. No chain call. A decrease needs no review once
   *   `confirmation` holds the organization's slug, and applies at once. An increase waits for a
   *   System Admin, since the cap is what lets top-ups skip review, unless the Owner proves it is
   *   them: `verificationCode`, the code sent to their own sign-in email
   *   (`POST …/change-requests/cap-raise-code`), applies an increase at once, up to
   *   `SELF_SERVE_CAP_RAISE_FACTOR` times the current cap and once a day.
   *
   * Changes after launch are versions of the program's rules (`ProgramRules`), each with an effective
   * date: a change good for members applies at once, one that gives them less is announced first and
   * applies exactly the program's notice period (`noticeDays`, 30–90) later; a date once announced never
   * moves. None needs review once `confirmation`
   * holds the organization's slug, and a new change of a kind replaces one of that kind still waiting
   * for its date.
   * - `UPDATE_EARN_RATE` (above): a lower % back applies after the notice, and earns until then use the
   *   old rate.
   * - `UPDATE_POINT_VALUE`: `{ pointValueVnd }`, 1–1,000,000. Higher applies at once; lower after the
   *   notice. The % back stays the same, so members earn fewer points of a higher value.
   * - `UPDATE_POINT_EXPIRY`: `{ expiryMonths, flagReasons? }`, 6–36 or `null` for never. Longer applies
   *   at once; shorter after the notice and only to points earned from then on.
   * - `UPDATE_NOTICE_PERIOD`: `{ noticeDays }`, 30–90. Longer applies at once; shorter after the
   *   current notice.
   */
  payload: {
    name?: string;
    targetUserId?: string;
    amount?: number;
    earnBps?: number;
    pointValueVnd?: number;
    /** `null`: points never expire. */
    expiryMonths?: number | null;
    /** Older consoles only; see `expiryMonths`. */
    expiryDays?: number;
    /** The notice period in days, 30–90. */
    noticeDays?: number;
    totalBudget?: number;
    budgetCap?: number;
    expectedMonthlySales?: number;
    /** The Owner's reason for each warning `checkProgramTerms` raises, keyed by its code. */
    flagReasons?: ProgramFlagReasons;
  } & IdentityChangePayload;
  /**
   * The organization's slug, typed exactly by the Owner, for a change that applies without review: an
   * `UPDATE_EARN_RATE`, `UPDATE_POINT_VALUE`, `UPDATE_POINT_EXPIRY`, `UPDATE_NOTICE_PERIOD`, or a
   * `PROGRAM_CAP_CHANGE` that lowers the cap. Without it such a change is a
   * 400. It guards against a slip, not a taken-over session, so a cap increase and an ownership
   * transfer still wait for a System Admin. Only those request types accept it.
   */
  confirmation?: string;
  /**
   * The 6-digit code sent to the Owner's own sign-in email (`CAP_RAISE`), for a `PROGRAM_CAP_CHANGE`
   * that raises the cap without review. A wrong, expired or used code is a 400 and nothing is
   * recorded. Only that request type accepts it, and only for an increase.
   */
  verificationCode?: string;
}

/**
 * How far one verified, self-serve raise may take the budget cap: at most this many times the
 * current cap. Past it, the Owner sends the change without a code and a System Admin reviews it.
 */
export const SELF_SERVE_CAP_RAISE_FACTOR = 2;
/** The time between two self-serve raises of the same program's cap. */
export const SELF_SERVE_CAP_RAISE_INTERVAL_MS = 24 * 60 * 60 * 1000;

/** Where the code to raise the cap went: the Owner's sign-in email, masked. */
export interface CapRaiseCode {
  sentTo: string;
  expiresAt: string;
  resendAfter: string;
}
export interface GovernanceRequest {
  id: string;
  organizationId: string | null;
  requestedById: string;
  reviewedById: string | null;
  requesterEmail?: string;
  reviewerEmail?: string | null;
  initialOwnerName?: string | null;
  initialOwnerEmail?: string | null;
  requestType: GovernanceRequestType | 'CREATE_ORGANIZATION';
  status: string;
  payload: unknown;
  reason: string | null;
  reviewedAt: string | null;
  createdAt: string;
}
export type GovernanceRequestStatus = 'PENDING' | 'APPROVED' | 'REJECTED' | 'CANCELLED';
/** `GET /v1/platform/change-requests` query. */
export interface GovernanceRequestListQuery {
  /** 1–100, default 25. */
  limit?: number;
  /** @format uuid */
  cursor?: string;
  status?: GovernanceRequestStatus;
  /** @format uuid */
  organizationId?: string;
}
/** `GET /v1/console/organizations/:id/change-requests` query: the organization's own requests. */
export interface ConsoleChangeRequestListQuery {
  /** 1–100, default 25. */
  limit?: number;
  /** The last page's `nextCursor`. @format uuid */
  cursor?: string;
  status?: GovernanceRequestStatus;
  requestType?: GovernanceRequestType;
}
/**
 * The worker command an approved program request queued (`PROVISION_PROGRAM`, `BUDGET_TOP_UP`,
 * `UPDATE_EARN_RATE`). `PENDING`/`PROCESSING`: being applied. `SUBMITTED`: applied. `FAILED`: not
 * applied, nothing reached the chain. `UNKNOWN`: may have reached the chain; OctaP is checking it.
 */
export interface ChangeRequestCommand {
  operationId: string;
  status: 'PENDING' | 'PROCESSING' | 'SUBMITTED' | 'FAILED' | 'UNKNOWN';
  errorMessage: string | null;
  updatedAt: string;
}
/** One of the organization's change requests, as its Owner and Business Developers see it. */
export interface ConsoleChangeRequest {
  id: string;
  requestType: GovernanceRequestType | 'CREATE_ORGANIZATION';
  status: GovernanceRequestStatus;
  /** What was asked for. Never a CCCD: `UPDATE_IDENTITY` keeps only `nationalIdLast4`. */
  payload: unknown;
  requestedById: string;
  /** The proposer's reason. */
  requestReason: string | null;
  /** The System Admin's reason; null while `PENDING`. */
  reviewReason: string | null;
  reviewedAt: string | null;
  /**
   * True for a request approved on submission, with no System Admin: a top-up within the cap, or an
   * earn-rate change or cap decrease the Owner confirmed (OCT-407). `reviewReason` then says which.
   */
  appliedWithoutReview: boolean;
  createdAt: string;
  /** Null for a request that queues no command, or one not approved. */
  command: ChangeRequestCommand | null;
}
export interface ConsoleChangeRequestPage {
  items: ConsoleChangeRequest[];
  nextCursor: string | null;
}
/** Body of an approve or reject decision. */
export interface ReviewDecisionInput {
  /** 1–1000 characters. */
  reason: string;
}
