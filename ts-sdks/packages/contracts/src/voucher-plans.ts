/**
 * A voucher plan checked before anything is created:
 * `POST /v1/console/organizations/{organizationId}/analytics/voucher-plan`. The dashboard assistant
 * drafts a plan ("lapsed members back in December, 10 million VND"), and Core says whether it would
 * accept the voucher, the most it can cost, and what the organization's own history suggests. It
 * reads only, so a read-only MCP connection may ask.
 */

/**
 * Who the plan is meant for, by each member's last CONFIRMED earn or redemption, as
 * `MemberSegments` counts them: `active` within `activeDays`, `lapsing` before that but within
 * `dormantDays`, `dormant` earlier, `never_transacted` none. A voucher itself cannot be limited to a
 * group: any active member can claim it. The audience sizes the estimate and says whom to tell.
 */
export type VoucherPlanAudience = 'all' | 'active' | 'lapsing' | 'dormant' | 'never_transacted';

/** The voucher the plan would create, in the fields `POST .../vouchers` takes. */
export interface VoucherPlanVoucher {
  /** Optional while planning; creating the voucher needs one, unique in the organization. */
  code?: string;
  title: string;
  description?: string;
  /** Points a member pays to claim it; 0 for a free reward. */
  pointsCost: number;
  discountType: 'PERCENTAGE' | 'FIXED_AMOUNT' | 'FREE_ITEM';
  /** A positive decimal string: the amount off in the organization's currency, or the percentage. */
  discountValue?: string;
  /** How many vouchers exist; omitted or `null` is unlimited, which has no cost cap. */
  totalSupply?: number | null;
  perMemberLimit?: number | null;
  /** ISO 8601 date-time with an offset. When members can start claiming; omitted is now. */
  startsAt?: string | null;
  /** ISO 8601 date-time with an offset. When claims close; it must leave at least 24 hours to activate. */
  expiresAt?: string | null;
  validForDays?: number | null;
  campaignId?: string;
}

export interface VoucherPlanPreviewRequest {
  voucher: VoucherPlanVoucher;
  /** Defaults to `all`. */
  audience?: VoucherPlanAudience;
  /**
   * The most the organization will give away in discounts, in its currency, as a decimal string
   * ("10000000"). A plan whose cost cap is above it is not valid.
   */
  budget?: string;
}

/** One finding about the plan: the field it is about (`null` for the whole plan) and what to do. */
export interface VoucherPlanIssue {
  field: string | null;
  message: string;
}

export interface VoucherPlanPreview {
  /** No errors: Core would create the voucher as planned, and it fits the budget if one was given. */
  valid: boolean;
  /** What Core would refuse, or what breaks the budget. Fix each and preview again. */
  errors: VoucherPlanIssue[];
  /** Accepted, but worth knowing before creating: no cost cap, little history, an approval step. */
  warnings: VoucherPlanIssue[];
  /** Money the organization gives away in discounts. Certain, not estimated. */
  cost: {
    currency: string;
    /**
     * The most the plan can cost: `discountValue × totalSupply` for a FIXED_AMOUNT voucher with a
     * supply. `null` when nothing caps it (a percentage, a free item, or unlimited supply).
     */
    maxCost: string | null;
    budget: string | null;
    /** `null` without a budget or without a cap. */
    fitsBudget: boolean | null;
    /** For a FIXED_AMOUNT voucher and a budget: the most vouchers the budget covers. */
    maxSupplyForBudget: number | null;
  };
  /** How many members the plan is for, now. */
  audience: {
    segment: VoucherPlanAudience;
    members: number;
    /** Of those, members whose confirmed balance already covers `pointsCost`. */
    canAffordPointsCost: number;
    activeDays: number;
    dormantDays: number;
  };
  /** The organization's own vouchers claimed in the last `days` days, and how many of those were used. */
  history: {
    days: number;
    claimed: number;
    /** Of the vouchers claimed in the window, how many were used: never more than `claimed`. */
    redeemed: number;
    /** `redeemed / claimed`, or `null` with fewer than `minClaims` claims to go on. */
    redeemRate: number | null;
    minClaims: number;
    /** What these figures count, and that recent claims make the rate read a little low. */
    note: string;
  };
  /** Estimates from `history`, never promises. `null` when there is nothing to base them on. */
  estimate: {
    /** If every voucher is claimed, how many would be used at the historical rate. */
    usesIfAllClaimed: number | null;
    /** What those uses would cost, for a FIXED_AMOUNT voucher. */
    costIfAllClaimed: string | null;
  };
}
