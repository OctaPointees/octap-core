import { bigint, pgTable, timestamp, unique, uuid } from 'drizzle-orm/pg-core';
import { systemUsers } from './auth.schema.js';
import { organizations } from './organizations.schema.js';

/**
 * NOTIFICATION READ MARK (OCT-30): how far a user has read a notification feed, by the outbox's
 * `sequence`, and where their feed starts. One row per user and feed: an organization's console
 * feed, or the platform feed (`organization_id` null, for a System Admin). Notifications newer than
 * the mark are unread. Open items never use it: they leave only when resolved. One mark per feed,
 * not one row per notification, so there is no "read this one but not that one".
 *
 * RLS on with no policy: read and written as the connection owner, after the caller's access check.
 */
export const notificationReadMarks = pgTable(
  'notification_read_marks',
  {
    systemUserId: uuid('system_user_id')
      .notNull()
      .references(() => systemUsers.id, { onDelete: 'cascade' }),
    organizationId: uuid('organization_id').references(() => organizations.id, { onDelete: 'cascade' }),
    lastReadSequence: bigint('last_read_sequence', { mode: 'number' }).default(0).notNull(),
    /**
     * The latest event when the user first looked at the feed: its main view starts after it, and
     * older events are shown only when asked for (`earlier`). Set once.
     */
    startSequence: bigint('start_sequence', { mode: 'number' }).default(0).notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [unique('notification_read_marks_user_feed_key').on(t.systemUserId, t.organizationId).nullsNotDistinct()],
).enableRLS();
