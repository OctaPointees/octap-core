import { Module } from '@nestjs/common';
import { AnalyticsStore } from './analytics-store.js';

/** The ClickHouse analytics copy (OCT-76), for program analytics' reads and the export worker. */
@Module({
  providers: [AnalyticsStore],
  exports: [AnalyticsStore],
})
export class ClickHouseModule {}
