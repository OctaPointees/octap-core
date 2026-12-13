import { Inject, Injectable } from '@nestjs/common';
import { and, asc, count, desc, eq, gt, gte, inArray, isNotNull, isNull, lte, ne, or, sql, sum } from 'drizzle-orm';
import type {
  MembershipChangeCause,
  MembershipCustomerLevel,
  MembershipDowngrade,
  MembershipHistoryPage,
  MembershipMode,
  MembershipPreviewDto,
  MembershipProgressDto,
  MembershipRule,
  MembershipSettingsDto,
} from '@octap/contracts';
import { MEMBERSHIP_BASE_MULTIPLIER_BPS } from '@octap/contracts';
import { currentActor, SYSTEM_ACTOR, type AuditActor } from '#observability/request-context.js';
import { DRIZZLE_DB, type DrizzleDb } from '../postgres.provider.js';
import { withTenant } from '../rls.js';
import { loyaltyTransactions } from '../schema/credits.schema.js';
import { organizationCustomers } from '../schema/members.schema.js';
import {
  membershipCustomerLevels as customerLevels,
  membershipLevelChanges as changes,
  membershipLevels,
  membershipSettings,
} from '../schema/membership.schema.js';
import { recordAudit } from './audit.repository.js';
import { recordEvent } from './events.repository.js';
import { licenseInForce } from './license-enforcement.js';
import {
  addYears,
  countedForLevelSince,
  countedSince,
  indexAfterCheck,
  isCounting,
  type CountingRule,
} from './membership-rules.js';

export class MembershipRuleError extends Error {
  constructor(
    readonly kind: 'NOT_FOUND' | 'CONFLICT' | 'INVALID',
    message: string,
  ) {
    super(message);
  }
}

type Level = typeof membershipLevels.$inferSelect;
type CustomerLevel = typeof customerLevels.$inferSelect;
interface Settings {
  mode: MembershipMode;
  rule: MembershipRule | null;
  downgrade: MembershipDowngrade;
}

/** A settings replacement, already checked field by field by `MembershipService`. */
export interface MembershipSettingsValues extends Settings {
  levels: { id?: string; name: string; target: number | null; multiplierBps: number }[];
  removed: { levelId: string; moveToLevelId?: string | null }[];
}

const DEFAULTS: Settings = { mode: 'OFF', rule: null, downgrade: 'NEVER' };
const PAGE = 1000;
/** Customers one pass of the level worker checks before it looks again. */
export const LEVEL_CHECK_BATCH_SIZE = 200;

/**
 * Asks the level worker to check a customer. A function, not a method, like `recordEvent`: it runs on the
 * caller's `tx`, so the request commits with the earn (or enrollment, or refund) that causes it. It does
 * not look at the mode: a purchase confirmed while the Owner turns the feature on is then never missed.
 * A refund passes the reversed earn, so the check may lower the level at once.
 */
export async function requestLevelCheck(
  tx: DrizzleDb,
  organizationId: string,
  memberId: string,
  reversedTransactionId?: string,
): Promise<void> {
  const now = new Date();
  const set = { checkRequestedAt: now, ...(reversedTransactionId ? { reversedTransactionId } : {}) };
  await tx
    .insert(customerLevels)
    .values({ organizationId, memberId, ...set })
    .onConflictDoUpdate({ target: customerLevels.memberId, set });
}

/**
 * A customer's level for a read that joins `membership_customer_levels`, `membership_levels` and
 * `membership_settings` (`joinLevel`): hidden, though kept, while the organization's levels are off.
 */
export const levelColumns = {
  id: membershipLevels.id,
  name: membershipLevels.name,
  source: customerLevels.source,
  reachedAt: customerLevels.reachedAt,
  multiplierBps: membershipLevels.multiplierBps,
  mode: membershipSettings.mode,
};
export const levelJoins = {
  customer: and(
    eq(customerLevels.organizationId, organizationCustomers.organizationId),
    eq(customerLevels.memberId, organizationCustomers.id),
  ),
  level: and(
    eq(membershipLevels.organizationId, customerLevels.organizationId),
    eq(membershipLevels.id, customerLevels.levelId),
  ),
  settings: eq(membershipSettings.organizationId, organizationCustomers.organizationId),
};
export function toCustomerLevel(row: {
  id: string | null;
  name: string | null;
  source: CustomerLevel['source'] | null;
  reachedAt: Date | null;
  multiplierBps: number | null;
  mode: MembershipMode | null;
}): MembershipCustomerLevel | null {
  if (!row.id || !row.mode || row.mode === 'OFF') return null;
  return {
    id: row.id,
    name: row.name!,
    source: row.source!,
    reachedAt: row.reachedAt?.toISOString() ?? null,
    multiplierBps: row.multiplierBps ?? 10_000,
  };
}

