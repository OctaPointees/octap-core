import { sql } from 'drizzle-orm';
import {
  bigint,
  boolean,
  check,
  index,
  integer,
  jsonb,
  pgPolicy,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uuid,
} from 'drizzle-orm/pg-core';
import { authenticatedRole } from 'drizzle-orm/supabase';
import { organizations } from './organizations.schema.js';

const tenant = (organizationId: unknown) =>
  sql`${organizationId}::text = coalesce(current_setting('app.current_tenant_id', true), (current_setting('request.jwt.claims', true)::jsonb ->> 'tenant_id'))`;

/**
 * ASSISTANT CHATS: the dashboard assistant's saved chats, one row per chat, owned by one user in one
 * organization. Only that user reads or changes it (`AssistantChatsRepository` always filters by the
 * user as well as the organization the RLS context sets).
 *
 * `turns` is the console's own record of the chat (`AssistantChatTurn[]`), kept as sent after a shape
 * and size check. It holds what the assistant answered, which can name members and their balances.
 */
export const assistantChats = pgTable(
  'assistant_chats',
  {
    organizationId: uuid('organization_id')
      .notNull()
      .references(() => organizations.id),
    /** The `system_users` id the chat belongs to. */
    userId: uuid('user_id').notNull(),
    /** Picked by the console. */
    chatId: uuid('chat_id').notNull(),
    title: text('title').notNull(),
    archived: boolean('archived').default(false).notNull(),
    turns: jsonb('turns').$type<unknown[]>().notNull(),
    turnCount: integer('turn_count').notNull(),
    /** The console's times, epoch ms: when the chat started and when a question was last asked. */
    createdAtMs: bigint('created_at_ms', { mode: 'number' }).notNull(),
    updatedAtMs: bigint('updated_at_ms', { mode: 'number' }).notNull(),
    /** Core's own time of the last save. */
    savedAt: timestamp('saved_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    primaryKey({ name: 'assistant_chats_pk', columns: [t.organizationId, t.userId, t.chatId] }),
    index('assistant_chats_owner_updated_idx').on(t.organizationId, t.userId, t.updatedAtMs, t.chatId),
    check('assistant_chats_turn_count', sql`${t.turnCount} >= 0`),
    pgPolicy('tenant_read_assistant_chats', { for: 'select', to: authenticatedRole, using: tenant(t.organizationId) }),
    pgPolicy('tenant_insert_assistant_chats', {
      for: 'insert',
      to: authenticatedRole,
      withCheck: tenant(t.organizationId),
    }),
    pgPolicy('tenant_update_assistant_chats', {
      for: 'update',
      to: authenticatedRole,
      using: tenant(t.organizationId),
      withCheck: tenant(t.organizationId),
    }),
    pgPolicy('tenant_delete_assistant_chats', {
      for: 'delete',
      to: authenticatedRole,
      using: tenant(t.organizationId),
    }),
  ],
);
