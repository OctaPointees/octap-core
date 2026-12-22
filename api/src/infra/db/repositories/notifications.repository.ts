import { Inject, Injectable } from '@nestjs/common';
import {
  and,
  asc,
  desc,
  eq,
  gt,
  gte,
  inArray,
  isNotNull,
  isNull,
  lt,
  lte,
  max,
  notInArray,
  or,
  sql,
  sum,
  type SQL,
} from 'drizzle-orm';
import { NOTIFICATION_GROUP_WINDOW_MINUTES, type GovernanceRequestType, type OpenItem } from '@octap/contracts';
import { DRIZZLE_DB, type DrizzleDb } from '../postgres.provider.js';
import { organizationEvents } from '../schema/events.schema.js';
import { notificationReadMarks } from '../schema/notifications.schema.js';
import { organizationChangeRequests, organizationMemberships } from '../schema/auth.schema.js';
import { campaigns } from '../schema/campaigns.schema.js';
import { memberDisputes } from '../schema/disputes.schema.js';
import { organizationCustomers } from '../schema/members.schema.js';
import { organizations } from '../schema/organizations.schema.js';
import { licenseOrders, paymentTransfers } from '../schema/licensing.schema.js';
import { voucherApprovalRequests, vouchers } from '../schema/rewards.schema.js';
import { withTenant } from '../rls.js';
import { ekycConfigured } from '#infra/clients/ekyc/ekyc.client.js';
import { applicationReady } from './onboarding-rules.js';

/**
 * One organization's feed, read under its tenant context, or `null`: every organization, a System
 * Admin's platform read on the connection's own role, after `withPlatformAdmin` checked that role.
 */
type Scope = string | null;

const GROUP_WINDOW_MS = NOTIFICATION_GROUP_WINDOW_MINUTES * 60_000;

/** Which event types a feed shows, and which of them group by a payload field. */
export interface FeedTypes {
  types: string[];
  groupBy: { type: string; field: string }[];
}

/** How far a user has read a feed, and where their feed starts (their first look at it). */
export interface ReadMark {
  lastReadSequence: number;
  startSequence: number;
}

/** One feed entry as stored: an event, or a group of them (`count` > 1). */
export interface FeedRow {
  id: string;
  sequence: number;
  type: string;
  organizationId: string;
  count: number;
  firstAt: Date;
  lastAt: Date;
  payload: Record<string, unknown>;
}

/**
 * Notifications (OCT-30). The feed reads the outbox (`organization_events`) and groups it as it reads:
 * nothing is copied into a table of its own. Read marks are one row per user and feed. Open items are
 * live queries over the records that are still waiting (`status` PENDING, UNMATCHED, …), so one leaves
 * exactly when its record is resolved. Every method runs on the caller's transaction, after its
 * access check; payment transfers and change requests are platform data (RLS on, no tenant policy)
 * and are read on the connection's own role.
 */
@Injectable()
export class NotificationsRepository {
  constructor(@Inject(DRIZZLE_DB) private readonly db: DrizzleDb) {}

  /**
   * Feed entries, newest first, whose latest event is before `beforeSequence`: those after the
   * user's start (`ReadMark.startSequence`), or with `earlier` those at or before it. Events of a
   * grouped type with the same organization, group value and clock-aligned bucket are one entry; any
   * other event is an entry of its own.
   *
   * Both bounds go in `WHERE`, so a page groups only the events below its cursor (through the
   * `(organization_id, type, sequence)` and `(type, sequence)` indexes), not the whole 30 days. The
   * start splits a group that spans it: its earlier events belong to the `earlier` view. The cursor
   * must not split one, or a group shown on the last page would come back here without its newest
   * events. A group can only span the cursor inside one bucket, so the events of grouped types from
   * just before the cursor's bucket on are read too, and `HAVING` drops every group the last page
   * already showed.
   */
  async feed(
    tx: DrizzleDb,
    scope: Scope,
    feed: FeedTypes,
    range: { beforeSequence: number | null; startSequence: number; earlier: boolean },
    limit: number,
  ) {
    const e = organizationEvents;
    return this.scoped(tx, scope, async (db) => {
      const side = range.earlier ? lte(e.sequence, range.startSequence) : gt(e.sequence, range.startSequence);
      if (range.beforeSequence === null) return this.grouped(db, scope, feed, { where: side, limit });
      let below: SQL | undefined = lt(e.sequence, range.beforeSequence);
      const groupedTypes = feed.groupBy.map((g) => g.type);
      if (groupedTypes.length) {
        // The cursor's own event, or the newest one below it if retention has trimmed it: never later,
        // so the margin below only grows.
        const [cursor] = await db
          .select({ createdAt: e.createdAt })
          .from(e)
          .where(and(lte(e.sequence, range.beforeSequence), scope ? eq(e.organizationId, scope) : undefined))
          .orderBy(desc(e.sequence))
          .limit(1);
        // Two windows back: a group's events share a bucket, and `created_at` (the transaction's
        // start) may run a little behind `sequence` (the insert).
        if (cursor)
          below = or(
            below,
            and(
              inArray(e.type, groupedTypes),
              gte(e.createdAt, new Date(cursor.createdAt.getTime() - 2 * GROUP_WINDOW_MS)),
            ),
          );
      }
      return this.grouped(db, scope, feed, {
        where: and(side, below),
        having: lt(max(e.sequence), range.beforeSequence),
        limit,
      });
    });
  }

