import { sql } from 'drizzle-orm';
import { boolean, check, index, integer, pgPolicy, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core';
import { authenticatedRole } from 'drizzle-orm/supabase';
import { organizations } from './organizations.schema.js';

const tenant = (organizationId: unknown) =>
  sql`${organizationId}::text = coalesce(current_setting('app.current_tenant_id', true), (current_setting('request.jwt.claims', true)::jsonb ->> 'tenant_id'))`;

/**
 * ASSISTANT TURN USAGE: one row per dashboard assistant turn that reached the model, with the token
 * counts the provider reported, summed over the turn's model calls. `AssistantService` writes it when
 * the turn ends. Append-only: the tenant role may insert and read, never change or delete.
 *
 * No message text, tool arguments or results: counts, the model and how the turn ended only.
 */
export const assistantTurnUsage = pgTable(
  'assistant_turn_usage',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    organizationId: uuid('organization_id')
      .notNull()
      .references(() => organizations.id),
    /** The `system_users` id who asked. An id only: the read resolves a name. */
    userId: uuid('user_id').notNull(),
    persona: text('persona').notNull(),
    /** The turn's id, as in the `assistant.turn` log line. */
    requestId: uuid('request_id').notNull().unique(),
    /** The provider's model id. */
    model: text('model').notNull(),
    outcome: text('outcome').notNull(),
    inputTokens: integer('input_tokens').notNull(),
    outputTokens: integer('output_tokens').notNull(),
    cacheReadTokens: integer('cache_read_tokens').notNull(),
    modelCalls: integer('model_calls').notNull(),
    /** A model call was cut off before the provider reported its final usage: the counts are short. */
    partial: boolean('partial').default(false).notNull(),
    toolCalls: integer('tool_calls').notNull(),
    occurredAt: timestamp('occurred_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    index('assistant_turn_usage_org_occurred_idx').on(t.organizationId, t.occurredAt),
    index('assistant_turn_usage_org_user_idx').on(t.organizationId, t.userId, t.occurredAt),
    check('assistant_turn_usage_persona', sql`${t.persona} in ('BUSINESS_OWNER', 'BUSINESS_DEVELOPER')`),
    check(
      'assistant_turn_usage_outcome',
      sql`${t.outcome} in ('complete', 'tool_limit', 'length', 'refused', 'error', 'aborted')`,
    ),
    check(
      'assistant_turn_usage_counts',
      sql`${t.inputTokens} >= 0 and ${t.outputTokens} >= 0 and ${t.cacheReadTokens} >= 0 and ${t.modelCalls} >= 0 and ${t.toolCalls} >= 0`,
    ),
    pgPolicy('tenant_read_assistant_turn_usage', {
      for: 'select',
      to: authenticatedRole,
      using: tenant(t.organizationId),
    }),
    pgPolicy('tenant_insert_assistant_turn_usage', {
      for: 'insert',
      to: authenticatedRole,
      withCheck: tenant(t.organizationId),
    }),
  ],
);
