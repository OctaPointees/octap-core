import { sql } from 'drizzle-orm';
import {
  check,
  jsonb,
  pgEnum,
  pgPolicy,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
  integer,
} from 'drizzle-orm/pg-core';
import type { McpPersonAccess } from '@octap/contracts';
import { authenticatedRole, authUid } from 'drizzle-orm/supabase';
import { organizations } from './organizations.schema.js';

// Keep schema loading independent of ESM-only runtime packages for drizzle-kit.
export const systemUserRoleEnum = pgEnum('system_user_role', ['SYSTEM_USER', 'SYSTEM_ADMIN']);
export const membershipRoleEnum = pgEnum('membership_role', [
  'OWNER',
  'ADMIN',
  'MANAGER',
  'STAFF',
  'VIEWER',
  'BUSINESS_DEVELOPER',
]);
export const invitationStatusEnum = pgEnum('invitation_status', ['PENDING', 'ACCEPTED', 'REVOKED', 'EXPIRED']);
export const changeRequestStatusEnum = pgEnum('change_request_status', [
  'PENDING',
  'APPROVED',
  'REJECTED',
  'CANCELLED',
]);
export const changeRequestTypeEnum = pgEnum('change_request_type', [
  'CREATE_ORGANIZATION',
  'UPDATE_PROFILE',
  'TRANSFER_OWNERSHIP',
  'DEACTIVATE',
  'SUSPEND',
  'REINSTATE',
  'BUDGET_TOP_UP',
  'UPDATE_IDENTITY',
  'UPDATE_EARN_RATE',
  'PROVISION_PROGRAM',
  'PROGRAM_CAP_CHANGE',
  'UPDATE_POINT_VALUE',
  'UPDATE_POINT_EXPIRY',
  'UPDATE_NOTICE_PERIOD',
]);

/**
 * SYSTEM USER: Internal console users, merchant operators, administrators.
 */
export const systemUsers = pgTable(
  'system_users',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    email: text('email').notNull().unique(),
    googleSubject: text('google_subject').unique(),
    passwordHash: text('password_hash'),
    fullName: text('full_name').notNull(),
    /**
     * Given and family name the person typed at onboarding. Null until they did: `fullName` is then
     * Google's. Once set, `fullName` is `lastName firstName`, the Vietnamese order.
     */
    firstName: text('first_name'),
    lastName: text('last_name'),
    avatarUrl: text('avatar_url'),
    /**
     * A verified Vietnamese mobile number, `+84…`: a business user needs one before applying for an
     * organization. One account per number.
     */
    phoneNumber: text('phone_number').unique(),
    phoneVerifiedAt: timestamp('phone_verified_at', { withTimezone: true }),
    /**
     * The person's own identity, once eKYC proved it for one of their organizations: when, the name
     * read from the card, and the CCCD (encrypted with the user's id as associated data, its last 4,
     * and an HMAC lookup). Later organizations of theirs are verified with it, without eKYC again.
     * One account per CCCD.
     */
    identityVerifiedAt: timestamp('identity_verified_at', { withTimezone: true }),
    identityFullName: text('identity_full_name'),
    identityNationalIdEncrypted: text('identity_national_id_encrypted'),
    identityNationalIdLast4: text('identity_national_id_last4'),
    identityNationalIdLookup: text('identity_national_id_lookup').unique(),
    /**
     * How many organizations this account may hold at once, when a System Admin gave it its own
     * limit; null: the default (`ORGANIZATIONS_PER_ACCOUNT`). Changes are kept in
     * `account_organization_limit_changes`.
     */
    organizationLimit: integer('organization_limit'),
    /**
     * When the account last marked its own notifications read (`POST /v1/console/me/notifications/read`):
     * newer ones are unread. Null: never.
     */
    accountNotificationsReadAt: timestamp('account_notifications_read_at', { withTimezone: true }),
    systemRole: systemUserRoleEnum('system_role').default('SYSTEM_USER').notNull(),
    metadata: jsonb('metadata').default({}),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    pgPolicy('users_can_view_own_profile', {
      for: 'select',
      to: authenticatedRole,
      using: sql`${t.id} = ${authUid}`,
    }),
  ],
);