  /**
   * Up to `limit` events of the feed's types at or before the user's start, newest first, one by one:
   * enough for the caller to tell whether the `earlier` view would show anything.
   */
  async earlierEvents(tx: DrizzleDb, scope: Scope, feed: FeedTypes, startSequence: number, limit: number) {
    if (feed.types.length === 0) return [];
    const e = organizationEvents;
    return this.scoped(tx, scope, (db) =>
      db
        .select({ type: e.type, payload: e.payload })
        .from(e)
        .where(
          and(
            inArray(e.type, feed.types),
            scope ? eq(e.organizationId, scope) : undefined,
            lte(e.sequence, startSequence),
          ),
        )
        .orderBy(desc(e.sequence))
        .limit(limit),
    ) as Promise<{ type: string; payload: Record<string, unknown> }[]>;
  }

  /** Entries with an event after `afterSequence` (the read mark): the unread ones, newest first. */
  async unread(tx: DrizzleDb, scope: Scope, feed: FeedTypes, afterSequence: number, limit: number) {
    return this.scoped(tx, scope, (db) =>
      this.grouped(db, scope, feed, { where: gt(organizationEvents.sequence, afterSequence), limit }),
    );
  }

  private async grouped(
    db: DrizzleDb,
    scope: Scope,
    feed: FeedTypes,
    options: { where?: SQL; having?: SQL; limit: number },
  ): Promise<FeedRow[]> {
    if (feed.types.length === 0) return [];
    const e = organizationEvents;
    const groupedTypes = feed.groupBy.map((g) => g.type);
    // The group's value for a grouped type; the event's own id otherwise, so it stays alone.
    const groupKey = feed.groupBy.length
      ? sql`case ${sql.join(
          feed.groupBy.map((g) => sql`when ${e.type} = ${g.type} then ${e.payload} ->> ${g.field}`),
          sql` `,
        )} else ${e.id}::text end`
      : sql`${e.id}::text`;
    const bucket = groupedTypes.length
      ? sql`case when ${inArray(e.type, groupedTypes)} then date_bin(${`${NOTIFICATION_GROUP_WINDOW_MINUTES} minutes`}::interval, ${e.createdAt}, timestamptz '2000-01-01') end`
      : sql`null::timestamptz`;
    const latest = max(e.sequence);
    const rows = await db
      .select({
        id: sql<string>`(array_agg(${e.id} order by ${e.sequence} desc))[1]`,
        sequence: sql<string>`${latest}`,
        type: e.type,
        organizationId: e.organizationId,
        count: sql<number>`count(*)::int`,
        firstAt: sql<string>`min(${e.createdAt})`,
        lastAt: sql<string>`max(${e.createdAt})`,
        payload: sql<Record<string, unknown>>`(array_agg(${e.payload} order by ${e.sequence} desc))[1]`,
      })
      .from(e)
      .where(and(inArray(e.type, feed.types), scope ? eq(e.organizationId, scope) : undefined, options.where))
      .groupBy(e.organizationId, e.type, groupKey, bucket)
      .having(options.having)
      .orderBy(sql`${latest} desc`)
      .limit(options.limit);
    return rows.map((row) => ({
      ...row,
      sequence: Number(row.sequence),
      firstAt: new Date(row.firstAt),
      lastAt: new Date(row.lastAt),
    }));
  }

