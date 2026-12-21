import { sql } from 'drizzle-orm';
import { check, index, integer, pgEnum, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core';
import { invitations } from './auth.schema.js';
import { organizations } from './organizations.schema.js';

export const outboundEmailStatusEnum = pgEnum('outbound_email_status', ['PENDING', 'SENDING', 'SENT', 'FAILED']);

/**
 * OUTBOUND EMAILS: email Core sends that can wait and be retried (an invitation today), unlike a
 * one-time code, which is sent within its request or not at all. The API queues the row in the same
 * transaction as what it is about and tries it at once; the worker (`OutboundEmailWorker`) sends
 * what is still due, with growing waits, until `FAILED`. The text can hold a one-time link, so it is
 * kept encrypted (`OUTBOUND_EMAIL_KEY`, AES-256-GCM, the row id as AAD) and cleared once sent or
 * given up, and so is its HTML when it has one (an invitation). Platform-wide: RLS on with no policy.
 */
export const outboundEmails = pgTable(
  'outbound_emails',
  {
    id: uuid('id').primaryKey(),
    organizationId: uuid('organization_id').references(() => organizations.id, { onDelete: 'cascade' }),
    /** The invitation this email delivers, when it is one. */
    invitationId: uuid('invitation_id').references(() => invitations.id, { onDelete: 'cascade' }),
    toAddress: text('to_address').notNull(),
    subject: text('subject').notNull(),
    /** base64 of iv (12) + tag (16) + the encrypted text; null once sent or given up. */
    sealedText: text('sealed_text'),
    /** The HTML part, sealed the same way (its own AAD); null for a text-only email, and once done. */
    sealedHtml: text('sealed_html'),
    status: outboundEmailStatusEnum('status').default('PENDING').notNull(),
    attempts: integer('attempts').default(0).notNull(),
    nextAttemptAt: timestamp('next_attempt_at', { withTimezone: true }).defaultNow().notNull(),
    /** Why the last try failed: the SMTP server's answer, never the email's text. */
    lastError: text('last_error'),
    sentAt: timestamp('sent_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    index('outbound_emails_due_idx').on(t.status, t.nextAttemptAt),
    index('outbound_emails_invitation_idx').on(t.invitationId, t.createdAt),
    check('outbound_emails_attempts_not_negative', sql`${t.attempts} >= 0`),
  ],
).enableRLS();
