import { Inject, Injectable } from '@nestjs/common';
import { and, desc, eq, inArray, lt, notInArray, sql } from 'drizzle-orm';
import { DRIZZLE_DB, type DrizzleDb } from '../postgres.provider.js';
import { exportJobs } from '../schema/export-jobs.schema.js';
import { systemUsers } from '../schema/auth.schema.js';
import { withTenant } from '../rls.js';

export type ExportJobRow = typeof exportJobs.$inferSelect;
export type ExportJobWithRequester = ExportJobRow & { requesterName: string | null };

/** How long a RUNNING job may go without finishing before the sweep calls it interrupted. */
export const EXPORT_JOB_STALE_MS = 30 * 60 * 1000;

/**
 * Background exports (OCT-402). Reads go through the organization's RLS context; the worker's claim and
 * updates run as the connection owner, since it serves every organization.
 */
@Injectable()
export class ExportJobsRepository {
  constructor(@Inject(DRIZZLE_DB) private readonly db: DrizzleDb) {}

  /** On the caller's transaction, the one that checked access and recorded the export. */
  async create(
    tx: DrizzleDb,
    job: Pick<
      typeof exportJobs.$inferInsert,
      'organizationId' | 'requestedByUserId' | 'dataset' | 'filters' | 'timeZone' | 'filename' | 'rowCount'
    >,
  ): Promise<ExportJobRow> {
    const [row] = await tx.insert(exportJobs).values(job).returning();
    return row;
  }

  /** Newest first. `hiddenDatasets` are left out (a Business Developer's view: no Owner-only files). */
  async list(organizationId: string, hiddenDatasets: string[], limit = 50): Promise<ExportJobWithRequester[]> {
    const rows = await withTenant(this.db, organizationId, (db) =>
      db
        .select()
        .from(exportJobs)
        .where(
          and(
            eq(exportJobs.organizationId, organizationId),
            hiddenDatasets.length ? notInArray(exportJobs.dataset, hiddenDatasets) : undefined,
          ),
        )
        .orderBy(desc(exportJobs.createdAt), desc(exportJobs.id))
        .limit(limit),
    );
    return this.withRequesters(rows);
  }

  async get(organizationId: string, jobId: string): Promise<ExportJobWithRequester | null> {
    const rows = await withTenant(this.db, organizationId, (db) =>
      db
        .select()
        .from(exportJobs)
        .where(and(eq(exportJobs.organizationId, organizationId), eq(exportJobs.id, jobId))),
    );
    return (await this.withRequesters(rows))[0] ?? null;
  }

  /**
   * Who asked, by name. Read as the connection owner: under the tenant role, RLS on `system_users` shows
   * a user only their own row. Only the requesters' names leave this method.
   */
  private async withRequesters(rows: ExportJobRow[]): Promise<ExportJobWithRequester[]> {
    const userIds = [...new Set(rows.map((row) => row.requestedByUserId).filter((id): id is string => !!id))];
    const users = userIds.length
      ? await this.db
          .select({ id: systemUsers.id, name: systemUsers.fullName })
          .from(systemUsers)
          .where(inArray(systemUsers.id, userIds))
      : [];
    const names = new Map(users.map((user) => [user.id, user.name]));
    return rows.map((row) => ({
      ...row,
      requesterName: row.requestedByUserId ? (names.get(row.requestedByUserId) ?? null) : null,
    }));
  }

  /**
   * Takes the oldest QUEUED job for this worker: RUNNING, with its object key set. `SKIP LOCKED`, so two
   * workers never take the same one.
   */
  async claimNext(): Promise<ExportJobRow | null> {
    return this.db.transaction(async (tx) => {
      const [next] = await tx
        .select({ id: exportJobs.id, organizationId: exportJobs.organizationId })
        .from(exportJobs)
        .where(eq(exportJobs.status, 'QUEUED'))
        .orderBy(exportJobs.createdAt, exportJobs.id)
        .limit(1)
        .for('update', { skipLocked: true });
      if (!next) return null;
      const [row] = await tx
        .update(exportJobs)
        .set({
          status: 'RUNNING',
          startedAt: new Date(),
          attempts: sql`${exportJobs.attempts} + 1`,
          objectKey: `exports/${next.organizationId}/${next.id}.csv`,
        })
        .where(eq(exportJobs.id, next.id))
        .returning();
      return row ?? null;
    });
  }

  /** Only a job still RUNNING moves on, so a sweep that already gave up on it wins. */
  async markReady(id: string, file: { rows: number; sizeBytes: number; sha256: string; expiresAt: Date }) {
    const [row] = await this.db
      .update(exportJobs)
      .set({
        status: 'READY',
        rowCount: file.rows,
        sizeBytes: file.sizeBytes,
        sha256: file.sha256,
        finishedAt: new Date(),
        expiresAt: file.expiresAt,
      })
      .where(and(eq(exportJobs.id, id), eq(exportJobs.status, 'RUNNING')))
      .returning({ id: exportJobs.id });
    return !!row;
  }

  async markFailed(id: string, error: string): Promise<void> {
    await this.db
      .update(exportJobs)
      .set({ status: 'FAILED', error: error.slice(0, 500), finishedAt: new Date() })
      .where(and(eq(exportJobs.id, id), inArray(exportJobs.status, ['QUEUED', 'RUNNING'])));
  }

  /**
   * READY jobs past `expiresAt` become EXPIRED (the bucket's lifecycle rule deletes the file), and
   * RUNNING jobs older than `EXPORT_JOB_STALE_MS` FAILED: their worker stopped, and S3 drops the
   * unfinished upload after a day. Returns how many changed.
   */
  async sweep(now = new Date()): Promise<{ expired: number; interrupted: number }> {
    const expired = await this.db
      .update(exportJobs)
      .set({ status: 'EXPIRED' })
      .where(and(eq(exportJobs.status, 'READY'), lt(exportJobs.expiresAt, now)))
      .returning({ id: exportJobs.id });
    const interrupted = await this.db
      .update(exportJobs)
      .set({ status: 'FAILED', error: 'The export was interrupted. Ask for it again.', finishedAt: now })
      .where(
        and(eq(exportJobs.status, 'RUNNING'), lt(exportJobs.startedAt, new Date(now.getTime() - EXPORT_JOB_STALE_MS))),
      )
      .returning({ id: exportJobs.id });
    return { expired: expired.length, interrupted: interrupted.length };
  }
}
