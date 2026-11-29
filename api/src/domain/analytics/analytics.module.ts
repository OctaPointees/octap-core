import { Module } from '@nestjs/common';
import { PostgresModule } from '#infra/db/postgres.module.js';
import { ClickHouseModule } from '#infra/clients/clickhouse/clickhouse.module.js';
import { ProgramAnalyticsService } from './program-analytics.service.js';

/**
 * Program analytics' read side: how points and vouchers actually moved, for Owner/BD. Reads the
 * ClickHouse copy once it is configured (OCT-76); `AnalyticsExportWorker` is the worker process's.
 */
@Module({
  imports: [PostgresModule, ClickHouseModule],
  providers: [ProgramAnalyticsService],
  exports: [ProgramAnalyticsService, ClickHouseModule],
})
export class AnalyticsModule {}