  /**
   * The user's read mark on a feed (`organizationId` null: the platform feed). A user's first look at a
   * feed starts both its read mark and its start at the latest event: someone who just joined sees
   * nothing unread, and the feed's main view begins there. Whatever is still waiting from before is
   * an open item, which marks don't touch.
   */
  async readMark(tx: DrizzleDb, systemUserId: string, organizationId: Scope): Promise<ReadMark> {
    const existing = await this.findMark(tx, systemUserId, organizationId);
    if (existing) return existing;
    const latest = await this.latestSequence(tx);
    await tx
      .insert(notificationReadMarks)
      .values({ systemUserId, organizationId, lastReadSequence: latest, startSequence: latest })
      .onConflictDoNothing();
    return (await this.findMark(tx, systemUserId, organizationId)) ?? { lastReadSequence: 0, startSequence: 0 };
  }

  private async findMark(tx: DrizzleDb, systemUserId: string, organizationId: Scope): Promise<ReadMark | undefined> {
    const [row] = await tx
      .select({
        lastReadSequence: notificationReadMarks.lastReadSequence,
        startSequence: notificationReadMarks.startSequence,
      })
      .from(notificationReadMarks)
      .where(
        and(
          eq(notificationReadMarks.systemUserId, systemUserId),
          organizationId === null
            ? sql`${notificationReadMarks.organizationId} is null`
            : eq(notificationReadMarks.organizationId, organizationId),
        ),
      );
    return row;
  }

  /** The highest sequence recorded, in any organization: 0 when there is none. */
  private async latestSequence(tx: DrizzleDb): Promise<number> {
    const [{ latest }] = await tx.select({ latest: max(organizationEvents.sequence) }).from(organizationEvents);
    return Number(latest ?? 0);
  }

  /**
   * Moves the mark to `upToSequence`, never past the latest event recorded and never back. Returns
   * the mark as it now is.
   */
  async markRead(tx: DrizzleDb, systemUserId: string, organizationId: Scope, upToSequence: number): Promise<number> {
    const latest = await this.latestSequence(tx);
    const to = Math.max(0, Math.min(upToSequence, latest));
    const [row] = await tx
      .insert(notificationReadMarks)
      .values({ systemUserId, organizationId, lastReadSequence: to, startSequence: latest })
      .onConflictDoUpdate({
        target: [notificationReadMarks.systemUserId, notificationReadMarks.organizationId],
        set: {
          lastReadSequence: sql`greatest(${notificationReadMarks.lastReadSequence}, excluded.last_read_sequence)`,
          updatedAt: new Date(),
        },
      })
      .returning({ lastReadSequence: notificationReadMarks.lastReadSequence });
    return row.lastReadSequence;
  }

  // Console open items. `organizationId` is the caller's, already checked.

  /** Vouchers waiting for an Owner's approval, oldest first. */
  async pendingVoucherApprovals(tx: DrizzleDb, organizationId: string): Promise<OpenItem[]> {
    const rows = await withTenant(tx, organizationId, (db) =>
      db
        .select({
          id: voucherApprovalRequests.id,
          createdAt: voucherApprovalRequests.submittedAt,
          voucherId: vouchers.id,
          voucherCode: vouchers.code,
          voucherTitle: vouchers.title,
        })
        .from(voucherApprovalRequests)
        .innerJoin(vouchers, eq(vouchers.id, voucherApprovalRequests.voucherId))
        .where(
          and(
            eq(voucherApprovalRequests.organizationId, organizationId),
            eq(voucherApprovalRequests.status, 'PENDING'),
          ),
        )
        .orderBy(asc(voucherApprovalRequests.submittedAt)),
    );
    return rows.map((row) => ({
      kind: 'voucherApproval' as const,
      organizationId,
      ...row,
      createdAt: row.createdAt.toISOString(),
    }));
  }

