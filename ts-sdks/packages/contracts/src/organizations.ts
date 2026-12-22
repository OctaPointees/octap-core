import type { OrganizationApplicationInput } from './console.js';
/**
 * An organization's loyalty program terms, as approved through `PROVISION_PROGRAM` and later
 * `UPDATE_EARN_RATE` and `PROGRAM_CAP_CHANGE` requests. `status` is `PROVISIONING` while the chain calls run, then `ACTIVE`.
 */
export interface ProgramTerms {
  status: string;
  /**
   * % back in basis points of the purchase value (300 = 3%). A purchase earns
   * `floor(floor(purchase / pointValueVnd) × earnBps / 10,000)` points (see `pointsForPurchaseAmount`).
   */
  earnBps: number;
  /** Whole ₫ off one point is worth when a member uses it. The value in force now. */
  pointValueVnd: number;
  /** A point-value decrease the Owner scheduled, with when it takes effect; null when none is. */
  pendingPointValue: { vnd: number; effectiveAt: string } | null;
  /** The notice period: days after it is announced that a change giving members less applies (30–90). */
  noticeDays: number;
  /** How many months after they are earned points expire; null when they never do (or for days, below). */
  expiryMonths: number | null;
  /** Only for a program set up in days before months existed; otherwise null. Both null: points never expire. */
  expiryDays: number | null;
  /** The issuance budget set at provisioning, before any top-up (see the budget read for the live figure). */
  initialBudget: number;
  /**
   * The most the program may ever be funded with, top-ups included. Top-ups up to it apply without
   * review; the Owner raises or lowers it with a `PROGRAM_CAP_CHANGE` and a code from their email,
   * applied at once.
   */
  budgetCap: number;
  /** 1 at provisioning; each applied earn-rate or expiry change adds one. */
  policyVersion: number;
}
export interface OrganizationProvisioningStatus {
  operationId: string;
  status: string;
  errorMessage: string | null;
  updatedAt: string;
}
export interface PlatformOrganization {
  id: string;
  name: string;
  slug: string;
  status: string;
  organizationType: string | null;
  legalName: string | null;
  taxId: string | null;
  representativeName: string | null;
  logoUrl: string | null;
  programStatus: string | null;
  programControlId: string | null;
  /** The program's current terms; null before a `PROVISION_PROGRAM` request is approved and run. */
  program: ProgramTerms | null;
  createdAt: string;
  provisioning: OrganizationProvisioningStatus | null;
  /**
   * Its members' disputes still open, and when the oldest was filed (null with none), so a System
   * Admin sees a business that leaves them unanswered. Read-only: OctaP never answers one for it.
   */
  openDisputes: PlatformOpenDisputes;
}
/** How many of an organization's members' disputes are open, and since when. */
export interface PlatformOpenDisputes {
  count: number;
  oldestOpenedAt: string | null;
}
/** `GET /v1/platform/organizations` query. */
export interface PlatformOrganizationListQuery {
  /** 1–100, default 25. */
  limit?: number;
  /** @format uuid */
  cursor?: string;
  status?: 'ACTIVE' | 'SUSPENDED' | 'PENDING_APPROVAL' | 'ARCHIVED';
  /** Name or slug search, up to 160 characters. */
  q?: string;
}
/** `POST /v1/platform/organizations`: a System Admin applies on behalf of an existing Google user. */
export interface PlatformOrganizationInput extends OrganizationApplicationInput {
  /** @format uuid */
  ownerUserId: string;
}
