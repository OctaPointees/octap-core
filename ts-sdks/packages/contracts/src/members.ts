import type { CreditBalanceSnapshot } from './loyalty.js';
import type { MembershipCustomerLevel } from './membership.js';
export interface MemberDirectoryQuery {
  limit?: number;
  cursor?: string;
  q?: string;
  status?: 'ACTIVE' | 'BLOCKED';
  /** Only customers with this membership level. Empty while the organization's levels are off. */
  levelId?: string;
}
/**
 * `GET …/members/{memberId}/transactions`: `limit` 1–100 (default 25), `cursor` from the last page,
 * and an optional `from`/`to` window.
 */
export interface MemberTransactionQuery {
  limit?: number;
  cursor?: string;
  /** Only transactions created at or after this moment. ISO 8601 date-time with an offset or Z. */
  from?: string;
  /** Only transactions created before this moment (excluded), after `from`. ISO 8601 date-time with an offset or Z. */
  to?: string;
}
export interface MemberProfile {
  id: string;
  endUserId: string;
  /** The name the customer gave this organization when they joined it. */
  displayName: string | null;
  /** Their Google email, the same at every organization. */
  email: string | null;
  /**
   * The number the customer gave and verified at this organization, `+84…`; another organization may
   * have another one for them. Null when they gave none here, or stopped sharing it. The console shows
   * only its last 4 digits.
   */
  phoneNumber: string | null;
  /** When the customer verified `phoneNumber` with a code (OCT-280); null without one. */
  phoneVerifiedAt: string | null;
  /**
   * `YYYY-MM-DD`. Like the details after it: what the customer gave this organization at sign-up, when
   * its sign-in page asked for it; null when it didn't, or they left it empty.
   */
  dateOfBirth: string | null;
  gender: 'MALE' | 'FEMALE' | 'OTHER' | null;
  address: string | null;
  occupation: string | null;
  /** A band in VND (millions). */
  monthlyIncome: 'UNDER_5M' | 'FROM_5M_TO_10M' | 'FROM_10M_TO_20M' | 'FROM_20M_TO_50M' | 'OVER_50M' | null;
  maritalStatus: 'SINGLE' | 'MARRIED' | 'DIVORCED' | 'WIDOWED' | null;
  /**
   * When the member agreed to get offers from this organization on each channel; null while they
   * haven't, or after they withdrew it. Send offers only on a channel with a time here.
   */
  marketingConsent: { email: string | null; sms: string | null; zalo: string | null };
  status: string;
  metadata: unknown;
  joinedAt: string;
  /** `null`: no level, or the organization's levels are off. */
  level: MembershipCustomerLevel | null;
}
export interface MemberProfilePatch {
  status?: 'ACTIVE' | 'BLOCKED';
  metadata?: Record<string, unknown>;
}
export interface MemberDirectoryPage {
  items: MemberProfile[];
  nextCursor: string | null;
}
export interface MemberDetail extends MemberProfile {
  balance: CreditBalanceSnapshot;
}

/**
 * `GET /v1/platform/people?q=`: a System Admin finds one person across OctaP by their exact email or
 * phone number, and sees which organizations they are a member of. Exact matches only, never a
 * partial search. Each organization in the answer records the lookup in its audit log
 * (`platform.members.read`, view `lookup`). A lookup with no membership in the answer has no
 * organization to record it in: only Core's own log keeps it (the admin and how many it found, never
 * what was searched).
 */
export interface PlatformPersonLookup {
  people: PlatformPerson[];
}
export interface PlatformPerson {
  /** The OctaP customer account, the same across organizations. */
  customerId: string;
  email: string | null;
  status: string;
  createdAt: string;
  /** Every organization they are a member of, newest first. */
  memberships: PlatformPersonMembership[];
}
export interface PlatformPersonMembership {
  organizationId: string;
  organizationName: string;
  organizationStatus: string;
  /** The member's id in that organization: open it with `GET /v1/platform/organizations/:id/members/:memberId`. */
  memberId: string;
  /** The name they gave that organization. */
  displayName: string | null;
  status: string;
  joinedAt: string;
}