/** The level behind an earn's extra points (OCT-411), as `EarnService` records it. */
export interface LevelBoost {
  levelId: string;
  name: string;
  /** Above 10000: a level that gives no extra points is no boost. */
  multiplierBps: number;
}

/** What each customer has that counts: CONFIRMED earns, so a reversed one no longer does. */
async function totalsOf(
  tx: DrizzleDb,
  organizationId: string,
  memberIds: string[],
  rule: CountingRule,
  since: Date | null,
): Promise<Map<string, number>> {
  if (memberIds.length === 0) return new Map();
  const total = {
    // A level's extra points (OCT-411) don't count, or a level would help a customer reach the next one.
    POINTS_EARNED: sql<
      string | null
    >`sum(${loyaltyTransactions.pointsAmount} - ${loyaltyTransactions.levelBonusPoints})`,
    MONEY_SPENT: sql<string | null>`${sum(loyaltyTransactions.purchaseAmount)}`,
    PURCHASE_COUNT: sql<string | null>`count(*)`,
  }[rule];
  const rows = await tx
    .select({ memberId: loyaltyTransactions.organizationCustomerId, total })
    .from(loyaltyTransactions)
    .where(
      and(
        eq(loyaltyTransactions.organizationId, organizationId),
        inArray(loyaltyTransactions.organizationCustomerId, memberIds),
        eq(loyaltyTransactions.transactionType, 'EARN'),
        eq(loyaltyTransactions.status, 'CONFIRMED'),
        since ? gte(loyaltyTransactions.createdAt, since) : undefined,
      ),
    )
    .groupBy(loyaltyTransactions.organizationCustomerId);
  return new Map(rows.map((row) => [row.memberId, Number(row.total ?? 0)]));
}

async function readSettings(tx: DrizzleDb, organizationId: string, lock?: 'share' | 'update'): Promise<Settings> {
  const query = tx.select().from(membershipSettings).where(eq(membershipSettings.organizationId, organizationId));
  const [row] = lock ? await query.for(lock) : await query;
  return row ? { mode: row.mode, rule: row.rule, downgrade: row.downgrade } : { ...DEFAULTS };
}

const readLevels = (tx: DrizzleDb, organizationId: string): Promise<Level[]> =>
  tx
    .select()
    .from(membershipLevels)
    .where(eq(membershipLevels.organizationId, organizationId))
    .orderBy(asc(membershipLevels.position), asc(membershipLevels.id));

type LevelOf = Pick<Level, 'id' | 'name' | 'multiplierBps' | 'position'>;

const levelRef = (level: LevelOf | undefined) =>
  level ? { id: level.id, name: level.name, multiplierBps: level.multiplierBps } : null;

/**
 * `membership.level.changed` for one customer whose level is now `to`, when it differs from `from`.
 * The caller writes its own audit row, or none for the level worker.
 */
async function recordLevelChanged(
  tx: DrizzleDb,
  params: {
    organizationId: string;
    memberId: string;
    from: LevelOf | undefined;
    to: LevelOf | undefined;
    cause: MembershipChangeCause;
    reversedTransactionId?: string | null;
  },
) {
  if (params.from?.id === params.to?.id) return;
  await recordEvent(
    tx,
    {
      organizationId: params.organizationId,
      type: 'membership.level.changed',
      payload: {
        organizationEndUserId: params.memberId,
        from: levelRef(params.from),
        to: levelRef(params.to),
        direction: (params.to?.position ?? -1) > (params.from?.position ?? -1) ? 'UP' : 'DOWN',
        cause: params.cause,
        reversedTransactionId: params.reversedTransactionId ?? null,
      },
    },
    { audit: 'own' },
  );
}

/** One line of a customer's level history, and `membership.level.changed` when the level itself changed. */
async function recordChange(
  tx: DrizzleDb,
  params: {
    row: Pick<CustomerLevel, 'organizationId' | 'memberId'>;
    from: LevelOf | undefined;
    to: LevelOf | undefined;
    cause: MembershipChangeCause;
    actor: AuditActor;
    reason?: string | null;
    rule?: Record<string, unknown> | null;
    reversedTransactionId?: string | null;
  },
) {
  await recordLevelChanged(tx, {
    organizationId: params.row.organizationId,
    memberId: params.row.memberId,
    from: params.from,
    to: params.to,
    cause: params.cause,
    reversedTransactionId: params.reversedTransactionId,
  });
  await tx.insert(changes).values({
    organizationId: params.row.organizationId,
    memberId: params.row.memberId,
    fromLevelId: params.from?.id ?? null,
    fromLevelName: params.from?.name ?? null,
    toLevelId: params.to?.id ?? null,
    toLevelName: params.to?.name ?? null,
    cause: params.cause,
    actorType: params.actor.type,
    actorId: params.actor.id,
    reason: params.reason ?? null,
    rule: params.rule ?? null,
  });
}

