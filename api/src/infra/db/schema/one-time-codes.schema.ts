import { sql } from 'drizzle-orm';
import { boolean, check, index, integer, pgEnum, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core';

export const oneTimeCodeChannelEnum = pgEnum('one_time_code_channel', ['SMS', 'EMAIL']);

/**
 * ONE-TIME CODES (OCT-423): a 6-digit code sent to a phone number or an email address, for a purpose
 * (`TEST`, `PHONE_VERIFY`). Only an HMAC of the code is kept. A code is used once, works for 5
 * minutes and takes 5 wrong tries; a newer code for the same channel, destination and purpose
 * replaces it. Platform-wide, not a tenant's: RLS is on with no policy, so code running under a
 * tenant can't read it. Rows are deleted a day after they were sent (`OneTimeCodeRetentionWorker`).
 */
export const oneTimeCodes = pgTable(
  'one_time_codes',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    channel: oneTimeCodeChannelEnum('channel').notNull(),
    /** A phone number as `+84…`, or a lowercased email address. */
    destination: text('destination').notNull(),
    purpose: text('purpose').notNull(),
    codeHash: text('code_hash').notNull(),
    attempts: integer('attempts').default(0).notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    consumedAt: timestamp('consumed_at', { withTimezone: true }),
    replacedAt: timestamp('replaced_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    index('one_time_codes_destination_idx').on(t.channel, t.destination, t.purpose, t.createdAt),
    index('one_time_codes_created_idx').on(t.createdAt),
    check('one_time_codes_attempts_not_negative', sql`${t.attempts} >= 0`),
  ],
).enableRLS();

/**
 * TEST MESSAGES (OCT-423): each code's message with its plain code, for a System Admin to read on dev
 * and staging: what mock delivery keeps instead of sending, and, since 2026-12-20, a copy of each code
 * really emailed (`emailed`). Never written on mainnet: Core refuses mock delivery there and keeps
 * no copy of an email. Deleted with their code.
 */
export const testMessages = pgTable(
  'test_messages',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    oneTimeCodeId: uuid('one_time_code_id')
      .notNull()
      .references(() => oneTimeCodes.id, { onDelete: 'cascade' }),
    body: text('body').notNull(),
    code: text('code').notNull(),
    /** The code was really emailed too; this is a copy. False: kept instead of sending. */
    emailed: boolean('emailed').default(false).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    index('test_messages_created_idx').on(t.createdAt, t.id),
    index('test_messages_code_idx').on(t.oneTimeCodeId),
  ],
).enableRLS();
