import { sql } from 'drizzle-orm';
import {
  type AnyPgColumn,
  bigint,
  boolean,
  check,
  foreignKey,
  index,
  integer,
  jsonb,
  pgEnum,
  pgPolicy,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import { authenticatedRole } from 'drizzle-orm/supabase';
import type { TransactionFailureCode } from '@octap/contracts';
import { organizations } from './organizations.schema.js';
import { organizationCustomers } from './members.schema.js';
import { organizationMemberships } from './auth.schema.js';
import { campaigns } from './campaigns.schema.js';

export const loyaltyTxTypeEnum = pgEnum('loyalty_tx_type', [
  'EARN',
  'REDEEM',
  'REVERSAL',
  'TRANSFER',
  'EXPIRY',
  'ADJUSTMENT',
]);

/**
 * `AWAITING_BUDGET`: an accepted earn the budget can't cover yet (`LoyaltyTxStatus`). Its command is
 * held (`operations.status = 'AWAITING_BUDGET'`) until a top-up covers it, or it fails.
 */
export const loyaltyTxStatusEnum = pgEnum('loyalty_tx_status', [
  'PENDING',
  'CONFIRMED',
  'FAILED',
  'REVERSED',
  'AWAITING_BUDGET',
]);

export const blockchainTxStatusEnum = pgEnum('blockchain_tx_status', ['PENDING', 'SUBMITTED', 'CONFIRMED', 'FAILED']);

/**
 * BLOCKCHAIN TRANSACTION: Audit trail of transactions dispatched to the Sui blockchain.
 */
export const blockchainTransactions = pgTable('blockchain_transactions', {
  id: uuid('id').defaultRandom().primaryKey(),
  digest: text('digest').notNull().unique(),
  checkpoint: bigint('checkpoint', { mode: 'number' }),
  sender: text('sender').notNull(),
  status: blockchainTxStatusEnum('status').default('PENDING').notNull(),
  gasUsed: bigint('gas_used', { mode: 'number' }),
  errorMessage: text('error_message'),
  confirmedAt: timestamp('confirmed_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});

/**
 * CREDIT OWNERSHIP: Represents point balance, tier counters, and on-chain credit account reference.
 */
export const creditOwnerships = pgTable(
  'credit_ownerships',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    organizationCustomerId: uuid('organization_customer_id')
      .notNull()
      .unique()
      .references(() => organizationCustomers.id, { onDelete: 'cascade' }),
    suiCreditAccountId: text('sui_credit_account_id'),
    confirmedBalance: bigint('confirmed_balance', { mode: 'number' }).default(0).notNull(),
    pendingEarn: bigint('pending_earn', { mode: 'number' }).default(0).notNull(),
    pendingRedemption: bigint('pending_redemption', { mode: 'number' }).default(0).notNull(),
    lifetimeEarned: bigint('lifetime_earned', { mode: 'number' }).default(0).notNull(),
    lifetimeRedeemed: bigint('lifetime_redeemed', { mode: 'number' }).default(0).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  // No organization column: a member's ownership belongs to the member's organization.
  (t) => [
    pgPolicy('tenant_isolation_credit_ownerships', {
      for: 'all',
      to: authenticatedRole,
      using: sql`exists (select 1 from ${organizationCustomers} where ${organizationCustomers.id} = ${t.organizationCustomerId} and ${organizationCustomers.organizationId}::text = coalesce(current_setting('app.current_tenant_id', true), (current_setting('request.jwt.claims', true)::jsonb ->> 'tenant_id')))`,
    }),
  ],
);

/**
 * LOYALTY TRANSACTION: Point operations (earn/redeem/reversal) created by organization members
 * and dispatched to blockchain.
 */
export const loyaltyTransactions = pgTable(
  'loyalty_transactions',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    organizationId: uuid('organization_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    organizationCustomerId: uuid('organization_customer_id')
      .notNull()
      .references(() => organizationCustomers.id, { onDelete: 'cascade' }),
    createdByMembershipId: uuid('created_by_membership_id').references(() => organizationMemberships.id, {
      onDelete: 'set null',
    }),
    blockchainTransactionId: uuid('blockchain_transaction_id').references(() => blockchainTransactions.id, {
      onDelete: 'set null',
    }),
    transactionType: loyaltyTxTypeEnum('transaction_type').notNull(),
    /** Estimated points while PENDING, actual points after chain confirmation. */
    pointsAmount: bigint('points_amount', { mode: 'number' }).notNull(),
    purchaseAmount: bigint('purchase_amount', { mode: 'number' }),
    idempotencyKey: text('idempotency_key').notNull(),
    receiptReference: text('receipt_reference'),
    status: loyaltyTxStatusEnum('status').default('PENDING').notNull(),
    /**
     * Why a FAILED earn, redemption or voucher claim failed: the `failureCode` of the
     * `credits.earn.failed` or `credits.redemption.failed` event it sent. Null on every other row,
     * and on one that failed before this was kept.
     */
    failureCode: text('failure_code').$type<TransactionFailureCode>(),
    /**
     * Set only on a REVERSAL row, pointing back at the EARN/REDEEM it reverses. Unique (not
     * just indexed) so the database itself rejects a second reversal of the same original,
     * even under a concurrent retry — the app-level status check in ReversalService is the
     * friendly error path, this is the backstop.
     */
    reversesTransactionId: uuid('reverses_transaction_id')
      .unique()
      .references((): AnyPgColumn => loyaltyTransactions.id),
    metadata: jsonb('metadata').default({}),
    /** The campaign whose multiplier boosted this EARN (OCT-340); null for an ordinary earn. */
    campaignId: uuid('campaign_id'),
    /**
     * The campaign was applied because it is auto-applied, not because the earn named it. The earn's
     * idempotency covers only what the request named, so a retry without `campaignId` still matches.
     */
    campaignAutoApplied: boolean('campaign_auto_applied').default(false).notNull(),
    /**
     * The whole boost this EARN was given, as the chain applies it: the campaign's and the level's extras
     * added to 1x, capped at 10x. 10000 (1x) for every other row.
     */
    multiplierBps: integer('multiplier_bps').default(10_000).notNull(),
    /**
     * The membership level whose extra points boosted this EARN (OCT-411), as it was when the earn was
     * accepted; null when none did. No foreign key: the level may be removed later, and the earn keeps it.
     */
    levelId: uuid('level_id'),
    levelName: text('level_name'),
    /** That level's own boost; null when no level boosted the earn. */
    levelMultiplierBps: integer('level_multiplier_bps'),
    /**
     * The points this earn got only from the customer's level (OCT-411). Membership levels counting
     * points earned leave them out, so a level never helps a customer reach the next one.
     */
    levelBonusPoints: integer('level_bonus_points').default(0).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    index('loyalty_tx_campaign_idx').on(t.campaignId),
    // Composite, so an earn can only name a campaign of its own organization.
    foreignKey({
      name: 'loyalty_tx_campaign_fk',
      columns: [t.organizationId, t.campaignId],
      foreignColumns: [campaigns.organizationId, campaigns.id],
    }),
    uniqueIndex('loyalty_tx_org_idempotency_idx').on(t.organizationId, t.idempotencyKey),
    check('loyalty_tx_campaign_auto_applied', sql`not ${t.campaignAutoApplied} or ${t.campaignId} is not null`),
    check('loyalty_tx_multiplier', sql`${t.multiplierBps} between 10000 and 100000`),
    check(
      'loyalty_tx_level_boost',
      sql`(${t.levelId} is null) = (${t.levelMultiplierBps} is null) and (${t.levelId} is null) = (${t.levelName} is null) and (${t.levelMultiplierBps} is null or ${t.levelMultiplierBps} between 10001 and 100000)`,
    ),
    check(
      'loyalty_tx_level_bonus',
      sql`${t.levelBonusPoints} >= 0 and (${t.levelId} is not null or ${t.levelBonusPoints} = 0)`,
    ),
    // The organization's history, newest first (OCT-334), and its keyset cursor.
    index('loyalty_tx_org_created_idx').on(t.organizationId, t.createdAt, t.id),
    // One member's history, newest first, and their totals: the member's transaction list, its cursor,
    // and the analytics member summary read only that member's rows, however large the organization's ledger.
    index('loyalty_tx_org_member_created_idx').on(t.organizationId, t.organizationCustomerId, t.createdAt, t.id),
    /** Trace by the business's order reference (T-C4). */
    index('loyalty_tx_org_receipt_idx')
      .on(t.organizationId, t.receiptReference)
      .where(sql`${t.receiptReference} is not null`),
    /**
     * One earn per order number: a second earn with another key for an order that already earned is
     * refused. A FAILED earn gave no points, so it frees the order number; a REVERSED one keeps it
     * (the purchase was refunded, a new purchase has its own number). Only EARN rows: a redemption
     * keeps its on-chain reference and a reversal its reason in this column.
     */
    uniqueIndex('loyalty_tx_org_order_earn_idx')
      .on(t.organizationId, t.receiptReference)
      .where(sql`${t.transactionType} = 'EARN' and ${t.status} <> 'FAILED' and ${t.receiptReference} is not null`),
    pgPolicy('tenant_isolation_loyalty_transactions', {
      for: 'all',
      to: authenticatedRole,
      using: sql`${t.organizationId}::text = coalesce(current_setting('app.current_tenant_id', true), (current_setting('request.jwt.claims', true)::jsonb ->> 'tenant_id'))`,
    }),
  ],
);

/**
 * CREDIT BUCKET: PostgreSQL mirror of `credit_account.move`'s `Bucket` — one per confirmed EARN,
 * expiring at the chain's own `bucket_expires_at_ms`. `remaining` is what redemptions (FIFO,
 * nearest expiry first, same as `redeem` on-chain) and reversals haven't consumed yet; an expiry
 * sweep forfeits it. Points with no bucket (reversed-redeem add-backs, pre-bucket history) never
 * expire here.
 *
 * `expiredAmount` is what that sweep forfeited from this bucket (capped by the balance, like the
 * sweep): `remaining` goes to 0 then, so without it the points lost to expiry would be unknown per
 * bucket. A reversal zeroes `remaining` and leaves it 0, so reversed points never count as expired.
 */
export const creditBuckets = pgTable(
  'credit_buckets',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    creditOwnershipId: uuid('credit_ownership_id')
      .notNull()
      .references(() => creditOwnerships.id, { onDelete: 'cascade' }),
    earnTransactionId: uuid('earn_transaction_id')
      .notNull()
      .unique()
      .references(() => loyaltyTransactions.id, { onDelete: 'cascade' }),
    amount: bigint('amount', { mode: 'number' }).notNull(),
    remaining: bigint('remaining', { mode: 'number' }).notNull(),
    expiresAtMs: bigint('expires_at_ms', { mode: 'number' }).notNull(),
    expiredAmount: bigint('expired_amount', { mode: 'number' }).default(0).notNull(),
    /** The last `points.expiring` step sent about this bucket: 30, then 7; null before the first. */
    expiringNoticeDays: integer('expiring_notice_days'),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    index('credit_buckets_ownership_expiry_idx').on(t.creditOwnershipId, t.expiresAtMs),
    // The `points.expiring` sweep: buckets still holding points, by expiry.
    index('credit_buckets_live_expiry_idx')
      .on(t.expiresAtMs)
      .where(sql`${t.remaining} > 0`),
    check('credit_buckets_expired_amount', sql`${t.expiredAmount} >= 0 and ${t.expiredAmount} <= ${t.amount}`),
    check(
      'credit_buckets_expiring_notice_days',
      sql`${t.expiringNoticeDays} is null or ${t.expiringNoticeDays} in (30, 7)`,
    ),
    // Through the ownership: visible only when its member belongs to the tenant.
    pgPolicy('tenant_isolation_credit_buckets', {
      for: 'all',
      to: authenticatedRole,
      using: sql`exists (select 1 from ${creditOwnerships} join ${organizationCustomers} on ${organizationCustomers.id} = ${creditOwnerships.organizationCustomerId} where ${creditOwnerships.id} = ${t.creditOwnershipId} and ${organizationCustomers.organizationId}::text = coalesce(current_setting('app.current_tenant_id', true), (current_setting('request.jwt.claims', true)::jsonb ->> 'tenant_id')))`,
    }),
  ],
);