/**
 * Membership levels (OCT-408), under the organization's RLS context.
 *
 * Lock order: the settings row, then a customer's row. A settings change takes the first FOR UPDATE, and
 * a check or a level set by hand takes it FOR SHARE, so neither runs against levels that are changing. An
 * earn only takes its customer's row, last (`requestLevelCheck`).
 */
@Injectable()
export class MembershipRepository {
  constructor(@Inject(DRIZZLE_DB) private readonly db: DrizzleDb) {}

  settings(organizationId: string, db: DrizzleDb = this.db): Promise<MembershipSettingsDto> {
    return withTenant(db, organizationId, async (tx) => {
      const settings = await readSettings(tx, organizationId);
      const levels = await readLevels(tx, organizationId);
      const held = await tx
        .select({ levelId: customerLevels.levelId, customers: count() })
        .from(customerLevels)
        .where(and(eq(customerLevels.organizationId, organizationId), isNotNull(customerLevels.levelId)))
        .groupBy(customerLevels.levelId);
      const customers = new Map(held.map((row) => [row.levelId, row.customers]));
      return {
        ...settings,
        levels: levels.map((level) => ({
          id: level.id,
          name: level.name,
          target: level.target,
          multiplierBps: level.multiplierBps,
          customers: customers.get(level.id) ?? 0,
        })),
      };
    });
  }

  /** Replaces the settings. A stale form that has not seen every current level is a CONFLICT. */
  async updateSettings(
    organizationId: string,
    values: MembershipSettingsValues,
    db: DrizzleDb = this.db,
  ): Promise<MembershipSettingsDto> {
    await withTenant(db, organizationId, async (tx) => {
      await tx.insert(membershipSettings).values({ organizationId }).onConflictDoNothing();
      const before = await readSettings(tx, organizationId, 'update');
      const current = await readLevels(tx, organizationId);
      this.assertCovers(current, values);
      const now = new Date();

      const willRun = values.mode === 'OCTAP' && isCounting(values.rule);
      const didRun = before.mode === 'OCTAP' && isCounting(before.rule);
      const downFrom = willRun && values.downgrade === 'YEARLY' ? addYears(now, 1) : null;

      for (const removed of values.removed)
        await this.removeLevel(tx, organizationId, current, removed, values, downFrom, now);

      const saved: { id: string; name: string; target: number | null; multiplierBps: number }[] = [];
      for (const [position, level] of values.levels.entries()) {
        const fields = {
          name: level.name,
          target: level.target,
          multiplierBps: level.multiplierBps,
          position,
          updatedAt: now,
        };
        if (level.id) {
          await tx
            .update(membershipLevels)
            .set(fields)
            .where(and(eq(membershipLevels.organizationId, organizationId), eq(membershipLevels.id, level.id)));
          saved.push({ id: level.id, name: level.name, target: level.target, multiplierBps: level.multiplierBps });
        } else {
          const [created] = await tx
            .insert(membershipLevels)
            .values({ organizationId, ...fields })
            .returning();
          saved.push({
            id: created.id,
            name: created.name,
            target: created.target,
            multiplierBps: created.multiplierBps,
          });
        }
      }
      await tx
        .update(membershipSettings)
        .set({ mode: values.mode, rule: values.rule, downgrade: values.downgrade, updatedAt: now })
        .where(eq(membershipSettings.organizationId, organizationId));

      if (willRun) {
        const rulesOf = (settings: Settings, levels: { id: string; target: number | null }[]) =>
          JSON.stringify([settings.rule, settings.downgrade, levels.map((l) => [l.id, l.target])]);
        if (!didRun || values.removed.length > 0 || rulesOf(before, current) !== rulesOf(values, saved))
          await this.requestAllChecks(tx, organizationId, now);
        await this.restartDownChecks(tx, organizationId, {
          downFrom,
          starting: !didRun || before.downgrade !== 'YEARLY',
          now,
        });
      }

      await recordEvent(
        tx,
        {
          organizationId,
          type: 'membership.settings.changed',
          payload: {
            mode: values.mode,
            rule: values.rule,
            downgrade: values.downgrade,
            levels: saved.map(({ id, name, target, multiplierBps }) => ({ id, name, target, multiplierBps })),
            removedLevelIds: values.removed.map((r) => r.levelId),
          },
        },
        { audit: 'own' },
      );
      await recordAudit(tx, {
        organizationId,
        action: 'membership.settings_updated',
        targetType: 'organization',
        targetId: organizationId,
        changes: {
          mode: { from: before.mode, to: values.mode },
          rule: { from: before.rule, to: values.rule },
          downgrade: { from: before.downgrade, to: values.downgrade },
          levels: {
            from: current.map(({ id, name, target, multiplierBps }) => ({ id, name, target, multiplierBps })),
            to: saved,
          },
        },
      });
    });
    return this.settings(organizationId, db);
  }

