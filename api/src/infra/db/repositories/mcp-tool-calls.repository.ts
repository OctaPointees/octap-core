import { Inject, Injectable } from '@nestjs/common';
import { and, desc, eq, gte, inArray, lt, sql } from 'drizzle-orm';
import type { McpToolCallOutcome } from '@octap/contracts';
import { DRIZZLE_DB, type DrizzleDb } from '../postgres.provider.js';
import { mcpToolCalls } from '../schema/mcp-tool-calls.schema.js';
import { systemUsers } from '../schema/auth.schema.js';
import { asOwnRole, withTenant } from '../rls.js';

export type McpToolCall = typeof mcpToolCalls.$inferSelect;
export type NewMcpToolCall = Omit<typeof mcpToolCalls.$inferInsert, 'id' | 'sequence' | 'occurredAt'>;

/** Already validated by `McpToolCallsService`. */
export interface McpToolCallQuery {
  from?: Date;
  to?: Date;
  userId?: string;
  tool?: string;
  outcome?: McpToolCallOutcome;
}

export type McpToolCallRow = McpToolCall & { userLabel: string | null };

/** The request reports the first failure of a call recorded as a success. */
const failing = sql`(${mcpToolCalls.outcome} = 'SUCCESS' and excluded.outcome <> 'SUCCESS')`;
/** The request brings write fields the row doesn't have yet. */
const filling = sql`((${mcpToolCalls.targetType} is null and excluded.target_type is not null)
  or (${mcpToolCalls.targetId} is null and excluded.target_id is not null)
  or (${mcpToolCalls.confirmationId} is null and excluded.confirmation_id is not null)
  or (${mcpToolCalls.idempotencyKey} is null and excluded.idempotency_key is not null))`;

/**
 * MCP tool calls (OCT-296). `record` and the read run under the organization's RLS context; the
 * retention sweep (`deleteExpired`) trims every organization at once, as the owner role.
 */
@Injectable()
export class McpToolCallsRepository {
  constructor(@Inject(DRIZZLE_DB) private readonly db: DrizzleDb) {}

  /**
   * Records one request of a call. The call's first request inserts its row. A later one changes it
   * only to report a failure on a call recorded as a success (the first failure is the one kept), or
   * to set write fields the row doesn't have yet (`confirm_change` reads the change, then makes it),
   * as the table's trigger also requires. Each request adds its own time to `duration_ms`.
   */
  async record(entry: NewMcpToolCall): Promise<void> {
    await withTenant(this.db, entry.organizationId, (tx) =>
      tx
        .insert(mcpToolCalls)
        .values(entry)
        .onConflictDoUpdate({
          target: [mcpToolCalls.organizationId, mcpToolCalls.userId, mcpToolCalls.callId, mcpToolCalls.tool],
          set: {
            outcome: sql`case when ${failing} then excluded.outcome else ${mcpToolCalls.outcome} end`,
            httpStatus: sql`case when ${failing} then excluded.http_status else ${mcpToolCalls.httpStatus} end`,
            requestId: sql`case when ${failing} then excluded.request_id else ${mcpToolCalls.requestId} end`,
            targetType: sql`coalesce(${mcpToolCalls.targetType}, excluded.target_type)`,
            targetId: sql`coalesce(${mcpToolCalls.targetId}, excluded.target_id)`,
            confirmationId: sql`coalesce(${mcpToolCalls.confirmationId}, excluded.confirmation_id)`,
            idempotencyKey: sql`coalesce(${mcpToolCalls.idempotencyKey}, excluded.idempotency_key)`,
            durationMs: sql`${mcpToolCalls.durationMs} + excluded.duration_ms`,
          },
          setWhere: sql`${failing} or ${filling} or excluded.duration_ms > 0`,
        }),
    );
  }

  /**
   * Newest first. `cursor` is the last row's id, opaque like the audit log's: `sequence` is shared
   * by every organization. `null` for a cursor outside this organization.
   */
  async page(tx: DrizzleDb, organizationId: string, query: McpToolCallQuery, limit: number, cursor?: string) {
    return withTenant(tx, organizationId, async (db) => {
      let before: number | undefined;
      if (cursor !== undefined) {
        const [anchor] = await db
          .select({ sequence: mcpToolCalls.sequence })
          .from(mcpToolCalls)
          .where(and(eq(mcpToolCalls.organizationId, organizationId), eq(mcpToolCalls.id, cursor)));
        if (!anchor) return null;
        before = anchor.sequence;
      }
      const rows = await db
        .select()
        .from(mcpToolCalls)
        .where(
          and(
            eq(mcpToolCalls.organizationId, organizationId),
            query.from ? gte(mcpToolCalls.occurredAt, query.from) : undefined,
            query.to ? lt(mcpToolCalls.occurredAt, query.to) : undefined,
            query.userId ? eq(mcpToolCalls.userId, query.userId) : undefined,
            query.tool ? eq(mcpToolCalls.tool, query.tool) : undefined,
            query.outcome ? eq(mcpToolCalls.outcome, query.outcome) : undefined,
            before !== undefined ? lt(mcpToolCalls.sequence, before) : undefined,
          ),
        )
        .orderBy(desc(mcpToolCalls.sequence))
        .limit(limit + 1);
      const more = rows.length > limit;
      if (more) rows.pop();
      return { rows: await this.labelled(db, rows), nextCursor: more ? rows.at(-1)!.id : null };
    });
  }

  /** Deletes up to `limit` rows recorded before `before`; returns how many. */
  async deleteExpired(before: Date, limit: number): Promise<number> {
    const doomed = this.db
      .select({ id: mcpToolCalls.id })
      .from(mcpToolCalls)
      .where(lt(mcpToolCalls.occurredAt, before))
      .limit(limit);
    const deleted = await this.db
      .delete(mcpToolCalls)
      .where(inArray(mcpToolCalls.id, doomed))
      .returning({ id: mcpToolCalls.id });
    return deleted.length;
  }

  /** Each user's name or email as it is now, read like the audit log's labels (`AuditRepository`). */
  private async labelled(db: DrizzleDb, rows: McpToolCall[]): Promise<McpToolCallRow[]> {
    const userIds = [...new Set(rows.map((row) => row.userId))];
    const users = userIds.length
      ? await asOwnRole(db, (own) =>
          own
            .select({ id: systemUsers.id, fullName: systemUsers.fullName, email: systemUsers.email })
            .from(systemUsers)
            .where(inArray(systemUsers.id, userIds)),
        )
      : [];
    const labels = new Map(users.map((user) => [user.id, user.fullName || user.email]));
    return rows.map((row) => ({ ...row, userLabel: labels.get(row.userId) ?? null }));
  }
}
