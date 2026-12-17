import { Inject, Injectable } from '@nestjs/common';
import { aliasedTable, and, asc, count, desc, eq, gte, inArray, lt, ne, notExists, sql, type SQL } from 'drizzle-orm';
import { DRIZZLE_DB, type DrizzleDb } from '../postgres.provider.js';
import { creditOwnerships, loyaltyTransactions } from '../schema/credits.schema.js';
import { organizationCustomers } from '../schema/members.schema.js';
import { vouchers, voucherOwnerships } from '../schema/rewards.schema.js';
import { organizations } from '../schema/organizations.schema.js';
import { organizationChangeRequests } from '../schema/auth.schema.js';
import { campaigns } from '../schema/campaigns.schema.js';
import { asOwnRole, withTenant } from '../rls.js';

export interface AnalyticsRange {
  from: Date;
  to: Date;
}

export interface AnalyticsTotals {
  earned: number;
  redeemed: number;
  /** Reversals of an earn: points taken back. */
  reversedEarned: number;
  /** Reversals of a redemption: points given back. */
  reversedRedeemed: number;
  activeMembers: number;
}

export interface VoucherTotals {
  claimed: number;
  redeemed: number;
  expiredUnused: number;
}

export interface DailyPoint {
  start: Date;
  earned: number;
  redeemed: number;
}

/** One organization's figures in the window, for the platform's ranking (OCT-352). */
export interface OrganizationFigures {
  organizationId: string;
  name: string;
  slug: string;
  status: string;
  earned: number;
  redeemed: number;
  activeMembers: number;
  enrolledMembers: number;
}

/** One voucher's figures in the window. */
export interface VoucherFigures {
  voucherId: string;
  code: string;
  title: string;
  status: string;
  campaignId: string | null;
  claimed: number;
  redeemed: number;
  expiredUnused: number;
}

/** One campaign's figures in the window. */
export interface CampaignFigures {
  campaignId: string;
  name: string;
  status: string;
  startsAt: Date;
  endsAt: Date;
  boostedEarns: number;
  boostedPoints: number;
  vouchersClaimed: number;
  vouchersRedeemed: number;
}

/** One member's CONFIRMED activity, in a window and over all time. */
export interface MemberActivity {
  totals: AnalyticsTotals;
  /** The same sums over all time. */
  lifetime: AnalyticsTotals;
  earns: number;
  redemptions: number;
  firstActivityAt: Date | null;
  lastActivityAt: Date | null;
  vouchersHeld: number;
  vouchersUsed: number;
}

/** A segment's size and how many of its members could pay a given points cost now. */
export interface AudienceCount {
  members: number;
  canAfford: number;
}

/** `SegmentCounts`' segments (and every member), each with `AudienceCount`. */
export interface AudienceCounts {
  all: AudienceCount;
  active: AudienceCount;
  lapsing: AudienceCount;
  dormant: AudienceCount;
  neverTransacted: AudienceCount;
}

/** Members by their last CONFIRMED earn or redemption. */
export interface SegmentCounts {
  active: number;
  lapsing: number;
  dormant: number;
  neverTransacted: number;
  enrolled: number;
}

export type OrganizationFiguresSort = 'earned' | 'redeemed' | 'activeMembers' | 'enrolledMembers' | 'name';

/**
 * Every query takes one organization, read under its tenant context, or `null`: every
 * organization, a System Admin's platform read on the connection's own role (OCT-352), whose caller
 * has checked that role (`ConsoleOrganizationsRepository.withPlatformAdmin`).
 */
type Scope = string | null;
function scoped<T>(tx: DrizzleDb, organizationId: Scope, work: (db: DrizzleDb) => Promise<T>): Promise<T> {
  return organizationId ? withTenant(tx, organizationId, (db) => work(db)) : work(tx);
}
const ofOrganization = (column: Parameters<typeof eq>[0], organizationId: Scope): SQL | undefined =>
  organizationId ? eq(column, organizationId) : undefined;

/** The origin day buckets are aligned to, so every bucket starts at UTC midnight. */
const UTC_MIDNIGHT = '2000-01-01T00:00:00Z';

