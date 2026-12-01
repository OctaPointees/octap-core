/**
 * Which members (OCT-376), for a program's Owner and Business Developers, so a question such as "who
 * earned the most this month?" is one read instead of a walk through the ledger:
 * `GET /v1/console/organizations/{organizationId}/analytics/top-members` and `…/member-segments`.
 * `MemberSegments` (`…/analytics/members`) counts members by activity; these name them.
 *
 * Every figure means what it means in `ProgramAnalyticsSummary`: CONFIRMED transactions only, in
 * `[from, to)`, the last 30 days by default and at most 366 days.
 */

/** A member as a ranking or a segment lists it. No contact details: those are on the member's own page. */
export interface InsightMember {
  memberId: string;
  /** The customer's display name, when they have one. */
  name: string | null;
  /** The merchant's own id for this member, when it has one. */
  externalMemberId: string | null;
  status: string;
  /** Confirmed points they can spend now, whatever the window. */
  balance: number;
  joinedAt: string;
}

/**
 * - `earned`, `redeemed`: points in the window.
 * - `transactions`: how many earns and redemptions in the window, the most active first.
 * - `balance`: points held now; the window does not change it.
 */
export type TopMembersMetric = 'earned' | 'redeemed' | 'transactions' | 'balance';

export interface TopMembersQuery {
  /** Defaults to `transactions`. */
  metric?: TopMembersMetric;
  from?: string;
  to?: string;
  /** 1-50, default 10. */
  limit?: string;
}

export interface TopMember extends InsightMember {
  earned: number;
  redeemed: number;
  transactions: number;
}

export interface TopMembers {
  from: string;
  to: string;
  metric: TopMembersMetric;
  /** Highest first. Members with none of the metric are left out. */
  items: TopMember[];
}

/**
 * - `never_redeemed`: holds points now and never had a confirmed redemption, ever.
 * - `inactive`: enrolled before the window and neither earned nor redeemed in it.
 * - `new`: enrolled in the window.
 */
export type MemberSegment = 'never_redeemed' | 'inactive' | 'new';

export interface MemberSegmentQuery {
  segment: MemberSegment;
  from?: string;
  to?: string;
  /** From 1. */
  page?: string;
  /** 1-50, default 20. */
  limit?: string;
}

export interface MemberSegmentPage {
  from: string;
  to: string;
  segment: MemberSegment;
  /** Largest balance first, except `new`: the newest first. */
  items: InsightMember[];
  page: number;
  limit: number;
  /** Everyone in the segment, not only this page. */
  total: number;
}
