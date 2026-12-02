import { Module } from '@nestjs/common';
import { PostgresModule } from '#infra/db/postgres.module.js';
import { CacheModule } from '#infra/cache/cache.module.js';
import { ExportStorageModule } from '#infra/clients/exports/export-storage.module.js';
import { ExportsService } from './exports.service.js';
import { ExportJobsService } from './export-jobs.service.js';

/**
 * CSV exports of the organization's data, for the console and the MCP assistant: streamed up to the
 * limit, or written in the background to the exports bucket (OCT-402). The worker that writes them,
 * `ExportJobWorker`, is registered in `worker.module.ts`.
 */
@Module({
  imports: [PostgresModule, CacheModule, ExportStorageModule],
  providers: [ExportsService, ExportJobsService],
  exports: [ExportsService, ExportJobsService],
})
export class ExportsModule {}
