import { sql } from 'drizzle-orm';
import {
  bigint,
  check,
  foreignKey,
  index,
  integer,
  jsonb,
  pgEnum,
  pgPolicy,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import { authenticatedRole } from 'drizzle-orm/supabase';
import { auditActorTypeEnum } from './audit.schema.js';
import { organizationCustomers } from './members.schema.js';
import { organizations } from './organizations.schema.js';

/** OFF: no levels. OCTAP: Core runs them. OWN_CODE: the business's server decides, Core only shows. */
export const membershipModeEnum = pgEnum('membership_mode', ['OFF', 'OCTAP', 'OWN_CODE']);
/** What moves a customer up. MANUAL: nothing does, levels are set by hand. */
export const membershipRuleEnum = pgEnum('membership_rule', [
  'POINTS_EARNED',
  'MONEY_SPENT',
  'PURCHASE_COUNT',
  'MANUAL',
]);
export const membershipDowngradeEnum = pgEnum('membership_downgrade', ['NEVER', 'YEARLY']);
export const membershipLevelSourceEnum = pgEnum('membership_level_source', ['AUTOMATIC', 'MANUAL', 'OWN_CODE']);
export const membershipChangeCauseEnum = pgEnum('membership_change_cause', [
  'MOVED_UP',
  'MOVED_DOWN',
  'SET_BY_OWNER',
  'SET_BY_SERVER',
  'MANUAL_REMOVED',
  'LEVEL_REMOVED',
]);

const tenant = (organizationId: unknown) =>
  sql`${organizationId}::text = coalesce(current_setting('app.current_tenant_id', true), (current_setting('request.jwt.claims', true)::jsonb ->> 'tenant_id'))`;

/** MEMBERSHIP SETTINGS (OCT-408): one row per organization that ever opened them; no row is OFF. */
export const membershipSettings = pgTable(
  'membership_settings',
  {
    organizationId: uuid('organization_id')
      .primaryKey()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    mode: membershipModeEnum('mode').default('OFF').notNull(),
    /** Null until the Owner picks one. Copied from a template: templates live in code and never change this. */
    rule: membershipRuleEnum('rule'),
    downgrade: membershipDowngradeEnum('downgrade').default('NEVER').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    check('membership_settings_octap_rule', sql`${t.mode} <> 'OCTAP' or ${t.rule} is not null`),
    pgPolicy('tenant_manage_membership_settings', {
      for: 'all',
      to: authenticatedRole,
      using: tenant(t.organizationId),
    }),
  ],
);

/** MEMBERSHIP LEVEL: one of an organization's own levels, lowest `position` first. */
export const membershipLevels = pgTable(
  'membership_levels',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    organizationId: uuid('organization_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    position: integer('position').notNull(),
    /** In the rule's own unit (points, money, purchases); null while the rule is MANUAL or unset. */
    target: bigint('target', { mode: 'number' }),
    /** Extra points (OCT-411): the boost on every earn of a customer at this level. 10000 (1x) gives none. */
    multiplierBps: integer('multiplier_bps').default(10_000).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    // Target of the (organization_id, level_id) key: a customer's level is their own organization's.
    uniqueIndex('membership_levels_org_id_idx').on(t.organizationId, t.id),
    check('membership_levels_target', sql`${t.target} is null or ${t.target} >= 0`),
    check('membership_levels_multiplier', sql`${t.multiplierBps} between 10000 and 100000`),
    pgPolicy('tenant_manage_membership_levels', {
      for: 'all',
      to: authenticatedRole,
      using: tenant(t.organizationId),
    }),
  ],
);

/**
 * CUSTOMER LEVEL: one row per customer who enrolled, bought, or was given a level. `checkRequestedAt`
 * is the queue of the level worker: an earn sets it in the transaction that confirms it, so a purchase
 * is never missed, whatever the mode is at that moment.
 */
export const membershipCustomerLevels = pgTable(
  'membership_customer_levels',
  {
    memberId: uuid('member_id').primaryKey(),
    organizationId: uuid('organization_id').notNull(),
    levelId: uuid('level_id'),
    /** MANUAL survives every automatic check until the Owner removes it. */
    source: membershipLevelSourceEnum('source').default('AUTOMATIC').notNull(),
    reachedAt: timestamp('reached_at', { withTimezone: true }),
    checkRequestedAt: timestamp('check_requested_at', { withTimezone: true }),
    /**
     * A reversed earn whose check is still waiting. That check may lower the level at once: a refund
     * undoes a purchase. The latest reversal wins; the check clears it.
     */
    reversedTransactionId: uuid('reversed_transaction_id'),
    /** When this customer may move down; null when they never do. */
    nextDownCheckAt: timestamp('next_down_check_at', { withTimezone: true }),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    // Composite keys, so a row's customer and level are always its own organization's.
    foreignKey({
      name: 'membership_customer_levels_member_fk',
      columns: [t.organizationId, t.memberId],
      foreignColumns: [organizationCustomers.organizationId, organizationCustomers.id],
    }).onDelete('cascade'),
    foreignKey({
      name: 'membership_customer_levels_level_fk',
      columns: [t.organizationId, t.levelId],
      foreignColumns: [membershipLevels.organizationId, membershipLevels.id],
    }),
    index('membership_customer_levels_level_idx').on(t.organizationId, t.levelId),
    index('membership_customer_levels_check_idx')
      .on(t.organizationId, t.checkRequestedAt)
      .where(sql`${t.checkRequestedAt} is not null`),
    index('membership_customer_levels_down_idx')
      .on(t.organizationId, t.nextDownCheckAt)
      .where(sql`${t.nextDownCheckAt} is not null`),
    pgPolicy('tenant_manage_membership_customer_levels', {
      for: 'all',
      to: authenticatedRole,
      using: tenant(t.organizationId),
    }),
  ],
);

/**
 * LEVEL CHANGE: the history. Append-only for the tenant role (no update or delete policy). Level names
 * are kept as they were, since a level can be renamed or removed later.
 */
export const membershipLevelChanges = pgTable(
  'membership_level_changes',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    organizationId: uuid('organization_id').notNull(),
    memberId: uuid('member_id').notNull(),
    fromLevelId: uuid('from_level_id'),
    fromLevelName: text('from_level_name'),
    toLevelId: uuid('to_level_id'),
    toLevelName: text('to_level_name'),
    cause: membershipChangeCauseEnum('cause').notNull(),
    actorType: auditActorTypeEnum('actor_type').notNull(),
    actorId: uuid('actor_id'),
    reason: text('reason'),
    /** An automatic move's rule: what was counted, the target, and since when. */
    rule: jsonb('rule'),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    foreignKey({
      name: 'membership_level_changes_member_fk',
      columns: [t.organizationId, t.memberId],
      foreignColumns: [organizationCustomers.organizationId, organizationCustomers.id],
    }).onDelete('cascade'),
    index('membership_level_changes_member_idx').on(t.organizationId, t.memberId, t.createdAt, t.id),
    check('membership_level_changes_actor', sql`(${t.actorType} = 'SYSTEM') = (${t.actorId} is null)`),
    pgPolicy('tenant_read_membership_level_changes', {
      for: 'select',
      to: authenticatedRole,
      using: tenant(t.organizationId),
    }),
    pgPolicy('tenant_insert_membership_level_changes', {
      for: 'insert',
      to: authenticatedRole,
      withCheck: tenant(t.organizationId),
    }),
  ],
);
