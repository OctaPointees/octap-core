import { Injectable } from '@nestjs/common';
import { and, asc, count, desc, eq, exists, gt, gte, inArray, lt, not, sql, type SQL } from 'drizzle-orm';
import type { InsightMember, MemberSegment, TopMember, TopMembersMetric } from '@octap/contracts';
import type { DrizzleDb } from '../postgres.provider.js';
import { creditOwnerships, loyaltyTransactions } from '../schema/credits.schema.js';
import { customers, organizationCustomers } from '../schema/members.schema.js';
import { CONFIRMED_IN_RANGE, type AnalyticsRange } from './program-analytics.repository.js';

const balance = sql<string>`coalesce(${creditOwnerships.confirmedBalance}, 0)`;

/** What a ranking or a segment says about a member. No email or phone number. */
const member = {
  memberId: organizationCustomers.id,
  name: customers.displayName,
  externalMemberId: organizationCustomers.externalMemberId,
  status: organizationCustomers.status,
  balance,
  joinedAt: organizationCustomers.joinedAt,
};

type MemberRow = Omit<InsightMember, 'balance' | 'joinedAt'> & { balance: string; joinedAt: Date };
const memberOf = (row: MemberRow): InsightMember => ({
  memberId: row.memberId,
  name: row.name,
  externalMemberId: row.externalMemberId,
  status: row.status,
  balance: Number(row.balance),
  joinedAt: row.joinedAt.toISOString(),
});

/**
 * The rankings and segments behind `@octap/contracts`' member insights. Activity is the analytics
 * summary's own: CONFIRMED earns and redemptions (`CONFIRMED_IN_RANGE`).
 *
 * A member's name is on the global `customers`, which the tenant role cannot read, so like the member
 * directory (`MembersRepository`) these run inside `withAccess` on the connection's own role, and
 * every table is filtered by the organization here.
 */
@Injectable()
export class MemberInsightsRepository {
  async topMembers(
    tx: DrizzleDb,
    organizationId: string,
    range: AnalyticsRange,
    { metric, limit }: { metric: TopMembersMetric; limit: number },
  ): Promise<TopMember[]> {
    const points = (type: 'EARN' | 'REDEEM') =>
      sql<string>`coalesce(sum(${loyaltyTransactions.pointsAmount}) filter (where ${loyaltyTransactions.transactionType} = ${type}), 0)`;
    const activity = tx
      .select({
        memberId: loyaltyTransactions.organizationCustomerId,
        earned: points('EARN').as('earned'),
        redeemed: points('REDEEM').as('redeemed'),
        transactions: sql<string>`count(*)`.as('transactions'),
      })
      .from(loyaltyTransactions)
      .where(and(CONFIRMED_IN_RANGE(organizationId, range), activityTypes))
      .groupBy(loyaltyTransactions.organizationCustomerId)
      .as('activity');
    const figures = {
      earned: sql<string>`coalesce(${activity.earned}, 0)`,
      redeemed: sql<string>`coalesce(${activity.redeemed}, 0)`,
      transactions: sql<string>`coalesce(${activity.transactions}, 0)`,
      balance,
    };
    const rows = await tx
      .select({ ...member, ...figures })
      .from(organizationCustomers)
      .innerJoin(customers, eq(customers.id, organizationCustomers.customerId))
      .leftJoin(creditOwnerships, eq(creditOwnerships.organizationCustomerId, organizationCustomers.id))
      .leftJoin(activity, eq(activity.memberId, organizationCustomers.id))
      .where(and(eq(organizationCustomers.organizationId, organizationId), sql`${figures[metric]} > 0`))
      .orderBy(desc(figures[metric]), asc(organizationCustomers.id))
      .limit(limit);
    return rows.map((row) => ({
      ...memberOf(row),
      earned: Number(row.earned),
      redeemed: Number(row.redeemed),
      transactions: Number(row.transactions),
    }));
  }

  async segment(
    tx: DrizzleDb,
    organizationId: string,
    range: AnalyticsRange,
    { segment, page, limit }: { segment: MemberSegment; page: number; limit: number },
  ): Promise<{ items: InsightMember[]; total: number }> {
    const ofThisMember = eq(loyaltyTransactions.organizationCustomerId, organizationCustomers.id);
    const transactions = (where: SQL | undefined) =>
      exists(
        tx
          .select({ one: sql`1` })
          .from(loyaltyTransactions)
          .where(and(eq(loyaltyTransactions.organizationId, organizationId), ofThisMember, where)),
      );
    const conditions: Record<MemberSegment, SQL | undefined> = {
      never_redeemed: and(
        gt(creditOwnerships.confirmedBalance, 0),
        not(
          transactions(
            and(eq(loyaltyTransactions.transactionType, 'REDEEM'), eq(loyaltyTransactions.status, 'CONFIRMED')),
          ),
        ),
      ),
      inactive: and(
        lt(organizationCustomers.joinedAt, range.from),
        not(transactions(and(CONFIRMED_IN_RANGE(organizationId, range), activityTypes))),
      ),
      new: and(gte(organizationCustomers.joinedAt, range.from), lt(organizationCustomers.joinedAt, range.to)),
    };
    const where = and(eq(organizationCustomers.organizationId, organizationId), conditions[segment]);
    const [{ total }] = await tx
      .select({ total: count() })
      .from(organizationCustomers)
      .leftJoin(creditOwnerships, eq(creditOwnerships.organizationCustomerId, organizationCustomers.id))
      .where(where);
    const rows = await tx
      .select(member)
      .from(organizationCustomers)
      .innerJoin(customers, eq(customers.id, organizationCustomers.customerId))
      .leftJoin(creditOwnerships, eq(creditOwnerships.organizationCustomerId, organizationCustomers.id))
      .where(where)
      .orderBy(segment === 'new' ? desc(organizationCustomers.joinedAt) : desc(balance), asc(organizationCustomers.id))
      .limit(limit)
      .offset((page - 1) * limit);
    return { items: rows.map(memberOf), total };
  }
}

/** What counts as using the program: the analytics summary's active members. */
const activityTypes = inArray(loyaltyTransactions.transactionType, ['EARN', 'REDEEM']);
