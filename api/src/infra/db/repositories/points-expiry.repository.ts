import { Inject, Injectable } from '@nestjs/common';
import { and, eq, gt, inArray, isNull, lte, or, sql } from 'drizzle-orm';
import type { PointsExpiryBucket, PointsExpiringEventData, PointsExpirySummary } from '@octap/contracts';
import { DRIZZLE_DB, type DrizzleDb } from '../postgres.provider.js';
import { asOwnRole, withTenant } from '../rls.js';
import { creditBuckets, creditOwnerships } from '../schema/credits.schema.js';
import { organizationCustomers } from '../schema/members.schema.js';
import { organizations } from '../schema/organizations.schema.js';
import { programs } from '../schema/programs.schema.js';
import { recordEvent } from './events.repository.js';

const DAY_MS = 24 * 60 * 60 * 1000;

/** `PointsExpirySummary` less `expires`, which the program decides. */
export type PointsExpiryFigures = Omit<PointsExpirySummary, 'expires'>;

export interface PointsExpiryRow {
  start: Date;
  expired: number;
  expiring: number;
}

const STEP: Record<PointsExpiryBucket, { unit: string; step: string }> = {
  DAY: { unit: 'day', step: '1 day' },
  WEEK: { unit: 'week', step: '1 week' },
  MONTH: { unit: 'month', step: '1 month' },
};

/**
 * Points expiry, read from the buckets each confirmed earn created (`credit_buckets`), never from
 * EXPIRY transactions: those are only written when a customer comes back, so a customer who never
 * did would be missing. A bucket past its expiry still holding points is one the sweep hasn't
 * reached yet: it counts as expired, as the customer will see it.
 */
@Injectable()
export class PointsExpiryRepository {
  constructor(@Inject(DRIZZLE_DB) private readonly db: DrizzleDb) {}

  /**
   * The organization's IANA time zone, which its days, weeks and months start in. On the caller's
   * transaction as the connection's own role: the tenant role can't read the organizations table.
   */
  async timeZoneOf(tx: DrizzleDb, organizationId: string): Promise<string> {
    const [org] = await asOwnRole(tx, (db) =>
      db.select({ timeZone: organizations.timeZone }).from(organizations).where(eq(organizations.id, organizationId)),
    );
    return org?.timeZone ?? 'Asia/Ho_Chi_Minh';
  }

  /** The figures for a window; `held` and the next-30/7-day sums are as of `now`, whatever the window. */
  async figures(tx: DrizzleDb, organizationId: string, range: { from: Date; to: Date }, now: Date) {
    return withTenant(tx, organizationId, async (db) => {
      const nowMs = now.getTime();
      const pastEnd = Math.min(range.to.getTime(), nowMs);
      const from = range.from.getTime();
      const [held] = await db.execute<{ held: string }>(sql`
        select coalesce(sum(greatest(0, o.confirmed_balance - coalesce(due.points, 0))), 0) as held
        from credit_ownerships o
        join organization_customers c on c.id = o.organization_customer_id
        left join lateral (
          select sum(b.remaining) as points from credit_buckets b
          where b.credit_ownership_id = o.id and b.remaining > 0 and b.expires_at_ms <= ${nowMs}
        ) due on true
        where c.organization_id = ${organizationId}`);
      const [row] = await db.execute<{
        expired: string;
        due_total: string;
        in30: string;
        in7: string;
      }>(sql`
        select
          coalesce(sum(b.expired_amount + case when b.expires_at_ms <= ${nowMs} then b.remaining else 0 end)
            filter (where b.expires_at_ms >= ${from} and b.expires_at_ms < ${pastEnd}), 0) as expired,
          coalesce(sum(b.amount)
            filter (where b.expires_at_ms >= ${from} and b.expires_at_ms < ${pastEnd} and t.status <> 'REVERSED'), 0) as due_total,
          coalesce(sum(b.remaining) filter (where b.expires_at_ms > ${nowMs} and b.expires_at_ms <= ${nowMs + 30 * DAY_MS}), 0) as in30,
          coalesce(sum(b.remaining) filter (where b.expires_at_ms > ${nowMs} and b.expires_at_ms <= ${nowMs + 7 * DAY_MS}), 0) as in7
        from credit_buckets b
        join credit_ownerships o on o.id = b.credit_ownership_id
        join organization_customers c on c.id = o.organization_customer_id
        join loyalty_transactions t on t.id = b.earn_transaction_id
        -- Every figure is about the window or after now (which is after it starts): skip older buckets.
        where c.organization_id = ${organizationId} and b.expires_at_ms >= ${Math.min(from, nowMs)}`);
      const expired = Number(row.expired);
      const dueTotal = Number(row.due_total);
      return {
        held: Number(held.held),
        expiredUnused: expired,
        expiringIn30Days: Number(row.in30),
        expiringIn7Days: Number(row.in7),
        unusedAtExpiryPercent: dueTotal > 0 ? Math.round((expired / dueTotal) * 1000) / 10 : null,
      } satisfies PointsExpiryFigures;
    });
  }

