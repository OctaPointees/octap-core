import { Inject, Injectable } from '@nestjs/common';
import { aliasedTable, and, asc, count, desc, eq, gte, inArray, lt, ne, notExists, sql, type SQL } from 'drizzle-orm';
import { DRIZZLE_DB, type DrizzleDb } from '../postgres.provider.js';
import { loyaltyTransactions } from '../schema/credits.schema.js';
import { organizationEndUsers } from '../schema/members.schema.js';
import { vouchers, voucherOwnerships } from '../schema/rewards.schema.js';
import { organizations } from '../schema/organizations.schema.js';
import { organizationChangeRequests } from '../schema/auth.schema.js';
import { withTenant } from '../rls.js';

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

const CONFIRMED_IN_RANGE = (organizationId: Scope, range: AnalyticsRange) =>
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
        .select({ activeMembers: sql<number>`count(distinct ${loyaltyTransactions.organizationEndUserId})::int` })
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
        .from(organizationEndUsers)
        .where(ofOrganization(organizationEndUsers.organizationId, organizationId));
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
          sql<number>`(count(distinct ${loyaltyTransactions.organizationEndUserId}) filter (where ${loyaltyTransactions.transactionType} in ('EARN', 'REDEEM')))::int`.as(
            'active_members',
          ),
      })
      .from(loyaltyTransactions)
      .where(CONFIRMED_IN_RANGE(null, range))
      .groupBy(loyaltyTransactions.organizationId)
      .as('activity');
    const enrolled = tx
      .select({
        organizationId: organizationEndUsers.organizationId,
        enrolledMembers: count().as('enrolled_members'),
      })
      .from(organizationEndUsers)
      .groupBy(organizationEndUsers.organizationId)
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