export const CONFIRMED_IN_RANGE = (organizationId: Scope, range: AnalyticsRange) =>
  and(
    ofOrganization(loyaltyTransactions.organizationId, organizationId),
    eq(loyaltyTransactions.status, 'CONFIRMED'),
    gte(loyaltyTransactions.createdAt, range.from),
    lt(loyaltyTransactions.createdAt, range.to),
  );

/**
 * The read side behind `ProgramAnalyticsSummary`: everything here is CONFIRMED-only, so a PENDING
 * earn (still waiting on the chain) never moves a number before OctaP has actually agreed to it.
 */
@Injectable()
export class ProgramAnalyticsRepository {
  constructor(@Inject(DRIZZLE_DB) private readonly db: DrizzleDb) {}

  /** Sums by transaction type, plus how many distinct members earned or redeemed, in the window. */
  async totals(tx: DrizzleDb, organizationId: Scope, range: AnalyticsRange): Promise<AnalyticsTotals> {
    return scoped(tx, organizationId, async (db) => {
      const where = CONFIRMED_IN_RANGE(organizationId, range);
      const byType = await db
        .select({
          type: loyaltyTransactions.transactionType,
          total: sql<string>`coalesce(sum(${loyaltyTransactions.pointsAmount}), 0)`,
        })
        .from(loyaltyTransactions)
        .where(where)
        .groupBy(loyaltyTransactions.transactionType);
      const sums = Object.fromEntries(byType.map((row) => [row.type, Number(row.total)]));
      // A REVERSAL row is unsigned: the transaction it reverses says which way the points moved.
      const original = aliasedTable(loyaltyTransactions, 'original');
      const reversals = await db
        .select({
          type: original.transactionType,
          total: sql<string>`coalesce(sum(${loyaltyTransactions.pointsAmount}), 0)`,
        })
        .from(loyaltyTransactions)
        .innerJoin(original, eq(original.id, loyaltyTransactions.reversesTransactionId))
        .where(and(where, eq(loyaltyTransactions.transactionType, 'REVERSAL')))
        .groupBy(original.transactionType);
      const reversed = Object.fromEntries(reversals.map((row) => [row.type, Number(row.total)]));
      const [{ activeMembers }] = await db
        .select({ activeMembers: sql<number>`count(distinct ${loyaltyTransactions.organizationCustomerId})::int` })
        .from(loyaltyTransactions)
        .where(and(where, inArray(loyaltyTransactions.transactionType, ['EARN', 'REDEEM'])));
      return {
        earned: sums.EARN ?? 0,
        redeemed: sums.REDEEM ?? 0,
        reversedEarned: reversed.EARN ?? 0,
        reversedRedeemed: reversed.REDEEM ?? 0,
        activeMembers,
      };
    });
  }

  /** Everyone ever enrolled, regardless of the window — the base `activeMembers` is measured against. */
  async enrolledMembers(tx: DrizzleDb, organizationId: Scope): Promise<number> {
    return scoped(tx, organizationId, async (db) => {
      const [{ total }] = await db
        .select({ total: count() })
        .from(organizationCustomers)
        .where(ofOrganization(organizationCustomers.organizationId, organizationId));
      return total;
    });
  }

