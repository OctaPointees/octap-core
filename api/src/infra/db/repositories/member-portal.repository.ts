import { Inject, Injectable } from '@nestjs/common';
import { and, asc, desc, eq, gt, inArray, lte, max, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import type { LoyaltyTxType, MarketingChannel } from '@octap/contracts';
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
  /** When the shop closes (#19), or null. */
  closesAt: Date | null;
  signInOrigins: string[];
  points: number;
  pointsOnTheWay: number;
  levelName: string | null;
  /** "1 point = X ₫ off" at this shop; 1 until its program is set up. */
  pointValueVnd: number;
  sharesPhone: boolean;
  /** The shop's sign-in fields: which marketing channels it asks about. */
  signInProfileFields: string[];
  /** Whether the customer agreed to offers from this shop on each channel. */
  marketingEmail: boolean;
  marketingSms: boolean;
  marketingZalo: boolean;
  joinedAt: Date;
  /** This customer's own `CreditAccount` with the shop; null before it exists. */
  creditAccountId: string | null;
}

/**
 * The member portal's reads and its writes (phone sharing, marketing consent), for one customer (`customers.id`) across every shop.
 * They run as the connection's own role because no shop is the tenant here: every query is bound
 * to that customer instead, so nothing of another customer can come back. Nothing here creates a
 * customer or a membership.
 */
@Injectable()
export class MemberPortalRepository {
  constructor(@Inject(DRIZZLE_DB) private readonly db: DrizzleDb) {}

  /**
   * The customer, when active. A name and a number are per shop: the portal shows the name from the
   * newest shop that has one, and the verified number from the newest shop that has one.
   */
  async activeCustomer(customerId: string) {
    const [row] = await this.db
      .select({ email: customers.email, avatarUrl: customers.avatarUrl })
      .from(customers)
      .where(and(eq(customers.id, customerId), eq(customers.status, 'ACTIVE')));
    if (!row) return null;
    const shops = await this.db
      .select({
        displayName: organizationCustomers.displayName,
        phoneNumber: organizationCustomers.phoneNumber,
        phoneVerifiedAt: organizationCustomers.phoneVerifiedAt,
      })
      .from(organizationCustomers)
      .where(eq(organizationCustomers.customerId, customerId))
      .orderBy(desc(organizationCustomers.joinedAt), desc(organizationCustomers.id));
    const named = shops.find((shop) => shop.displayName);
    const phoned = shops.find((shop) => shop.phoneNumber && shop.phoneVerifiedAt);
    return {
      ...row,
      displayName: named?.displayName ?? null,
      phoneNumber: phoned?.phoneNumber ?? null,
      phoneVerifiedAt: phoned?.phoneVerifiedAt ?? null,
    };
  }

  async memberships(endUserId: string, membershipId?: string): Promise<MemberPortalMembershipRow[]> {
    return this.db
      .select({
        membershipId: organizationCustomers.id,
        organizationId: organizations.id,
        shopName: organizations.name,
        logoUrl: organizations.logoUrl,
        shopStatus: organizations.status,
        closesAt: organizations.closesAt,
        signInOrigins: organizations.signInOrigins,
        points: creditOwnerships.confirmedBalance,
        pointsOnTheWay: creditOwnerships.pendingEarn,
        levelName: membershipLevels.name,
        pointValueVnd: programs.pointValueVnd,
        sharesPhone: sql<boolean>`${organizationCustomers.phoneNumber} is not null`,
        signInProfileFields: organizations.signInProfileFields,
        marketingEmail: sql<boolean>`${organizationCustomers.emailMarketingConsentAt} is not null`,
        marketingSms: sql<boolean>`${organizationCustomers.smsMarketingConsentAt} is not null`,
        marketingZalo: sql<boolean>`${organizationCustomers.zaloMarketingConsentAt} is not null`,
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
          reasonCode: string | null;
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
        // A reversal made from the console keeps its reason here (role gaps).
        reasonCode: sql<string | null>`${loyaltyTransactions.metadata}->>'reasonCode'`,
      })
      .from(loyaltyTransactions)
      .leftJoin(reversed, eq(reversed.id, loyaltyTransactions.reversesTransactionId))
      .where(inArray(loyaltyTransactions.id, transactionIds));
    return new Map(rows.map((row) => [row.id, row]));
  }

