import { sql } from 'drizzle-orm';
import { bigint, check, date, index, pgPolicy, pgTable, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core';
import { authenticatedRole } from 'drizzle-orm/supabase';
import type { DisputeKind, DisputeRejectReason, DisputeResolution, DisputeStatus } from '@octap/contracts';
import { systemUsers } from './auth.schema.js';
import { loyaltyTransactions } from './credits.schema.js';
import { organizationCustomers } from './members.schema.js';
import { organizations } from './organizations.schema.js';
import { voucherOwnerships } from './rewards.schema.js';

const tenantPolicy = (organizationId: unknown) =>
  sql`${organizationId}::text = coalesce(current_setting('app.current_tenant_id', true), (current_setting('request.jwt.claims', true)::jsonb ->> 'tenant_id'))`;

/**
 * A member's dispute about their points or vouchers (role gaps, Hiếu 2026-12-21), filed on the member
 * portal and answered in the console. One open per line or order number.
 */
export const memberDisputes = pgTable(
  'member_disputes',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    organizationId: uuid('organization_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    organizationCustomerId: uuid('organization_customer_id')
      .notNull()
      .references(() => organizationCustomers.id, { onDelete: 'cascade' }),
    kind: text('kind').$type<DisputeKind>().notNull(),
    transactionId: uuid('transaction_id').references(() => loyaltyTransactions.id, { onDelete: 'cascade' }),
    voucherOwnershipId: uuid('voucher_ownership_id').references(() => voucherOwnerships.id, { onDelete: 'cascade' }),
    orderReference: text('order_reference'),
    purchasedOn: date('purchased_on'),
    purchaseAmount: bigint('purchase_amount', { mode: 'number' }),
    note: text('note'),
    status: text('status').$type<DisputeStatus>().default('OPEN').notNull(),
    resolution: text('resolution').$type<DisputeResolution>(),
    resultTransactionId: uuid('result_transaction_id').references(() => loyaltyTransactions.id, {
      onDelete: 'set null',
    }),
    resultVoucherOwnershipId: uuid('result_voucher_ownership_id').references(() => voucherOwnerships.id, {
      onDelete: 'set null',
    }),
    rejectReason: text('reject_reason').$type<DisputeRejectReason>(),
    rejectNote: text('reject_note'),
    resolveNote: text('resolve_note'),
    /** The console user who closed it; null while open or when the store's earn closed it. */
    closedById: uuid('closed_by_id').references(() => systemUsers.id, { onDelete: 'set null' }),
    closedAt: timestamp('closed_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    index('member_disputes_org_status_idx').on(t.organizationId, t.status, t.createdAt),
    index('member_disputes_member_idx').on(t.organizationCustomerId, t.createdAt),
    uniqueIndex('member_disputes_open_tx_idx')
      .on(t.transactionId)
      .where(sql`${t.status} = 'OPEN'`),
    uniqueIndex('member_disputes_open_voucher_idx')
      .on(t.voucherOwnershipId)
      .where(sql`${t.status} = 'OPEN'`),
    uniqueIndex('member_disputes_open_order_idx')
      .on(t.organizationCustomerId, t.orderReference)
      .where(sql`${t.status} = 'OPEN' and ${t.kind} = 'NOT_CREDITED'`),
    check('member_disputes_kind', sql`${t.kind} in ('NOT_CREDITED', 'RETURNED', 'VOUCHER_BROKEN', 'NOT_ME')`),
    check(
      'member_disputes_subject',
      sql`case ${t.kind}
        when 'NOT_CREDITED' then ${t.orderReference} is not null and ${t.purchasedOn} is not null
          and ${t.purchaseAmount} > 0 and ${t.transactionId} is null and ${t.voucherOwnershipId} is null
        when 'RETURNED' then ${t.transactionId} is not null and ${t.voucherOwnershipId} is null
        when 'VOUCHER_BROKEN' then ${t.voucherOwnershipId} is not null and ${t.transactionId} is null
        else num_nonnulls(${t.transactionId}, ${t.voucherOwnershipId}) = 1 end`,
    ),
    check(
      'member_disputes_status',
      sql`case ${t.status}
        when 'OPEN' then ${t.resolution} is null and ${t.rejectReason} is null and ${t.closedAt} is null
        when 'RESOLVED' then ${t.resolution} is not null and ${t.rejectReason} is null and ${t.closedAt} is not null
        when 'REJECTED' then ${t.rejectReason} is not null and ${t.resolution} is null and ${t.closedAt} is not null
        else false end`,
    ),
    pgPolicy('tenant_manage_member_disputes', {
      for: 'all',
      to: authenticatedRole,
      using: tenantPolicy(t.organizationId),
    }),
  ],
);
