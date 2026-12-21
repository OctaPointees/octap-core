import { Module } from '@nestjs/common';
import { PostgresModule } from '#infra/db/postgres.module.js';
import { CreditsModule } from '../credits/credits.module.js';
import { DisputesModule } from '../disputes/disputes.module.js';
import { MemberPortalGuard } from './member-portal.guard.js';
import { MemberPortalService } from './member-portal.service.js';

@Module({
  imports: [PostgresModule, CreditsModule, DisputesModule],
  providers: [MemberPortalService, MemberPortalGuard],
  exports: [MemberPortalService, MemberPortalGuard],
})
export class MemberPortalModule {}
