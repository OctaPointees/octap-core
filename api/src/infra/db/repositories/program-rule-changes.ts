import { and, asc, desc, eq, inArray, lte, max, sql } from 'drizzle-orm';
import {
  describeExpiryMs,
  NOTICE_DAYS,
  type ProgramRuleChange,
  type ProgramRules,
  type ProgramRulesVersion,
} from '@octap/contracts';
import type { DrizzleDb } from '../postgres.provider.js';
import { programRuleChanges, programs } from '../schema/programs.schema.js';
import { operations } from '../schema/operations.schema.js';
import { acceptCommand } from './operations.repository.js';
import { recordEvent } from './events.repository.js';

type RuleChangeRow = typeof programRuleChanges.$inferSelect;

/** The command that rotates a program's on-chain policy, for an earn-rate or an expiry change. */
export const POLICY_ROTATION_COMMAND = 'ORGANIZATION_EARN_RATE_CHANGE';

/** The rules a version leads to, folded over every version before it. */
interface RulesState {
  earnBps: number;
  pointValueVnd: number;
  expiryMs: number;
  noticeDays: number;
}

function apply(state: RulesState | null, row: RuleChangeRow): RulesState {
  if (row.change === 'SET_UP' || !state)
    return {
      earnBps: row.earnBps ?? state?.earnBps ?? 0,
      pointValueVnd: row.pointValueVnd ?? state?.pointValueVnd ?? 1,
      expiryMs: row.expiryMs ?? state?.expiryMs ?? 0,
      noticeDays: row.noticeDays ?? state?.noticeDays ?? NOTICE_DAYS.default,
    };
  return {
    earnBps: row.change === 'EARN_RATE' ? row.earnBps! : state.earnBps,
    pointValueVnd: row.change === 'POINT_VALUE' ? row.pointValueVnd! : state.pointValueVnd,
    expiryMs: row.change === 'POINT_EXPIRY' ? row.expiryMs! : state.expiryMs,
    noticeDays: row.change === 'NOTICE_PERIOD' ? row.noticeDays! : state.noticeDays,
  };
}

function versionOf(row: RuleChangeRow, state: RulesState): ProgramRulesVersion {
  return {
    version: row.version,
    change: row.change,
    earnBps: state.earnBps,
    pointValueVnd: state.pointValueVnd,
    ...describeExpiryMs(state.expiryMs),
    noticeDays: state.noticeDays,
    announcedAt: row.announcedAt.toISOString(),
    effectiveAt: row.effectiveAt.toISOString(),
    favourable: row.favourable,
  };
}

/**
 * A program's rules from its versions: the applied ones in the order they took effect give `history`
 * and `current`; the scheduled ones, folded on top in date order, give `upcoming` (one already on its
 * way to the chain shows once it is applied). Null before set-up.
 */
export function foldProgramRules(rows: RuleChangeRow[]): ProgramRules | null {
  const byDate = (a: RuleChangeRow, b: RuleChangeRow) =>
    a.effectiveAt.getTime() - b.effectiveAt.getTime() || a.version - b.version;
  const applied = rows.filter((row) => row.status === 'APPLIED').sort(byDate);
  if (!applied.length) return null;
  let state: RulesState | null = null;
  const history: ProgramRulesVersion[] = [];
  for (const row of applied) {
    state = apply(state, row);
    history.push(versionOf(row, state));
  }
  const upcoming: ProgramRulesVersion[] = [];
  let next = state!;
  for (const row of rows.filter((r) => r.status === 'SCHEDULED').sort(byDate)) {
    next = apply(next, row);
    upcoming.push(versionOf(row, next));
  }
  return { current: history[history.length - 1], upcoming, history: history.reverse() };
}

/** Every version of an organization's rules, oldest first. */
export function ruleChangesOf(db: DrizzleDb, organizationId: string) {
  return db
    .select()
    .from(programRuleChanges)
    .where(eq(programRuleChanges.organizationId, organizationId))
    .orderBy(asc(programRuleChanges.version));
}

/** The version that `rules` would show for one row, folded over the organization's other versions. */
async function publicVersion(tx: DrizzleDb, row: RuleChangeRow): Promise<ProgramRulesVersion> {
  const rows = await ruleChangesOf(tx, row.organizationId);
  const rules = foldProgramRules(rows);
  const found = [...(rules?.history ?? []), ...(rules?.upcoming ?? [])].find((v) => v.version === row.version);
  return found!;
}

/** Version 1: the rules the program went live with. Written in the transaction that activates it. */
export async function recordSetUp(
  tx: DrizzleDb,
  program: { organizationId: string; earnBps: number; pointValueVnd: number; expiryMs: number; noticeDays: number },
  at = new Date(),
) {
  await tx.insert(programRuleChanges).values({
    organizationId: program.organizationId,
    version: 1,
    change: 'SET_UP',
    earnBps: program.earnBps,
    pointValueVnd: program.pointValueVnd,
    expiryMs: program.expiryMs,
    noticeDays: program.noticeDays,
    favourable: true,
    announcedAt: at,
    effectiveAt: at,
    status: 'APPLIED',
    appliedAt: at,
  });
}

