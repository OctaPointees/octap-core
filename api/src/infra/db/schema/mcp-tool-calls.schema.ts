import { sql } from 'drizzle-orm';
import {
  bigint,
  check,
  index,
  integer,
  pgEnum,
  pgPolicy,
  pgTable,
  text,
  timestamp,
  unique,
  uuid,
} from 'drizzle-orm/pg-core';
import { authenticatedRole } from 'drizzle-orm/supabase';
import { organizations } from './organizations.schema.js';

export const mcpToolCallOutcomeEnum = pgEnum('mcp_tool_call_outcome', ['SUCCESS', 'DENIED', 'ERROR']);

const tenant = (organizationId: unknown) =>
  sql`${organizationId}::text = coalesce(current_setting('app.current_tenant_id', true), (current_setting('request.jwt.claims', true)::jsonb ->> 'tenant_id'))`;

/**
 * MCP TOOL CALLS (OCT-296): one row per MCP tool call a signed-in user made, reads and writes. Core
 * writes it from the requests the MCP server makes with the user's MCP access token
 * (`McpToolCallRecorder`), before answering them, so the MCP process cannot leave a call out.
 *
 * A tool that makes several requests sends one call id on each, and they share this row (one per
 * call id and tool: a reused id under another tool name gets its own row). The first request inserts it, and a later failing one may turn a SUCCESS into DENIED or ERROR, once. A
 * trigger refuses every other change, and the tenant role may not delete. Rows are kept for
 * `MCP_TOOL_CALL_RETENTION_DAYS`, then deleted by `McpToolCallRetentionWorker` as the owner role.
 *
 * No member data, query text, arguments or results: the tool's name says what was read, the audit
 * log (same `request_id`) says what a write changed.
 */
export const mcpToolCalls = pgTable(
  'mcp_tool_calls',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    sequence: bigint('sequence', { mode: 'number' }).generatedAlwaysAsIdentity().notNull().unique(),
    organizationId: uuid('organization_id')
      .notNull()
      .references(() => organizations.id),
    /** The `system_users` id the token acts as. An id only: the read resolves a name. */
    userId: uuid('user_id').notNull(),
    /** The id the MCP server gave the call (`X-OctaP-MCP-Call`). */
    callId: uuid('call_id').notNull(),
    /** The MCP host's OAuth client id. */
    clientId: text('client_id').notNull(),
    persona: text('persona').notNull(),
    tool: text('tool').notNull(),
    outcome: mcpToolCallOutcomeEnum('outcome').notNull(),
    httpStatus: integer('http_status').notNull(),
    /** The correlation id (OCT-60) of the request the outcome comes from. */
    requestId: uuid('request_id'),
    /**
     * Confirmed writes only (OCT-314), each set once: what the call changed (the audit log's target
     * type, and the id from the route or the created target), the confirmation it used, and the
     * body's `idempotencyKey` when the route takes one. `McpToolCallInterceptor` fills them.
     */
    targetType: text('target_type'),
    targetId: text('target_id'),
    confirmationId: text('confirmation_id'),
    idempotencyKey: text('idempotency_key'),
    /**
     * Core's own time on the call, summed over its requests, in ms: from the guard to the answer. The
     * gaps between calls are the host and the model; compare `occurred_at` of consecutive calls.
     */
    durationMs: integer('duration_ms').default(0).notNull(),
    occurredAt: timestamp('occurred_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    // Per user: another user's request reusing a call id makes its own row, never touches this one.
    unique('mcp_tool_calls_call_unique').on(t.organizationId, t.userId, t.callId, t.tool),
    index('mcp_tool_calls_org_sequence_idx').on(t.organizationId, t.sequence),
    index('mcp_tool_calls_org_occurred_idx').on(t.organizationId, t.occurredAt, t.sequence),
    index('mcp_tool_calls_org_user_idx').on(t.organizationId, t.userId, t.occurredAt),
    index('mcp_tool_calls_occurred_idx').on(t.occurredAt),
    check('mcp_tool_calls_persona', sql`${t.persona} in ('BUSINESS_OWNER', 'BUSINESS_DEVELOPER')`),
    pgPolicy('tenant_read_mcp_tool_calls', { for: 'select', to: authenticatedRole, using: tenant(t.organizationId) }),
    pgPolicy('tenant_insert_mcp_tool_calls', {
      for: 'insert',
      to: authenticatedRole,
      withCheck: tenant(t.organizationId),
    }),
    pgPolicy('tenant_update_mcp_tool_calls', {
      for: 'update',
      to: authenticatedRole,
      using: tenant(t.organizationId),
      withCheck: tenant(t.organizationId),
    }),
  ],
);