  /** Every current level is either kept or removed, and nothing else is named. */
  private assertCovers(current: Level[], values: MembershipSettingsValues) {
    const kept = values.levels.flatMap((level) => (level.id ? [level.id] : []));
    const named = [...kept, ...values.removed.map((r) => r.levelId)];
    if (
      new Set(named).size !== named.length ||
      named.length !== current.length ||
      !current.every((level) => named.includes(level.id))
    )
      throw new MembershipRuleError('CONFLICT', 'The levels have changed; reload them and try again');
    for (const { moveToLevelId } of values.removed)
      if (moveToLevelId && !kept.includes(moveToLevelId))
        throw new MembershipRuleError('INVALID', 'moveToLevelId must be a level that is kept');
  }

  private async removeLevel(
    tx: DrizzleDb,
    organizationId: string,
    current: Level[],
    removed: MembershipSettingsValues['removed'][number],
    values: MembershipSettingsValues,
    downFrom: Date | null,
    now: Date,
  ) {
    const level = current.find((l) => l.id === removed.levelId)!;
    const holders = and(eq(customerLevels.organizationId, organizationId), eq(customerLevels.levelId, level.id));
    const rows = await tx.select().from(customerLevels).where(holders).for('update');
    if (rows.length > 0) {
      if (removed.moveToLevelId === undefined)
        throw new MembershipRuleError(
          'CONFLICT',
          `Customers hold ${level.name} (${rows.length}): say which level they get, or none`,
        );
      const to = current.find((l) => l.id === removed.moveToLevelId);
      // The name the customer sees from now on, if this same change renames it.
      const toName = to ? values.levels.find((l) => l.id === to.id)!.name : null;
      const downAt = to ? (downFrom?.toISOString() ?? null) : null;
      await tx
        .update(customerLevels)
        .set({
          levelId: to?.id ?? null,
          reachedAt: to ? now : null,
          nextDownCheckAt: sql`case when ${customerLevels.source} = 'MANUAL' then null else ${downAt}::timestamptz end`,
          updatedAt: now,
        })
        .where(holders);
      const actor = currentActor();
      // As the customer sees it after this save: a kept level may be renamed or re-rated by the same change.
      const saved = to && values.levels.find((l) => l.id === to.id)!;
      const toAfter = to && saved ? { ...to, name: saved.name, multiplierBps: saved.multiplierBps } : undefined;
      // While the levels are off, customers' levels are hidden: there is nothing to announce.
      if (values.mode !== 'OFF')
        for (const row of rows)
          await recordLevelChanged(tx, {
            organizationId,
            memberId: row.memberId,
            from: level,
            to: toAfter,
            cause: 'LEVEL_REMOVED',
          });
      for (let i = 0; i < rows.length; i += PAGE)
        await tx.insert(changes).values(
          rows.slice(i, i + PAGE).map((row) => ({
            organizationId,
            memberId: row.memberId,
            fromLevelId: level.id,
            fromLevelName: level.name,
            toLevelId: to?.id ?? null,
            toLevelName: toName,
            cause: 'LEVEL_REMOVED' as const,
            actorType: actor.type,
            actorId: actor.id,
          })),
        );
    }
    await tx
      .delete(membershipLevels)
      .where(and(eq(membershipLevels.organizationId, organizationId), eq(membershipLevels.id, level.id)));
  }

  /** Puts every customer in the worker's queue, with a row for those who have none. */
  private async requestAllChecks(tx: DrizzleDb, organizationId: string, now: Date) {
    // Raw: drizzle's insert … select must name every column, defaults included.
    await tx.execute(sql`
      insert into membership_customer_levels (member_id, organization_id, check_requested_at)
      select id, organization_id, ${now.toISOString()}::timestamptz
      from organization_customers where organization_id = ${organizationId}
      order by id
      on conflict (member_id) do update set check_requested_at = excluded.check_requested_at`);
  }

  /**
   * When each customer may next move down. Starting (turned on, or switched to YEARLY) gives everyone
   * whose date is missing or already past a full year, so turning the feature off and on lowers no one.
   */
  private async restartDownChecks(
    tx: DrizzleDb,
    organizationId: string,
    { downFrom, starting, now }: { downFrom: Date | null; starting: boolean; now: Date },
  ) {
    const own = eq(customerLevels.organizationId, organizationId);
    if (!downFrom) {
      await tx
        .update(customerLevels)
        .set({ nextDownCheckAt: null })
        .where(and(own, isNotNull(customerLevels.nextDownCheckAt)));
    } else if (starting) {
      await tx
        .update(customerLevels)
        .set({ nextDownCheckAt: downFrom })
        .where(
          and(
            own,
            isNotNull(customerLevels.levelId),
            ne(customerLevels.source, 'MANUAL'),
            or(isNull(customerLevels.nextDownCheckAt), lte(customerLevels.nextDownCheckAt, now)),
          ),
        );
    }
  }

