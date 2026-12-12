import { Inject, Injectable } from '@nestjs/common';
import { and, desc, eq, ilike, inArray, or, sql, type SQL } from 'drizzle-orm';
import type { VoucherCopyCounts, VoucherOwnershipStatus } from '@octap/contracts';
import { DRIZZLE_DB, type DrizzleDb } from '../postgres.provider.js';
import { withTenant } from '../rls.js';
import { blockchainTransactions, loyaltyTransactions } from '../schema/credits.schema.js';
import { customers, organizationCustomers } from '../schema/members.schema.js';
import { operations } from '../schema/operations.schema.js';
import { voucherOwnerships, vouchers } from '../schema/rewards.schema.js';
import { VOUCHER_GRANT_COMMAND_TYPE, VOUCHER_USE_COMMAND_TYPE } from './rewards.repository.js';

export interface VoucherCopyFilter {
  statuses?: VoucherOwnershipStatus[];
  /** A serial code prefix, any case. */
  serialPrefix?: string;
  limit: number;
  /** The id of the last copy of the previous page. */
  cursor?: string;
}

type Ownership = typeof voucherOwnerships.$inferSelect;

export interface VoucherCopyRow {
  ownership: Ownership;
  member: { id: string; externalMemberId: string | null; displayName: string | null };
  pointsPaid: number;
  claimDigest: string | null;
  useDigest: string | null;
  orderReference: string | null;
}

const EXPIRING_SOON = sql`interval '7 days'`;

/**
 * The copies members hold of one voucher, and how many there are by status (planning §5, C1/C2).
 * Copies are read under the organization's RLS context; member names come from `customers`, which the
 * tenant role can't read, so that lookup runs on the connection's own role with the organization in
 * its filter, as the member directory does.
 */
@Injectable()
export class VoucherCopiesRepository {
  constructor(@Inject(DRIZZLE_DB) private readonly db: DrizzleDb) {}

  /**
   * `null` when the voucher is not this organization's. Newest first: `(claimed_at, id)` descending, up
   * to `limit + 1` rows, so the caller can tell whether another page follows.
   */
  async page(organizationId: string, voucherId: string, filter: VoucherCopyFilter): Promise<VoucherCopyRow[] | null> {
    const rows = await withTenant(this.db, organizationId, async (tx) => {
      const [voucher] = await tx
        .select({ id: vouchers.id })
        .from(vouchers)
        .where(and(eq(vouchers.id, voucherId), eq(vouchers.organizationId, organizationId)));
      if (!voucher) return null;
      let after: SQL | undefined;
      if (filter.cursor) {
        const [anchor] = await tx
          // As text, so the anchor keeps its microseconds: a JS Date would cut them to milliseconds
          // and skip every copy claimed later within the same millisecond.
          .select({ claimedAt: sql<string>`${voucherOwnerships.claimedAt}::text`, id: voucherOwnerships.id })
          .from(voucherOwnerships)
          .where(and(eq(voucherOwnerships.id, filter.cursor), eq(voucherOwnerships.voucherId, voucherId)));
        // Not a copy of this voucher: nothing comes after it.
        if (!anchor) return [];
        after = sql`(${voucherOwnerships.claimedAt}, ${voucherOwnerships.id}) < (${anchor.claimedAt}::timestamptz, ${anchor.id}::uuid)`;
      }
      const page = await tx
        .select({
          ownership: voucherOwnerships,
          paidPoints: loyaltyTransactions.pointsAmount,
          claimDigest: blockchainTransactions.digest,
        })
        .from(voucherOwnerships)
        .leftJoin(loyaltyTransactions, eq(loyaltyTransactions.id, voucherOwnerships.loyaltyTransactionId))
        .leftJoin(blockchainTransactions, eq(blockchainTransactions.id, loyaltyTransactions.blockchainTransactionId))
        .where(
          and(
            eq(voucherOwnerships.voucherId, voucherId),
            filter.statuses?.length ? inArray(voucherOwnerships.status, filter.statuses) : undefined,
            filter.serialPrefix
              ? ilike(voucherOwnerships.serialCode, `${filter.serialPrefix.replace(/[\\%_]/g, '\\$&')}%`)
              : undefined,
            after,
          ),
        )
        .orderBy(desc(voucherOwnerships.claimedAt), desc(voucherOwnerships.id))
        .limit(filter.limit + 1);
      const ids = page.map((row) => row.ownership.id);
      return { page, ...(await this.chainRecords(tx, organizationId, ids)) };
    });
    if (rows === null) return null;
    if (Array.isArray(rows)) return rows;
    const members = await this.members(
      organizationId,
      rows.page.map((row) => row.ownership.organizationCustomerId),
    );
    return rows.page.map(({ ownership, paidPoints, claimDigest }) => {
      const grant = rows.grants.get(ownership.id);
      const use = rows.uses.get(ownership.id);
      return {
        ownership,
        member: members.get(ownership.organizationCustomerId) ?? {
          id: ownership.organizationCustomerId,
          externalMemberId: null,
          displayName: null,
        },
        pointsPaid: paidPoints === null ? 0 : Math.abs(Number(paidPoints)),
        // A paid claim's proof is its linked chain transaction; any other copy's is OctaP's grant,
        // once the chain executed it (or the copy left RESERVED, which only the chain's issue does).
        claimDigest: ownership.loyaltyTransactionId
          ? claimDigest
          : grant?.digest && (grant.status === 'SUBMITTED' || !['RESERVED', 'CANCELLED'].includes(ownership.status))
            ? grant.digest
            : null,
        useDigest: use?.digest && (use.status === 'SUBMITTED' || ownership.redeemedAt) ? use.digest : null,
        orderReference: use?.digest && (use.status === 'SUBMITTED' || ownership.redeemedAt) ? use.orderReference : null,
      };
    });
  }