  /**
   * Claimed in the window; redeemed/expired-unused are judged by their own timestamp, which may fall
   * outside it. Nothing marks a voucher EXPIRED when its time passes (expiry is read, not written), so
   * an unused one past `expiresAt` is still AVAILABLE: both count, up to now.
   */
  async voucherTotals(tx: DrizzleDb, organizationId: Scope, range: AnalyticsRange): Promise<VoucherTotals> {
    const expiredBefore = new Date(Math.min(range.to.getTime(), Date.now()));
    return scoped(tx, organizationId, async (db) => {
      const [{ claimed }] = await db
        .select({ claimed: count() })
        .from(voucherOwnerships)
        .innerJoin(vouchers, eq(vouchers.id, voucherOwnerships.voucherId))
        .where(
          and(
            ofOrganization(vouchers.organizationId, organizationId),
            gte(voucherOwnerships.claimedAt, range.from),
            lt(voucherOwnerships.claimedAt, range.to),
          ),
        );
      const [{ redeemed }] = await db
        .select({ redeemed: count() })
        .from(voucherOwnerships)
        .innerJoin(vouchers, eq(vouchers.id, voucherOwnerships.voucherId))
        .where(
          and(
            ofOrganization(vouchers.organizationId, organizationId),
            eq(voucherOwnerships.status, 'REDEEMED'),
            gte(voucherOwnerships.redeemedAt, range.from),
            lt(voucherOwnerships.redeemedAt, range.to),
          ),
        );
      const [{ expiredUnused }] = await db
        .select({ expiredUnused: count() })
        .from(voucherOwnerships)
        .innerJoin(vouchers, eq(vouchers.id, voucherOwnerships.voucherId))
        .where(
          and(
            ofOrganization(vouchers.organizationId, organizationId),
            inArray(voucherOwnerships.status, ['AVAILABLE', 'EXPIRED']),
            gte(voucherOwnerships.expiresAt, range.from),
            lt(voucherOwnerships.expiresAt, expiredBefore),
          ),
        );
      return { claimed, redeemed, expiredUnused };
    });
  }

  /**
   * One row per UTC calendar day that `[range.from, range.to)` touches, empty days included — the
   * same `date_bin` + `generate_series` shape as `RequestLogsRepository.timeseries`. Days start at
   * UTC midnight whatever `from` is; the first and last only count what falls inside the window.
   */
  async dailyTrend(tx: DrizzleDb, organizationId: Scope, range: AnalyticsRange): Promise<DailyPoint[]> {
    return scoped(tx, organizationId, async (db) => {
      const from = range.from.toISOString();
      const to = range.to.toISOString();
      const bucket = sql`date_bin('1 day'::interval, ${loyaltyTransactions.createdAt}, ${UTC_MIDNIGHT}::timestamptz)`;
      const rows = await db
        .select({
          start: bucket.as('start'),
          earned: sql<string>`coalesce(sum(${loyaltyTransactions.pointsAmount}) filter (where ${loyaltyTransactions.transactionType} = 'EARN'), 0)`,
          redeemed: sql<string>`coalesce(sum(${loyaltyTransactions.pointsAmount}) filter (where ${loyaltyTransactions.transactionType} = 'REDEEM'), 0)`,
        })
        .from(loyaltyTransactions)
        .where(CONFIRMED_IN_RANGE(organizationId, range))
        .groupBy(sql`1`);
      const byStart = new Map(rows.map((row) => [new Date(row.start as unknown as string).getTime(), row]));
      const starts = await db.execute<{ start: Date | string }>(
        sql`select generate_series(date_bin('1 day'::interval, ${from}::timestamptz, ${UTC_MIDNIGHT}::timestamptz), ${to}::timestamptz - interval '1 microsecond', interval '1 day') as start`,
      );
      return starts.map(({ start }) => {
        const at = new Date(start);
        const row = byStart.get(at.getTime());
        return { start: at, earned: row ? Number(row.earned) : 0, redeemed: row ? Number(row.redeemed) : 0 };
      });
    });
  }

