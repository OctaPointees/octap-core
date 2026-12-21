import { sql } from 'drizzle-orm';
import { bigint, index, jsonb, pgPolicy, pgTable, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core';
import { authenticatedRole } from 'drizzle-orm/supabase';
import { organizations } from './organizations.schema.js';

/**
 * Durable operations, idempotency keys, and command status tracking.
 * Includes tenant isolation RLS policy.
 */
export const operations = pgTable(
  'operations',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    idempotencyKey: text('idempotency_key').notNull(),
    commandType: text('command_type').notNull(),
    /** An earn the budget can't cover waits as AWAITING_BUDGET (no digest, nothing sent) until a
     * top-up covers it (back to PENDING) or it fails (FAILED).
     * PENDING -> PROCESSING -> SUBMITTED | FAILED, or UNKNOWN if a worker died mid-PROCESSING
     * (see `recoverStaleProcessing`) or a submit's outcome was lost: never auto-retried — that
     * could create a second business effect — but settled by `suiTxDigest` (OCT-52's
     * `ChainOutcomeReconciler`). */
    status: text('status').notNull().default('PENDING'),
    payload: jsonb('payload').default({}),
    /** sha256 of `payload`'s canonical JSON (keys sorted, see `hashPayload`), so a replayed
     * idempotency key with a *different* payload is a conflict instead of silently returning (or
     * overwriting) the original. */
    payloadHash: text('payload_hash'),
    /** Recorded before the transaction is sent (OCT-52), so an outcome-unknown submit can still be
     * looked up by digest afterwards. Never set means nothing was ever sent for this command. */
    suiTxDigest: text('sui_tx_digest'),
    /** Last epoch `suiTxDigest` can execute in; past it, a digest the chain never saw can't land. */
    suiTxExpirationEpoch: bigint('sui_tx_expiration_epoch', { mode: 'bigint' }),
    errorMessage: text('error_message'),
    /** When OctaP first learned the chain executed it: set once, when it becomes SUBMITTED, and
     * never moved after (`updatedAt` is: a retry or a touch moves it). The time sealed evidence
     * files a voucher command under (OCT-77). */
    confirmedAt: timestamp('confirmed_at', { withTimezone: true }),
    /** When OctaP's confirmation box first asked Core to approve its bytes, to show the customer.
     * App time, like `updatedAt`, so the trace's timeline orders it with the other times. Customer-signed commands only; the trace's timeline reads it. */
    customerAskedAt: timestamp('customer_asked_at', { withTimezone: true }),
    /** When its digest was first recorded: the customer confirmed (a customer-signed command) or the
     * worker sent it. Set once, never moved, in app time; the trace's timeline reads it. */
    digestRecordedAt: timestamp('digest_recorded_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex('operations_tenant_idempotency_idx').on(t.tenantId, t.idempotencyKey),
    // `releaseAbandonedPosHolds` runs on every POS reserve and balance read: keep it off a full scan
    // of the tenant's history by indexing only commands that are still pending with nothing sent.
    index('operations_pending_unsent_idx')
      .on(t.tenantId, t.commandType, t.updatedAt)
      .where(sql`${t.status} = 'PENDING' and ${t.suiTxDigest} is null`),
    // A voucher copy's grant and use commands, found by the copy id their payload carries (the
    // copies page, the ledger evidence). A use of several copies (OCT-218) lists them instead.
    index('operations_voucher_copy_idx')
      .on(t.tenantId, sql`(${t.payload} ->> 'voucherOwnershipId')`)
      .where(sql`${t.commandType} in ('VOUCHER_GRANT', 'VOUCHER_USE_RESERVE')`),
    index('operations_voucher_copies_idx')
      .using('gin', sql`(${t.payload} -> 'voucherOwnershipIds')`)
      .where(sql`${t.commandType} = 'VOUCHER_USE_RESERVE'`),
    /** The voucher commands a sealed evidence period holds, by confirmation. */
    index('operations_tenant_confirmed_idx')
      .on(t.tenantId, t.confirmedAt)
      .where(sql`${t.confirmedAt} is not null`),
    /** Commands settled without a confirmation time, which the evidence sealer stamps (rare: a deploy rolling out). */
    index('operations_unconfirmed_idx')
      .on(t.id)
      .where(sql`${t.status} = 'SUBMITTED' and ${t.confirmedAt} is null`),
    /** Earns waiting for budget, oldest first: sent in the order they arrived. */
    index('operations_awaiting_budget_idx')
      .on(t.tenantId, t.createdAt)
      .where(sql`${t.status} = 'AWAITING_BUDGET'`),
    /** Trace by a Sui digest the chain has not confirmed yet (T-C4). */
    index('operations_tenant_digest_idx')
      .on(t.tenantId, t.suiTxDigest)
      .where(sql`${t.suiTxDigest} is not null`),
    pgPolicy('tenant_isolation_operations', {
      for: 'all',
      to: authenticatedRole,
      using: sql`${t.tenantId}::text = coalesce(current_setting('app.current_tenant_id', true), (current_setting('request.jwt.claims', true)::jsonb ->> 'tenant_id'))`,
    }),
  ],
);
