import type { CreditBalanceSnapshot } from './loyalty.js';
import type { MembershipCustomerLevel } from './membership.js';
export interface MemberDirectoryQuery {
  limit?: number;
  cursor?: string;
  q?: string;
  status?: 'ACTIVE' | 'BLOCKED';
  externalMemberId?: string;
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
  displayName: string | null;
  email: string | null;
  /** The full number, `+84…`. The console shows only its last 4 digits. */
  phoneNumber: string | null;
  /** When the customer verified `phoneNumber` with a code (OCT-280); null without one. */
  phoneVerifiedAt: string | null;
  /**
   * `YYYY-MM-DD`. Like `gender` and `address`: given at sign-up when this organization's sign-in page
   * asked for it, and null unless the customer shared it with this organization.
   */
  dateOfBirth: string | null;
  gender: 'MALE' | 'FEMALE' | 'OTHER' | null;
  address: string | null;
  status: string;
  externalMemberId: string | null;
  metadata: unknown;
  joinedAt: string;
  /** `null`: no level, or the organization's levels are off. */
  level: MembershipCustomerLevel | null;
}
export interface MemberProfilePatch {
  status?: 'ACTIVE' | 'BLOCKED';
  externalMemberId?: string | null;
  metadata?: Record<string, unknown>;
}
export interface MemberDirectoryPage {
  items: MemberProfile[];
  nextCursor: string | null;
}
export interface MemberDetail extends MemberProfile {
  balance: CreditBalanceSnapshot;
}