/**
 * INVITATION: Invitations sent to invite System Users into Organizations.
 */
export const invitations = pgTable(
  'invitations',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    organizationId: uuid('organization_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    invitedById: uuid('invited_by_id')
      .notNull()
      .references(() => systemUsers.id, { onDelete: 'cascade' }),
    email: text('email').notNull(),
    role: membershipRoleEnum('role').default('STAFF').notNull(),
    token: text('token').notNull().unique(),
    status: invitationStatusEnum('status').default('PENDING').notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    acceptedAt: timestamp('accepted_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex('invitation_org_email_pending_idx')
      .on(t.organizationId, t.email)
      .where(sql`${t.status} = 'PENDING'`),
  ],
).enableRLS();

/**
 * ORGANIZATION MEMBERSHIP: Associates System Users with Organizations with specific roles.
 */
export const organizationMemberships = pgTable(
  'organization_memberships',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    organizationId: uuid('organization_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    systemUserId: uuid('system_user_id')
      .notNull()
      .references(() => systemUsers.id, { onDelete: 'cascade' }),
    role: membershipRoleEnum('role').default('STAFF').notNull(),
    status: text('status').default('ACTIVE').notNull(),
    /** The person's own MCP access here (OCT-437): `ALLOWED`, `READ_ONLY` or `BLOCKED`. */
    mcpAccess: text('mcp_access').$type<McpPersonAccess>().default('ALLOWED').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex('membership_org_user_idx').on(t.organizationId, t.systemUserId),
    check('membership_mcp_access', sql`${t.mcpAccess} in ('ALLOWED', 'READ_ONLY', 'BLOCKED')`),
    pgPolicy('members_can_view_their_org_memberships', {
      for: 'select',
      to: authenticatedRole,
      using: sql`${t.systemUserId} = ${authUid}`,
    }),
  ],
);

/**
 * ORGANIZATION CHANGE REQUEST: Audited proposals / workflow requests to create or modify an Organization.
 */
export const organizationChangeRequests = pgTable('organization_change_requests', {
  id: uuid('id').defaultRandom().primaryKey(),
  organizationId: uuid('organization_id').references(() => organizations.id, { onDelete: 'cascade' }),
  requestedById: uuid('requested_by_id')
    .notNull()
    .references(() => systemUsers.id, { onDelete: 'cascade' }),
  reviewedById: uuid('reviewed_by_id').references(() => systemUsers.id, { onDelete: 'set null' }),
  requestType: changeRequestTypeEnum('request_type').notNull(),
  status: changeRequestStatusEnum('status').default('PENDING').notNull(),
  payload: jsonb('payload').default({}).notNull(),
  reason: text('reason'),
  /** A System Admin's reject reason from `CHANGE_REQUEST_REJECT_REASONS` and its note (role gaps). */
  reviewReasonCode: text('review_reason_code'),
  reviewNote: text('review_note'),
  reviewedAt: timestamp('reviewed_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
}).enableRLS();

/**
 * A pending UPDATE_IDENTITY request's replacement CCCD, kept out of the request's `payload` (which
 * the platform listing returns). Encrypted exactly like `organization_identity_details`, with the
 * organization id as associated data, so approval moves the ciphertext there without decrypting it.
 * The row is deleted once the request is decided. RLS with no policies: Core workflows only.
 */
export const organizationChangeRequestSecrets = pgTable('organization_change_request_secrets', {
  changeRequestId: uuid('change_request_id')
    .primaryKey()
    .references(() => organizationChangeRequests.id, { onDelete: 'cascade' }),
  nationalIdEncrypted: text('national_id_encrypted').notNull(),
  nationalIdLast4: text('national_id_last4').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
}).enableRLS();
