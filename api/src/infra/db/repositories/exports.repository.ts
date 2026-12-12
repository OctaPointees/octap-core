import { Inject, Injectable } from '@nestjs/common';
import { and, asc, count, eq, gt, gte, inArray, like, lt, sql, type SQL } from 'drizzle-orm';
import { DRIZZLE_DB, type DrizzleDb } from '../postgres.provider.js';
import { loyaltyTransactions } from '../schema/credits.schema.js';
import { customers, organizationCustomers } from '../schema/members.schema.js';
import { sharedPhone, sharedProfile } from './members.repository.js';
import { vouchers, voucherOwnerships } from '../schema/rewards.schema.js';
import { auditLog } from '../schema/audit.schema.js';
import { membershipCustomerLevels, membershipLevels, membershipSettings } from '../schema/membership.schema.js';
import { organizations } from '../schema/organizations.schema.js';
import type { AuditActor } from '#observability/request-context.js';
import { levelColumns, levelJoins } from './membership.repository.js';
import { recordAudit } from './audit.repository.js';
import { withTenant } from '../rls.js';

export interface ExportRange {
  from: Date;
  to: Date;
}

export interface TransactionExportFilters {
  range: ExportRange;
  type?: string;
  status?: string;
  memberId?: string;
}

/** Where the last page ended. A timestamp travels as Postgres text, so no microsecond is lost. */
export interface TimeCursor {
  at: string;
  id: string;
}

export type TransactionExportRow = Awaited<ReturnType<ExportsRepository['transactionsPage']>>[number];
export type MemberExportRow = Awaited<ReturnType<ExportsRepository['membersPage']>>[number];
export type VoucherExportRow = Awaited<ReturnType<ExportsRepository['vouchersPage']>>[number];
export type AuditExportRow = Awaited<ReturnType<ExportsRepository['auditPage']>>[number];

const after = (at: SQL | unknown, id: unknown, cursor?: TimeCursor) =>
  cursor ? sql`(${at}, ${id}) > (${cursor.at}::timestamptz, ${cursor.id}::uuid)` : undefined;

/**
 * The reads behind CSV exports: a count first (the service refuses a file over its row limit before
 * sending anything), then pages in a fixed order, each under the organization's RLS context.
 */
@Injectable()
export class ExportsRepository {
  constructor(@Inject(DRIZZLE_DB) private readonly db: DrizzleDb) {}

  private transactionWhere(organizationId: string, filters: TransactionExportFilters) {
    return and(
      eq(loyaltyTransactions.organizationId, organizationId),
      gte(loyaltyTransactions.createdAt, filters.range.from),
      lt(loyaltyTransactions.createdAt, filters.range.to),
      filters.type ? sql`${loyaltyTransactions.transactionType}::text = ${filters.type}` : undefined,
      filters.status ? sql`${loyaltyTransactions.status}::text = ${filters.status}` : undefined,
      filters.memberId ? eq(loyaltyTransactions.organizationCustomerId, filters.memberId) : undefined,
    );
  }

  async countTransactions(organizationId: string, filters: TransactionExportFilters): Promise<number> {
    return withTenant(this.db, organizationId, async (db) => {
      const [row] = await db
        .select({ total: count() })
        .from(loyaltyTransactions)
        .where(this.transactionWhere(organizationId, filters));
      return row.total;
    });
  }

  /** Oldest first, by time then id. */
  async transactionsPage(
    organizationId: string,
    filters: TransactionExportFilters,
    limit: number,
    cursor?: TimeCursor,
  ) {
    return withTenant(this.db, organizationId, (db) =>
      db
        .select({
          cursorAt: sql<string>`${loyaltyTransactions.createdAt}::text`,
          id: loyaltyTransactions.id,
          createdAt: loyaltyTransactions.createdAt,
          memberId: loyaltyTransactions.organizationCustomerId,
          posId: organizationCustomers.externalMemberId,
          type: loyaltyTransactions.transactionType,
          status: loyaltyTransactions.status,
          pointsAmount: loyaltyTransactions.pointsAmount,
          purchaseAmount: loyaltyTransactions.purchaseAmount,
          campaignId: loyaltyTransactions.campaignId,
          reversesTransactionId: loyaltyTransactions.reversesTransactionId,
        })
        .from(loyaltyTransactions)
        .leftJoin(organizationCustomers, eq(organizationCustomers.id, loyaltyTransactions.organizationCustomerId))
        .where(
          and(
            this.transactionWhere(organizationId, filters),
            after(loyaltyTransactions.createdAt, loyaltyTransactions.id, cursor),
          ),
        )
        .orderBy(asc(loyaltyTransactions.createdAt), asc(loyaltyTransactions.id))
        .limit(limit),
    );
  }

