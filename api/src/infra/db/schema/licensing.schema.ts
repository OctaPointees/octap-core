import { sql } from 'drizzle-orm';
import type { LicenseEntitlements } from '@octap/contracts';
import {
  type AnyPgColumn,
  bigint,
  boolean,
  check,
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
import { organizations } from './organizations.schema.js';
import { systemUsers } from './auth.schema.js';

export const licenseTierEnum = pgEnum('license_tier', ['TRIAL', 'STARTER', 'GROWTH', 'ENTERPRISE']);
export const licenseSourceEnum = pgEnum('license_source', ['TRIAL', 'MIGRATION', 'PURCHASE', 'ADMIN']);
export const licenseExpiryStageEnum = pgEnum('license_expiry_stage', [
  'DAYS_30',
  'DAYS_7',
  'DAYS_1',
  'GRACE',
  'EXPIRED',
]);

/**
 * LICENSE PLAN: one tier of the catalogue, managed by the System Admin (OCT-329). Platform data, not a
 * tenant's: every organization reads the same catalogue. A plan is never deleted, only made
 * inactive, because licenses keep pointing at the plan they were granted from. Platform-wide: read
 * and written as the connection owner only. RLS is on with no policy, so code running under a tenant
 * (`withTenant`) can't read or change prices and entitlements.
 */
export const licensePlans = pgTable(
  'license_plans',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    tier: licenseTierEnum('tier').notNull(),
    name: text('name').notNull(),
    /** One month, an integer in VND: an order costs this times the months bought. */
    monthlyPriceVnd: integer('monthly_price_vnd').notNull(),
    /**
     * The monthly price the console shows, when it isn't the one charged (2026-12-20, Khánh: the
     * plans charge a token amount while the console shows the list price). Null: show the real one.
     */
    listPriceVnd: integer('list_price_vnd'),
    /** The terms it is sold for, in months; empty for a plan that runs `durationDays` instead. */
    termMonthsAllowed: integer('term_months_allowed')
      .array()
      .notNull()
      .default(sql`'{}'::integer[]`),
    /** A fixed length in days (the trial), instead of months. */
    durationDays: integer('duration_days'),
    entitlements: jsonb('entitlements').$type<LicenseEntitlements>().notNull(),
    /** Offered to Owners. The trial and contract plans are granted, not bought. */
    purchasable: boolean('purchasable').default(true).notNull(),
    active: boolean('active').default(true).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    check('license_plans_price_not_negative', sql`${t.monthlyPriceVnd} >= 0`),
    check('license_plans_list_price_not_negative', sql`${t.listPriceVnd} is null or ${t.listPriceVnd} >= 0`),
    check('license_plans_duration_positive', sql`${t.durationDays} is null or ${t.durationDays} > 0`),
  ],
).enableRLS();

/**
 * LICENSE: what one organization may use, from `starts_at` to `ends_at` (OCT-329). The plan's
 * entitlements are copied in when it is created, so editing a plan never changes a license already
 * granted. Its state (ACTIVE, GRACE, EXPIRED) is worked out from the dates, never stored. An
 * organization keeps every license it had; the current one is the latest that has started and
 * wasn't replaced. An upgrade replaces the license in force and any queued after it
 * (`replaced_by_license_id`), so they are kept as history but never read as current again.
 */
export const licenses = pgTable(
  'licenses',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    organizationId: uuid('organization_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    planId: uuid('plan_id')
      .notNull()
      .references(() => licensePlans.id),
    tier: licenseTierEnum('tier').notNull(),
    planName: text('plan_name').notNull(),
    entitlements: jsonb('entitlements').$type<LicenseEntitlements>().notNull(),
    /** The plan's monthly price when the license was granted: what its days left are worth on an upgrade. */
    monthlyPriceVnd: integer('monthly_price_vnd').notNull(),
    source: licenseSourceEnum('source').notNull(),
    startsAt: timestamp('starts_at', { withTimezone: true }).notNull(),
    endsAt: timestamp('ends_at', { withTimezone: true }).notNull(),
    /** The last `license.expiry_notice` stage sent; only moves forward, so a stage is sent once. */
    expiryNoticeStage: licenseExpiryStageEnum('expiry_notice_stage'),
    /** The upgrade that took this license's place; set, the license is history only. */
    replacedByLicenseId: uuid('replaced_by_license_id').references((): AnyPgColumn => licenses.id),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    index('licenses_organization_starts_idx').on(t.organizationId, t.startsAt),
    check('licenses_ends_after_start', sql`${t.endsAt} > ${t.startsAt}`),
    check('licenses_price_not_negative', sql`${t.monthlyPriceVnd} >= 0`),
    pgPolicy('tenant_isolation_licenses', {
      for: 'all',
      to: authenticatedRole,
      using: sql`${t.organizationId}::text = coalesce(current_setting('app.current_tenant_id', true), (current_setting('request.jwt.claims', true)::jsonb ->> 'tenant_id'))`,
    }),
  ],
);

