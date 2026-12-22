import { Module } from '@nestjs/common';
import { PostgresModule } from '#infra/db/postgres.module.js';
import { CreditsModule } from '../credits/credits.module.js';
import { DeveloperModule } from '../developer/developer.module.js';
import { RewardsModule } from '../rewards/rewards.module.js';
import { DisputesService } from './disputes.service.js';

@Module({
  imports: [PostgresModule, CreditsModule, RewardsModule, DeveloperModule],
  providers: [DisputesService],
  exports: [DisputesService],
})
export class DisputesModule {}
