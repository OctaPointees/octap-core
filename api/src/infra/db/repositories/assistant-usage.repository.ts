import { Inject, Injectable } from '@nestjs/common';
import { and, eq, gte, inArray, lt, sql, type SQL } from 'drizzle-orm';
import type { AssistantUsageRecord, AssistantUsageTotals } from '@octap/contracts';
import { DRIZZLE_DB, type DrizzleDb } from '../postgres.provider.js';
import { assistantTurnUsage as usage } from '../schema/assistant-usage.schema.js';
import { systemUsers } from '../schema/auth.schema.js';
import { asOwnRole, withTenant } from '../rls.js';
import { addAssistantTokens, requireAssistantTokens } from './license-enforcement.js';

/** Already validated by `AssistantUsageService`. `timeZone` is an IANA name `Intl` resolved. */
export interface AssistantUsageRange {
  from: Date;
  to: Date;
  timeZone: string;
  userId?: string;
}

const tokens = sql`sum(${usage.inputTokens} + ${usage.outputTokens})`;

/** The figures every group of the summary carries. Sums are bigint in Postgres, numbers here. */
const totalsColumns = {
  turns: sql<number>`count(*)`.mapWith(Number),
  inputTokens: sql<number>`coalesce(sum(${usage.inputTokens}), 0)`.mapWith(Number),
  outputTokens: sql<number>`coalesce(sum(${usage.outputTokens}), 0)`.mapWith(Number),
  cacheReadTokens: sql<number>`coalesce(sum(${usage.cacheReadTokens}), 0)`.mapWith(Number),
  modelCalls: sql<number>`coalesce(sum(${usage.modelCalls}), 0)`.mapWith(Number),
  partialTurns: sql<number>`count(*) filter (where ${usage.partial})`.mapWith(Number),
};

/**
 * Assistant turn usage. `record` runs under the organization's RLS context, after the turn; the
 * summary runs on the caller's Owner-checked transaction, under the same context.
 */
@Injectable()
export class AssistantUsageRepository {
  constructor(@Inject(DRIZZLE_DB) private readonly db: DrizzleDb) {}

  /**
   * Keeps a turn's counts and adds its input and output tokens to the license month's allowance
   * (`assistantTokensMonthly`), in one transaction. A turn recorded twice counts once.
   */
  async record(entry: AssistantUsageRecord, at = new Date()): Promise<void> {
    await this.db.transaction(async (tx) => {
      const inserted = await withTenant(tx, entry.organizationId, (inner) =>
        inner
          .insert(usage)
          .values({ ...entry, occurredAt: at })
          .onConflictDoNothing({ target: usage.requestId })
          .returning({ id: usage.id }),
      );
      if (inserted.length)
        await addAssistantTokens(tx, entry.organizationId, entry.inputTokens + entry.outputTokens, at);
    });
  }

  /** 402 once the license month's AI tokens are used up; see `requireAssistantTokens`. */
  requireTokensLeft(organizationId: string, now = new Date()): Promise<void> {
    return requireAssistantTokens(this.db, organizationId, now);
  }

  async summary(tx: DrizzleDb, organizationId: string, range: AssistantUsageRange) {
    return withTenant(tx, organizationId, async (db) => {
      const where: SQL | undefined = and(
        eq(usage.organizationId, organizationId),
        gte(usage.occurredAt, range.from),
        lt(usage.occurredAt, range.to),
        range.userId ? eq(usage.userId, range.userId) : undefined,
      );
      const [totals] = await db.select(totalsColumns).from(usage).where(where);
      // `group by 1`: the day expression binds the time zone as a parameter, so repeating it in the
      // group by would be a different expression to Postgres.
      const byDay = await db
        .select({
          date: sql<string>`to_char(${usage.occurredAt} at time zone ${range.timeZone}, 'YYYY-MM-DD')`,
          ...totalsColumns,
        })
        .from(usage)
        .where(where)
        .groupBy(sql`1`)
        .orderBy(sql`1`);
      const byUser = await db
        .select({ userId: usage.userId, ...totalsColumns })
        .from(usage)
        .where(where)
        .groupBy(usage.userId)
        .orderBy(sql`${tokens} desc`, usage.userId);
      const byModel = await db
        .select({ model: usage.model, ...totalsColumns })
        .from(usage)
        .where(where)
        .groupBy(usage.model)
        .orderBy(sql`${tokens} desc`, usage.model);
      const labels = await this.labels(
        db,
        byUser.map((row) => row.userId),
      );
      return {
        totals: totals as AssistantUsageTotals,
        byDay,
        byUser: byUser.map(({ userId, ...figures }) => ({
          user: { id: userId, label: labels.get(userId) ?? null },
          ...figures,
        })),
        byModel,
      };
    });
  }

  /** Each user's name or email as it is now, read like the MCP tool call trail's labels. */
  private async labels(db: DrizzleDb, userIds: string[]): Promise<Map<string, string>> {
    if (!userIds.length) return new Map();
    const users = await asOwnRole(db, (own) =>
      own
        .select({ id: systemUsers.id, fullName: systemUsers.fullName, email: systemUsers.email })
        .from(systemUsers)
        .where(inArray(systemUsers.id, userIds)),
    );
    return new Map(users.map((user) => [user.id, user.fullName || user.email]));
  }
}
