import { customType, index, integer, pgTable, real, text, timestamp, uuid } from 'drizzle-orm/pg-core';
import { organizationChangeRequests, systemUsers } from './auth.schema.js';
import { organizations, verificationOutcomeEnum } from './organizations.schema.js';

const bytea = customType<{ data: Buffer }>({ dataType: () => 'bytea' });

/**
 * FOUNDER CHANGE DOCUMENTS: the papers sent with a request to change an organization's founder (a
 * `TRANSFER_OWNERSHIP` change request), for a System Admin to check by hand: a business registration
 * naming the new legal representative or head of household, or an authorization letter and the
 * representative's CCCD. Each file is sealed like a registration certificate (the row's id as
 * associated data), here or in the identity-files bucket (`file_key`), and deleted once the request
 * ends: applied, rejected or cancelled (`file_deleted_at`). RLS on with no policy: Core only.
 */
export const founderChangeDocuments = pgTable(
  'founder_change_documents',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    changeRequestId: uuid('change_request_id')
      .notNull()
      .references(() => organizationChangeRequests.id, { onDelete: 'cascade' }),
    organizationId: uuid('organization_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    uploadedById: uuid('uploaded_by_id').notNull(),
    mimetype: text('mimetype').notNull(),
    size: integer('size').notNull(),
    fileEncrypted: bytea('file_encrypted'),
    fileKey: text('file_key'),
    fileDeletedAt: timestamp('file_deleted_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [index('founder_change_documents_request_idx').on(t.changeRequestId)],
).enableRLS();

/**
 * PERSON VERIFICATION: one eKYC attempt of a person on their own, not of an organization: the new
 * founder of a founder change who has never passed eKYC. A pass is kept on `system_users` (a verified
 * person), as an organization's pass is. Only the outcome, the reasons, the CCCD's last four digits
 * and the scores are kept: no photos, no date of birth, no address. `challenge_id` is unique: a
 * liveness challenge is used once. RLS on with no policy: Core only.
 */
export const personVerifications = pgTable(
  'person_verifications',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    userId: uuid('user_id')
      .notNull()
      .references(() => systemUsers.id, { onDelete: 'cascade' }),
    challengeId: text('challenge_id').notNull().unique(),
    outcome: verificationOutcomeEnum('outcome').notNull(),
    reasons: text('reasons').array().notNull(),
    nationalIdLast4: text('national_id_last4'),
    /** The name read from the card. */
    cardName: text('card_name'),
    faceMatchScore: real('face_match_score'),
    liveScore: real('live_score'),
    /** The wording version of the consent the person gave to the biometric check. */
    consentVersion: text('consent_version').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [index('person_verifications_user_idx').on(t.userId, t.createdAt)],
).enableRLS();
