/**
 * How an organization's points and vouchers actually moved, for its Owner and Business
 * Developers: `GET /v1/console/organizations/{organizationId}/analytics/summary`. Every figure
 * here is CONFIRMED-only and answers one operating question; nothing is shown just because the
 * data exists. Cross-organization figures (how many merchants OctaP has, platform revenue) are
 * out of scope here — revenue specifically has nothing real behind it yet, since billing is not a
 * live payment flow.
 */
export interface ProgramAnalyticsQuery {
  /** ISO 8601 date-time with an offset or Z. Defaults to 30 days before `to`; at most 366 days before it. */
  from?: string;
  /** ISO 8601 date-time with an offset or Z. Defaults to now. */
  to?: string;
}

/** The program's point economy in the window. `earned`/`redeemed`/`reversed` are unsigned magnitudes. */
export interface ProgramCirculation {
  /** Points actually granted (CONFIRMED EARN). The liability side: what the organization now owes its customers. */
  earned: number;
  /** Points actually spent (CONFIRMED REDEEM). The proof side: evidence the points are used, not just handed out. */
  redeemed: number;
  /** Points undone because a merchant corrected a mistake (CONFIRMED REVERSAL of an earn or of a redemption). High relative to `earned` flags an issuance quality problem, not a healthy program. */
  reversed: number;
  /** How much the outstanding balance grew this window: `earned - redeemed`, minus reversed earns, plus reversed redemptions (their points go back to the customer). A number that only ever grows means the program is a one-way liability with no redemption behind it. */
  net: number;
}

/** Whether enrollment is converting into actual use, not just sign-ups. */
export interface ProgramEngagement {
  /** Distinct customers with at least one CONFIRMED earn or redeem in the window — people actually using the program now. */
  activeMembers: number;
  /** Everyone ever enrolled in this organization, regardless of the window. Compare to `activeMembers`: a wide gap means enrollment isn't converting to use. */
  enrolledMembers: number;
}

/** Whether issued vouchers get used, not just claimed and forgotten. */
export interface VoucherPerformance {
  /** Vouchers a customer claimed in the window (points spent or a free one taken). */
  claimed: number;
  /** Of all vouchers redeemed at the merchant in the window — the only number here that proves the voucher did its job. */
  redeemed: number;
  /** Claimed vouchers whose `expiresAt` passed unused in the window (up to now): lost value for the customer and wasted issuance budget for the merchant. */
  expiredUnused: number;
}

/** One day's earn/redeem totals — the trend behind `circulation`, for a chart. */
export interface ProgramAnalyticsDay {
  /** Start of the day (UTC midnight), ISO 8601. The first and last day count only what falls inside the window. */
  start: string;
  earned: number;
  redeemed: number;
}

export interface ProgramAnalyticsSummary {
  from: string;
  to: string;
  circulation: ProgramCirculation;
  engagement: ProgramEngagement;
  vouchers: VoucherPerformance;
  dailyTrend: ProgramAnalyticsDay[];
}

/**
 * `GET /v1/console/organizations/{organizationId}/analytics/vouchers`: how each voucher did in the
 * window, for its Owner and Business Developers. Same counting as `VoucherPerformance`, per voucher.
 */
export interface VoucherPerformanceQuery extends ProgramAnalyticsQuery {
  /** Only this campaign's vouchers. */
  campaignId?: string;
  /** 1–100, default 50. */
  limit?: number;
}

export interface VoucherPerformanceRow {
  voucherId: string;
  code: string;
  title: string;
  status: string;
  campaignId: string | null;
  /** Claimed by a customer in the window. */
  claimed: number;
  /** Used at the merchant in the window. */
  redeemed: number;
  /** Claimed copies whose deadline passed unused in the window (up to now). */
  expiredUnused: number;
}

/** Vouchers with any activity in the window, most claimed first. */
export interface VoucherPerformanceList {
  from: string;
  to: string;
  items: VoucherPerformanceRow[];
}

/**
 * `GET /v1/console/organizations/{organizationId}/analytics/campaigns`: what each campaign running
 * during the window did in it.
 */
export interface CampaignPerformanceRow {
  campaignId: string;
  name: string;
  status: string;
  startsAt: string;
  endsAt: string;
  /** CONFIRMED earns its multiplier boosted, in the window. */
  boostedEarns: number;
  /** Points those earns credited, boost included. */
  boostedPoints: number;
  /** Its vouchers claimed in the window. */
  vouchersClaimed: number;
  /** Its vouchers used in the window. */
  vouchersRedeemed: number;
}

/** Campaigns whose dates overlap the window, newest start first. */
export interface CampaignPerformanceList {
  from: string;
  to: string;
  items: CampaignPerformanceRow[];
}

/**
 * `GET /v1/console/organizations/{organizationId}/analytics/members`: where the organization's members
 * are now, by their last CONFIRMED earn or redemption. Every enrolled member is in exactly one segment.
 */
export interface MemberSegments {
  asOf: string;
  /** Last earn or redemption within `activeDays` (30) days. */
  active: number;
  /** Last one between `activeDays` and `dormantDays` (90) days ago: worth a nudge. */
  lapsing: number;
  /** Last one more than `dormantDays` days ago. */
  dormant: number;
  /** Enrolled, never earned or redeemed. */
  neverTransacted: number;
  enrolled: number;
  activeDays: number;
  dormantDays: number;
}