  /**
   * Campaigns a Business Developer drafted that only the Owner can activate, oldest first. The
   * Owner's own drafts wait for no one, and a draft whose window passed can only be archived. A
   * draft whose creator's account is gone still waits.
   */
  async pendingCampaignApprovals(tx: DrizzleDb, organizationId: string, now: Date): Promise<OpenItem[]> {
    // On the caller's connection: the tenant role sees only the reader's own membership.
    const owners = (
      await tx
        .select({ id: organizationMemberships.systemUserId })
        .from(organizationMemberships)
        .where(
          and(eq(organizationMemberships.organizationId, organizationId), eq(organizationMemberships.role, 'OWNER')),
        )
    ).map((row) => row.id);
    const rows = await withTenant(tx, organizationId, (db) =>
      db
        .select({
          id: campaigns.id,
          createdAt: campaigns.createdAt,
          campaignName: campaigns.name,
          startsAt: campaigns.startsAt,
          endsAt: campaigns.endsAt,
        })
        .from(campaigns)
        .where(
          and(
            eq(campaigns.organizationId, organizationId),
            eq(campaigns.status, 'DRAFT'),
            gt(campaigns.endsAt, now),
            or(isNull(campaigns.createdByUserId), notInArray(campaigns.createdByUserId, owners)),
          ),
        )
        .orderBy(asc(campaigns.createdAt)),
    );
    return rows.map((row) => ({
      kind: 'campaignApproval' as const,
      organizationId,
      ...row,
      createdAt: row.createdAt.toISOString(),
      startsAt: row.startsAt.toISOString(),
      endsAt: row.endsAt.toISOString(),
    }));
  }

  /** Members' disputes still open (the oldest 200), for the Owner and Business Developers: answered, they leave. */
  async openDisputes(tx: DrizzleDb, organizationId: string): Promise<OpenItem[]> {
    // On the access-checked transaction, as the disputes inbox reads them (the member's name is the
    // console's to read; the tenant's own policy does not cover it).
    const rows = await tx
      .select({
        id: memberDisputes.id,
        createdAt: memberDisputes.createdAt,
        disputeKind: memberDisputes.kind,
        memberName: organizationCustomers.displayName,
      })
      .from(memberDisputes)
      .innerJoin(organizationCustomers, eq(organizationCustomers.id, memberDisputes.organizationCustomerId))
      .where(and(eq(memberDisputes.organizationId, organizationId), eq(memberDisputes.status, 'OPEN')))
      .orderBy(asc(memberDisputes.createdAt))
      // The oldest first, as many as the inbox lists: enough to act on, bounded on every bell refresh.
      .limit(200);
    return rows.map((row) => ({
      kind: 'memberDispute' as const,
      organizationId,
      ...row,
      createdAt: row.createdAt.toISOString(),
    }));
  }

  /** Vouchers whose terms never reached the chain and can still be fixed and activated again. */
  async failedVoucherPublishes(tx: DrizzleDb, organizationId: string): Promise<OpenItem[]> {
    const rows = await withTenant(tx, organizationId, (db) =>
      db
        .select({
          id: vouchers.id,
          createdAt: vouchers.updatedAt,
          voucherCode: vouchers.code,
          voucherTitle: vouchers.title,
        })
        .from(vouchers)
        .where(
          and(
            eq(vouchers.organizationId, organizationId),
            eq(vouchers.publishStatus, 'FAILED'),
            notInArray(vouchers.status, ['ARCHIVED', 'EXPIRED']),
          ),
        )
        .orderBy(asc(vouchers.updatedAt)),
    );
    return rows.map((row) => ({
      kind: 'voucherPublishFailed' as const,
      organizationId,
      ...row,
      createdAt: row.createdAt.toISOString(),
    }));
  }

  /**
   * Orders still open to payment that short transfers have paid part of: the Owner can send the
   * rest. One item per order, with what its short transfers add up to.
   */
  async underpaidOrders(tx: DrizzleDb, organizationId: string, now: Date): Promise<OpenItem[]> {
    const received = sum(paymentTransfers.amountVnd);
    const rows = await tx
      .select({
        id: licenseOrders.id,
        createdAt: sql<string>`min(${paymentTransfers.receivedAt})`,
        paymentCode: licenseOrders.paymentCode,
        expectedVnd: licenseOrders.amountVnd,
        receivedVnd: received,
        orderExpiresAt: licenseOrders.expiresAt,
      })
      .from(paymentTransfers)
      .innerJoin(licenseOrders, eq(licenseOrders.id, paymentTransfers.orderId))
      .where(
        and(
          eq(paymentTransfers.organizationId, organizationId),
          eq(paymentTransfers.status, 'UNMATCHED'),
          eq(paymentTransfers.reason, 'UNDERPAID'),
          eq(licenseOrders.status, 'PENDING'),
          gt(licenseOrders.expiresAt, now),
        ),
      )
      .groupBy(licenseOrders.id)
      .orderBy(sql`min(${paymentTransfers.receivedAt})`);
    return rows.map((row) => ({
      kind: 'paymentUnderpaid' as const,
      organizationId,
      id: row.id,
      createdAt: new Date(row.createdAt).toISOString(),
      paymentCode: row.paymentCode,
      expectedVnd: row.expectedVnd,
      receivedVnd: Number(row.receivedVnd ?? 0),
      orderExpiresAt: row.orderExpiresAt.toISOString(),
    }));
  }

