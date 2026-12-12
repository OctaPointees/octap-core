import { sql } from 'drizzle-orm';
import { date, jsonb, pgEnum, pgPolicy, pgTable, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core';
import { authenticatedRole, authUid } from 'drizzle-orm/supabase';
import { organizations } from './organizations.schema.js';

export const customerStatusEnum = pgEnum('customer_status', ['ACTIVE', 'BLOCKED', 'PENDING_VERIFICATION']);
export const customerGenderEnum = pgEnum('customer_gender', ['MALE', 'FEMALE', 'OTHER']);

/**
 * END USER: Global customer identities (zkLogin address, phone, email).
 */
export const customers = pgTable(
  'customers',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    suiAddress: text('sui_address').unique(),
    email: text('email').unique(),
    phoneNumber: text('phone_number').unique(),
    /** When the customer proved `phone_number` with a code (OCT-280). Null while there is none. */
    phoneVerifiedAt: timestamp('phone_verified_at', { withTimezone: true }),
    /**
     * When the customer first agreed to share a number (OCT-280). What each business may see is its own
     * `organization_customers.phone_consent_at` (OCT-424).
     */
    phoneConsentAt: timestamp('phone_consent_at', { withTimezone: true }),
    displayName: text('display_name'),
    avatarUrl: text('avatar_url'),
    /**
     * Given at sign-up when a business's sign-in page asks for them (`sign_in_profile_fields`). Each
     * business sees only what the customer shared with it: `organization_customers.shared_profile_fields`.
     */
    dateOfBirth: date('date_of_birth', { mode: 'string' }),
    gender: customerGenderEnum('gender'),
    address: text('address'),
    status: customerStatusEnum('status').default('ACTIVE').notNull(),
    metadata: jsonb('metadata').default({}),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    pgPolicy('customers_can_view_own_profile', {
      for: 'select',
      to: authenticatedRole,
      using: sql`${t.id} = ${authUid}`,
    }),
  ],
);

/**
 * ORGANIZATION END USER: The customer's loyalty profile enrolled within a specific Organization.
 */
export const organizationCustomers = pgTable(
  'organization_customers',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    organizationId: uuid('organization_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    customerId: uuid('customer_id')
      .notNull()
      .references(() => customers.id, { onDelete: 'cascade' }),
    externalMemberId: text('external_member_id'),
    /**
     * No longer used (OCT-408; levels are in `membership_customer_levels`). Kept, empty, for one release so
     * instances still running the previous one can insert a customer while a deploy rolls out.
     */
    tier: text('tier'),
    status: text('status').default('ACTIVE').notNull(),
    metadata: jsonb('metadata').default({}),
    /**
     * When the customer agreed to share their phone number with this business (OCT-424). Null: the
     * business sees no number for them, and can't find them by it.
     */
    phoneConsentAt: timestamp('phone_consent_at', { withTimezone: true }),
    /**
     * The details (`DATE_OF_BIRTH`, `GENDER`, `ADDRESS`) the customer agreed to share with this business
     * when they signed up at it. The business sees only these of `customers`' values.
     */
    sharedProfileFields: text('shared_profile_fields')
      .array()
      .default(sql`'{}'::text[]`)
      .notNull(),
    joinedAt: timestamp('joined_at', { withTimezone: true }).defaultNow().notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex('org_customer_unique_idx').on(t.organizationId, t.customerId),
    // Target of the membership tables' (organization_id, member_id) keys.
    uniqueIndex('org_customer_org_id_idx').on(t.organizationId, t.id),
    uniqueIndex('org_external_member_id_idx').on(t.organizationId, t.externalMemberId),
    pgPolicy('tenant_or_user_access_org_customer', {
      for: 'select',
      to: authenticatedRole,
      using: sql`${t.customerId} = ${authUid} or ${t.organizationId}::text = coalesce(current_setting('app.current_tenant_id', true), (current_setting('request.jwt.claims', true)::jsonb ->> 'tenant_id'))`,
    }),
  ],
);