  /**
   * How many customers each of `values.levels` would have once it is saved and everyone is checked. Reads
   * the customers page by page and puts each through the worker's own rule.
   */
  preview(
    organizationId: string,
    values: MembershipSettingsValues,
    db: DrizzleDb = this.db,
    now = new Date(),
  ): Promise<MembershipPreviewDto> {
    return withTenant(db, organizationId, async (tx) => {
      const before = await readSettings(tx, organizationId);
      this.assertCovers(await readLevels(tx, organizationId), values);
      const indexOf = new Map(values.levels.flatMap((level, i) => (level.id ? [[level.id, i] as const] : [])));
      const moved = new Map(values.removed.map((r) => [r.levelId, r.moveToLevelId ?? null]));
      const indexFor = (levelId: string | null) => {
        const id = levelId && moved.has(levelId) ? moved.get(levelId)! : levelId;
        return id ? (indexOf.get(id) ?? -1) : -1;
      };
      const rule = values.mode === 'OCTAP' && isCounting(values.rule) ? values.rule : null;
      // A down check that is already due is the only one that follows a save at once.
      const keepsDownChecks =
        before.mode === 'OCTAP' &&
        isCounting(before.rule) &&
        before.downgrade === 'YEARLY' &&
        values.downgrade === 'YEARLY';
      const since = countedSince(values.downgrade, now);
      const targets = values.levels.map((level) => level.target);
      const customers = values.levels.map(() => 0);
      let withoutLevel = 0;
      let afterId: string | undefined;
      for (;;) {
        const rows = await tx
          .select({
            id: organizationCustomers.id,
            levelId: customerLevels.levelId,
            source: customerLevels.source,
            reachedAt: customerLevels.reachedAt,
            nextDownCheckAt: customerLevels.nextDownCheckAt,
            reversedTransactionId: customerLevels.reversedTransactionId,
          })
          .from(organizationCustomers)
          .leftJoin(customerLevels, eq(customerLevels.memberId, organizationCustomers.id))
          .where(
            and(
              eq(organizationCustomers.organizationId, organizationId),
              afterId ? gt(organizationCustomers.id, afterId) : undefined,
            ),
          )
          .orderBy(asc(organizationCustomers.id))
          .limit(PAGE);
        const ids = rows.map((row) => row.id);
        const totals = rule ? await totalsOf(tx, organizationId, ids, rule, since) : undefined;
        for (const row of rows) {
          const currentIndex = indexFor(row.levelId);
          // A refund still waiting for its check lowers at once, as the worker will. Rare: one count each.
          const reversalTotal =
            rule && row.reversedTransactionId && row.source !== 'MANUAL' && !(row.levelId && moved.has(row.levelId))
              ? ((
                  await totalsOf(
                    tx,
                    organizationId,
                    [row.id],
                    rule,
                    countedForLevelSince(values.downgrade, row.reachedAt),
                  )
                ).get(row.id) ?? 0)
              : undefined;
          const index = totals
            ? indexAfterCheck({
                targets,
                currentIndex,
                manual: row.source === 'MANUAL',
                total: totals.get(row.id) ?? 0,
                downCheck:
                  keepsDownChecks &&
                  !(row.levelId && moved.has(row.levelId)) &&
                  row.nextDownCheckAt !== null &&
                  row.nextDownCheckAt <= now,
                reversalTotal,
              })
            : currentIndex;
          if (index < 0) withoutLevel += 1;
          else customers[index] += 1;
        }
        if (rows.length < PAGE) break;
        afterId = rows.at(-1)!.id;
      }
      return {
        levels: values.levels.map((level, i) => ({ name: level.name, customers: customers[i] })),
        withoutLevel,
      };
    });
  }

