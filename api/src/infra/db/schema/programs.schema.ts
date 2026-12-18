import { sql } from 'drizzle-orm';
import {
  bigint,
  boolean,
  check,
  date,
  index,
  integer,
  pgPolicy,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import type { ProgramRuleChange } from '@octap/contracts';
import { authenticatedRole } from 'drizzle-orm/supabase';
import { organizations } from './organizations.schema.js';

/**
 * PROGRAM: one organization's on-chain loyalty program. Created once by `domain/programs`'
 * provisioning flow (an approved `PROVISION_PROGRAM` change request) — a new policy version is a new on-chain
 * object and a new `policyVersionId`/`earnBps`/`expiryMs`, not a mutation of this row.
 *
 * The row is inserted as a `PROVISIONING` reservation *before* any chain call, so the unique
 * index on `organization_id` is what serializes concurrent provisioning — the on-chain ids are
 * null until the chain calls succeed and the row flips to `ACTIVE`.
 */
export const programs = pgTable(
  'programs',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    organizationId: uuid('organization_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    status: text('status').default('PROVISIONING').notNull(),
    programControlId: text('program_control_id'),
    adminCapId: text('admin_cap_id'),
    policyVersionId: text('policy_version_id'),
    issuerCapId: text('issuer_cap_id'),
    policyVersion: integer('policy_version').notNull(),
    /** % back in basis points of the purchase value; the active on-chain policy's `earn_bps`. */
    earnBps: integer('earn_bps').notNull(),
    /**
     * Whole ₫ off one point is worth, now. Core-only: an earn sends the chain the purchase counted in
     * whole point-values (`floor(purchase / pointValueVnd)`), so the policy's `earn_bps` is the % back
     * at any point value, and changing the value never touches the chain.
     */
    pointValueVnd: integer('point_value_vnd').default(1).notNull(),
    expiryMs: bigint('expiry_ms', { mode: 'number' }).notNull(),
    /**
     * The notice period, in days (30–90), chosen at set-up: a change that gives members less applies
     * this long after it is announced (`program_rule_changes`).
     */
    noticeDays: integer('notice_days').default(30).notNull(),
    /** Operation and budget shards always share one count and one index (see `budget_shard.move`). */
    shardCount: integer('shard_count').notNull(),
    /** Issuance budget in credits at provisioning time, split across `budgetShardIds`. */
    totalBudget: bigint('total_budget', { mode: 'number' }).notNull(),
    /**
     * The most the program may ever be funded with: the initial budget plus every top-up not known to
     * have failed. The Owner chooses it (at set-up, then through `PROGRAM_CAP_CHANGE`) and a System
     * Admin approves it; a top-up within it applies without review. Core-only: the chain never sees it.
     */
    budgetCap: bigint('budget_cap', { mode: 'number' }).notNull(),
    /**
     * The last `budget.low` `USED_PERCENT` threshold reported, one of `budgetAlertPercents`, or 0. Stops a
     * crossing being sent twice; it moves down with usage (a top-up), and back to 0 when the Owner
     * changes the percentages, so the highest one already passed is reported once more.
     */
    budgetWarningThreshold: integer('budget_warning_threshold').default(0).notNull(),
    /** The Owner's budget alerts (`BudgetAlertSettings`): percentages of the budget used, lowest first. */
    budgetAlertPercents: integer('budget_alert_percents')
      .array()
      .default(sql`'{80,95}'::integer[]`)
      .notNull(),
    /** Alert when the budget lasts fewer days than this; null is off. */
    budgetAlertDaysLeft: integer('budget_alert_days_left').default(14),
    /** Alert when the points issued since midnight pass this; null is off. */
    budgetAlertDailyPoints: bigint('budget_alert_daily_points', { mode: 'number' }),
    /** Alert when no earn came in for this many hours; null is off. */
    budgetAlertQuietHours: integer('budget_alert_quiet_hours'),
    /** Email the Owners each budget alert. */
    budgetAlertEmail: boolean('budget_alert_email').default(true).notNull(),
    /** When an Owner last changed the alerts; null while they are the defaults. */
    budgetAlertsUpdatedAt: timestamp('budget_alerts_updated_at', { withTimezone: true }),
    /** The organization's day the last `DAYS_LEFT` alert went out: at most one a day. */
    budgetDaysAlertedOn: date('budget_days_alerted_on', { mode: 'string' }),
    /** The organization's day the last `DAILY_ABOVE` alert went out: at most one a day. */
    budgetDailyAlertedOn: date('budget_daily_alerted_on', { mode: 'string' }),
    /**
     * The last earn a `NO_EARNS` alert was about: one alert per quiet spell, until an earn after it
     * starts the next.
     */
    budgetQuietAlertedFor: timestamp('budget_quiet_alerted_for', { withTimezone: true }),
    /** `OperationShard` object ids in shard-index order; null until `ACTIVE`, like the ids above. */
    operationShardIds: text('operation_shard_ids').array(),
    /** `BudgetShard` object ids in shard-index order; null until `ACTIVE`. */
    budgetShardIds: text('budget_shard_ids').array(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex('programs_organization_id_idx').on(t.organizationId),
    check('programs_budget_cap_covers_initial_budget', sql`${t.budgetCap} >= ${t.totalBudget}`),
    check('programs_point_value_vnd_positive', sql`${t.pointValueVnd} >= 1`),
    check('programs_notice_days_range', sql`${t.noticeDays} between 30 and 90`),
    check(
      'programs_budget_alert_percents',
      sql`cardinality(${t.budgetAlertPercents}) between 1 and 5 and 1 <= all(${t.budgetAlertPercents}) and 99 >= all(${t.budgetAlertPercents})`,
    ),
    check(
      'programs_budget_alert_days_left',
      sql`${t.budgetAlertDaysLeft} is null or ${t.budgetAlertDaysLeft} between 1 and 365`,
    ),
    check(
      'programs_budget_alert_daily_points',
      sql`${t.budgetAlertDailyPoints} is null or ${t.budgetAlertDailyPoints} >= 1`,
    ),
    check(
      'programs_budget_alert_quiet_hours',
      sql`${t.budgetAlertQuietHours} is null or ${t.budgetAlertQuietHours} between 1 and 168`,
    ),
    pgPolicy('tenant_can_view_own_program', {
      for: 'select',
      to: authenticatedRole,
      using: sql`${t.organizationId}::text = coalesce(current_setting('app.current_tenant_id', true), (current_setting('request.jwt.claims', true)::jsonb ->> 'tenant_id'))`,
    }),
  ],
);

/**
 * PROGRAM RULE CHANGE: one version of a program's rules (`ProgramRules`). Version 1 (`SET_UP`) is
 * written when the program goes live; every later change by the Owner adds the next version, with
 * the value it changes and when it takes effect. A change good for members takes effect at once; one
 * that gives them less waits the program's notice period (`notice_days`) as `SCHEDULED`, and
 * the organization worker applies it on its date. A change of the same kind made before then
 * replaces it (`CANCELLED`).
 *
 * `status`: `SCHEDULED` (announced, not yet due), `APPLYING` (its policy rotation is on its way to the
 * chain), `APPLIED`, `CANCELLED`, `FAILED` (the chain refused it; the rules did not change).
 */
export const programRuleChanges = pgTable(
  'program_rule_changes',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    organizationId: uuid('organization_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    version: integer('version').notNull(),
    change: text('change').$type<ProgramRuleChange>().notNull(),
    /** The changed value; for `SET_UP`, every value. Null when the change is about something else. */
    earnBps: integer('earn_bps'),
    pointValueVnd: integer('point_value_vnd'),
    expiryMs: bigint('expiry_ms', { mode: 'number' }),
    noticeDays: integer('notice_days'),
    favourable: boolean('favourable').notNull(),
    announcedAt: timestamp('announced_at', { withTimezone: true }).defaultNow().notNull(),
    effectiveAt: timestamp('effective_at', { withTimezone: true }).notNull(),
    status: text('status').$type<'SCHEDULED' | 'APPLYING' | 'APPLIED' | 'CANCELLED' | 'FAILED'>().notNull(),
    /** The Owner's change request, when there was one. Never shown to members. */
    changeRequestId: uuid('change_request_id'),
    appliedAt: timestamp('applied_at', { withTimezone: true }),
  },
  (t) => [
    uniqueIndex('program_rule_changes_org_version_idx').on(t.organizationId, t.version),
    index('program_rule_changes_due_idx').on(t.status, t.effectiveAt),
    check(
      'program_rule_changes_status',
      sql`${t.status} in ('SCHEDULED', 'APPLYING', 'APPLIED', 'CANCELLED', 'FAILED')`,
    ),
    check(
      'program_rule_changes_change',
      sql`${t.change} in ('SET_UP', 'EARN_RATE', 'POINT_EXPIRY', 'POINT_VALUE', 'NOTICE_PERIOD')`,
    ),
    pgPolicy('tenant_can_view_own_program_rule_changes', {
      for: 'select',
      to: authenticatedRole,
      using: sql`${t.organizationId}::text = coalesce(current_setting('app.current_tenant_id', true), (current_setting('request.jwt.claims', true)::jsonb ->> 'tenant_id'))`,
    }),
  ],
);