  /**
   * Per voucher, counted as `voucherTotals` counts the organization: claimed and redeemed by their own
   * timestamps in the window, expired unused up to now. Only vouchers with any of the three, most
   * claimed first.
   */
  async voucherFigures(
    tx: DrizzleDb,
    organizationId: string,
    range: AnalyticsRange,
    options: { campaignId?: string; limit: number },
  ): Promise<VoucherFigures[]> {
    const expiredBefore = new Date(Math.min(range.to.getTime(), Date.now()));
    return scoped(tx, organizationId, async (db) => {
      const claimed = sql<number>`(count(*) filter (where ${voucherOwnerships.claimedAt} >= ${range.from.toISOString()}::timestamptz and ${voucherOwnerships.claimedAt} < ${range.to.toISOString()}::timestamptz))::int`;
      const redeemed = sql<number>`(count(*) filter (where ${voucherOwnerships.status} = 'REDEEMED' and ${voucherOwnerships.redeemedAt} >= ${range.from.toISOString()}::timestamptz and ${voucherOwnerships.redeemedAt} < ${range.to.toISOString()}::timestamptz))::int`;
      const expiredUnused = sql<number>`(count(*) filter (where ${voucherOwnerships.status} in ('AVAILABLE', 'EXPIRED') and ${voucherOwnerships.expiresAt} >= ${range.from.toISOString()}::timestamptz and ${voucherOwnerships.expiresAt} < ${expiredBefore.toISOString()}::timestamptz))::int`;
      return db
        .select({
          voucherId: vouchers.id,
          code: vouchers.code,
          title: vouchers.title,
          status: vouchers.status,
          campaignId: vouchers.campaignId,
          claimed,
          redeemed,
          expiredUnused,
        })
        .from(vouchers)
        .innerJoin(voucherOwnerships, eq(voucherOwnerships.voucherId, vouchers.id))
        .where(
          and(
            eq(vouchers.organizationId, organizationId),
            // The copies claimed in that campaign, as `campaignFigures` counts them.
            options.campaignId ? eq(voucherOwnerships.campaignId, options.campaignId) : undefined,
          ),
        )
        .groupBy(vouchers.id)
        .having(sql`${claimed} + ${redeemed} + ${expiredUnused} > 0`)
        .orderBy(desc(claimed), desc(redeemed), asc(vouchers.code))
        .limit(options.limit);
    });
  }

  /**
   * Campaigns whose dates overlap the window, newest start first: the CONFIRMED earns each boosted in
   * the window (`loyalty_transactions.campaign_id`), and the copies claimed in it and used in the
   * window (`voucher_ownerships.campaign_id`, kept from the claim).
   */
  async campaignFigures(tx: DrizzleDb, organizationId: string, range: AnalyticsRange): Promise<CampaignFigures[]> {
    return scoped(tx, organizationId, async (db) => {
      const rows = await db
        .select({
          campaignId: campaigns.id,
          name: campaigns.name,
          status: campaigns.status,
          startsAt: campaigns.startsAt,
          endsAt: campaigns.endsAt,
        })
        .from(campaigns)
        .where(
          and(
            eq(campaigns.organizationId, organizationId),
            lt(campaigns.startsAt, range.to),
            gte(campaigns.endsAt, range.from),
          ),
        )
        .orderBy(desc(campaigns.startsAt), asc(campaigns.id))
        .limit(100);
      if (rows.length === 0) return [];
      const ids = rows.map((row) => row.campaignId);
      const earns = await db
        .select({
          campaignId: loyaltyTransactions.campaignId,
          count: sql<number>`count(*)::int`,
          points: sql<string>`coalesce(sum(${loyaltyTransactions.pointsAmount}), 0)`,
        })
        .from(loyaltyTransactions)
        .where(
          and(
            CONFIRMED_IN_RANGE(organizationId, range),
            eq(loyaltyTransactions.transactionType, 'EARN'),
            inArray(loyaltyTransactions.campaignId, ids),
          ),
        )
        .groupBy(loyaltyTransactions.campaignId);
      const claims = await db
        .select({
          campaignId: voucherOwnerships.campaignId,
          claimed: sql<number>`(count(*) filter (where ${voucherOwnerships.claimedAt} >= ${range.from.toISOString()}::timestamptz and ${voucherOwnerships.claimedAt} < ${range.to.toISOString()}::timestamptz))::int`,
          redeemed: sql<number>`(count(*) filter (where ${voucherOwnerships.status} = 'REDEEMED' and ${voucherOwnerships.redeemedAt} >= ${range.from.toISOString()}::timestamptz and ${voucherOwnerships.redeemedAt} < ${range.to.toISOString()}::timestamptz))::int`,
        })
        .from(voucherOwnerships)
        .innerJoin(vouchers, eq(vouchers.id, voucherOwnerships.voucherId))
        // The campaign each copy was claimed in, not the voucher's now: moving a voucher later leaves
        // past figures as they were.
        .where(and(eq(vouchers.organizationId, organizationId), inArray(voucherOwnerships.campaignId, ids)))
        .groupBy(voucherOwnerships.campaignId);
      const earnsBy = new Map(earns.map((row) => [row.campaignId, row]));
      const claimsBy = new Map(claims.map((row) => [row.campaignId, row]));
      return rows.map((row) => ({
        ...row,
        boostedEarns: earnsBy.get(row.campaignId)?.count ?? 0,
        boostedPoints: Number(earnsBy.get(row.campaignId)?.points ?? 0),
        vouchersClaimed: claimsBy.get(row.campaignId)?.claimed ?? 0,
        vouchersRedeemed: claimsBy.get(row.campaignId)?.redeemed ?? 0,
      }));
    });
  }