/**
 * LICENSE USAGE: the transactions counted against one license month (OCT-329). A transaction takes
 * one when it is accepted, in the same transaction, with a conditional update that stops at 110% of
 * `transactionsMonthly`, so concurrent accepts can't overshoot; one that ends FAILED gives it back.
 * `warned_80_at` and `warned_100_at` make each warning go out once per month. The refusal counts
 * (OCT-346) are the requests refused with 402 that month, written after the refused request rolled
 * back: `refused_transactions` turned a transaction away (110% of the limit, or an expired license),
 * `refused_resources` refused one more member, API key or team member. A refusal alone creates the
 * month's row, with no transactions; an expired license keeps counting on its last month.
 */
export const licenseUsage = pgTable(
  'license_usage',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    organizationId: uuid('organization_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    licenseId: uuid('license_id')
      .notNull()
      .references(() => licenses.id, { onDelete: 'cascade' }),
    periodStart: timestamp('period_start', { withTimezone: true }).notNull(),
    periodEnd: timestamp('period_end', { withTimezone: true }).notNull(),
    transactions: integer('transactions').default(0).notNull(),
    warned80At: timestamp('warned_80_at', { withTimezone: true }),
    warned100At: timestamp('warned_100_at', { withTimezone: true }),
    refusedTransactions: integer('refused_transactions').default(0).notNull(),
    refusedResources: integer('refused_resources').default(0).notNull(),
    lastRefusedAt: timestamp('last_refused_at', { withTimezone: true }),
    /**
     * AI assistant tokens (input and output) used this month, added after each turn
     * (`assistantTokensMonthly`, 2026-12-20). A turn starts only while it is under the limit, so the
     * last turn can take it past; `assistant_warned_*` send each warning once a month.
     */
    assistantTokens: bigint('assistant_tokens', { mode: 'number' }).default(0).notNull(),
    assistantWarned80At: timestamp('assistant_warned_80_at', { withTimezone: true }),
    assistantWarned100At: timestamp('assistant_warned_100_at', { withTimezone: true }),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex('license_usage_license_period_idx').on(t.licenseId, t.periodStart),
    check('license_usage_transactions_not_negative', sql`${t.transactions} >= 0`),
    check('license_usage_assistant_tokens_not_negative', sql`${t.assistantTokens} >= 0`),
    pgPolicy('tenant_isolation_license_usage', {
      for: 'all',
      to: authenticatedRole,
      using: sql`${t.organizationId}::text = coalesce(current_setting('app.current_tenant_id', true), (current_setting('request.jwt.claims', true)::jsonb ->> 'tenant_id'))`,
    }),
  ],
);

export const licenseOrderStatusEnum = pgEnum('license_order_status', ['PENDING', 'PAID', 'CANCELED']);

/**
 * LICENSE ORDER: an Owner's order to buy or renew a license, paid by bank transfer (OCT-330). The
 * amount is the plan's monthly price times the term, worked out on the server. `payment_code` is
 * what the transfer content carries, so a payment finds its order. `EXPIRED` isn't stored: it is a
 * PENDING order past `expires_at`.
 */
