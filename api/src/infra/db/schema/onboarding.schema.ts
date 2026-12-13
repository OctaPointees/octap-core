import { index, integer, pgEnum, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core';
import { systemUsers } from './auth.schema.js';
import { organizations } from './organizations.schema.js';

/**
 * Steps of business onboarding that leave no other trace, for the System Admin's onboarding
 * monitor: the setup wizard's pages (`WIZARD_*`, `VERIFY_OPENED`, reported by the console), a phone
 * code asked for, the details-step check and its result, a liveness challenge issued
 * (`EKYC_STARTED`), and each call to the eKYC service (`EKYC_CHECKED`, with how long it took).
 * Applications, eKYC attempts, certificates and reviews are counted from their own tables.
 */
export const onboardingStepEnum = pgEnum('onboarding_step', [
  'PHONE_CODE_SENT',
  'WIZARD_TYPE',
  'WIZARD_DETAILS',
  'DETAILS_CHECKED',
  'WIZARD_REVIEW',
  'VERIFY_OPENED',
  'EKYC_STARTED',
  'EKYC_CHECKED',
]);
export const onboardingEventOutcomeEnum = pgEnum('onboarding_event_outcome', ['OK', 'REFUSED', 'ERROR']);

/**
 * ONBOARDING EVENTS: one row per step reached. No personal data beyond the account: `detail` is a
 * short code (why a check refused, which service call failed), never what was typed. Platform-wide:
 * RLS on with no policy, read only by the trusted connection for System Admins.
 */
export const onboardingEvents = pgTable(
  'onboarding_events',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    userId: uuid('user_id')
      .notNull()
      .references(() => systemUsers.id, { onDelete: 'cascade' }),
    organizationId: uuid('organization_id').references(() => organizations.id, { onDelete: 'set null' }),
    step: onboardingStepEnum('step').notNull(),
    outcome: onboardingEventOutcomeEnum('outcome').default('OK').notNull(),
    detail: text('detail'),
    durationMs: integer('duration_ms'),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    index('onboarding_events_user_idx').on(t.userId, t.step, t.createdAt),
    index('onboarding_events_step_idx').on(t.step, t.createdAt),
  ],
).enableRLS();

/**
 * ACCOUNT ORGANIZATION LIMIT CHANGES: each time a System Admin gave an account its own organization
 * limit, or the default back, with why. Not an organization's audit log: the limit is the account's.
 * Platform-wide: RLS on with no policy, read only by the trusted connection for System Admins.
 */
export const accountOrganizationLimitChanges = pgTable(
  'account_organization_limit_changes',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    userId: uuid('user_id')
      .notNull()
      .references(() => systemUsers.id, { onDelete: 'cascade' }),
    /** null: the default. */
    fromLimit: integer('from_limit'),
    toLimit: integer('to_limit'),
    reason: text('reason').notNull(),
    changedById: uuid('changed_by_id').references(() => systemUsers.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [index('account_organization_limit_changes_user_idx').on(t.userId, t.createdAt)],
).enableRLS();
