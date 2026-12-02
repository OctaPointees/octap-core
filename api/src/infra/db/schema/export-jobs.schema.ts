import { sql } from 'drizzle-orm';
import { bigint, index, integer, jsonb, pgEnum, pgPolicy, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core';
import { authenticatedRole } from 'drizzle-orm/supabase';
import { organizations } from './organizations.schema.js';
import { systemUsers } from './auth.schema.js';

export const exportJobStatusEnum = pgEnum('export_job_status', ['QUEUED', 'RUNNING', 'READY', 'FAILED', 'EXPIRED']);

const tenant = (organizationId: unknown) =>
  sql`${organizationId}::text = coalesce(current_setting('app.current_tenant_id', true), (current_setting('request.jwt.claims', true)::jsonb ->> 'tenant_id'))`;

/**
 * EXPORT JOBS (OCT-402): a CSV export over the streaming limit, written in the background to the exports
 * bucket at `exports/<organization_id>/<id>.csv` and kept for a day. The file's name, the dataset and
 * the filters stay here, never in the object key. A worker claims QUEUED jobs (`FOR UPDATE SKIP
 * LOCKED`); a READY job past `expires_at` is EXPIRED (the bucket's lifecycle rule deletes the object).
 */
export const exportJobs = pgTable(
  'export_jobs',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    organizationId: uuid('organization_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    requestedByUserId: uuid('requested_by_user_id').references(() => systemUsers.id, { onDelete: 'set null' }),
    dataset: text('dataset').notNull(),
    /** The checked filters, as strings (`from`/`to` filled in), so the worker writes the same file. */
    filters: jsonb('filters').$type<Record<string, string>>().notNull(),
    /** The organization's time zone when asked, for the file's dates. */
    timeZone: text('time_zone').notNull(),
    filename: text('filename').notNull(),
    status: exportJobStatusEnum('status').default('QUEUED').notNull(),
    /** Counted when asked; the exact count once READY. */
    rowCount: integer('row_count').notNull(),
    sizeBytes: bigint('size_bytes', { mode: 'number' }),
    sha256: text('sha256'),
    /** `exports/<organization_id>/<id>.csv`, set when the worker starts writing. */
    objectKey: text('object_key'),
    error: text('error'),
    attempts: integer('attempts').default(0).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    startedAt: timestamp('started_at', { withTimezone: true }),
    finishedAt: timestamp('finished_at', { withTimezone: true }),
    expiresAt: timestamp('expires_at', { withTimezone: true }),
  },
  (t) => [
    index('export_jobs_org_created_idx').on(t.organizationId, t.createdAt),
    index('export_jobs_queue_idx').on(t.status, t.createdAt),
    pgPolicy('tenant_manage_export_jobs', { for: 'all', to: authenticatedRole, using: tenant(t.organizationId) }),
  ],
);