export const licenseOrders = pgTable(
  'license_orders',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    organizationId: uuid('organization_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    planId: uuid('plan_id')
      .notNull()
      .references(() => licensePlans.id),
    tier: licenseTierEnum('tier').notNull(),
    planName: text('plan_name').notNull(),
    termMonths: integer('term_months').notNull(),
    amountVnd: integer('amount_vnd').notNull(),
    /** The plan as it was when the order was placed: what a payment grants, whatever the plan becomes. */
    monthlyPriceVnd: integer('monthly_price_vnd').notNull(),
    entitlements: jsonb('entitlements').$type<LicenseEntitlements>().notNull(),
    paymentCode: text('payment_code').notNull(),
    status: licenseOrderStatusEnum('status').default('PENDING').notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    createdById: uuid('created_by_id').references(() => systemUsers.id, { onDelete: 'set null' }),
    paidAt: timestamp('paid_at', { withTimezone: true }),
    /** The license the payment granted (part 2). */
    licenseId: uuid('license_id').references(() => licenses.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex('license_orders_payment_code_idx').on(t.paymentCode),
    index('license_orders_organization_created_idx').on(t.organizationId, t.createdAt),
    check('license_orders_amount_positive', sql`${t.amountVnd} > 0`),
    check('license_orders_term_positive', sql`${t.termMonths} > 0`),
    pgPolicy('tenant_isolation_license_orders', {
      for: 'all',
      to: authenticatedRole,
      using: sql`${t.organizationId}::text = coalesce(current_setting('app.current_tenant_id', true), (current_setting('request.jwt.claims', true)::jsonb ->> 'tenant_id'))`,
    }),
  ],
);

export const paymentTransferStatusEnum = pgEnum('payment_transfer_status', [
  'RECEIVED',
  'MATCHED',
  'UNMATCHED',
  'IGNORED',
  'REFUNDED',
]);
export const paymentTransferSourceEnum = pgEnum('payment_transfer_source', ['WEBHOOK', 'RECONCILE']);

/**
 * PAYMENT TRANSFER: a bank transfer SePay reported (OCT-330), by webhook (part 2) or found by the
 * daily reconciliation (part 3). Recorded once, then processed by `PaymentTransferWorker`: RECEIVED
 * is the queue. The webhook and SePay's API name a transfer with different ids (a number, a UUID),
 * so either may be missing; the bank's reference tells a transfer recorded both ways. Platform data, not
 * a tenant's (a transfer with a wrong code belongs to no organization): RLS on, no policy, read and
 * written as the connection owner only.
 */
export const paymentTransfers = pgTable(
  'payment_transfers',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    /** SePay's webhook id: the same on every retry, so a resent webhook is recorded once. */
    sepayId: bigint('sepay_id', { mode: 'number' }),
    /** SePay's API id (a UUID), for a transfer the reconciliation found. */
    sepayTransactionId: text('sepay_transaction_id'),
    source: paymentTransferSourceEnum('source').notNull(),
    gateway: text('gateway').notNull(),
    accountNumber: text('account_number').notNull(),
    transferType: text('transfer_type').notNull(),
    amountVnd: bigint('amount_vnd', { mode: 'number' }).notNull(),
    /** SePay's payment code, or the one found in `content`; null when there is none. */
    code: text('code'),
    content: text('content').notNull(),
    referenceCode: text('reference_code'),
    transactionAt: timestamp('transaction_at', { withTimezone: true }).notNull(),
    /** The payload exactly as SePay sent it. */
    raw: jsonb('raw').$type<Record<string, unknown>>().notNull(),
    status: paymentTransferStatusEnum('status').default('RECEIVED').notNull(),
    reason: text('reason'),
    organizationId: uuid('organization_id').references(() => organizations.id, { onDelete: 'set null' }),
    orderId: uuid('order_id').references(() => licenseOrders.id, { onDelete: 'set null' }),
    overpaidVnd: bigint('overpaid_vnd', { mode: 'number' }).default(0).notNull(),
    /** What a System Admin recorded as sent back (part 3). */
    refundedVnd: bigint('refunded_vnd', { mode: 'number' }).default(0).notNull(),
    receivedAt: timestamp('received_at', { withTimezone: true }).defaultNow().notNull(),
    processedAt: timestamp('processed_at', { withTimezone: true }),
  },
  (t) => [
    uniqueIndex('payment_transfers_sepay_id_idx').on(t.sepayId),
    uniqueIndex('payment_transfers_sepay_transaction_id_idx').on(t.sepayTransactionId),
    // The same transfer from the webhook and from reconciliation: the bank's reference. Unique, so two
    // that record it at the same moment can't both get in.
    uniqueIndex('payment_transfers_reference_idx')
      .on(t.accountNumber, t.transferType, t.amountVnd, t.referenceCode)
      .where(sql`${t.referenceCode} is not null`),
    check('payment_transfers_has_sepay_id', sql`${t.sepayId} is not null or ${t.sepayTransactionId} is not null`),
    check('payment_transfers_refund_not_negative', sql`${t.refundedVnd} >= 0`),
    index('payment_transfers_received_idx')
      .on(t.receivedAt)
      .where(sql`${t.status} = 'RECEIVED'`),
    index('payment_transfers_order_idx').on(t.orderId),
  ],
).enableRLS();

export const paymentTransferActionEnum = pgEnum('payment_transfer_action', ['PAY', 'REFUND', 'IGNORE']);

/**
 * PAYMENT TRANSFER ACTION: what a System Admin did to a transfer (OCT-330 part 3), with the reason
 * they gave. Only ever inserted, so it is the record of every decision, also for a transfer with no
 * organization (which `audit_log` can't hold). Platform data like `payment_transfers`.
 */
export const paymentTransferActions = pgTable(
  'payment_transfer_actions',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    transferId: uuid('transfer_id')
      .notNull()
      .references(() => paymentTransfers.id, { onDelete: 'cascade' }),
    action: paymentTransferActionEnum('action').notNull(),
    reason: text('reason').notNull(),
    amountVnd: bigint('amount_vnd', { mode: 'number' }),
    orderId: uuid('order_id').references(() => licenseOrders.id, { onDelete: 'set null' }),
    bankReference: text('bank_reference'),
    actorId: uuid('actor_id').references(() => systemUsers.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [index('payment_transfer_actions_transfer_idx').on(t.transferId, t.createdAt)],
).enableRLS();
