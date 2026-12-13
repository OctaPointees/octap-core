import { sql } from 'drizzle-orm';
import {
  bigint,
  check,
  index,
  integer,
  pgPolicy,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import { authenticatedRole } from 'drizzle-orm/supabase';
import { organizations } from './organizations.schema.js';
import { organizationCustomers } from './members.schema.js';

/** What the customer's account did without OctaP preparing it. */
export type UnrecognisedActivityKind = 'SPEND' | 'CLAIM' | 'USE';
/** Where OctaP's refund of it stands. */
export type UnrecognisedRefundStatus = 'PENDING' | 'DONE' | 'FAILED';

/**
 * A spend, voucher claim or voucher use on a customer's account that OctaP never prepared (T-L2):
 * the customer signed it, but not through OctaP, so no OctaP record was made before it was sent.
 * The indexer records one row per on-chain event, in the same transaction as its page, and the
 * refund worker gives back what was taken: the points (SPEND, CLAIM) or a replacement voucher (USE).
 */
export const unrecognisedActivities = pgTable(
  'unrecognised_activities',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    organizationId: uuid('organization_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    organizationCustomerId: uuid('organization_customer_id')
      .notNull()
      .references(() => organizationCustomers.id, { onDelete: 'cascade' }),
    kind: text('kind').$type<UnrecognisedActivityKind>().notNull(),
    /** The on-chain transaction and the event's place in it: one row per event. */
    digest: text('digest').notNull(),
    eventIndex: integer('event_index').notNull(),
    /** The redemption's or voucher copy's on-chain reference, as the event carried it. */
    reference: text('reference').notNull(),
    /** Points taken (SPEND, CLAIM); 0 for a USE. */
    pointsAmount: bigint('points_amount', { mode: 'number' }).notNull(),
    /** The customer's voucher copy that was used (USE). */
    voucherOwnershipId: uuid('voucher_ownership_id'),
    /** Who signed it: the customer's own address. */
    sender: text('sender').notNull(),
    /**
     * Who paid its gas, read from the transaction itself: the address a System Admin follows up.
     * The sender when nobody sponsored it; null only if the transaction couldn't name one.
     */
    gasOwner: text('gas_owner'),
    /** The −N history line recorded when it was found (SPEND, CLAIM). */
    takenTransactionId: uuid('taken_transaction_id'),
    refundStatus: text('refund_status').$type<UnrecognisedRefundStatus>().default('PENDING').notNull(),
    refundAttempts: integer('refund_attempts').default(0).notNull(),
    /** When the worker may try (again); also its lease while it works on the row. */
    refundNextAttemptAt: timestamp('refund_next_attempt_at', { withTimezone: true }).defaultNow().notNull(),
    refundError: text('refund_error'),
    /** OctaP's refund transaction; null when the chain showed it was already refunded. */
    refundDigest: text('refund_digest'),
    /** The +N history line (SPEND, CLAIM). */
    refundTransactionId: uuid('refund_transaction_id'),
    /** The replacement voucher copy (USE). */
    replacementOwnershipId: uuid('replacement_ownership_id'),
    refundedAt: timestamp('refunded_at', { withTimezone: true }),
    detectedAt: timestamp('detected_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex('unrecognised_activities_event_idx').on(t.digest, t.eventIndex),
    index('unrecognised_activities_refund_due_idx').on(t.refundStatus, t.refundNextAttemptAt),
    index('unrecognised_activities_org_idx').on(t.organizationId, t.detectedAt),
    check('unrecognised_activities_kind', sql`${t.kind} in ('SPEND', 'CLAIM', 'USE')`),
    check('unrecognised_activities_refund_status', sql`${t.refundStatus} in ('PENDING', 'DONE', 'FAILED')`),
    check('unrecognised_activities_use_has_voucher', sql`(${t.kind} = 'USE') = (${t.voucherOwnershipId} is not null)`),
    pgPolicy('tenant_can_view_own_unrecognised_activities', {
      for: 'select',
      to: authenticatedRole,
      using: sql`${t.organizationId}::text = coalesce(current_setting('app.current_tenant_id', true), (current_setting('request.jwt.claims', true)::jsonb ->> 'tenant_id'))`,
    }),
  ],
);
