import { createHash, randomBytes } from 'node:crypto';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  GoneException,
  Inject,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import type { Redis } from 'ioredis';
import {
  EXPORT_JOB_MAX_ROWS,
  type ExportDataset,
  type ExportJob,
  type ExportJobLink,
  type ExportJobPage,
} from '@octap/contracts';
import { REDIS_CLIENT } from '#infra/cache/redis.provider.js';
import { ExportStorage } from '#infra/clients/exports/export-storage.js';
import { ConsoleAccessError } from '#infra/db/repositories/console-access.js';
import { ConsoleOrganizationsRepository } from '#infra/db/repositories/console-organizations.repository.js';
import { recordAudit } from '#infra/db/repositories/audit.repository.js';
import { ExportJobsRepository, type ExportJobWithRequester } from '#infra/db/repositories/export-jobs.repository.js';
import type { AuditActor } from '#observability/request-context.js';
import { ExportsService, EXPORT_DATASETS, OWNER_ONLY_DATASETS } from './exports.service.js';

/** How long the storage URL a download redirects to works. */
export const DOWNLOAD_URL_TTL_SECONDS = 60;
/** How long an MCP download link works, once. */
export const JOB_LINK_TTL_SECONDS = 300;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface StoredJobLink {
  userId: string;
  organizationId: string;
  jobId: string;
}

/**
 * Background exports (OCT-402): a file over the streaming limit, written by the worker
 * (`ExportJobWorker`) to the exports bucket and kept for a day. Starting one checks access, filters and
 * the row limit like a streamed export, records `export.<dataset>`, and queues the job, all in one
 * transaction. Every download checks access again, records `export.downloaded`, and redirects to a
 * storage URL that works for a minute; a link for MCP is a one-time Core URL, never a storage URL.
 */
@Injectable()
export class ExportJobsService {
  constructor(
    private readonly exports: ExportsService,
    private readonly jobs: ExportJobsRepository,
    private readonly organizations: ConsoleOrganizationsRepository,
    private readonly storage: ExportStorage,
    @Inject(REDIS_CLIENT) private readonly redis: Redis,
  ) {}

  async start(userId: string, organizationId: string, input: Record<string, unknown>): Promise<ExportJob> {
    this.requireStorage();
    const { dataset, ...query } = (input ?? {}) as Record<string, unknown>;
    if (typeof dataset !== 'string' || !EXPORT_DATASETS.includes(dataset as ExportDataset))
      throw new BadRequestException(`dataset must be one of ${EXPORT_DATASETS.join(', ')}`);
    let created: ExportJobWithRequester | undefined;
    await this.exports.plan(userId, organizationId, `${dataset}.csv`, query, {
      maxRows: EXPORT_JOB_MAX_ROWS,
      andThen: async (tx, plan) => {
        const row = await this.jobs.create(tx, {
          organizationId,
          requestedByUserId: userId,
          dataset: plan.dataset,
          filters: plan.filters,
          timeZone: plan.timeZone,
          filename: plan.filename,
          rowCount: plan.rows,
        });
        created = { ...row, requesterName: null };
      },
    });
    return toJob((await this.jobs.get(organizationId, created!.id)) ?? created!);
  }

  /** Newest first, the last 50. A Business Developer doesn't see Owner-only files. */
  async list(userId: string, organizationId: string): Promise<ExportJobPage> {
    const role = await this.role(userId, organizationId);
    const rows = await this.jobs.list(organizationId, role === 'OWNER' ? [] : OWNER_ONLY_DATASETS);
    return { items: rows.map((row) => toJob(row)) };
  }

  async get(userId: string, organizationId: string, jobId: string): Promise<ExportJob> {
    const role = await this.role(userId, organizationId);
    return toJob(await this.visibleJob(organizationId, jobId, role));
  }

  /**
   * The storage URL for a READY job's file, for a minute, after checking access again (the dataset's
   * rule: an Owner-only file needs an Owner now) and recording `export.downloaded`.
   */
  async downloadUrl(userId: string, organizationId: string, jobId: string, actor?: AuditActor): Promise<string> {
    this.requireStorage();
    const job = await this.readyJob(userId, organizationId, jobId, async (tx, row) => {
      await recordAudit(tx, {
        organizationId,
        action: 'export.downloaded',
        targetType: 'export_job',
        targetId: row.id,
        changes: { dataset: row.dataset, rows: row.rowCount },
        ...(actor ? { actor } : {}),
      });
    });
    return this.storage.downloadUrl(job.objectKey!, job.filename, DOWNLOAD_URL_TTL_SECONDS);
  }