/**
 * Cancels the change of `change`'s kind still waiting for its date, if any: a new change of a kind
 * replaces it. Returns whether one was cancelled. The caller holds the organization row FOR UPDATE.
 */
export async function cancelScheduled(tx: DrizzleDb, organizationId: string, change?: ProgramRuleChange) {
  const cancelled = await tx
    .update(programRuleChanges)
    .set({ status: 'CANCELLED' })
    .where(
      and(
        eq(programRuleChanges.organizationId, organizationId),
        eq(programRuleChanges.status, 'SCHEDULED'),
        ...(change ? [eq(programRuleChanges.change, change)] : []),
      ),
    )
    .returning({ id: programRuleChanges.id });
  return cancelled.length > 0;
}

/**
 * Adds the next version. `APPLIED` now sends `program.rules.changed`; `SCHEDULED` sends
 * `program.rules.scheduled`, so the merchant can tell members before it takes effect; `APPLYING`
 * sends nothing until the chain settles it. The caller holds the organization row FOR UPDATE, which
 * serializes version numbers.
 */
export async function addRuleChange(
  tx: DrizzleDb,
  values: {
    organizationId: string;
    change: Exclude<ProgramRuleChange, 'SET_UP'>;
    earnBps?: number;
    pointValueVnd?: number;
    expiryMs?: number;
    noticeDays?: number;
    favourable: boolean;
    announcedAt: Date;
    effectiveAt: Date;
    status: 'SCHEDULED' | 'APPLYING' | 'APPLIED';
    changeRequestId?: string;
  },
): Promise<RuleChangeRow> {
  const [{ latest }] = await tx
    .select({ latest: max(programRuleChanges.version) })
    .from(programRuleChanges)
    .where(eq(programRuleChanges.organizationId, values.organizationId));
  const [row] = await tx
    .insert(programRuleChanges)
    .values({
      ...values,
      version: (latest ?? 0) + 1,
      ...(values.status === 'APPLIED' ? { appliedAt: values.announcedAt } : {}),
    })
    .returning();
  if (values.status !== 'APPLYING')
    await recordEvent(
      tx,
      {
        organizationId: values.organizationId,
        type: values.status === 'APPLIED' ? 'program.rules.changed' : 'program.rules.scheduled',
        payload: { rules: await publicVersion(tx, row) },
      },
      { audit: 'always' },
    );
  return row;
}

/** Whether a policy rotation is queued, running, or ended UNKNOWN: two must never race. */
export async function policyRotationInFlight(tx: DrizzleDb, organizationId: string) {
  const [inFlight] = await tx
    .select({ id: operations.id })
    .from(operations)
    .where(
      and(
        eq(operations.tenantId, organizationId),
        eq(operations.commandType, POLICY_ROTATION_COMMAND),
        inArray(operations.status, ['PENDING', 'PROCESSING', 'UNKNOWN']),
      ),
    );
  return !!inFlight;
}

/**
 * Queues the policy rotation that puts an earn-rate or an expiry change on-chain: a new policy with
 * `earnBps` and `expiryMs`, the other kept as the program has it. The worker settles the version.
 */
export async function queuePolicyRotation(
  tx: DrizzleDb,
  program: typeof programs.$inferSelect,
  change: { earnBps?: number; expiryMs?: number; changeRequestId: string | null; ruleChangeId: string },
) {
  await acceptCommand(tx, {
    tenantId: program.organizationId,
    idempotencyKey: change.changeRequestId
      ? `earn-rate-change-${change.changeRequestId}`
      : `program-rule-change-${change.ruleChangeId}`,
    commandType: POLICY_ROTATION_COMMAND,
    payload: {
      earnBps: change.earnBps ?? program.earnBps,
      ...(change.expiryMs !== undefined ? { expiryMs: change.expiryMs } : {}),
      fromPolicyVersion: program.policyVersion,
      previousEarnBps: program.earnBps,
      changeRequestId: change.changeRequestId,
      ruleChangeId: change.ruleChangeId,
    },
  });
}

/**
 * Settles the version a policy rotation applied: `APPLIED` with `program.rules.changed`, or `FAILED`
 * with `program.rules.failed`. An UNKNOWN rotation leaves it `APPLYING` until an operator settles it.
 */