  async countMembers(organizationId: string): Promise<number> {
    return withTenant(this.db, organizationId, async (db) => {
      const [row] = await db
        .select({ total: count() })
        .from(organizationCustomers)
        .where(eq(organizationCustomers.organizationId, organizationId));
      return row.total;
    });
  }

  /**
   * By id, with each member's contact details and their CONFIRMED earned and redeemed points and last
   * earn or redemption over all time (one grouped read per page, on the member index).
   */
  async membersPage(organizationId: string, limit: number, afterId?: string) {
    // As the member directory reads them (`MembersRepository.list`): on the connection's own role, with
    // the organization in every filter. `customers` is shared across organizations, so the tenant role's
    // row security hides it; the service has checked the caller is this organization's Owner.
    const db = this.db;
    const rows = await db
      .select({
        id: organizationCustomers.id,
        posId: organizationCustomers.externalMemberId,
        displayName: customers.displayName,
        email: customers.email,
        ...sharedPhone,
        ...sharedProfile,
        status: organizationCustomers.status,
        levelName: levelColumns.name,
        levelMode: levelColumns.mode,
        joinedAt: organizationCustomers.joinedAt,
      })
      .from(organizationCustomers)
      .innerJoin(customers, eq(customers.id, organizationCustomers.customerId))
      .leftJoin(membershipCustomerLevels, levelJoins.customer)
      .leftJoin(membershipLevels, levelJoins.level)
      .leftJoin(membershipSettings, levelJoins.settings)
      .where(
        and(
          eq(organizationCustomers.organizationId, organizationId),
          afterId ? gt(organizationCustomers.id, afterId) : undefined,
        ),
      )
      .orderBy(asc(organizationCustomers.id))
      .limit(limit);
    if (rows.length === 0) return [];
    const stats = await db
      .select({
        memberId: loyaltyTransactions.organizationCustomerId,
        earned: sql<string>`coalesce(sum(${loyaltyTransactions.pointsAmount}) filter (where ${loyaltyTransactions.transactionType} = 'EARN'), 0)`,
        redeemed: sql<string>`coalesce(sum(${loyaltyTransactions.pointsAmount}) filter (where ${loyaltyTransactions.transactionType} = 'REDEEM'), 0)`,
        lastActivityAt: sql<
          string | null
        >`max(${loyaltyTransactions.createdAt}) filter (where ${loyaltyTransactions.transactionType} in ('EARN', 'REDEEM'))`,
      })
      .from(loyaltyTransactions)
      .where(
        and(
          eq(loyaltyTransactions.organizationId, organizationId),
          eq(loyaltyTransactions.status, 'CONFIRMED'),
          inArray(
            loyaltyTransactions.organizationCustomerId,
            rows.map((row) => row.id),
          ),
        ),
      )
      .groupBy(loyaltyTransactions.organizationCustomerId);
    const byMember = new Map(stats.map((row) => [row.memberId, row]));
    return rows.map((row) => {
      const stat = byMember.get(row.id);
      return {
        ...row,
        lifetimeEarned: Number(stat?.earned ?? 0),
        lifetimeRedeemed: Number(stat?.redeemed ?? 0),
        lastActivityAt: stat?.lastActivityAt ? new Date(stat.lastActivityAt) : null,
      };
    });
  }

  private voucherWhere(organizationId: string, range: ExportRange) {
    return and(
      eq(vouchers.organizationId, organizationId),
      gte(voucherOwnerships.claimedAt, range.from),
      lt(voucherOwnerships.claimedAt, range.to),
    );
  }