  /** The latest grant and use command of each copy, by the subject ids their payloads carry. */
  private async chainRecords(tx: DrizzleDb, organizationId: string, ids: string[]) {
    type Record = { status: string; digest: string | null; orderReference: string | null };
    const grants = new Map<string, Record>();
    const uses = new Map<string, Record>();
    if (ids.length === 0) return { grants, uses };
    const idArray = sql`array[${sql.join(
      ids.map((id) => sql`${id}`),
      sql`, `,
    )}]::text[]`;
    const commands = await tx
      .select({
        commandType: operations.commandType,
        status: operations.status,
        digest: operations.suiTxDigest,
        payload: operations.payload,
      })
      .from(operations)
      .where(
        and(
          eq(operations.tenantId, organizationId),
          or(
            and(
              eq(operations.commandType, VOUCHER_GRANT_COMMAND_TYPE),
              sql`${operations.payload} ->> 'voucherOwnershipId' = any(${idArray})`,
            ),
            and(
              eq(operations.commandType, VOUCHER_USE_COMMAND_TYPE),
              or(
                sql`${operations.payload} ->> 'voucherOwnershipId' = any(${idArray})`,
                sql`${operations.payload} -> 'voucherOwnershipIds' ?| ${idArray}`,
              ),
            ),
          ),
        ),
      )
      // Oldest first, so the latest command of each copy is the one left in the map.
      .orderBy(operations.createdAt, operations.id);
    const wanted = new Set(ids);
    for (const command of commands) {
      const payload = (command.payload ?? {}) as {
        voucherOwnershipId?: string;
        voucherOwnershipIds?: string[];
        orderReference?: string;
      };
      const record = { status: command.status, digest: command.digest, orderReference: payload.orderReference ?? null };
      const subjects = [payload.voucherOwnershipId, ...(payload.voucherOwnershipIds ?? [])].filter(
        (id): id is string => typeof id === 'string' && wanted.has(id),
      );
      const target = command.commandType === VOUCHER_GRANT_COMMAND_TYPE ? grants : uses;
      // A failed use never landed: an earlier one that did still stands.
      for (const id of subjects)
        if (target === grants || command.status !== 'FAILED' || !target.has(id)) target.set(id, record);
    }
    return { grants, uses };
  }

  private async members(organizationId: string, memberIds: string[]) {
    const unique = [...new Set(memberIds)];
    if (unique.length === 0) return new Map<string, VoucherCopyRow['member']>();
    const rows = await this.db
      .select({
        id: organizationCustomers.id,
        externalMemberId: organizationCustomers.externalMemberId,
        displayName: customers.displayName,
      })
      .from(organizationCustomers)
      .innerJoin(customers, eq(customers.id, organizationCustomers.customerId))
      .where(and(eq(organizationCustomers.organizationId, organizationId), inArray(organizationCustomers.id, unique)));
    return new Map(rows.map((row) => [row.id, row]));
  }

  /** Lifetime copy counts of each of the organization's `voucherIds`; a voucher with no copies gets zeros. */
  async counts(organizationId: string, voucherIds: string[]): Promise<Map<string, VoucherCopyCounts>> {
    const result = new Map<string, VoucherCopyCounts>(
      voucherIds.map((id) => [
        id,
        { reserved: 0, available: 0, redeemed: 0, expired: 0, cancelled: 0, paid: 0, expiringSoon: 0 },
      ]),
    );
    if (voucherIds.length === 0) return result;
    const o = voucherOwnerships;
    const overdue = sql`${o.status} = 'AVAILABLE' and ${o.expiresAt} <= now()`;
    const n = (condition: SQL) => sql<number>`count(*) filter (where ${condition})`.mapWith(Number);
    const rows = await withTenant(this.db, organizationId, (tx) =>
      tx
        .select({
          voucherId: o.voucherId,
          reserved: n(sql`${o.status} = 'RESERVED'`),
          available: n(sql`${o.status} = 'AVAILABLE' and (${o.expiresAt} is null or ${o.expiresAt} > now())`),
          redeemed: n(sql`${o.status} = 'REDEEMED'`),
          expired: n(sql`${o.status} = 'EXPIRED' or (${overdue})`),
          cancelled: n(sql`${o.status} = 'CANCELLED'`),
          // A refund of a used or expired copy leaves the copy as it is and reverses its payment.
          paid: n(
            sql`${o.loyaltyTransactionId} is not null and ${o.status} <> 'CANCELLED' and ${loyaltyTransactions.status} is distinct from 'REVERSED'`,
          ),
          expiringSoon: n(
            sql`${o.status} = 'AVAILABLE' and ${o.expiresAt} > now() and ${o.expiresAt} <= now() + ${EXPIRING_SOON}`,
          ),
        })
        .from(o)
        .innerJoin(vouchers, eq(vouchers.id, o.voucherId))
        .leftJoin(loyaltyTransactions, eq(loyaltyTransactions.id, o.loyaltyTransactionId))
        .where(and(eq(vouchers.organizationId, organizationId), inArray(o.voucherId, voucherIds)))
        .groupBy(o.voucherId),
    );
    for (const { voucherId, ...counts } of rows) result.set(voucherId, counts);
    return result;
  }
}