  /**
   * Sets or clears a customer's level for the Owner or the business's server. Setting the level they
   * already have, the same way, changes nothing and adds no history.
   */
  setLevel(
    params: {
      organizationId: string;
      memberId: string;
      levelId: string | null;
      by: 'OWNER' | 'SERVER';
      reason?: string;
    },
    db: DrizzleDb = this.db,
  ): Promise<MembershipProgressDto> {
    const { organizationId, memberId } = params;
    return withTenant(db, organizationId, async (tx) => {
      const settings = await readSettings(tx, organizationId, 'share');
      const row = await this.lockCustomer(tx, organizationId, memberId);
      if (settings.mode === 'OFF') throw new MembershipRuleError('CONFLICT', 'Membership levels are off');
      const levels = await readLevels(tx, organizationId);
      const to = params.levelId ? levels.find((level) => level.id === params.levelId) : undefined;
      if (params.levelId && !to) throw new MembershipRuleError('NOT_FOUND', 'Level not found in this organization');
      const source = settings.mode === 'OWN_CODE' && params.by === 'SERVER' ? 'OWN_CODE' : 'MANUAL';
      // A level the Owner set by hand stays until the Owner hands it back, even from the business's server.
      if (source === 'OWN_CODE' && row.source === 'MANUAL')
        throw new MembershipRuleError(
          'CONFLICT',
          "The Owner set this customer's level by hand; it stays until the Owner removes the manual choice",
        );
      if (row.levelId !== params.levelId || row.source !== source) {
        const now = new Date();
        const same = row.levelId === params.levelId;
        await tx
          .update(customerLevels)
          .set({
            levelId: params.levelId,
            source,
            reachedAt: same ? row.reachedAt : to ? now : null,
            nextDownCheckAt: null,
            updatedAt: now,
          })
          .where(eq(customerLevels.memberId, memberId));
        await recordChange(tx, {
          row,
          from: levels.find((level) => level.id === row.levelId),
          to,
          cause: params.by === 'OWNER' ? 'SET_BY_OWNER' : 'SET_BY_SERVER',
          actor: currentActor(),
          reason: params.reason,
        });
        await recordAudit(tx, {
          organizationId,
          action: 'member.level_set',
          targetType: 'member',
          targetId: memberId,
          changes: { level: { from: row.levelId, to: params.levelId }, source },
        });
      }
      return this.progressIn(tx, organizationId, memberId);
    });
  }

  /** Hands a customer back to the rules: they keep their level until a check moves them. */
  removeManual(organizationId: string, memberId: string, db: DrizzleDb = this.db): Promise<MembershipProgressDto> {
    return withTenant(db, organizationId, async (tx) => {
      const settings = await readSettings(tx, organizationId, 'share');
      const row = await this.lockCustomer(tx, organizationId, memberId);
      if (settings.mode === 'OFF') throw new MembershipRuleError('CONFLICT', 'Membership levels are off');
      if (row.source === 'MANUAL') {
        const now = new Date();
        const runs = settings.mode === 'OCTAP' && isCounting(settings.rule);
        await tx
          .update(customerLevels)
          .set({
            source: settings.mode === 'OWN_CODE' ? 'OWN_CODE' : 'AUTOMATIC',
            checkRequestedAt: now,
            nextDownCheckAt: runs && settings.downgrade === 'YEARLY' && row.levelId ? addYears(now, 1) : null,
            updatedAt: now,
          })
          .where(eq(customerLevels.memberId, memberId));
        const level = (await readLevels(tx, organizationId)).find((l) => l.id === row.levelId);
        await recordChange(tx, { row, from: level, to: level, cause: 'MANUAL_REMOVED', actor: currentActor() });
        await recordAudit(tx, {
          organizationId,
          action: 'member.level_manual_removed',
          targetType: 'member',
          targetId: memberId,
          changes: { level: row.levelId },
        });
      }
      return this.progressIn(tx, organizationId, memberId);
    });
  }

  /** The customer's row, locked, created if they have none. Another organization's customer is not found. */
  private async lockCustomer(tx: DrizzleDb, organizationId: string, memberId: string): Promise<CustomerLevel> {
    await this.requireMember(tx, organizationId, memberId);
    await tx.insert(customerLevels).values({ organizationId, memberId }).onConflictDoNothing();
    const [row] = await tx.select().from(customerLevels).where(eq(customerLevels.memberId, memberId)).for('update');
    return row;
  }

  private async requireMember(tx: DrizzleDb, organizationId: string, memberId: string) {
    const [member] = await tx
      .select({ id: organizationCustomers.id })
      .from(organizationCustomers)
      .where(and(eq(organizationCustomers.organizationId, organizationId), eq(organizationCustomers.id, memberId)));
    if (!member) throw new MembershipRuleError('NOT_FOUND', 'Member not found in this organization');
  }

  /**
   * The extra points a customer's level gives an earn accepted now (OCT-411), or null: the feature is
   * off, the customer has no level, their level gives none, or the license in force doesn't include
   * `membership.levels`. Runs on the caller's `tx`, inside its tenant context, so the level and the
   * license read are the ones the earn is accepted with.
   */
  async levelBoost(tx: DrizzleDb, organizationId: string, memberId: string): Promise<LevelBoost | null> {
    const [row] = await tx
      .select({
        levelId: membershipLevels.id,
        name: membershipLevels.name,
        multiplierBps: membershipLevels.multiplierBps,
      })
      .from(customerLevels)
      .innerJoin(
        membershipLevels,
        and(
          eq(membershipLevels.organizationId, customerLevels.organizationId),
          eq(membershipLevels.id, customerLevels.levelId),
        ),
      )
      .innerJoin(membershipSettings, eq(membershipSettings.organizationId, customerLevels.organizationId))
      .where(
        and(
          eq(customerLevels.organizationId, organizationId),
          eq(customerLevels.memberId, memberId),
          ne(membershipSettings.mode, 'OFF'),
          gt(membershipLevels.multiplierBps, 10_000),
        ),
      );
    if (!row || !(await levelsLicensed(tx, organizationId))) return null;
    return row;
  }