export async function settleRuleChange(
  tx: DrizzleDb,
  ruleChangeId: string,
  outcome: 'SUBMITTED' | 'FAILED' | 'UNKNOWN',
  reason: string,
) {
  if (outcome === 'UNKNOWN') return;
  const [row] = await tx
    .update(programRuleChanges)
    .set(outcome === 'SUBMITTED' ? { status: 'APPLIED', appliedAt: new Date() } : { status: 'FAILED' })
    .where(and(eq(programRuleChanges.id, ruleChangeId), eq(programRuleChanges.status, 'APPLYING')))
    .returning();
  if (!row) return;
  if (outcome === 'SUBMITTED')
    await recordEvent(
      tx,
      {
        organizationId: row.organizationId,
        type: 'program.rules.changed',
        payload: { rules: await publicVersion(tx, row) },
      },
      { audit: 'always' },
    );
  else
    await recordEvent(
      tx,
      {
        organizationId: row.organizationId,
        type: 'program.rules.failed',
        payload: { version: row.version, change: row.change, outcome: 'FAILED', reason },
      },
      { audit: 'always' },
    );
}

/**
 * The organization worker's tick: applies every scheduled change whose date has come. A point-value or
 * notice-period change applies in the database; an
 * earn-rate or expiry change queues its policy rotation, unless one is already on its way (it waits for
 * the next tick). Returns how many changes it moved.
 */
export async function applyDueRuleChanges(db: DrizzleDb, now = new Date()): Promise<number> {
  let moved = 0;
  const due = await db
    .select({ id: programRuleChanges.id, organizationId: programRuleChanges.organizationId })
    .from(programRuleChanges)
    .where(and(eq(programRuleChanges.status, 'SCHEDULED'), lte(programRuleChanges.effectiveAt, now)))
    .orderBy(asc(programRuleChanges.effectiveAt), asc(programRuleChanges.version))
    .limit(50);
  for (const { id, organizationId } of due) {
    moved += await db.transaction(async (tx) => {
      const [program] = await tx
        .select()
        .from(programs)
        .where(eq(programs.organizationId, organizationId))
        .for('update');
      const [row] = await tx
        .select()
        .from(programRuleChanges)
        .where(and(eq(programRuleChanges.id, id), eq(programRuleChanges.status, 'SCHEDULED')))
        .for('update', { skipLocked: true });
      if (!row || program?.status !== 'ACTIVE') return 0;
      if (row.change === 'POINT_VALUE' || row.change === 'NOTICE_PERIOD') {
        // No chain step: both are Core's alone.
        await tx
          .update(programs)
          .set(row.change === 'POINT_VALUE' ? { pointValueVnd: row.pointValueVnd! } : { noticeDays: row.noticeDays! })
          .where(eq(programs.id, program.id));
        const [applied] = await tx
          .update(programRuleChanges)
          .set({ status: 'APPLIED', appliedAt: now })
          .where(eq(programRuleChanges.id, row.id))
          .returning();
        await recordEvent(
          tx,
          { organizationId, type: 'program.rules.changed', payload: { rules: await publicVersion(tx, applied) } },
          { audit: 'always' },
        );
        return 1;
      }
      if (await policyRotationInFlight(tx, organizationId)) return 0;
      await tx.update(programRuleChanges).set({ status: 'APPLYING' }).where(eq(programRuleChanges.id, row.id));
      await queuePolicyRotation(tx, program, {
        ...(row.change === 'EARN_RATE' ? { earnBps: row.earnBps! } : { expiryMs: row.expiryMs! }),
        // Under its request's key, which is free: nothing was queued when it was scheduled.
        changeRequestId: row.changeRequestId,
        ruleChangeId: row.id,
      });
      return 1;
    });
  }
  return moved;
}

/** The point-value decrease waiting for its date, for `ProgramTerms.pendingPointValue`. */
export async function pendingPointValueOf(db: DrizzleDb, organizationId: string) {
  const [row] = await db
    .select({ vnd: programRuleChanges.pointValueVnd, effectiveAt: programRuleChanges.effectiveAt })
    .from(programRuleChanges)
    .where(
      and(
        eq(programRuleChanges.organizationId, organizationId),
        eq(programRuleChanges.change, 'POINT_VALUE'),
        eq(programRuleChanges.status, 'SCHEDULED'),
      ),
    )
    .orderBy(desc(programRuleChanges.effectiveAt))
    .limit(1);
  return row ? { vnd: row.vnd!, effectiveAt: row.effectiveAt.toISOString() } : null;
}

/** `pendingPointValue` beside a `programs` row, for list reads: one subquery, as `vnd@ISO date`. */
export const pendingPointValueColumn = sql<
  string | null
>`(select prc.point_value_vnd || '@' || to_char(prc.effective_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') from program_rule_changes prc where prc.organization_id = ${programs.organizationId} and prc.change = 'POINT_VALUE' and prc.status = 'SCHEDULED' order by prc.effective_at desc limit 1)`;

/** Reads `pendingPointValueColumn`. */
export function parsePendingPointValue(value: string | null) {
  if (!value) return null;
  const [vnd, effectiveAt] = value.split('@');
  return { vnd: Number(vnd), effectiveAt };
}

/** `pendingPointValueColumn` for one organization, for reads that load the `programs` row alone. */
export async function pendingPointValueText(db: DrizzleDb, organizationId: string) {
  const row = await pendingPointValueOf(db, organizationId);
  return row ? `${row.vnd}@${row.effectiveAt}` : null;
}