  /**
   * Every enrolled member by the time of their last CONFIRMED earn or redemption: on or after
   * `activeSince` is active, on or after `dormantBefore` is lapsing, earlier is dormant, none is never.
   */
  async segmentCounts(
    tx: DrizzleDb,
    organizationId: string,
    activeSince: Date,
    dormantBefore: Date,
  ): Promise<SegmentCounts> {
    return scoped(tx, organizationId, async (db) => {
      const last = db
        .select({
          memberId: loyaltyTransactions.organizationCustomerId,
          at: sql<Date>`max(${loyaltyTransactions.createdAt})`.as('last_at'),
        })
        .from(loyaltyTransactions)
        .where(
          and(
            eq(loyaltyTransactions.organizationId, organizationId),
            eq(loyaltyTransactions.status, 'CONFIRMED'),
            inArray(loyaltyTransactions.transactionType, ['EARN', 'REDEEM']),
          ),
        )
        .groupBy(loyaltyTransactions.organizationCustomerId)
        .as('last');
      const [row] = await db
        .select({
          active: sql<number>`(count(*) filter (where ${last.at} >= ${activeSince.toISOString()}::timestamptz))::int`,
          lapsing: sql<number>`(count(*) filter (where ${last.at} < ${activeSince.toISOString()}::timestamptz and ${last.at} >= ${dormantBefore.toISOString()}::timestamptz))::int`,
          dormant: sql<number>`(count(*) filter (where ${last.at} < ${dormantBefore.toISOString()}::timestamptz))::int`,
          neverTransacted: sql<number>`(count(*) filter (where ${last.at} is null))::int`,
          enrolled: sql<number>`count(*)::int`,
        })
        .from(organizationCustomers)
        .leftJoin(last, eq(last.memberId, organizationCustomers.id))
        .where(eq(organizationCustomers.organizationId, organizationId));
      return row;
    });
  }

  /**
   * `segmentCounts`' segments, each with how many of its members hold a confirmed balance of at
   * least `pointsCost`: who could claim a voucher at that price today.
   */
  async audienceCounts(
    tx: DrizzleDb,
    organizationId: string,
    activeSince: Date,
    dormantBefore: Date,
    pointsCost: number,
  ): Promise<AudienceCounts> {
    return scoped(tx, organizationId, async (db) => {
      const last = db
        .select({
          memberId: loyaltyTransactions.organizationCustomerId,
          at: sql<Date>`max(${loyaltyTransactions.createdAt})`.as('last_at'),
        })
        .from(loyaltyTransactions)
        .where(
          and(
            eq(loyaltyTransactions.organizationId, organizationId),
            eq(loyaltyTransactions.status, 'CONFIRMED'),
            inArray(loyaltyTransactions.transactionType, ['EARN', 'REDEEM']),
          ),
        )
        .groupBy(loyaltyTransactions.organizationCustomerId)
        .as('last');
      const since = sql`${activeSince.toISOString()}::timestamptz`;
      const before = sql`${dormantBefore.toISOString()}::timestamptz`;
      const segments: Record<keyof AudienceCounts, SQL> = {
        all: sql`true`,
        active: sql`${last.at} >= ${since}`,
        lapsing: sql`${last.at} < ${since} and ${last.at} >= ${before}`,
        dormant: sql`${last.at} < ${before}`,
        neverTransacted: sql`${last.at} is null`,
      };
      const affords = sql`coalesce(${creditOwnerships.confirmedBalance}, 0) >= ${pointsCost}`;
      const columns = Object.fromEntries(
        Object.entries(segments).flatMap(([name, where]) => [
          [`${name}Members`, sql<number>`(count(*) filter (where ${where}))::int`],
          [`${name}CanAfford`, sql<number>`(count(*) filter (where ${where} and ${affords}))::int`],
        ]),
      );
      const [row] = (await db
        .select(columns)
        .from(organizationCustomers)
        .leftJoin(last, eq(last.memberId, organizationCustomers.id))
        .leftJoin(creditOwnerships, eq(creditOwnerships.organizationCustomerId, organizationCustomers.id))
        .where(
          and(eq(organizationCustomers.organizationId, organizationId), eq(organizationCustomers.status, 'ACTIVE')),
        )) as Array<Record<string, number>>;
      const pick = (name: keyof AudienceCounts) => ({
        members: row[`${name}Members`] ?? 0,
        canAfford: row[`${name}CanAfford`] ?? 0,
      });
      return {
        all: pick('all'),
        active: pick('active'),
        lapsing: pick('lapsing'),
        dormant: pick('dormant'),
        neverTransacted: pick('neverTransacted'),
      };
    });
  }

