import { sql } from 'drizzle-orm';
import {
  boolean,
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
  type AnyPgColumn,
} from 'drizzle-orm/pg-core';
import type { EvidenceArchiveAnchor } from '@octap/contracts';
import { authenticatedRole } from 'drizzle-orm/supabase';
import { systemUsers } from './auth.schema.js';
import { organizations } from './organizations.schema.js';

export const evidencePeriodStatusEnum = pgEnum('evidence_period_status', ['SEALING', 'SEALED']);
export const evidenceArchiveStatusEnum = pgEnum('evidence_archive_status', [
  'PENDING',
  'ARCHIVED',
  'DISABLED',
  'SKIPPED',
  'MISMATCH',
]);

/**
 * EVIDENCE PERIOD (OCT-77): one sealed period of an organization's activity. The worker builds its
 * manifest (`@octap/verify`) from the ledger facts confirmed and the audit rows written in the
 * period, then seals the manifest hash on Sui (`octap_audit::evidence_seal`).
 *
 * The seal is the evidence. This row is OctaP's index of it: where the seal is, and where the
 * encrypted copy on Walrus is. The facts themselves are not copied here: a bundle or a check
 * rebuilds them from `loyalty_transactions` and `audit_log`, which is how a later change to either
 * shows up.
 *
 * Written by the worker only, as the connection's own role. The tenant role may only read it.
 */
export const evidencePeriods = pgTable(
  'evidence_periods',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    organizationId: uuid('organization_id')
      .notNull()
      .references(() => organizations.id),
    periodStart: timestamp('period_start', { withTimezone: true }).notNull(),
    periodEnd: timestamp('period_end', { withTimezone: true }).notNull(),
    ledgerCount: integer('ledger_count').notNull(),
    ledgerHash: text('ledger_hash').notNull(),
    auditCount: integer('audit_count').notNull(),
    auditHash: text('audit_hash').notNull(),
    /** The vouchers section (manifest v2): null on a period sealed as v1, before vouchers were sealed. */
    voucherCount: integer('voucher_count'),
    voucherHash: text('voucher_hash'),
    /**
     * The earlier periods' Walrus copies this period's manifest names (manifest v3), oldest first:
     * part of what is sealed, so kept exactly as sealed. Null on a period sealed as v1 or v2.
     */
    archiveAnchors: jsonb('archive_anchors').$type<EvidenceArchiveAnchor[]>(),
    /** The organization's previous period's manifest hash, null on its first. */
    previousManifestHash: text('previous_manifest_hash'),
    manifestHash: text('manifest_hash').notNull(),
    status: evidencePeriodStatusEnum('status').default('SEALING').notNull(),
    /** The Sui network the seal is on, so a later network switch never misreads old seals. */
    network: text('network').notNull(),
    sealObjectId: text('seal_object_id'),
    sealDigest: text('seal_digest'),
    sealedAt: timestamp('sealed_at', { withTimezone: true }),
    archiveStatus: evidenceArchiveStatusEnum('archive_status').default('PENDING').notNull(),
    /** The Walrus Console file, once uploaded. */
    archiveFileId: text('archive_file_id'),
    walrusBlobId: text('walrus_blob_id'),
    archivedAt: timestamp('archived_at', { withTimezone: true }),
    archiveError: text('archive_error'),
    /** The later period whose manifest names this period's copy; set when that period is recorded. */
    anchoredInPeriodId: uuid('anchored_in_period_id').references((): AnyPgColumn => evidencePeriods.id),
    /**
     * The period's folder in the Owner's Google Drive (`evidence_drive_connections`): its id once
     * made, and when every file reached it. Cleared when a Drive is connected again, so every period
     * is saved into the new folder.
     */
    driveFolderId: text('drive_folder_id'),
    driveSavedAt: timestamp('drive_saved_at', { withTimezone: true }),
    /** OctaP's own daily check against the seal: whether the period rebuilt now still matches it. */
    checkMatches: boolean('check_matches'),
    checkedAt: timestamp('checked_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex('evidence_periods_org_start_idx').on(t.organizationId, t.periodStart),
    index('evidence_periods_unanchored_idx')
      .on(t.organizationId, t.periodStart)
      .where(sql`${t.archiveStatus} = 'ARCHIVED' and ${t.anchoredInPeriodId} is null`),
    index('evidence_periods_check_idx')
      .on(t.checkedAt)
      .where(sql`${t.status} = 'SEALED'`),
    index('evidence_periods_archive_idx')
      .on(t.archiveStatus, t.status)
      .where(sql`${t.archiveStatus} = 'PENDING'`),
    pgPolicy('tenant_read_evidence_periods', {
      for: 'select',
      to: authenticatedRole,
      using: sql`${t.organizationId}::text = coalesce(current_setting('app.current_tenant_id', true), (current_setting('request.jwt.claims', true)::jsonb ->> 'tenant_id'))`,
    }),
  ],
);

export const evidenceDriveStateEnum = pgEnum('evidence_drive_state', ['CHOOSING_FOLDER', 'CONNECTED', 'BROKEN']);

/**
 * The Owner's Google Drive an organization's sealed periods are saved to: one per organization.
 * The refresh token is encrypted (`EVIDENCE_DRIVE_TOKEN_KEY`, the organization id as associated
 * data) and is only good for files OctaP made (`drive.file`). Written by the API (connect,
 * disconnect) and the worker (saving), both as the connection's own role; the tenant role may only
 * read it.
 */
export const evidenceDriveConnections = pgTable(
  'evidence_drive_connections',
  {
    organizationId: uuid('organization_id')
      .primaryKey()
      .references(() => organizations.id),
    state: evidenceDriveStateEnum('state').default('CONNECTED').notNull(),
    accountEmail: text('account_email').notNull(),
    refreshTokenCiphertext: text('refresh_token_ciphertext').notNull(),
    /**
     * The "OctaP records" folder OctaP made where the Owner chose (My Drive, a folder, or a shared
     * drive); every period's folder goes in it. Null while `CHOOSING_FOLDER`.
     */
    rootFolderId: text('root_folder_id'),
    /** Where the Owner chose, in words: the folder's or shared drive's name, or "My Drive". */
    locationName: text('location_name'),
    /** Whether that place is in a shared drive (the company's), not the account's own My Drive. */
    inSharedDrive: boolean('in_shared_drive').default(false).notNull(),
    /** `history.json` in the root folder, rewritten after each save. */
    historyFileId: text('history_file_id'),
    /** The Owner who connected it: saving stops once they are no longer the Owner. */
    connectedByUserId: uuid('connected_by_user_id')
      .notNull()
      .references(() => systemUsers.id),
    connectedAt: timestamp('connected_at', { withTimezone: true }).defaultNow().notNull(),
    /** Why saving stopped, for the Owner; or the last passing error while still CONNECTED. */
    problem: text('problem'),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    pgPolicy('tenant_read_evidence_drive_connections', {
      for: 'select',
      to: authenticatedRole,
      using: sql`${t.organizationId}::text = coalesce(current_setting('app.current_tenant_id', true), (current_setting('request.jwt.claims', true)::jsonb ->> 'tenant_id'))`,
    }),
  ],
);
