import { sql } from 'drizzle-orm';
import { boolean, index, jsonb, pgEnum, pgPolicy, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core';
import { authenticatedRole } from 'drizzle-orm/supabase';

export const organizationStatusEnum = pgEnum('organization_status', [
  'ACTIVE',
  'SUSPENDED',
  'PENDING_APPROVAL',
  'ARCHIVED',
]);

export const apiCredentialStatusEnum = pgEnum('api_credential_status', ['ACTIVE', 'REVOKED', 'EXPIRED']);
/** LIVE keys move real points on-chain; SANDBOX keys only ever touch the sandbox ledger (OCT-297). */
export const apiCredentialEnvironmentEnum = pgEnum('api_credential_environment', ['LIVE', 'SANDBOX']);
export const organizationTypeEnum = pgEnum('organization_type', ['INDIVIDUAL_HOUSEHOLD', 'COMPANY']);

/**
 * ORGANIZATION: Merchant tenants in OctaP managing loyalty programs.
 */
export const organizations = pgTable(
  'organizations',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    slug: text('slug').notNull().unique(),
    name: text('name').notNull(),
    organizationType: organizationTypeEnum('organization_type'),
    representativeName: text('representative_name'),
    legalName: text('legal_name'),
    taxId: text('tax_id'),
    /** Display logo: an https URL the Owner hosts. Changed directly, like `name`. */
    logoUrl: text('logo_url'),
    status: organizationStatusEnum('status').default('ACTIVE').notNull(),
    /** Business Developers' vouchers need an Owner's approval to go live (OCT-59). Owner-only setting. */
    voucherApprovalRequired: boolean('voucher_approval_required').default(false).notNull(),
    /**
     * MCP hosts may sign in for the organization (OCT-437). Off, sign-in refuses it and every MCP
     * token for it is refused. The dashboard assistant is Core's own and ignores it. Owner-only.
     */
    mcpEnabled: boolean('mcp_enabled').default(true).notNull(),
    /** MCP hosts may make changes (`mcp:write`). Off, every MCP connection is read-only. Owner-only. */
    mcpWritesEnabled: boolean('mcp_writes_enabled').default(true).notNull(),
    /** IANA time zone the organization's days start in: reports, "this month" for the assistant. */
    timeZone: text('time_zone').default('Asia/Ho_Chi_Minh').notNull(),
    /** ISO 4217 code of its purchase amounts. */
    currency: text('currency').default('VND').notNull(),
    /**
     * Web origins (`https://shop.example`) whose pages may receive a customer's sign-in from Core's
     * hosted sign-in page (OCT-394). Managed by the Owner or a Business Developer; empty refuses all.
     */
    signInOrigins: text('sign_in_origins')
      .array()
      .default(sql`'{}'::text[]`)
      .notNull(),
    /**
     * What the hosted sign-in page asks a new customer for besides name and phone: `DATE_OF_BIRTH`,
     * `GENDER`, `ADDRESS`, each optional for the customer. Managed by the Owner or a Business Developer.
     */
    signInProfileFields: text('sign_in_profile_fields')
      .array()
      .default(sql`'{}'::text[]`)
      .notNull(),
    suiPackageId: text('sui_package_id'),
    suiTreasuryCap: text('sui_treasury_cap'),
    metadata: jsonb('metadata').default({}),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    pgPolicy('tenant_members_can_view_organization', {
      for: 'select',
      to: authenticatedRole,
      using: sql`exists (
        select 1 from organization_memberships m
        where m.organization_id = ${t.id} and m.system_user_id = auth.uid()
      )`,
    }),
  ],
);

/** CCCD is private to Core workflows, never exposed through the public Data API. */
export const organizationIdentityDetails = pgTable('organization_identity_details', {
  organizationId: uuid('organization_id')
    .primaryKey()
    .references(() => organizations.id, { onDelete: 'cascade' }),
  nationalIdEncrypted: text('national_id_encrypted').notNull(),
  nationalIdLast4: text('national_id_last4').notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
}).enableRLS();

/**
 * API CREDENTIAL: API keys provisioned for merchant POS and backend integration.
 */
export const apiCredentials = pgTable(
  'api_credentials',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    organizationId: uuid('organization_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    keyPrefix: text('key_prefix').notNull(),
    keyHash: text('key_hash').notNull().unique(),
    scopes: jsonb('scopes').default(['read', 'write']).notNull(),
    status: apiCredentialStatusEnum('status').default('ACTIVE').notNull(),
    /** Set at issue and never changed: a key cannot move between sandbox and live. */
    environment: apiCredentialEnvironmentEnum('environment').default('LIVE').notNull(),
    lastUsedAt: timestamp('last_used_at', { withTimezone: true }),
    expiresAt: timestamp('expires_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    pgPolicy('tenant_can_manage_api_credentials', {
      for: 'all',
      to: authenticatedRole,
      using: sql`${t.organizationId}::text = coalesce(current_setting('app.current_tenant_id', true), (current_setting('request.jwt.claims', true)::jsonb ->> 'tenant_id'))`,
    }),
  ],
);

/**
 * ORGANIZATION SLUG HISTORY (OCT-367): a slug an organization was renamed away from. Until
 * `redirect_until` (90 days after the rename) it resolves to the organization's current slug, so links
 * already shared keep working, and nobody else can take it. One row per old slug: the primary key
 * keeps two organizations from holding the same one.
 *
 * RLS on with no policy: read and written as the connection owner (the resolve route is public, and a
 * rename is approved by a System Admin).
 */
export const organizationSlugHistory = pgTable(
  'organization_slug_history',
  {
    slug: text('slug').primaryKey(),
    organizationId: uuid('organization_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    redirectUntil: timestamp('redirect_until', { withTimezone: true }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [index('organization_slug_history_org_idx').on(t.organizationId)],
).enableRLS();