  /**
   * Vouchers claimed in `[from, to)` and how many of those same vouchers have been used, whenever.
   * Unlike `voucherTotals`, which counts uses by when they happened, both figures are one cohort, so
   * `redeemed` can never exceed `claimed`.
   */
  async claimedCohort(
    tx: DrizzleDb,
    organizationId: string,
    range: AnalyticsRange,
  ): Promise<{ claimed: number; redeemed: number }> {
    return scoped(tx, organizationId, async (db) => {
      const [row] = await db
        .select({
          claimed: sql<number>`count(*)::int`,
          redeemed: sql<number>`(count(*) filter (where ${voucherOwnerships.status} = 'REDEEMED'))::int`,
        })
        .from(voucherOwnerships)
        .innerJoin(vouchers, eq(vouchers.id, voucherOwnerships.voucherId))
        .where(
          and(
            eq(vouchers.organizationId, organizationId),
            gte(voucherOwnerships.claimedAt, range.from),
            lt(voucherOwnerships.claimedAt, range.to),
          ),
        );
      return { claimed: row?.claimed ?? 0, redeemed: row?.redeemed ?? 0 };
    });
  }

  /** The organization's currency and whether a Business Developer's voucher waits for an Owner. */
  async voucherPlanSettings(
    tx: DrizzleDb,
    organizationId: string,
  ): Promise<{ currency: string; approvalRequired: boolean }> {
    const [row] = await asOwnRole(tx, (own) =>
      own
        .select({ currency: organizations.currency, approvalRequired: organizations.voucherApprovalRequired })
        .from(organizations)
        .where(eq(organizations.id, organizationId)),
    );
    return { currency: row?.currency ?? 'VND', approvalRequired: row?.approvalRequired ?? false };
  }

  /** Claimed, unused vouchers whose deadline falls in `[from, until)`: about to be lost. */
  async expiringUnused(tx: DrizzleDb, organizationId: string, from: Date, until: Date): Promise<number> {
    return scoped(tx, organizationId, async (db) => {
      const [{ total }] = await db
        .select({ total: count() })
        .from(voucherOwnerships)
        .innerJoin(vouchers, eq(vouchers.id, voucherOwnerships.voucherId))
        .where(
          and(
            eq(vouchers.organizationId, organizationId),
            eq(voucherOwnerships.status, 'AVAILABLE'),
            gte(voucherOwnerships.expiresAt, from),
            lt(voucherOwnerships.expiresAt, until),
          ),
        );
      return total;
    });
  }

