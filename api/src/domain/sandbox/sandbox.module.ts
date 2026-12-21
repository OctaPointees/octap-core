import { Module } from '@nestjs/common';
import { PostgresModule } from '#infra/db/postgres.module.js';
import { ConsoleSandboxService } from './console-sandbox.service.js';
import { SandboxCreditsService } from './sandbox-credits.service.js';
import { SandboxRewardsService } from './sandbox-rewards.service.js';

/** Sandbox mode (OCT-297). Imports nothing that reaches the chain, the outbox or Enoki. */
@Module({
  imports: [PostgresModule],
  providers: [SandboxCreditsService, SandboxRewardsService, ConsoleSandboxService],
  exports: [SandboxCreditsService, SandboxRewardsService, ConsoleSandboxService],
})
export class SandboxModule {}
