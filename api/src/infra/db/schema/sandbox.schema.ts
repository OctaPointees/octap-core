import { sql } from 'drizzle-orm';
import {
  bigint,
  boolean,
  check,
  foreignKey,
  index,
  jsonb,
  pgPolicy,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import { authenticatedRole } from 'drizzle-orm/supabase';
import { apiCredentials, organizations } from './organizations.schema.js';
import { organizationCustomers } from './members.schema.js';
import { loyaltyTxStatusEnum, loyaltyTxTypeEnum } from './credits.schema.js';
import { voucherOwnershipStatusEnum, vouchers } from './rewards.schema.js';
import { campaigns } from './campaigns.schema.js';

const tenantPolicy = (organizationId: unknown) =>
  sql`${organizationId}::text = coalesce(current_setting('app.current_tenant_id', true), (current_setting('request.jwt.claims', true)::jsonb ->> 'tenant_id'))`;

/**
 * SANDBOX BALANCE (OCT-297): a member's points as seen by the organization's sandbox keys. Its own
 * table, not a flag on `credit_ownerships`, so nothing a sandbox key does can reach a real balance,
 * and no live read needs to filter sandbox rows out. Starts at zero; only sandbox earns fill it.
 */
export const sandboxCreditBalances = pgTable(
  'sandbox_credit_balances',
  {
    organizationCustomerId: uuid('organization_customer_id')
      .primaryKey()
      .references(() => organizationCustomers.id, { onDelete: 'cascade' }),
    organizationId: uuid('organization_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    confirmedBalance: bigint('confirmed_balance', { mode: 'number' }).default(0).notNull(),
    pendingRedemption: bigint('pending_redemption', { mode: 'number' }).default(0).notNull(),
    lifetimeEarned: bigint('lifetime_earned', { mode: 'number' }).default(0).notNull(),
    lifetimeRedeemed: bigint('lifetime_redeemed', { mode: 'number' }).default(0).notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    check('sandbox_balance_not_negative', sql`${t.confirmedBalance} >= 0 and ${t.pendingRedemption} >= 0`),
    check('sandbox_hold_covered', sql`${t.pendingRedemption} <= ${t.confirmedBalance}`),
    pgPolicy('tenant_manage_sandbox_credit_balances', {
      for: 'all',
      to: authenticatedRole,
      using: tenantPolicy(t.organizationId),
    }),
  ],
);

/**
 * SANDBOX TRANSACTION (OCT-297): an earn or redemption made with a sandbox key. Never dispatched to
 * the chain: `digest` is a synthetic `sandbox_…` id, so it can never be mistaken for, or looked up
 * as, a Sui transaction. Idempotent on (organization, `idempotencyKey`) like the live ledger, with
 * `payloadHash` to refuse a changed request under a used key.
 */
export const sandboxLoyaltyTransactions = pgTable(
  'sandbox_loyalty_transactions',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    organizationId: uuid('organization_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    organizationCustomerId: uuid('organization_customer_id')
      .notNull()
      .references(() => organizationCustomers.id, { onDelete: 'cascade' }),
    credentialId: uuid('credential_id')
      .notNull()
      .references(() => apiCredentials.id, { onDelete: 'cascade' }),
    transactionType: loyaltyTxTypeEnum('transaction_type').notNull(),
    status: loyaltyTxStatusEnum('status').notNull(),
    pointsAmount: bigint('points_amount', { mode: 'number' }).notNull(),
    purchaseAmount: bigint('purchase_amount', { mode: 'number' }),
    idempotencyKey: text('idempotency_key').notNull(),
    payloadHash: text('payload_hash').notNull(),
    receiptReference: text('receipt_reference'),
    metadata: jsonb('metadata').default({}),
    /** `CANCELLED` on a hold the business cancelled (role gaps), as live keeps it; null otherwise. */
    failureCode: text('failure_code').$type<'CANCELLED'>(),
    /** The campaign whose boost applied to this EARN (OCT-340), as on a live one; null for none. */
    campaignId: uuid('campaign_id'),
    /** The campaign applied on its own (`autoApply`), the earn having named none. */
    campaignAutoApplied: boolean('campaign_auto_applied').default(false).notNull(),
    digest: text('digest').notNull().unique(),
    /** A REVERSAL's original (role gaps): one reversal per transaction, as on the live ledger. */
    reversesTransactionId: uuid('reverses_transaction_id'),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex('sandbox_loyalty_tx_org_idempotency_idx').on(t.organizationId, t.idempotencyKey),
    index('sandbox_loyalty_tx_member_created_idx').on(t.organizationCustomerId, t.createdAt),
    // One earn per order number, as on the live ledger.
    uniqueIndex('sandbox_loyalty_tx_org_order_earn_idx')
      .on(t.organizationId, t.receiptReference)
      .where(sql`${t.transactionType} = 'EARN' and ${t.status} <> 'FAILED' and ${t.receiptReference} is not null`),
    uniqueIndex('sandbox_loyalty_tx_reverses_idx').on(t.reversesTransactionId),
    check('sandbox_tx_type', sql`${t.transactionType} in ('EARN', 'REDEEM', 'REVERSAL')`),
    check('sandbox_tx_reversal', sql`(${t.transactionType} = 'REVERSAL') = (${t.reversesTransactionId} is not null)`),
    foreignKey({
      name: 'sandbox_tx_reverses_fk',
      columns: [t.reversesTransactionId],
      foreignColumns: [t.id],
    }).onDelete('cascade'),
    check('sandbox_tx_digest', sql`${t.digest} like 'sandbox\\_%'`),
    check('sandbox_tx_campaign_auto_applied', sql`not ${t.campaignAutoApplied} or ${t.campaignId} is not null`),
    // Composite, so a sandbox earn can only name a campaign of its own organization.
    foreignKey({
      name: 'sandbox_tx_campaign_fk',
      columns: [t.organizationId, t.campaignId],
      foreignColumns: [campaigns.organizationId, campaigns.id],
    }),
    pgPolicy('tenant_manage_sandbox_loyalty_transactions', {
      for: 'all',
      to: authenticatedRole,
      using: tenantPolicy(t.organizationId),
    }),
  ],
);

/**
 * SANDBOX VOUCHER COPY (role gaps, Hiếu 2026-12-21): a member's copy of one of the organization's
 * vouchers, claimed with a sandbox key. The voucher itself is the live one, read only: a sandbox claim
 * takes no unit from its stock and reaches no chain or webhook. A paid claim holds its points behind a
 * PENDING sandbox REDEEM (`claimTransactionId`) that the customer's device finalizes, as live; a free
 * one is AVAILABLE at once. A use is prepared (`useDigest`, shared by every copy of one use) and
 * finalized with any signature, like a sandbox redemption.
 */
export const sandboxVoucherOwnerships = pgTable(
  'sandbox_voucher_ownerships',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    organizationId: uuid('organization_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    organizationCustomerId: uuid('organization_customer_id')
      .notNull()
      .references(() => organizationCustomers.id, { onDelete: 'cascade' }),
    voucherId: uuid('voucher_id')
      .notNull()
      .references(() => vouchers.id, { onDelete: 'cascade' }),
    credentialId: uuid('credential_id')
      .notNull()
      .references(() => apiCredentials.id, { onDelete: 'cascade' }),
    /** The claim's key, idempotent per organization like the live claim. */
    idempotencyKey: text('idempotency_key').notNull(),
    serialCode: text('serial_code').notNull().unique(),
    status: voucherOwnershipStatusEnum('status').notNull(),
    pointsCost: bigint('points_cost', { mode: 'number' }).notNull(),
    /** The paid claim's points hold, a sandbox REDEEM; null for a free claim. */
    claimTransactionId: uuid('claim_transaction_id').references(() => sandboxLoyaltyTransactions.id, {
      onDelete: 'cascade',
    }),
    refundPolicySnapshot: jsonb('refund_policy_snapshot').notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }),
    /** A prepared use: its sandbox digest, key, order and when it was prepared. Cleared when abandoned. */
    useDigest: text('use_digest'),
    useIdempotencyKey: text('use_idempotency_key'),
    useOrderReference: text('use_order_reference'),
    usePreparedAt: timestamp('use_prepared_at', { withTimezone: true }),
    redeemedAt: timestamp('redeemed_at', { withTimezone: true }),
    claimedAt: timestamp('claimed_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex('sandbox_voucher_own_org_key_idx').on(t.organizationId, t.idempotencyKey),
    index('sandbox_voucher_own_member_idx').on(t.organizationCustomerId, t.claimedAt),
    index('sandbox_voucher_own_use_digest_idx').on(t.useDigest),
    check('sandbox_voucher_own_use_digest', sql`${t.useDigest} is null or ${t.useDigest} like 'sandbox\\_%'`),
    check('sandbox_voucher_own_points_cost', sql`${t.pointsCost} >= 0`),
    pgPolicy('tenant_manage_sandbox_voucher_ownerships', {
      for: 'all',
      to: authenticatedRole,
      using: tenantPolicy(t.organizationId),
    }),
  ],
);
