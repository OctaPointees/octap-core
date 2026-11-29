import { Inject, Injectable } from '@nestjs/common';
import { aliasedTable, and, asc, eq, gt, gte, inArray, type SQL } from 'drizzle-orm';
import type { MemberFact, OwnershipFact, TransactionFact } from '#infra/clients/clickhouse/analytics-store.js';
import { DRIZZLE_DB, type DrizzleDb } from '../postgres.provider.js';
import { organizationEvents } from '../schema/events.schema.js';
import { loyaltyTransactions } from '../schema/credits.schema.js';
import { vouchers, voucherOwnerships } from '../schema/rewards.schema.js';
import { organizationEndUsers } from '../schema/members.schema.js';

/** One outbox event, as the export reads it: only what names the rows it touched. */
export interface ExportEvent {
  sequence: number;
  payload: unknown;
}

/** Which rows a page covers: after `afterId` (by id), optionally only those changed since `since`. */
export interface PageQuery {
  afterId: string | null;
  limit: number;
  since?: Date;
}

/**
 * The reads behind the analytics export (OCT-76), for `AnalyticsExportWorker` only. Every read is
 * environment-wide on the worker's own role (an RLS exception, like the outbox's other readers):
 * the export copies every organization's rows, each tagged with its organization. Rows are read by
 * id or in id-ordered pages, never aggregated: the counting happens in ClickHouse.
 */
@Injectable()
export class AnalyticsExportRepository {
  constructor(@Inject(DRIZZLE_DB) private readonly db: DrizzleDb) {}

  /** Outbox events after `afterSequence`, oldest first. */
  async eventsAfter(afterSequence: number, limit: number): Promise<ExportEvent[]> {
    return this.db
      .select({ sequence: organizationEvents.sequence, payload: organizationEvents.payload })
      .from(organizationEvents)
      .where(gt(organizationEvents.sequence, afterSequence))
      .orderBy(asc(organizationEvents.sequence))
      .limit(limit);
  }

  async transactions(ids: string[]): Promise<TransactionFact[]> {
    if (ids.length === 0) return [];
    return this.selectTransactions(inArray(loyaltyTransactions.id, ids));
  }

  async transactionsPage(page: PageQuery): Promise<TransactionFact[]> {
    return this.selectTransactions(
      and(
        page.afterId ? gt(loyaltyTransactions.id, page.afterId) : undefined,
        page.since ? gte(loyaltyTransactions.updatedAt, page.since) : undefined,
      ),
      page.limit,
    );
  }

  async ownerships(ids: string[]): Promise<OwnershipFact[]> {
    if (ids.length === 0) return [];
    return this.selectOwnerships(inArray(voucherOwnerships.id, ids));
  }

  async ownershipsPage(page: PageQuery): Promise<OwnershipFact[]> {
    return this.selectOwnerships(
      and(
        page.afterId ? gt(voucherOwnerships.id, page.afterId) : undefined,
        page.since ? gte(voucherOwnerships.updatedAt, page.since) : undefined,
      ),
      page.limit,
    );
  }

  async members(ids: string[]): Promise<MemberFact[]> {
    if (ids.length === 0) return [];
    return this.selectMembers(inArray(organizationEndUsers.id, ids));
  }

  async membersPage(page: PageQuery): Promise<MemberFact[]> {
    return this.selectMembers(
      and(
        page.afterId ? gt(organizationEndUsers.id, page.afterId) : undefined,
        page.since ? gte(organizationEndUsers.updatedAt, page.since) : undefined,
      ),
      page.limit,
    );
  }

  private async selectTransactions(where: SQL | undefined, limit?: number): Promise<TransactionFact[]> {
    // A REVERSAL row is unsigned: the transaction it reverses says which way the points moved.
    const original = aliasedTable(loyaltyTransactions, 'original');
    const query = this.db
      .select({
        id: loyaltyTransactions.id,
        organizationId: loyaltyTransactions.organizationId,
        memberId: loyaltyTransactions.organizationEndUserId,
        transactionType: loyaltyTransactions.transactionType,
        status: loyaltyTransactions.status,
        pointsAmount: loyaltyTransactions.pointsAmount,
        reversesType: original.transactionType,
        createdAt: loyaltyTransactions.createdAt,
        updatedAt: loyaltyTransactions.updatedAt,
      })
      .from(loyaltyTransactions)
      .leftJoin(original, eq(original.id, loyaltyTransactions.reversesTransactionId))
      .where(where)
      .orderBy(asc(loyaltyTransactions.id));
    return limit === undefined ? query : query.limit(limit);
  }

  private async selectOwnerships(where: SQL | undefined, limit?: number): Promise<OwnershipFact[]> {
    const query = this.db
      .select({
        id: voucherOwnerships.id,
        organizationId: vouchers.organizationId,
        status: voucherOwnerships.status,
        claimedAt: voucherOwnerships.claimedAt,
        redeemedAt: voucherOwnerships.redeemedAt,
        expiresAt: voucherOwnerships.expiresAt,
        updatedAt: voucherOwnerships.updatedAt,
      })
      .from(voucherOwnerships)
      .innerJoin(vouchers, eq(vouchers.id, voucherOwnerships.voucherId))
      .where(where)
      .orderBy(asc(voucherOwnerships.id));
    return limit === undefined ? query : query.limit(limit);
  }

  private async selectMembers(where: SQL | undefined, limit?: number): Promise<MemberFact[]> {
    const query = this.db
      .select({
        id: organizationEndUsers.id,
        organizationId: organizationEndUsers.organizationId,
        createdAt: organizationEndUsers.createdAt,
        updatedAt: organizationEndUsers.updatedAt,
      })
      .from(organizationEndUsers)
      .where(where)
      .orderBy(asc(organizationEndUsers.id));
    return limit === undefined ? query : query.limit(limit);
  }
}