  /** The member's activity, or null when they aren't this organization's. */
  async memberActivity(
    tx: DrizzleDb,
    organizationId: string,
    memberId: string,
    range: AnalyticsRange,
  ): Promise<MemberActivity | null> {
    return scoped(tx, organizationId, async (db) => {
      const [member] = await db
        .select({ id: organizationCustomers.id })
        .from(organizationCustomers)
        .where(and(eq(organizationCustomers.organizationId, organizationId), eq(organizationCustomers.id, memberId)));
      if (!member) return null;
      const ofMember = eq(loyaltyTransactions.organizationCustomerId, memberId);
      // Both read only this member's rows (loyalty_tx_org_member_created_idx), so all time stays cheap.
      const window = await this.memberSums(db, and(CONFIRMED_IN_RANGE(organizationId, range), ofMember));
      const allTime = await this.memberSums(
        db,
        and(
          eq(loyaltyTransactions.organizationId, organizationId),
          ofMember,
          eq(loyaltyTransactions.status, 'CONFIRMED'),
        ),
      );
      const [span] = await db
        .select({
          first: sql<string | null>`min(${loyaltyTransactions.createdAt})`,
          last: sql<string | null>`max(${loyaltyTransactions.createdAt})`,
        })
        .from(loyaltyTransactions)
        .where(
          and(
            eq(loyaltyTransactions.organizationId, organizationId),
            ofMember,
            eq(loyaltyTransactions.status, 'CONFIRMED'),
            inArray(loyaltyTransactions.transactionType, ['EARN', 'REDEEM']),
          ),
        );
      const [held] = await db
        .select({
          held: sql<number>`(count(*) filter (where ${voucherOwnerships.status} = 'AVAILABLE'))::int`,
          used: sql<number>`(count(*) filter (where ${voucherOwnerships.status} = 'REDEEMED' and ${voucherOwnerships.redeemedAt} >= ${range.from.toISOString()}::timestamptz and ${voucherOwnerships.redeemedAt} < ${range.to.toISOString()}::timestamptz))::int`,
        })
        .from(voucherOwnerships)
        .where(eq(voucherOwnerships.organizationCustomerId, memberId));
      return {
        totals: window.totals,
        lifetime: allTime.totals,
        earns: window.earns,
        redemptions: window.redemptions,
        firstActivityAt: span?.first ? new Date(span.first) : null,
        lastActivityAt: span?.last ? new Date(span.last) : null,
        vouchersHeld: held?.held ?? 0,
        vouchersUsed: held?.used ?? 0,
      };
    });
  }

  /** Sums by type, reversals split by the type they undo, and counts, for the rows `where` picks. */
  private async memberSums(db: DrizzleDb, where: SQL | undefined) {
    const byType = await db
      .select({
        type: loyaltyTransactions.transactionType,
        total: sql<string>`coalesce(sum(${loyaltyTransactions.pointsAmount}), 0)`,
        count: sql<number>`count(*)::int`,
      })
      .from(loyaltyTransactions)
      .where(where)
      .groupBy(loyaltyTransactions.transactionType);
    const original = aliasedTable(loyaltyTransactions, 'original');
    const reversals = await db
      .select({
        type: original.transactionType,
        total: sql<string>`coalesce(sum(${loyaltyTransactions.pointsAmount}), 0)`,
      })
      .from(loyaltyTransactions)
      .innerJoin(original, eq(original.id, loyaltyTransactions.reversesTransactionId))
      .where(and(where, eq(loyaltyTransactions.transactionType, 'REVERSAL')))
      .groupBy(original.transactionType);
    const sums = Object.fromEntries(byType.map((row) => [row.type, row]));
    const reversed = Object.fromEntries(reversals.map((row) => [row.type, Number(row.total)]));
    return {
      totals: {
        earned: Number(sums.EARN?.total ?? 0),
        redeemed: Number(sums.REDEEM?.total ?? 0),
        reversedEarned: reversed.EARN ?? 0,
        reversedRedeemed: reversed.REDEEM ?? 0,
        activeMembers: sums.EARN || sums.REDEEM ? 1 : 0,
      },
      earns: sums.EARN?.count ?? 0,
      redemptions: sums.REDEEM?.count ?? 0,
    };
  }

  /** dailyTrend on its own connection, for a read outside an access-checked transaction (CSV exports). */
  dailyTrendOf(organizationId: string, range: AnalyticsRange): Promise<DailyPoint[]> {
    return this.dailyTrend(this.db, organizationId, range);
  }