  /** A one-time Core link to a READY job's file, for 5 minutes (the MCP assistant's `get_export`). */
  async createLink(userId: string, organizationId: string, jobId: string): Promise<ExportJobLink> {
    this.requireStorage();
    const base = process.env.PUBLIC_API_URL;
    if (!base) throw new ServiceUnavailableException('Export links are not configured (PUBLIC_API_URL)');
    await this.readyJob(userId, organizationId, jobId);
    const token = randomBytes(24).toString('base64url');
    const stored: StoredJobLink = { userId, organizationId, jobId };
    await this.redis.set(this.key(token), JSON.stringify(stored), 'EX', JOB_LINK_TTL_SECONDS);
    return {
      jobId,
      url: `${base.replace(/\/+$/, '')}/v1/export-jobs/${token}`,
      expiresAt: new Date(Date.now() + JOB_LINK_TTL_SECONDS * 1000).toISOString(),
    };
  }

  /** Uses a link once: downloads as the user who asked for it, with their access checked again now. */
  async fromLink(token: string): Promise<string> {
    if (!/^[A-Za-z0-9_-]{20,64}$/.test(token)) throw new NotFoundException('No such export link');
    const raw = await this.redis.getdel(this.key(token));
    if (!raw) throw new GoneException('This export link expired or was already used. Ask for a new one.');
    const stored = JSON.parse(raw) as StoredJobLink;
    return this.downloadUrl(stored.userId, stored.organizationId, stored.jobId, {
      type: 'USER',
      id: stored.userId,
    });
  }

  /**
   * The job, READY and visible to the caller, checked inside an access transaction that holds the
   * membership: 403 without access (an Owner-only file needs an Owner), 404 for another
   * organization's job, 410 once expired, 409 while not ready.
   */
  private async readyJob(
    userId: string,
    organizationId: string,
    jobId: string,
    andThen?: (
      tx: Parameters<Parameters<ConsoleOrganizationsRepository['withEditorAccess']>[2]>[0],
      job: ExportJobWithRequester,
    ) => Promise<void>,
  ): Promise<ExportJobWithRequester> {
    if (!UUID.test(jobId)) throw new NotFoundException('Export job not found');
    try {
      return await this.organizations.withEditorAccess(userId, organizationId, async (tx, role) => {
        const job = await this.visibleJob(organizationId, jobId, role);
        if (job.status === 'EXPIRED' || (job.expiresAt && job.expiresAt <= new Date()))
          throw new GoneException('This export has expired. Ask for it again.');
        if (job.status === 'FAILED') throw new ConflictException(job.error ?? 'This export failed. Ask for it again.');
        if (job.status !== 'READY' || !job.objectKey)
          throw new ConflictException('This export is not ready yet. Try again in a moment.');
        await andThen?.(tx, job);
        return job;
      });
    } catch (error) {
      if (error instanceof ConsoleAccessError) throw new ForbiddenException('Organization access is required');
      throw error;
    }
  }

  private async visibleJob(organizationId: string, jobId: string, role: 'OWNER' | 'BUSINESS_DEVELOPER') {
    const job = UUID.test(jobId) ? await this.jobs.get(organizationId, jobId) : null;
    if (!job) throw new NotFoundException('Export job not found');
    if (role !== 'OWNER' && OWNER_ONLY_DATASETS.includes(job.dataset as ExportDataset))
      throw new ForbiddenException(`Only the Owner can export ${job.dataset}`);
    return job;
  }

  private async role(userId: string, organizationId: string) {
    try {
      return await this.organizations.withEditorAccess(userId, organizationId, async (_tx, role) => role);
    } catch (error) {
      if (error instanceof ConsoleAccessError) throw new ForbiddenException('Organization access is required');
      throw error;
    }
  }

  private requireStorage() {
    if (!this.storage.configured)
      throw new ServiceUnavailableException('Background exports are not configured (EXPORTS_BUCKET)');
  }

  private key(token: string) {
    return `export-job-link:${createHash('sha256').update(token).digest('hex')}`;
  }
}

/** The wire shape. A READY job past `expiresAt` reads as EXPIRED before the sweep marks it. */
export function toJob(row: ExportJobWithRequester, now = new Date()): ExportJob {
  const expired = row.status === 'READY' && row.expiresAt !== null && row.expiresAt <= now;
  return {
    id: row.id,
    dataset: row.dataset as ExportDataset,
    filters: row.filters,
    status: expired ? 'EXPIRED' : row.status,
    rows: row.rowCount,
    sizeBytes: row.sizeBytes,
    sha256: row.sha256,
    filename: row.filename,
    error: row.error,
    requestedBy: row.requestedByUserId ? { id: row.requestedByUserId, name: row.requesterName } : null,
    createdAt: row.createdAt.toISOString(),
    finishedAt: row.finishedAt?.toISOString() ?? null,
    expiresAt: row.expiresAt?.toISOString() ?? null,
  };
}