  // Platform open items. `organizationId` narrows to one organization; null reads them all.

  /**
   * Change requests waiting for a System Admin: changes to organizations, and applications a System Admin
   * can decide, those whose eKYC passed (`VERIFIED`, or `IN_REVIEW` for papers, a certificate with no
   * CCCD or a claim clash). An application still trying is the person's (decided 2026-12-21); without
   * eKYC set up (local runs) every one is listed.
   */
  async pendingChangeRequests(tx: DrizzleDb, organizationId: Scope): Promise<OpenItem[]> {
    const r = organizationChangeRequests;
    const rows = await tx
      .select({
        id: r.id,
        organizationId: r.organizationId,
        createdAt: r.createdAt,
        requestType: r.requestType,
        organizationName: organizations.name,
      })
      .from(r)
      .innerJoin(organizations, eq(organizations.id, r.organizationId))
      .where(
        and(
          eq(r.status, 'PENDING'),
          // Every request names its organization (an application creates one first); said here, not assumed.
          isNotNull(r.organizationId),
          ekycConfigured() ? applicationReady : undefined,
          organizationId ? eq(r.organizationId, organizationId) : undefined,
        ),
      )
      .orderBy(asc(r.createdAt));
    return rows.map((row): OpenItem => {
      const base = { id: row.id, organizationId: row.organizationId!, createdAt: row.createdAt.toISOString() };
      return row.requestType === 'CREATE_ORGANIZATION'
        ? { kind: 'organizationApplication', ...base, organizationName: row.organizationName }
        : { kind: 'changeRequest', ...base, requestType: row.requestType as GovernanceRequestType };
    });
  }

  /**
   * Transfers waiting for a System Admin: unmatched ones (to pay an order with, refund or ignore), and
   * matched ones that paid more than the order and have not all been sent back.
   */
  async transfersNeedingAction(tx: DrizzleDb, organizationId: Scope): Promise<OpenItem[]> {
    const t = paymentTransfers;
    const rows = await tx
      .select({
        id: t.id,
        organizationId: t.organizationId,
        createdAt: t.receivedAt,
        status: t.status,
        reason: t.reason,
        amountVnd: t.amountVnd,
        overpaidVnd: t.overpaidVnd,
        refundedVnd: t.refundedVnd,
      })
      .from(t)
      .where(
        and(
          or(eq(t.status, 'UNMATCHED'), and(eq(t.status, 'MATCHED'), gt(t.overpaidVnd, t.refundedVnd))),
          organizationId ? eq(t.organizationId, organizationId) : undefined,
        ),
      )
      .orderBy(asc(t.receivedAt));
    return rows.map((row) => ({
      kind: 'paymentTransfer' as const,
      id: row.id,
      organizationId: row.organizationId,
      createdAt: row.createdAt.toISOString(),
      status: row.status as 'UNMATCHED' | 'MATCHED',
      reason: row.reason,
      amountVnd: row.amountVnd,
      owedRefundVnd: row.status === 'MATCHED' ? row.overpaidVnd - row.refundedVnd : 0,
    }));
  }

  /** The names of `organizationIds`, for grouping platform open items. */
  async organizationNames(tx: DrizzleDb, organizationIds: string[]): Promise<Map<string, string>> {
    if (organizationIds.length === 0) return new Map();
    const rows = await tx
      .select({ id: organizations.id, name: organizations.name })
      .from(organizations)
      .where(inArray(organizations.id, organizationIds));
    return new Map(rows.map((row) => [row.id, row.name]));
  }

  private scoped<T>(tx: DrizzleDb, scope: Scope, work: (db: DrizzleDb) => Promise<T>): Promise<T> {
    return scope ? withTenant(tx, scope, (db) => work(db)) : work(tx);
  }
}
