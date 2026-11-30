import { Module } from '@nestjs/common';
import { PostgresModule } from '#infra/db/postgres.module.js';
import { CacheModule } from '#infra/cache/cache.module.js';
import { ExportsService } from './exports.service.js';

/** CSV exports of the organization's data, for the console and the MCP assistant. */
@Module({
  imports: [PostgresModule, CacheModule],
  providers: [ExportsService],
  exports: [ExportsService],
})
export class ExportsModule {}