  /** `levelBoost` in a transaction of its own, for a read before the earn's transaction opens. */
  findLevelBoost(organizationId: string, memberId: string, db: DrizzleDb = this.db): Promise<LevelBoost | null> {
    return withTenant(db, organizationId, (tx) => this.levelBoost(tx, organizationId, memberId));
  }

  /**
   * A customer's level and progress. `asEarned`: report each level's extra points as an earn gets them
   * now, 1x without `membership.levels` in the license, for the customer-facing reads. The console shows
   * what is configured.
   */
  progress(
    organizationId: string,
    memberId: string,
    db: DrizzleDb = this.db,
    { asEarned = false }: { asEarned?: boolean } = {},
  ): Promise<MembershipProgressDto> {
    return withTenant(db, organizationId, async (tx) => {
      await this.requireMember(tx, organizationId, memberId);
      const progress = await this.progressIn(tx, organizationId, memberId);
      if (!asEarned || (await levelsLicensed(tx, organizationId))) return progress;
      return {
        ...progress,
        level: progress.level && { ...progress.level, multiplierBps: MEMBERSHIP_BASE_MULTIPLIER_BPS },
        progress: progress.progress && {
          ...progress.progress,
          next: progress.progress.next && { ...progress.progress.next, multiplierBps: MEMBERSHIP_BASE_MULTIPLIER_BPS },
        },
      };
    });
  }

  private async progressIn(
    tx: DrizzleDb,
    organizationId: string,
    memberId: string,
    now = new Date(),
  ): Promise<MembershipProgressDto> {
    const settings = await readSettings(tx, organizationId);
    if (settings.mode === 'OFF') return { mode: 'OFF', level: null, progress: null };
    const levels = await readLevels(tx, organizationId);
    const [row] = await tx.select().from(customerLevels).where(eq(customerLevels.memberId, memberId));
    const index = levels.findIndex((level) => level.id === row?.levelId);
    const level: MembershipCustomerLevel | null =
      index < 0
        ? null
        : {
            id: levels[index].id,
            name: levels[index].name,
            source: row.source,
            reachedAt: row.reachedAt?.toISOString() ?? null,
            multiplierBps: levels[index].multiplierBps,
          };
    if (settings.mode !== 'OCTAP' || !isCounting(settings.rule)) return { mode: settings.mode, level, progress: null };
    const since = countedSince(settings.downgrade, now);
    const total = (await totalsOf(tx, organizationId, [memberId], settings.rule, since)).get(memberId) ?? 0;
    const next = levels.find((l, i) => i > index && l.target !== null && l.target > total);
    return {
      mode: settings.mode,
      level,
      progress: {
        rule: settings.rule,
        total,
        countedSince: since?.toISOString() ?? null,
        next: next
          ? {
              id: next.id,
              name: next.name,
              target: next.target!,
              remaining: next.target! - total,
              multiplierBps: next.multiplierBps,
            }
          : null,
        nextDownCheckAt: row?.nextDownCheckAt?.toISOString() ?? null,
      },
    };
  }

  /** Newest first, keyed on (`created_at`, `id`) like the member's points history. Undefined: unknown cursor. */
  history(
    organizationId: string,
    memberId: string,
    limit: number,
    cursor?: string,
    db: DrizzleDb = this.db,
  ): Promise<MembershipHistoryPage | undefined> {
    return withTenant(db, organizationId, async (tx) => {
      await this.requireMember(tx, organizationId, memberId);
      const own = and(eq(changes.organizationId, organizationId), eq(changes.memberId, memberId));
      if (cursor) {
        const [anchor] = await tx
          .select({ id: changes.id })
          .from(changes)
          .where(and(own, eq(changes.id, cursor)));
        if (!anchor) return undefined;
      }
      const rows = await tx
        .select()
        .from(changes)
        .where(
          and(
            own,
            cursor
              ? sql`(${changes.createdAt}, ${changes.id}) < (select c.created_at, c.id from ${changes} c where c.id = ${cursor})`
              : undefined,
          ),
        )
        .orderBy(desc(changes.createdAt), desc(changes.id))
        .limit(limit + 1);
      const more = rows.length > limit;
      if (more) rows.pop();
      return {
        items: rows.map((row) => ({
          id: row.id,
          from: row.fromLevelId ? { id: row.fromLevelId, name: row.fromLevelName! } : null,
          to: row.toLevelId ? { id: row.toLevelId, name: row.toLevelName! } : null,
          cause: row.cause,
          actorType: row.actorType,
          actorId: row.actorId,
          reason: row.reason,
          rule: row.rule as MembershipHistoryPage['items'][number]['rule'],
          createdAt: row.createdAt.toISOString(),
        })),
        nextCursor: more ? rows.at(-1)!.id : null,
      };
    });
  }

