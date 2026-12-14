import type { OrganizationIdentityInput, OrganizationType } from './console.js';
import type { ProgramFlagReasons } from './program-terms.js';
import type { OrganizationSuspensionReason } from './system-users.js';

export type GovernanceRequestType =
  | 'UPDATE_PROFILE'
  /**
   * A founder change (`payload.version: 2`), asked for at `…/organizations/{id}/founder-change` with
   * documents, never through this proposal. Older ones transferred ownership and can only be rejected.
   */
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
   * - `PROGRAM_CAP_CHANGE`: `{ budgetCap }`, a positive whole number of points, up or down, with no
   *   bound but never below what the program is already funded with. No chain call and no review: it
   *   needs a code from the Owner's own sign-in email first (`EMAIL_CODE_REQUIRED`), and applies at once.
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
    /** Past `TRANSFER_OWNERSHIP` requests only. */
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
   * `UPDATE_EARN_RATE`, `UPDATE_POINT_VALUE`, `UPDATE_POINT_EXPIRY` or `UPDATE_NOTICE_PERIOD`. Without
   * it such a change is a 400. It guards against a slip, not a taken-over session, so a cap change
   * needs a code from the Owner's email instead, and a founder change still waits for a System
   * Admin. Only those request types accept it.
   */
  confirmation?: string;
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
   * True for a request approved on submission, with no System Admin: a top-up within the cap, an
   * earn-rate or rule change the Owner confirmed (OCT-407), or a cap change with the Owner's email
   * code. `reviewReason` then says which.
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
/**
 * Body of `POST /v1/platform/organizations/:id/suspend` (OCT-439). Read
 * `GET …/suspension-impact` first: it says what the suspension would stop.
 */
export interface OrganizationSuspendInput {
  /** Internal to OctaP: never shown to the organization. */
  reasonCode: OrganizationSuspensionReason;
  /** For OctaP's own record and audit, 1–1000 characters. Never shown to the organization. */
  reason: string;
  /** For the organization's team, up to 1000 characters; omit or leave empty for none. */
  notice?: string;
  /**
   * Days before it takes effect, 0–30; 7 when omitted. Meanwhile the organization works as usual and
   * its team is told when it will stop. 0 suspends at once, only for `IMMEDIATE_SUSPENSION_REASONS`.
   * A new suspension replaces one still scheduled.
   */
  noticeDays?: number;
}
/** What `POST …/suspend` did: suspended at once (`SUSPENDED`) or scheduled (`ACTIVE` until `effectiveAt`). */
export interface OrganizationSuspendResult {
  organizationId: string;
  status: 'ACTIVE' | 'SUSPENDED';
  changeRequestId: string;
  /** When the organization is, or will be, suspended. */
  effectiveAt: string;
}
/**
 * Body of `POST /v1/platform/organizations/:id/reinstate`, which lifts a suspension, and of
 * `POST …/suspension/cancel`, which cancels one still scheduled.
 */
export interface OrganizationReinstateInput {
  /** 1–1000 characters. */
  reason: string;
}
/**
 * `GET /v1/platform/organizations/:id/suspension-impact`: what suspending the organization would
 * stop, for the System Admin to weigh first. A suspended organization's customers can't earn or
 * redeem with it, its console and API keys stop, and its webhooks keep going out.
 */
export interface OrganizationSuspensionImpact {
  organizationId: string;
  name: string;
  status: string;
  customers: {
    /** Active members. */
    total: number;
    /** Members with a points transaction in the last 30 days. */
    activeLast30Days: number;
  };
  points: {
    /** Confirmed points members hold, which they can't use while it is suspended. */
    held: number;
    /** What they are worth in ₫ at the program's point value; 0 without a program. */
    valueVnd: number;
  };
  vouchers: {
    /** Vouchers customers can claim now. */
    live: number;
    /** Vouchers customers hold and haven't used. */
    heldUnused: number;
  };
  campaigns: { active: number };
  money: {
    /** License orders waiting for payment, and their total in ₫. */
    openLicenseOrders: number;
    openLicenseOrdersVnd: number;
    /** When the license in force ends, or null with none. */
    licenseEndsAt: string | null;
  };
  integrations: {
    /** Live API keys that will be refused (`ORGANIZATION_SUSPENDED`). */
    activeApiKeys: number;
    activeWebhookEndpoints: number;
  };
  /** A suspension already scheduled, with its date. */
  scheduledSuspension: { changeRequestId: string; effectiveAt: string } | null;
}
/**
 * The least notice a business's own closing gives once a System Admin approves it (P2B 2019/1150
 * Art. 4.2); a program that promises its members longer gives that. Until then nobody earns and no
 * campaign starts (409 `ORGANIZATION_CLOSING`), while vouchers still run; then the organization is
 * archived for good.
 */
export const ORGANIZATION_CLOSURE_NOTICE_DAYS = 30;
/** The error code of a write refused because the organization is closing. */
export const ORGANIZATION_CLOSING = 'ORGANIZATION_CLOSING';
/** What closing the organization would end: the same figures a System Admin weighs for a suspension. */
export type OrganizationClosureImpact = Omit<OrganizationSuspensionImpact, 'scheduledSuspension'>;
/**
 * `GET /v1/console/organizations/:organizationId/closure`, for its active Owners: where closing the
 * organization stands, and what it would end.
 *
 * - `NONE`: nobody asked. Only the founder (the Owner who created the organization) asks, with a
 *   `DEACTIVATE` change request (`confirmation` is the organization's slug, and the email code).
 * - `PENDING`: the founder asked and a System Admin hasn't decided. The founder may withdraw it.
 * - `SCHEDULED`: approved; the organization closes at `closesAt`. The founder may still cancel it.
 */
export interface OrganizationClosure {
  state: 'NONE' | 'PENDING' | 'SCHEDULED';
  /** The `DEACTIVATE` request, or null with none. */
  changeRequestId: string | null;
  requestedAt: string | null;
  /** When the organization closes: `SCHEDULED` only. */
  closesAt: string | null;
  /** Whether the caller is the founder, who alone asks, withdraws or cancels. */
  canRequest: boolean;
  /**
   * Days of notice after approval: the longest notice period among the organization's programs, never
   * below `ORGANIZATION_CLOSURE_NOTICE_DAYS`. The request's own once asked; what asking now would give
   * otherwise.
   */
  noticeDays: number;
  impact: OrganizationClosureImpact;
}
/** Body of an approve or reject decision. */
export interface ReviewDecisionInput {
  /** 1–1000 characters. */
  reason: string;
}