  /**
   * One row per period from `from` to `to`, periods starting at midnight (Monday for a week, the 1st
   * for a month) in `timeZone`. A period before `now` counts what expired in it unspent; one after,
   * what is held and expires in it. The period `now` falls in has both.
   */
  async series(
    tx: DrizzleDb,
    organizationId: string,
    range: { from: Date; to: Date },
    bucket: PointsExpiryBucket,
    timeZone: string,
    now: Date,
  ): Promise<PointsExpiryRow[]> {
    const { unit, step } = STEP[bucket];
    const nowMs = now.getTime();
    return withTenant(tx, organizationId, async (db) => {
      const rows = await db.execute<{ start: Date | string; expired: string; expiring: string }>(sql`
        with periods as (
          select (p at time zone ${timeZone}) as start, ((p + ${step}::interval) at time zone ${timeZone}) as finish
          from generate_series(
            date_trunc(${unit}, ${range.from.toISOString()}::timestamptz at time zone ${timeZone}),
            (${range.to.toISOString()}::timestamptz at time zone ${timeZone}) - interval '1 microsecond',
            ${step}::interval
          ) p
        ),
        buckets as (
          select b.expires_at_ms, b.expired_amount, b.remaining
          from credit_buckets b
          join credit_ownerships o on o.id = b.credit_ownership_id
          join organization_customers c on c.id = o.organization_customer_id
          where c.organization_id = ${organizationId}
            and (b.remaining > 0 or b.expired_amount > 0)
            and b.expires_at_ms >= (extract(epoch from (select min(start) from periods)) * 1000)
            and b.expires_at_ms < (extract(epoch from (select max(finish) from periods)) * 1000)
        )
        select p.start,
          coalesce(sum(b.expired_amount + case when b.expires_at_ms <= ${nowMs} then b.remaining else 0 end), 0) as expired,
          coalesce(sum(case when b.expires_at_ms > ${nowMs} then b.remaining else 0 end), 0) as expiring
        from periods p
        left join buckets b
          on b.expires_at_ms >= extract(epoch from p.start) * 1000
         and b.expires_at_ms < extract(epoch from p.finish) * 1000
        group by p.start
        order by p.start`);
      return rows.map((row) => ({
        start: new Date(row.start),
        expired: Number(row.expired),
        expiring: Number(row.expiring),
      }));
    });
  }

  /**
   * `points.expiring` (`POINTS_EXPIRING_NOTICE_DAYS`): one event per customer and step for the
   * points of theirs that newly fall within 30 days (and not yet within 7), then within 7. A bucket
   * remembers the last step sent about it, so a step is never sent twice for the same points, and
   * points first seen within 7 days get only the 7-day notice. A batch takes whole customers, so one
   * customer's points of one step go in one event. Only ACTIVE programs of ACTIVE organizations that
   * are not closing. Every organization's rows, as the connection's own role (worker only); rows
   * another run holds are skipped. Returns how many events were recorded.
   */
  async noticeExpiringPoints(now = new Date(), customersPerBatch = 200): Promise<number> {
    const nowMs = now.getTime();
    let sent = 0;
    for (const days of [7, 30] as const) {
      const due = and(
        gt(creditBuckets.remaining, 0),
        gt(creditBuckets.expiresAtMs, nowMs),
        lte(creditBuckets.expiresAtMs, nowMs + days * DAY_MS),
        days === 7
          ? or(isNull(creditBuckets.expiringNoticeDays), eq(creditBuckets.expiringNoticeDays, 30))
          : and(isNull(creditBuckets.expiringNoticeDays), gt(creditBuckets.expiresAtMs, nowMs + 7 * DAY_MS)),
      );
      for (;;) {
        const batch = await this.db.transaction(async (tx) => {
          const customers = await tx
            .selectDistinct({ id: organizationCustomers.id, organizationId: organizationCustomers.organizationId })
            .from(creditBuckets)
            .innerJoin(creditOwnerships, eq(creditOwnerships.id, creditBuckets.creditOwnershipId))
            .innerJoin(organizationCustomers, eq(organizationCustomers.id, creditOwnerships.organizationCustomerId))
            .innerJoin(organizations, eq(organizations.id, organizationCustomers.organizationId))
            .innerJoin(programs, eq(programs.organizationId, organizationCustomers.organizationId))
            .where(
              and(
                due,
                eq(programs.status, 'ACTIVE'),
                eq(organizations.status, 'ACTIVE'),
                isNull(organizations.closesAt),
              ),
            )
            .limit(customersPerBatch);
          if (customers.length === 0) return 0;
          const organizationOf = new Map(customers.map((row) => [row.id, row.organizationId]));
          const buckets = await tx
            .select({
              id: creditBuckets.id,
              remaining: creditBuckets.remaining,
              expiresAtMs: creditBuckets.expiresAtMs,
              customerId: creditOwnerships.organizationCustomerId,
            })
            .from(creditBuckets)
            .innerJoin(creditOwnerships, eq(creditOwnerships.id, creditBuckets.creditOwnershipId))
            .where(and(due, inArray(creditOwnerships.organizationCustomerId, [...organizationOf.keys()])))
            .for('update', { of: creditBuckets, skipLocked: true });
          // Another run holds them all: leave them to it, or this loop would pick them again.
          if (buckets.length === 0) return 0;
          await tx
            .update(creditBuckets)
            .set({ expiringNoticeDays: days })
            .where(
              inArray(
                creditBuckets.id,
                buckets.map((row) => row.id),
              ),
            );
          const byCustomer = new Map<string, { points: number; firstMs: number }>();
          for (const row of buckets) {
            const entry = byCustomer.get(row.customerId) ?? { points: 0, firstMs: row.expiresAtMs };
            entry.points += row.remaining;
            entry.firstMs = Math.min(entry.firstMs, row.expiresAtMs);
            byCustomer.set(row.customerId, entry);
          }
          for (const [organizationEndUserId, entry] of byCustomer) {
            const payload: PointsExpiringEventData = {
              organizationEndUserId,
              points: entry.points,
              expiresAt: new Date(entry.firstMs).toISOString(),
              daysBefore: days,
            };
            await recordEvent(tx, {
              organizationId: organizationOf.get(organizationEndUserId)!,
              type: 'points.expiring',
              payload,
            });
            sent += 1;
          }
          return customers.length;
        });
        if (batch < customersPerBatch) break;
      }
    }
    return sent;
  }
}