  /** Platform only: how many organizations are ACTIVE now. */
  async activeOrganizations(tx: DrizzleDb): Promise<number> {
    const [{ total }] = await tx
      .select({ total: count() })
      .from(organizations)
      .where(eq(organizations.status, 'ACTIVE'));
    return total;
  }

  /**
   * Platform only: every organization past an approved application (ACTIVE, SUSPENDED or ARCHIVED) with its
   * figures in the window, zeros included, sorted and paged. Ties go by name, then id.
   */
  async byOrganization(
    tx: DrizzleDb,
    range: AnalyticsRange,
    paging: { sort: OrganizationFiguresSort; page: number; limit: number },
  ): Promise<{ rows: OrganizationFigures[]; total: number }> {
    const activity = tx
      .select({
        organizationId: loyaltyTransactions.organizationId,
        earned:
          sql<string>`coalesce(sum(${loyaltyTransactions.pointsAmount}) filter (where ${loyaltyTransactions.transactionType} = 'EARN'), 0)`.as(
            'earned',
          ),
        redeemed:
          sql<string>`coalesce(sum(${loyaltyTransactions.pointsAmount}) filter (where ${loyaltyTransactions.transactionType} = 'REDEEM'), 0)`.as(
            'redeemed',
          ),
        activeMembers:
          sql<number>`(count(distinct ${loyaltyTransactions.organizationCustomerId}) filter (where ${loyaltyTransactions.transactionType} in ('EARN', 'REDEEM')))::int`.as(
            'active_members',
          ),
      })
      .from(loyaltyTransactions)
      .where(CONFIRMED_IN_RANGE(null, range))
      .groupBy(loyaltyTransactions.organizationId)
      .as('activity');
    const enrolled = tx
      .select({
        organizationId: organizationCustomers.organizationId,
        enrolledMembers: count().as('enrolled_members'),
      })
      .from(organizationCustomers)
      .groupBy(organizationCustomers.organizationId)
      .as('enrolled');
    // An application still waiting, or one a System Admin rejected (ARCHIVED under a `rejected-` slug),
    // never became an organization.
    const listed = and(
      ne(organizations.status, 'PENDING_APPROVAL'),
      notExists(
        tx
          .select({ id: organizationChangeRequests.id })
          .from(organizationChangeRequests)
          .where(
            and(
              eq(organizationChangeRequests.organizationId, organizations.id),
              eq(organizationChangeRequests.requestType, 'CREATE_ORGANIZATION'),
              eq(organizationChangeRequests.status, 'REJECTED'),
            ),
          ),
      ),
    );
    const figures = {
      earned: sql<string>`coalesce(${activity.earned}, 0)`,
      redeemed: sql<string>`coalesce(${activity.redeemed}, 0)`,
      activeMembers: sql<number>`coalesce(${activity.activeMembers}, 0)`,
      enrolledMembers: sql<number>`coalesce(${enrolled.enrolledMembers}, 0)`,
    };
    const order =
      paging.sort === 'name' ? [asc(organizations.name)] : [desc(figures[paging.sort]), asc(organizations.name)];
    const [{ total }] = await tx.select({ total: count() }).from(organizations).where(listed);
    const rows = await tx
      .select({
        organizationId: organizations.id,
        name: organizations.name,
        slug: organizations.slug,
        status: organizations.status,
        ...figures,
      })
      .from(organizations)
      .leftJoin(activity, eq(activity.organizationId, organizations.id))
      .leftJoin(enrolled, eq(enrolled.organizationId, organizations.id))
      .where(listed)
      .orderBy(...order, asc(organizations.id))
      .limit(paging.limit)
      .offset((paging.page - 1) * paging.limit);
    return {
      total,
      rows: rows.map((row) => ({
        ...row,
        earned: Number(row.earned),
        redeemed: Number(row.redeemed),
        activeMembers: Number(row.activeMembers),
        enrolledMembers: Number(row.enrolledMembers),
      })),
    };
  }
}
