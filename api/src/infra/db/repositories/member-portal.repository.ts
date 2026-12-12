import { Inject, Injectable } from '@nestjs/common';
import { and, asc, desc, eq, gt, inArray, lte, max, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import type { LoyaltyTxType } from '@octap/contracts';
import { DRIZZLE_DB, type DrizzleDb } from '../postgres.provider.js';
import { auditLog } from '../schema/audit.schema.js';
import { creditBuckets, creditOwnerships, loyaltyTransactions } from '../schema/credits.schema.js';
import { customers, organizationCustomers } from '../schema/members.schema.js';
import { membershipCustomerLevels, membershipLevels } from '../schema/membership.schema.js';
import { organizations } from '../schema/organizations.schema.js';
import { unrecognisedSide } from './unrecognised-side.js';
import { programs } from '../schema/programs.schema.js';
import { voucherOwnerships, vouchers } from '../schema/rewards.schema.js';

export interface MemberPortalMembershipRow {
  membershipId: string;
  organizationId: string;
  shopName: string;
  logoUrl: string | null;
  shopStatus: (typeof organizations.$inferSelect)['status'];
  signInOrigins: string[];
  points: number;
  pointsOnTheWay: number;
  levelName: string | null;
  /** "1 point = X ₫ off" at this shop; 1 until its program is set up. */
  pointValueVnd: number;
  sharesPhone: boolean;
  joinedAt: Date;
  /** This customer's own `CreditAccount` with the shop; null before it exists. */
  creditAccountId: string | null;
}

/**
 * The member portal's reads and its one write, for one customer (`customers.id`) across every shop.
 * They run as the connection's own role because no shop is the tenant here: every query is bound
 * to that customer instead, so nothing of another customer can come back. Nothing here creates a
 * customer or a membership.
 */
@Injectable()
export class MemberPortalRepository {
  constructor(@Inject(DRIZZLE_DB) private readonly db: DrizzleDb) {}

  async activeCustomer(endUserId: string) {
    const [row] = await this.db
      .select({
        displayName: customers.displayName,
        email: customers.email,
        avatarUrl: customers.avatarUrl,
        phoneNumber: customers.phoneNumber,
        phoneVerifiedAt: customers.phoneVerifiedAt,
      })
      .from(customers)
      .where(and(eq(customers.id, endUserId), eq(customers.status, 'ACTIVE')));
    return row ?? null;
  }

  async memberships(endUserId: string, membershipId?: string): Promise<MemberPortalMembershipRow[]> {
    return this.db
      .select({
        membershipId: organizationCustomers.id,
        organizationId: organizations.id,
        shopName: organizations.name,
        logoUrl: organizations.logoUrl,
        shopStatus: organizations.status,
        signInOrigins: organizations.signInOrigins,
        points: creditOwnerships.confirmedBalance,
        pointsOnTheWay: creditOwnerships.pendingEarn,
        levelName: membershipLevels.name,
        pointValueVnd: programs.pointValueVnd,
        sharesPhone: sql<boolean>`${organizationCustomers.phoneConsentAt} is not null`,
        joinedAt: organizationCustomers.joinedAt,
        creditAccountId: creditOwnerships.suiCreditAccountId,
      })
      .from(organizationCustomers)
      .innerJoin(organizations, eq(organizations.id, organizationCustomers.organizationId))
      .leftJoin(programs, eq(programs.organizationId, organizationCustomers.organizationId))
      .leftJoin(creditOwnerships, eq(creditOwnerships.organizationCustomerId, organizationCustomers.id))
      .leftJoin(membershipCustomerLevels, eq(membershipCustomerLevels.memberId, organizationCustomers.id))
      .leftJoin(membershipLevels, eq(membershipLevels.id, membershipCustomerLevels.levelId))
      .where(
        and(
          eq(organizationCustomers.customerId, endUserId),
          membershipId ? eq(organizationCustomers.id, membershipId) : undefined,
        ),
      )
      .then((rows) =>
        rows.map((row) => ({
          ...row,
          points: row.points ?? 0,
          pointsOnTheWay: row.pointsOnTheWay ?? 0,
          pointValueVnd: row.pointValueVnd ?? 1,
        })),
      );
  }

  /** Each membership's latest points change. */
  async lastActivity(membershipIds: string[]): Promise<Map<string, Date>> {
    if (!membershipIds.length) return new Map();
    const rows = await this.db
      .select({ membershipId: loyaltyTransactions.organizationCustomerId, at: max(loyaltyTransactions.createdAt) })
      .from(loyaltyTransactions)
      .where(inArray(loyaltyTransactions.organizationCustomerId, membershipIds))
      .groupBy(loyaltyTransactions.organizationCustomerId);
    return new Map(rows.flatMap((row) => (row.at ? [[row.membershipId, row.at] as const] : [])));
  }

  /** Points still held that end between now and `untilMs`, soonest first. */
  async expiring(membershipIds: string[], nowMs: number, untilMs: number) {
    if (!membershipIds.length) return [];
    return this.db
      .select({
        membershipId: creditOwnerships.organizationCustomerId,
        points: creditBuckets.remaining,
        expiresAtMs: creditBuckets.expiresAtMs,
      })
      .from(creditBuckets)
      .innerJoin(creditOwnerships, eq(creditOwnerships.id, creditBuckets.creditOwnershipId))
      .where(
        and(
          inArray(creditOwnerships.organizationCustomerId, membershipIds),
          gt(creditBuckets.remaining, 0),
          gt(creditBuckets.expiresAtMs, nowMs),
          lte(creditBuckets.expiresAtMs, untilMs),
        ),
      )
      .orderBy(asc(creditBuckets.expiresAtMs));
  }

  /** Of `origins`, the ones more than one organization lists. An archived organization's don't count (T4). */
  async sharedOrigins(origins: string[]): Promise<Set<string>> {
    const wanted = [...new Set(origins)];
    if (!wanted.length) return new Set();
    const rows = await this.db.execute<{ origin: string }>(sql`
      select origin
      from (
        select unnest(${organizations.signInOrigins}) as origin, ${organizations.id} as id
        from ${organizations}
        where ${organizations.status} <> 'ARCHIVED'
      ) listed
      where origin in (${sql.join(
        wanted.map((origin) => sql`${origin}`),
        sql`, `,
      )})
      group by origin
      having count(distinct id) > 1`);
    return new Set(rows.map((row) => row.origin));
  }

  /**
   * What a history line needs beyond the transaction itself: what a reversal undid, which side of an
   * unrecognised activity an adjustment is, and a level's bonus.
   */
  async lineDetails(transactionIds: string[]) {
    if (!transactionIds.length)
      return new Map<
        string,
        {
          reversedType: LoyaltyTxType | null;
          unrecognised: 'TAKEN' | 'RETURNED' | null;
          levelName: string | null;
          levelBonusPoints: number;
        }
      >();
    const reversed = alias(loyaltyTransactions, 'reversed');
    const rows = await this.db
      .select({
        id: loyaltyTransactions.id,
        reversedType: reversed.transactionType,
        unrecognised: unrecognisedSide,
        levelName: loyaltyTransactions.levelName,
        levelBonusPoints: loyaltyTransactions.levelBonusPoints,
      })
      .from(loyaltyTransactions)
      .leftJoin(reversed, eq(reversed.id, loyaltyTransactions.reversesTransactionId))
      .where(inArray(loyaltyTransactions.id, transactionIds));
    return new Map(rows.map((row) => [row.id, row]));
  }

  async vouchers(endUserId: string) {
    return this.db
      .select({
        membershipId: organizationCustomers.id,
        shopName: organizations.name,
        title: vouchers.title,
        description: vouchers.description,
        status: voucherOwnerships.status,
        pendingOperationId: voucherOwnerships.pendingOperationId,
        expiresAt: voucherOwnerships.expiresAt,
        serialCode: voucherOwnerships.serialCode,
      })
      .from(voucherOwnerships)
      .innerJoin(organizationCustomers, eq(organizationCustomers.id, voucherOwnerships.organizationCustomerId))
      .innerJoin(organizations, eq(organizations.id, organizationCustomers.organizationId))
      .innerJoin(vouchers, eq(vouchers.id, voucherOwnerships.voucherId))
      .where(eq(organizationCustomers.customerId, endUserId))
      .orderBy(desc(voucherOwnerships.claimedAt), desc(voucherOwnerships.id));
  }

  /**
   * Stops one shop seeing the customer's number. Only a membership of this customer, and only while
   * it shares: a second call changes nothing and records nothing. The shop's Owner sees the audit row
   * (the shop holds the number and must stop using it); it names the member, never the number.
   * False when the membership is not this customer's.
   */
  async stopSharingPhone(endUserId: string, membershipId: string): Promise<boolean> {
    return this.db.transaction(async (tx) => {
      const [membership] = await tx
        .select({
          organizationId: organizationCustomers.organizationId,
          sharing: sql<boolean>`${organizationCustomers.phoneConsentAt} is not null`,
        })
        .from(organizationCustomers)
        .where(and(eq(organizationCustomers.id, membershipId), eq(organizationCustomers.customerId, endUserId)))
        .for('update');
      if (!membership) return false;
      if (!membership.sharing) return true;
      await tx
        .update(organizationCustomers)
        .set({ phoneConsentAt: null, updatedAt: new Date() })
        .where(eq(organizationCustomers.id, membershipId));
      await tx.insert(auditLog).values({
        organizationId: membership.organizationId,
        actorType: 'MEMBER',
        actorId: membershipId,
        action: 'member.phone_sharing_stopped',
        targetType: 'member',
        targetId: membershipId,
        changes: { phoneSharing: { from: true, to: false } },
      });
      return true;
    });
  }
}