  async vouchers(endUserId: string) {
    return this.db
      .select({
        id: voucherOwnerships.id,
        // A reissue (or OctaP's replacement after T-L2) already gave this one back.
        replaced: sql<boolean>`exists (select 1 from voucher_ownerships r where r.reissued_from_ownership_id = ${voucherOwnerships.id} and r.status <> 'CANCELLED')`,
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
   * Takes the customer's number away from one shop: OctaP no longer keeps it for that shop, nor finds
   * them by it there. Only a membership of this customer, and only while it has a number: a second call
   * changes nothing and records nothing. The shop's Owner sees the audit row (a copy they exported must
   * stop being used too); it names the member, never the number.
   * False when the membership is not this customer's.
   */
  async stopSharingPhone(endUserId: string, membershipId: string): Promise<boolean> {
    return this.db.transaction(async (tx) => {
      const [membership] = await tx
        .select({
          organizationId: organizationCustomers.organizationId,
          sharing: sql<boolean>`${organizationCustomers.phoneNumber} is not null`,
        })
        .from(organizationCustomers)
        .where(and(eq(organizationCustomers.id, membershipId), eq(organizationCustomers.customerId, endUserId)))
        .for('update');
      if (!membership) return false;
      if (!membership.sharing) return true;
      await tx
        .update(organizationCustomers)
        .set({ phoneNumber: null, phoneVerifiedAt: null, updatedAt: new Date() })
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

  /**
   * Turns one channel's offers from one shop on or off for this customer. Only a membership of this
   * customer; turning it on needs the shop to ask about the channel (`allowOn`). Setting it to what it
   * already is changes nothing and records nothing. The shop's Owner sees the audit row.
   * 'NOT_MEMBER' when the membership is not this customer's; 'NOT_ASKED' to turn on a channel the
   * shop doesn't ask about.
   */
  async setMarketing(
    endUserId: string,
    membershipId: string,
    channel: MarketingChannel,
    consent: boolean,
  ): Promise<'SET' | 'NOT_MEMBER' | 'NOT_ASKED'> {
    const column = MARKETING_COLUMN[channel];
    return this.db.transaction(async (tx) => {
      const [membership] = await tx
        .select({
          organizationId: organizationCustomers.organizationId,
          fields: organizations.signInProfileFields,
          consentAt: column,
        })
        .from(organizationCustomers)
        .innerJoin(organizations, eq(organizations.id, organizationCustomers.organizationId))
        .where(and(eq(organizationCustomers.id, membershipId), eq(organizationCustomers.customerId, endUserId)))
        .for('update', { of: organizationCustomers });
      if (!membership) return 'NOT_MEMBER';
      if (consent === (membership.consentAt !== null)) return 'SET';
      if (consent && !membership.fields.includes(`MARKETING_${channel}`)) return 'NOT_ASKED';
      await tx
        .update(organizationCustomers)
        .set({ [MARKETING_KEY[channel]]: consent ? new Date() : null, updatedAt: new Date() })
        .where(eq(organizationCustomers.id, membershipId));
      await tx.insert(auditLog).values({
        organizationId: membership.organizationId,
        actorType: 'MEMBER',
        actorId: membershipId,
        action: consent ? 'member.marketing_consent_given' : 'member.marketing_consent_withdrawn',
        targetType: 'member',
        targetId: membershipId,
        changes: { [`marketing${channel[0]}${channel.slice(1).toLowerCase()}`]: { from: !consent, to: consent } },
      });
      return 'SET';
    });
  }
}

const MARKETING_KEY = {
  EMAIL: 'emailMarketingConsentAt',
  SMS: 'smsMarketingConsentAt',
  ZALO: 'zaloMarketingConsentAt',
} as const satisfies Record<MarketingChannel, keyof typeof organizationCustomers.$inferInsert>;
const MARKETING_COLUMN = {
  EMAIL: organizationCustomers.emailMarketingConsentAt,
  SMS: organizationCustomers.smsMarketingConsentAt,
  ZALO: organizationCustomers.zaloMarketingConsentAt,
};
