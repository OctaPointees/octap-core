import { Module } from '@nestjs/common';
import { PostgresModule } from '#infra/db/postgres.module.js';
import { MemberInsightsService } from './member-insights.service.js';
import { ProgramAnalyticsService } from './program-analytics.service.js';
import { ProgramInsightsService } from './program-insights.service.js';
import { CreditsModule } from '../credits/credits.module.js';

/** Program analytics' read side: how points and vouchers actually moved, for Owner/BD. */
@Module({
  imports: [PostgresModule, CreditsModule],
  providers: [ProgramAnalyticsService, ProgramInsightsService, MemberInsightsService],
  exports: [ProgramAnalyticsService, ProgramInsightsService, MemberInsightsService],
})
export class AnalyticsModule {}