/** What Core noticed, for an assistant to explain. Each comes with the numbers behind it. */
export type ProgramSignalCode =
  /** Points earned fell by 20% or more against the previous period. */
  | 'EARN_DOWN'
  /** Points earned rose by 20% or more against the previous period. */
  | 'EARN_UP'
  /** At the window's pace, the issuance budget runs out within the Owner's `daysLeft` alert (14 days by default). */
  | 'BUDGET_LOW'
  /** Claimed vouchers will expire unused in the next 7 days. */
  | 'VOUCHERS_EXPIRING'
  /** More members are lapsing (30–90 days quiet) than are active. */
  | 'MEMBERS_LAPSING'
  /** Reversed points are 10% or more of points earned. */
  | 'REVERSALS_HIGH'
  /** Points customers hold expire in the next 30 days unless they spend them; `value` is how many. */
  | 'POINTS_EXPIRING';

export interface ProgramSignal {
  code: ProgramSignalCode;
  /** The figure behind it: a percentage change, days left, a count or a share. */
  value: number;
}

/**
 * `GET /v1/console/organizations/{organizationId}/analytics/insights`: one answer to "how are we
 * doing?", for the console and the MCP assistant. The window (default 30 days) against the window of
 * the same length right before it, plus where things are heading.
 */
export interface ProgramInsights {
  from: string;
  to: string;
  previous: { from: string; to: string };
  circulation: { current: ProgramCirculation; previous: ProgramCirculation };
  activeMembers: { current: number; previous: number };
  vouchers: { current: VoucherPerformance; previous: VoucherPerformance };
  /** Null when the chain can't be read right now; the rest still answers. */
  budget: {
    remaining: number;
    capacity: number;
    /** Points earned per day in the window, on average. */
    earnedPerDay: number;
    /** `remaining / earnedPerDay`, rounded down; null when nothing was earned. */
    daysLeft: number | null;
  } | null;
  /** Claimed, unused vouchers whose deadline falls in the next `days` days. */
  expiringSoon: { days: number; vouchers: number };
  segments: MemberSegments;
  /** The three most claimed vouchers in the window. */
  topVouchers: VoucherPerformanceRow[];
  /** Points held, expired and about to expire; `expiredUnused` and `unusedAtExpiryPercent` count the window. */
  pointsExpiry: PointsExpirySummary;
  signals: ProgramSignal[];
}

/**
 * Points expiry, counted from the points each earn created (its bucket), not from EXPIRY transactions:
 * a customer who never came back still counts.
 */
export interface PointsExpirySummary {
  /** False when the program's points never expire: then only `held` counts. */
  expires: boolean;
  /** Points customers hold now and can still spend: the sum of the balances they see. */
  held: number;
  /** Points that reached their expiry unspent in the window, those OctaP has not swept yet included. */
  expiredUnused: number;
  /** Points held that expire in the next 30 and 7 days unless spent. */
  expiringIn30Days: number;
  expiringIn7Days: number;
  /**
   * `expiredUnused` as a percentage of every point whose expiry fell in the window (reversed earns
   * left out), one decimal; null when no point's expiry fell in it.
   */
  unusedAtExpiryPercent: number | null;
}

/** `GET …/analytics/points-expiry`'s query. `to` may be in the future; at most 366 days after `from`. */
export interface PointsExpiryQuery {
  /** ISO 8601 date-time with an offset or Z. Defaults to 30 days before now. */
  from?: string;
  /** ISO 8601 date-time with an offset or Z. Defaults to 30 days after now. */
  to?: string;
  /** Defaults to `DAY`. */
  bucket?: PointsExpiryBucket;
}

/** How `GET …/analytics/points-expiry` groups its series, in the organization's time zone. */
export type PointsExpiryBucket = 'DAY' | 'WEEK' | 'MONTH';

/** One period of the points-expiry chart. */
export interface PointsExpiryPeriod {
  /** The period's first instant, in the organization's time zone. */
  start: string;
  /** Points whose expiry fell in it, before now, unspent. */
  expired: number;
  /** Points held whose expiry falls in it, after now: they expire unless spent. */
  expiring: number;
}

/**
 * `GET /v1/console/organizations/{organizationId}/analytics/points-expiry?from&to&bucket`: the summary
 * for the window, and the chart: one row per `bucket` from `from` to `to` (default: 30 days before
 * now to 30 days after). `to` may be in the future: periods after now show what will expire.
 */
export interface PointsExpiryReport extends PointsExpirySummary {
  from: string;
  to: string;
  now: string;
  bucket: PointsExpiryBucket;
  timeZone: string;
  series: PointsExpiryPeriod[];
}

/**
 * `GET /v1/console/organizations/{organizationId}/analytics/members/{memberId}`: one member's activity
 * in the window (default 30 days) and over all time, in one read, so nobody pages through their
 * transactions to add them up. CONFIRMED transactions only, counted as the program summary counts: a
 * PENDING earn shows in their transaction list but not here until the chain confirms it.
 */
export interface MemberActivitySummary {
  memberId: string;
  from: string;
  to: string;
  /** In the window. */
  points: ProgramCirculation;
  /** The same over all time, since they joined. */
  lifetime: ProgramCirculation;
  /** CONFIRMED earns and redemptions in the window. */
  transactions: { earns: number; redemptions: number };
  /** Over all time: their first and last CONFIRMED earn or redemption; null if none. */
  firstActivityAt: string | null;
  lastActivityAt: string | null;
  /** Unused vouchers they hold now, and vouchers they used in the window. */
  vouchers: { held: number; usedInWindow: number };
}