  async countVouchers(organizationId: string, range: ExportRange): Promise<number> {
    return withTenant(this.db, organizationId, async (db) => {
      const [row] = await db
        .select({ total: count() })
        .from(voucherOwnerships)
        .innerJoin(vouchers, eq(vouchers.id, voucherOwnerships.voucherId))
        .where(this.voucherWhere(organizationId, range));
      return row.total;
    });
  }

  /** Vouchers claimed in the window, oldest claim first. Never the serial code. */
  async vouchersPage(organizationId: string, range: ExportRange, limit: number, cursor?: TimeCursor) {
    return withTenant(this.db, organizationId, (db) =>
      db
        .select({
          cursorAt: sql<string>`${voucherOwnerships.claimedAt}::text`,
          id: voucherOwnerships.id,
          claimedAt: voucherOwnerships.claimedAt,
          voucherId: vouchers.id,
          code: vouchers.code,
          title: vouchers.title,
          campaignId: vouchers.campaignId,
          memberId: voucherOwnerships.organizationCustomerId,
          status: voucherOwnerships.status,
          redeemedAt: voucherOwnerships.redeemedAt,
          expiresAt: voucherOwnerships.expiresAt,
        })
        .from(voucherOwnerships)
        .innerJoin(vouchers, eq(vouchers.id, voucherOwnerships.voucherId))
        .where(
          and(
            this.voucherWhere(organizationId, range),
            after(voucherOwnerships.claimedAt, voucherOwnerships.id, cursor),
          ),
        )
        .orderBy(asc(voucherOwnerships.claimedAt), asc(voucherOwnerships.id))
        .limit(limit),
    );
  }

  private auditWhere(organizationId: string, range: ExportRange, action?: string) {
    return and(
      eq(auditLog.organizationId, organizationId),
      gte(auditLog.occurredAt, range.from),
      lt(auditLog.occurredAt, range.to),
      action === undefined
        ? undefined
        : action.endsWith('.')
          ? like(auditLog.action, `${action.replace(/[\\%_]/g, '\\$&')}%`)
          : eq(auditLog.action, action),
    );
  }

  async countAudit(organizationId: string, range: ExportRange, action?: string): Promise<number> {
    return withTenant(this.db, organizationId, async (db) => {
      const [row] = await db
        .select({ total: count() })
        .from(auditLog)
        .where(this.auditWhere(organizationId, range, action));
      return row.total;
    });
  }

  /** Oldest first, by the log's own sequence. */
  async auditPage(organizationId: string, range: ExportRange, limit: number, action?: string, afterSequence?: number) {
    return withTenant(this.db, organizationId, (db) =>
      db
        .select({
          sequence: auditLog.sequence,
          occurredAt: auditLog.occurredAt,
          actorType: auditLog.actorType,
          actorId: auditLog.actorId,
          action: auditLog.action,
          targetType: auditLog.targetType,
          targetId: auditLog.targetId,
          requestId: auditLog.requestId,
          changes: auditLog.changes,
        })
        .from(auditLog)
        .where(
          and(
            this.auditWhere(organizationId, range, action),
            afterSequence === undefined ? undefined : gt(auditLog.sequence, afterSequence),
          ),
        )
        .orderBy(asc(auditLog.sequence))
        .limit(limit),
    );
  }

  /** The organization's time zone, on the caller's access-checked transaction. */
  async timeZoneOf(tx: DrizzleDb, organizationId: string): Promise<string> {
    const [row] = await tx
      .select({ timeZone: organizations.timeZone })
      .from(organizations)
      .where(eq(organizations.id, organizationId));
    return row?.timeZone ?? 'UTC';
  }

  /** Records an export in the organization's audit log, on the caller's transaction. */
  async recordExport(
    tx: DrizzleDb,
    organizationId: string,
    dataset: string,
    details: Record<string, unknown>,
    actor?: AuditActor,
  ): Promise<void> {
    await recordAudit(tx, {
      organizationId,
      action: `export.${dataset.replace(/-/g, '_')}`,
      targetType: 'export',
      changes: details,
      ...(actor ? { actor } : {}),
    });
  }
}
