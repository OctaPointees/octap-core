import { createHash } from 'node:crypto';
import { Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { EXPORT_JOB_RETENTION_HOURS } from '@octap/contracts';
import { ExportStorage, type ExportUpload } from '#infra/clients/exports/export-storage.js';
import { ExportJobsRepository, type ExportJobRow } from '#infra/db/repositories/export-jobs.repository.js';
import { ExportsService, planOf } from './exports.service.js';

const POLL_MS = Number(process.env.EXPORT_JOB_POLL_INTERVAL_MS ?? 5_000);
const SWEEP_MS = 10 * 60 * 1000;
/** Lines are joined into chunks this size before they go to the upload. */
const CHUNK_BYTES = 256 * 1024;

/**
 * Writes background exports (OCT-402). Each poll claims one QUEUED job, streams its rows page by page
 * (the same lines as a streamed export: BOM, quoting, time zone, formula guard) into a multipart
 * upload, hashing as it goes, so memory holds one part at most. On success the job is READY for
 * `EXPORT_JOB_RETENTION_HOURS`; on any failure the upload is aborted, so no partial file is ever kept,
 * and the job is FAILED. A sweep expires old jobs and fails ones whose worker stopped.
 */
@Injectable()
export class ExportJobWorker implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(ExportJobWorker.name);
  private poll?: NodeJS.Timeout;
  private sweeper?: NodeJS.Timeout;
  private busy = false;

  constructor(
    private readonly jobs: ExportJobsRepository,
    private readonly exports: ExportsService,
    private readonly storage: ExportStorage,
  ) {}

  onModuleInit(): void {
    if (!this.storage.configured) {
      this.logger.log('EXPORTS_BUCKET is not set: background exports are off');
      return;
    }
    this.poll = setInterval(() => void this.runOnce(), POLL_MS);
    this.sweeper = setInterval(() => void this.sweep(), SWEEP_MS);
  }

  onModuleDestroy(): void {
    if (this.poll) clearInterval(this.poll);
    if (this.sweeper) clearInterval(this.sweeper);
  }

  /** Claims and writes one job; returns its id, or null when none was waiting. Public for tests. */
  async runOnce(): Promise<string | null> {
    if (this.busy) return null;
    this.busy = true;
    try {
      const job = await this.jobs.claimNext();
      if (!job) return null;
      await this.write(job);
      return job.id;
    } catch (error) {
      this.logger.error(`claim failed: ${message(error)}`);
      return null;
    } finally {
      this.busy = false;
    }
  }

  async sweep(now = new Date()) {
    try {
      const result = await this.jobs.sweep(now);
      if (result.expired || result.interrupted)
        this.logger.log(`expired ${result.expired}, marked ${result.interrupted} interrupted`);
      return result;
    } catch (error) {
      this.logger.error(`sweep failed: ${message(error)}`);
      return { expired: 0, interrupted: 0 };
    }
  }

  private async write(job: ExportJobRow): Promise<void> {
    let upload: ExportUpload | undefined;
    try {
      upload = await this.storage.startUpload(job.objectKey!);
      const hash = createHash('sha256');
      let size = 0;
      let rows = -1; // the header is the first line
      let chunk = '';
      const push = async (text: string) => {
        const bytes = Buffer.from(text, 'utf8');
        hash.update(bytes);
        size += bytes.length;
        await upload!.write(bytes);
      };
      for await (const line of this.exports.lines(planOf(job))) {
        rows += 1;
        chunk += line;
        if (chunk.length >= CHUNK_BYTES) {
          await push(chunk);
          chunk = '';
        }
      }
      if (chunk) await push(chunk);
      await upload.complete();
      const expiresAt = new Date(Date.now() + EXPORT_JOB_RETENTION_HOURS * 3_600_000);
      const kept = await this.jobs.markReady(job.id, { rows, sizeBytes: size, sha256: hash.digest('hex'), expiresAt });
      if (!kept) this.logger.warn(`job ${job.id} was no longer running when its file was written`);
    } catch (error) {
      this.logger.error(`job ${job.id} (${job.dataset}) failed: ${message(error)}`);
      if (upload)
        await upload.abort().catch((abortError: unknown) => {
          this.logger.error(`job ${job.id}: aborting the upload failed: ${message(abortError)}`);
        });
      await this.jobs.markFailed(job.id, 'The export could not be written. Ask for it again.');
    }
  }
}

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));
