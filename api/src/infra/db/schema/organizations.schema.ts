import { sql } from 'drizzle-orm';
import {
  boolean,
  check,
  customType,
  index,
  integer,
  jsonb,
  pgEnum,
  pgPolicy,
  pgTable,
  real,
  text,
  timestamp,
  uuid,
} from 'drizzle-orm/pg-core';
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
/** Whether OctaP checked who is behind the organization (eKYC). */
export const organizationVerificationStatusEnum = pgEnum('organization_verification_status', [
  'NOT_VERIFIED',
  'IN_REVIEW',
  'VERIFIED',
  'REJECTED',
]);
export const verificationOutcomeEnum = pgEnum('verification_outcome', ['PASSED', 'REVIEW', 'FAILED']);
export const registrationCertificateStatusEnum = pgEnum('registration_certificate_status', [
  'PENDING',
  'ACCEPTED',
  'REJECTED',
  'REPLACED',
]);

const bytea = customType<{ data: Buffer }>({ dataType: () => 'bytea' });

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
    /**
     * The Owner who created the organization: the applicant, or the first Owner a System Admin
     * assigned. Only they demote, suspend or restore another Owner, and nobody changes their access.
     * A `system_users` id, without a foreign key (that schema imports this one).
     */
    foundingOwnerId: uuid('founding_owner_id'),
    /**
     * When an approved closing archives the organization (#19), the founder's own `DEACTIVATE`
     * request after its notice; null otherwise. Until then nothing new is earned, created or activated.
     */
    closesAt: timestamp('closes_at', { withTimezone: true }),
    representativeName: text('representative_name'),
    legalName: text('legal_name'),
    taxId: text('tax_id'),
    /** A company's registered address, as the national business register gives it for its tax ID. */
    address: text('address'),
    /** The business's website: an https URL. Optional, changed directly, like `name`. */
    website: text('website'),
    /** Display logo: an https URL the Owner hosts. Changed directly, like `name`. */
    logoUrl: text('logo_url'),
    /** The business's terms of use: an https URL the Owner hosts. Required for a new application. */
    termsUrl: text('terms_url'),
    /** What the business does, in its own words: up to 1000 characters. */
    description: text('description'),
    status: organizationStatusEnum('status').default('ACTIVE').notNull(),
    /** The eKYC check of the person behind it. Passing it approves a pending application. */
    verificationStatus: organizationVerificationStatusEnum('verification_status').default('NOT_VERIFIED').notNull(),
    verifiedAt: timestamp('verified_at', { withTimezone: true }),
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
export const organizationIdentityDetails = pgTable(
  'organization_identity_details',
  {
    organizationId: uuid('organization_id')
      .primaryKey()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    nationalIdEncrypted: text('national_id_encrypted').notNull(),
    nationalIdLast4: text('national_id_last4').notNull(),
    /**
     * HMAC of the CCCD (a key derived from the encryption key): finds the same CCCD on another account's
     * organization without decrypting. Null on rows stored before it existed.
     */
    nationalIdLookup: text('national_id_lookup'),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [index('organization_identity_details_lookup_idx').on(t.nationalIdLookup)],
).enableRLS();

/**
 * ORGANIZATION VERIFICATION: one eKYC attempt of the person behind an organization: the eKYC
 * service's outcome and reasons, and what it read from the card, never the full CCCD or the address.
 * `challenge_id` is unique: a liveness challenge is used once. RLS on with no policy: Core only.
 */
export const organizationVerifications = pgTable(
  'organization_verifications',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    organizationId: uuid('organization_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    /** The person who did it: the applicant, or the Owner. */
    userId: uuid('user_id').notNull(),
    challengeId: text('challenge_id').notNull().unique(),
    outcome: verificationOutcomeEnum('outcome').notNull(),
    reasons: text('reasons').array().notNull(),
    /** `VerificationIdCard`: last four digits of the CCCD, name, dates, sources, conflicts. */
    idCard: jsonb('id_card'),
    faceMatchScore: real('face_match_score'),
    liveScore: real('live_score'),
    /** The liveness actions, in the order of the photos. */
    actions: text('actions').array().notNull(),
    frameCount: integer('frame_count').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [index('organization_verifications_org_idx').on(t.organizationId, t.createdAt)],
).enableRLS();

/**
 * The photos of an attempt kept for a System Admin's review: biometric data, so only for an attempt
 * that went to review, encrypted (AES-256-GCM, a key derived from the CCCD encryption key, the
 * attempt's id as associated data), and deleted on the decision or at `expires_at`, whichever is
 * first. RLS on with no policy: Core only.
 */
export const organizationVerificationEvidence = pgTable(
  'organization_verification_evidence',
  {
    verificationId: uuid('verification_id')
      .primaryKey()
      .references(() => organizationVerifications.id, { onDelete: 'cascade' }),
    organizationId: uuid('organization_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    /** The sealed photos, here; null when they are in the identity-files bucket (`object_key`). */
    encrypted: bytea('encrypted'),
    /** The sealed photos' key in the identity-files bucket, when one is set up. */
    objectKey: text('object_key'),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [index('organization_verification_evidence_expiry_idx').on(t.expiresAt)],
).enableRLS();

/**
 * The System Admin's decision on an organization's eKYC review: who, when, which way and why. One row
 * per decision; the newest is the one in force.
 */
export const organizationVerificationReviews = pgTable(
  'organization_verification_reviews',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    organizationId: uuid('organization_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    verificationId: uuid('verification_id').references(() => organizationVerifications.id, { onDelete: 'set null' }),
    reviewerId: uuid('reviewer_id').notNull(),
    approved: boolean('approved').notNull(),
    reason: text('reason').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [index('organization_verification_reviews_org_idx').on(t.organizationId, t.createdAt)],
).enableRLS();

/**
 * A company's business registration certificate (Giấy chứng nhận đăng ký doanh nghiệp): the file, and
 * what the person typed from it: the tax ID and the legal representative's name and CCCD. It ties
 * the person eKYC checks to the tax ID: the card must be that representative's, and a System Admin
 * confirms the certificate says so. The file is encrypted like the eKYC photos (the row's id as
 * associated data), the CCCD like the organization's (its id). The newest non-`REPLACED` row is the
 * one in force. RLS on with no policy: Core only.
 */
export const organizationRegistrationCertificates = pgTable(
  'organization_registration_certificates',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    organizationId: uuid('organization_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    /** Who uploaded it: the applicant, or the Owner. */
    userId: uuid('user_id').notNull(),
    taxId: text('tax_id').notNull(),
    representativeName: text('representative_name').notNull(),
    representativeNationalIdEncrypted: text('representative_national_id_encrypted').notNull(),
    representativeNationalIdLast4: text('representative_national_id_last4').notNull(),
    representativeNationalIdLookup: text('representative_national_id_lookup').notNull(),
    mimetype: text('mimetype').notNull(),
    /**
     * The sealed file, here, or its key in the identity-files bucket (`file_key`). Both null once
     * deleted (`file_deleted_at`): `CERTIFICATE_FILE_RETENTION_DAYS` after the decision, at once when
     * replaced, or when the person withdraws their consent.
     */
    fileEncrypted: bytea('file_encrypted'),
    fileKey: text('file_key'),
    fileDeletedAt: timestamp('file_deleted_at', { withTimezone: true }),
    status: registrationCertificateStatusEnum('status').notNull().default('PENDING'),
    reviewerId: uuid('reviewer_id'),
    reason: text('reason'),
    decidedAt: timestamp('decided_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [index('organization_registration_certificates_org_idx').on(t.organizationId, t.createdAt)],
).enableRLS();

/**
 * The papers of someone a company's legal representative authorized, sent with its certificate (the
 * `organization_registration_certificates` row, `PENDING` until a System Admin decides; its status is
 * theirs): the authorization letter and both sides of that representative's CCCD, packed in one file
 * (`files` gives their names and types in order) and sealed like the certificate (this row's id as
 * associated data). The files go with the certificate's (`CERTIFICATE_FILE_RETENTION_DAYS` after the
 * decision, when replaced, or when consent is withdrawn). RLS on with no policy: Core only.
 */
export const organizationAuthorizationPapers = pgTable(
  'organization_authorization_papers',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    organizationId: uuid('organization_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    certificateId: uuid('certificate_id')
      .notNull()
      .unique()
      .references(() => organizationRegistrationCertificates.id, { onDelete: 'cascade' }),
    /** Who sent them: the authorized person, verified by eKYC. */
    userId: uuid('user_id').notNull(),
    /** `{ name, mimetype }[]`: `letter`, `representative-front`, `representative-back`. */
    files: jsonb('files').notNull(),
    /** The sealed files, here, or their key in the identity-files bucket (`file_key`); both null once deleted. */
    fileEncrypted: bytea('file_encrypted'),
    fileKey: text('file_key'),
    fileDeletedAt: timestamp('file_deleted_at', { withTimezone: true }),
    /** What OCR read from the certificate, for the System Admin: no full CCCD. Null when unreadable. */
    certificateRead: jsonb('certificate_read'),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [index('organization_authorization_papers_org_idx').on(t.organizationId, t.createdAt)],
).enableRLS();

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
    /**
     * Set while a System Admin has blocked the key (role gaps, 2026-12-21): the API key guard refuses it
     * (403 `API_KEY_BLOCKED`) until it is unblocked. With the reason from `API_KEY_BLOCK_REASONS` and an
     * internal note; the platform audit log keeps who did it.
     */
    blockedAt: timestamp('blocked_at', { withTimezone: true }),
    blockReasonCode: text('block_reason_code'),
    blockNote: text('block_note'),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    check('api_credentials_block', sql`(${t.blockedAt} is null) = (${t.blockReasonCode} is null)`),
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

export const identityConsentPurposeEnum = pgEnum('identity_consent_purpose', [
  'BIOMETRIC_CHECK',
  'REVIEW_PHOTOS',
  'CERTIFICATE',
]);

/**
 * IDENTITY CONSENTS: each time a person agreed to, or withdrew, one purpose of processing their
 * identity data for one organization, and the wording's version they saw. Append-only: the newest
 * row per (user, organization, purpose) is in force. `BIOMETRIC_CHECK`: the face match and liveness
 * check (required for eKYC). `REVIEW_PHOTOS`: keeping the photos for a System Admin when the check
 * is unsure (optional). `CERTIFICATE`: keeping the business registration certificate and the CCCD
 * it names (required for a company). RLS on with no policy: Core only.
 */
export const identityConsents = pgTable(
  'identity_consents',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    userId: uuid('user_id').notNull(),
    organizationId: uuid('organization_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    purpose: identityConsentPurposeEnum('purpose').notNull(),
    granted: boolean('granted').notNull(),
    /** The version of the wording shown (`IDENTITY_CONSENT_VERSION`). */
    version: text('version').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [index('identity_consents_subject_idx').on(t.organizationId, t.userId, t.purpose, t.createdAt)],
).enableRLS();

export const identityDataAlertKindEnum = pgEnum('identity_data_alert_kind', ['MANY_READS', 'READ_OUTSIDE_REVIEW']);

/**
 * IDENTITY DATA ALERTS: a System Admin's looks at identity files that need another System Admin's
 * eye: many in a short time (`MANY_READS`), or files of an organization not waiting for review
 * (`READ_OUTSIDE_REVIEW`). Open until a System Admin resolves it with a note. Platform-wide: RLS on
 * with no policy, read only by the trusted connection for System Admins.
 */
export const identityDataAlerts = pgTable(
  'identity_data_alerts',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    kind: identityDataAlertKindEnum('kind').notNull(),
    organizationId: uuid('organization_id').references(() => organizations.id, { onDelete: 'cascade' }),
    /** The System Admin whose reads raised it. */
    actorId: uuid('actor_id'),
    detail: jsonb('detail').notNull().default({}),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    resolvedAt: timestamp('resolved_at', { withTimezone: true }),
    resolvedById: uuid('resolved_by_id'),
    resolution: text('resolution'),
    /** When it was queued to `IDENTITY_ALERT_EMAIL`; null until then (or while that is not set). */
    emailedAt: timestamp('emailed_at', { withTimezone: true }),
  },
  (t) => [index('identity_data_alerts_open_idx').on(t.resolvedAt, t.createdAt)],
).enableRLS();
