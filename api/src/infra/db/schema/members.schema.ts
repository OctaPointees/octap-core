import { sql } from 'drizzle-orm';
import { date, jsonb, pgEnum, pgPolicy, pgTable, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core';
import { authenticatedRole, authUid } from 'drizzle-orm/supabase';
import { organizations } from './organizations.schema.js';

export const customerStatusEnum = pgEnum('customer_status', ['ACTIVE', 'BLOCKED', 'PENDING_VERIFICATION']);
export const customerGenderEnum = pgEnum('customer_gender', ['MALE', 'FEMALE', 'OTHER']);
export const customerIncomeBandEnum = pgEnum('customer_income_band', [
  'UNDER_5M',
  'FROM_5M_TO_10M',
  'FROM_10M_TO_20M',
  'FROM_20M_TO_50M',
  'OVER_50M',
]);
export const customerMaritalStatusEnum = pgEnum('customer_marital_status', [
  'SINGLE',
  'MARRIED',
  'DIVORCED',
  'WIDOWED',
]);

/**
 * CUSTOMER: one person across OctaP: who Google and zkLogin say they are (Sui address, Google email
 * and picture). What they tell a business (name, phone, the sign-up details) is kept per business, on
 * `organization_customers`.
 */
export const customers = pgTable(
  'customers',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    suiAddress: text('sui_address').unique(),
    email: text('email').unique(),
    avatarUrl: text('avatar_url'),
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
 * ORGANIZATION CUSTOMER: a customer's membership of one organization, with what they told it: the
 * name and phone number they gave it, and the sign-up details its page asked for.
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
    /**
     * No longer used (OCT-408; levels are in `membership_customer_levels`). Kept, empty, for one release so
     * instances still running the previous one can insert a customer while a deploy rolls out.
     */
    tier: text('tier'),
    status: text('status').default('ACTIVE').notNull(),
    metadata: jsonb('metadata').default({}),
    /** The name the customer gave this business; Google's at first, until they change it. */
    displayName: text('display_name'),
    /**
     * The number the customer gave this business and verified with a code (`+84…`). One member per
     * number in a business; another business may have another number for the same customer. Null
     * while they gave none, or after they stopped sharing it (member portal).
     */
    phoneNumber: text('phone_number'),
    phoneVerifiedAt: timestamp('phone_verified_at', { withTimezone: true }),
    /**
     * When the customer agreed to give this business their details: the number and what its sign-in
     * page asked for. Null for a member who never did (one who joined before OCT-424 without sharing).
     */
    infoConsentAt: timestamp('info_consent_at', { withTimezone: true }),
    /** The sign-up details, each only when this business's page asked for it (`sign_in_profile_fields`). */
    dateOfBirth: date('date_of_birth', { mode: 'string' }),
    gender: customerGenderEnum('gender'),
    address: text('address'),
    occupation: text('occupation'),
    monthlyIncome: customerIncomeBandEnum('monthly_income'),
    maritalStatus: customerMaritalStatusEnum('marital_status'),
    /**
     * When the member agreed to get offers from this business by email, SMS or Zalo: a box each on the
     * sign-in page, or the member portal. Null while they haven't, or after they withdrew it.
     */
    emailMarketingConsentAt: timestamp('email_marketing_consent_at', { withTimezone: true }),
    smsMarketingConsentAt: timestamp('sms_marketing_consent_at', { withTimezone: true }),
    zaloMarketingConsentAt: timestamp('zalo_marketing_consent_at', { withTimezone: true }),
    joinedAt: timestamp('joined_at', { withTimezone: true }).defaultNow().notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex('org_customer_unique_idx').on(t.organizationId, t.customerId),
    // Target of the membership tables' (organization_id, member_id) keys.
    uniqueIndex('org_customer_org_id_idx').on(t.organizationId, t.id),
    uniqueIndex('org_customer_phone_idx').on(t.organizationId, t.phoneNumber),
    pgPolicy('tenant_or_user_access_org_customer', {
      for: 'select',
      to: authenticatedRole,
      using: sql`${t.customerId} = ${authUid} or ${t.organizationId}::text = coalesce(current_setting('app.current_tenant_id', true), (current_setting('request.jwt.claims', true)::jsonb ->> 'tenant_id'))`,
    }),
  ],
);
