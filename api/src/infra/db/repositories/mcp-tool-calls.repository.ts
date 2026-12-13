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

interface Counts {
  total: number;
  success: number;
  denied: number;
  error: number;
}

export interface McpToolCallSummaryRows {
  totals: Counts;
  days: Array<Counts & { day: string }>;
  tools: Array<Counts & { tool: string }>;
  users: Array<Counts & { id: string; label: string | null }>;
}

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

  /**
   * Counts by outcome over `[from, to)` (OCT-437): in all, per UTC day, per tool (the 10 most used)
   * and per user, each user labelled like `page`'s rows.
   */
  async summary(tx: DrizzleDb, organizationId: string, from: Date, to: Date): Promise<McpToolCallSummaryRows> {
    return withTenant(tx, organizationId, async (db) => {
      const where = and(
        eq(mcpToolCalls.organizationId, organizationId),
        gte(mcpToolCalls.occurredAt, from),
        lt(mcpToolCalls.occurredAt, to),
      );
      const counts = {
        total: sql<number>`count(*)::int`,
        success: sql<number>`(count(*) filter (where ${mcpToolCalls.outcome} = 'SUCCESS'))::int`,
        denied: sql<number>`(count(*) filter (where ${mcpToolCalls.outcome} = 'DENIED'))::int`,
        error: sql<number>`(count(*) filter (where ${mcpToolCalls.outcome} = 'ERROR'))::int`,
      };
      const day = sql<string>`to_char(${mcpToolCalls.occurredAt} at time zone 'UTC', 'YYYY-MM-DD')`;
      const [totals] = await db.select(counts).from(mcpToolCalls).where(where);
      const days = await db
        .select({ day, ...counts })
        .from(mcpToolCalls)
        .where(where)
        .groupBy(day)
        .orderBy(day);
      const tools = await db
        .select({ tool: mcpToolCalls.tool, ...counts })
        .from(mcpToolCalls)
        .where(where)
        .groupBy(mcpToolCalls.tool)
        .orderBy(desc(sql`count(*)`), mcpToolCalls.tool)
        .limit(10);
      const users = await db
        .select({ userId: mcpToolCalls.userId, ...counts })
        .from(mcpToolCalls)
        .where(where)
        .groupBy(mcpToolCalls.userId)
        .orderBy(desc(sql`count(*)`), mcpToolCalls.userId);
      const labels = await this.labels(
        db,
        users.map((row) => row.userId),
      );
      return {
        totals: totals ?? { total: 0, success: 0, denied: 0, error: 0 },
        days,
        tools,
        users: users.map(({ userId, ...rest }) => ({ id: userId, label: labels.get(userId) ?? null, ...rest })),
      };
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
    const labels = await this.labels(
      db,
      rows.map((row) => row.userId),
    );
    return rows.map((row) => ({ ...row, userLabel: labels.get(row.userId) ?? null }));
  }

  private async labels(db: DrizzleDb, ids: string[]): Promise<Map<string, string>> {
    const userIds = [...new Set(ids)];
    const users = userIds.length
      ? await asOwnRole(db, (own) =>
          own
            .select({ id: systemUsers.id, fullName: systemUsers.fullName, email: systemUsers.email })
            .from(systemUsers)
            .where(inArray(systemUsers.id, userIds)),
        )
      : [];
    return new Map(users.map((user) => [user.id, user.fullName || user.email]));
  }
}