  /**
   * Customers the worker must check, of organizations whose levels OctaP runs by a counting rule. On the
   * connection's own role: it spans every organization, and reads only ids.
   */
  due(limit: number, now: Date): Promise<{ organizationId: string; memberId: string }[]> {
    return this.db
      .select({ organizationId: customerLevels.organizationId, memberId: customerLevels.memberId })
      .from(membershipSettings)
      .innerJoin(customerLevels, eq(customerLevels.organizationId, membershipSettings.organizationId))
      .where(
        and(
          eq(membershipSettings.mode, 'OCTAP'),
          ne(membershipSettings.rule, 'MANUAL'),
          or(isNotNull(customerLevels.checkRequestedAt), lte(customerLevels.nextDownCheckAt, now)),
        ),
      )
      .limit(limit);
  }

  /**
   * Checks one customer, under the locks described above. The total is recounted, never added to, so a
   * repeated or concurrent check moves them once. Returns whether the level changed.
   */
  checkCustomer(organizationId: string, memberId: string, now = new Date()): Promise<boolean> {
    return withTenant(this.db, organizationId, async (tx) => {
      const settings = await readSettings(tx, organizationId, 'share');
      const { rule } = settings;
      if (settings.mode !== 'OCTAP' || !isCounting(rule)) return false;
      const [row] = await tx
        .select()
        .from(customerLevels)
        .where(and(eq(customerLevels.organizationId, organizationId), eq(customerLevels.memberId, memberId)))
        .for('update');
      const downCheck = !!row?.nextDownCheckAt && row.nextDownCheckAt <= now;
      if (!row || (!row.checkRequestedAt && !downCheck)) return false;
      const own = eq(customerLevels.memberId, memberId);
      if (row.source === 'MANUAL') {
        await tx
          .update(customerLevels)
          .set({ checkRequestedAt: null, nextDownCheckAt: null, reversedTransactionId: null })
          .where(own);
        return false;
      }
      const levels = await readLevels(tx, organizationId);
      const currentIndex = levels.findIndex((level) => level.id === row.levelId);
      const since = countedSince(settings.downgrade, now);
      const total = (await totalsOf(tx, organizationId, [memberId], rule, since)).get(memberId) ?? 0;
      const reversal = row.reversedTransactionId;
      const reversalSince = countedForLevelSince(settings.downgrade, row.reachedAt);
      const reversalTotal = reversal
        ? ((await totalsOf(tx, organizationId, [memberId], rule, reversalSince)).get(memberId) ?? 0)
        : undefined;
      const check = { targets: levels.map((level) => level.target), currentIndex, manual: false, total, downCheck };
      const index = indexAfterCheck({ ...check, reversalTotal });
      // Lowered by the refund: lower than the same check without it. The history then says so.
      const byRefund = reversalTotal !== undefined && index < indexAfterCheck(check);
      const moved = index !== currentIndex;
      const from = levels[currentIndex];
      const to = levels[index];
      // A new level, or a down check passed, starts another 12 months.
      const nextDownCheckAt =
        settings.downgrade === 'YEARLY' && to
          ? moved || downCheck || !row.nextDownCheckAt
            ? addYears(now, 1)
            : row.nextDownCheckAt
          : null;
      await tx
        .update(customerLevels)
        .set({
          checkRequestedAt: null,
          reversedTransactionId: null,
          nextDownCheckAt,
          ...(moved
            ? { levelId: to?.id ?? null, source: 'AUTOMATIC' as const, reachedAt: to ? now : null, updatedAt: now }
            : {}),
        })
        .where(own);
      if (moved)
        await recordChange(tx, {
          row,
          from,
          to,
          cause: index > currentIndex ? 'MOVED_UP' : 'MOVED_DOWN',
          actor: SYSTEM_ACTOR,
          reversedTransactionId: byRefund ? reversal : null,
          rule: {
            rule,
            total: byRefund ? reversalTotal : total,
            // Moving up: the target reached. Moving down: the target no longer reached.
            target: (index > currentIndex ? to : from)?.target ?? null,
            countedSince: (byRefund ? reversalSince : since)?.toISOString() ?? null,
            ...(byRefund ? { reversedTransactionId: reversal! } : {}),
          },
        });
      return moved;
    });
  }
}

/**
 * Whether the license in force includes `membership.levels`, so a level's extra points apply. No
 * license: yes, the same as `requireLicenseFeature`.
 */
async function levelsLicensed(tx: DrizzleDb, organizationId: string): Promise<boolean> {
  const license = await licenseInForce(tx, organizationId, new Date());
  return !license || license.entitlements.features.includes('membership.levels');
}
