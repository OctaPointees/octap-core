import { Module } from '@nestjs/common';
import { PostgresModule } from '#infra/db/postgres.module.js';
import { IdentityModule } from '../identity/identity.module.js';
import { ConsoleMembershipService, MembershipService } from './membership.service.js';

@Module({
  imports: [PostgresModule, IdentityModule],
  providers: [MembershipService, ConsoleMembershipService],
  exports: [MembershipService, ConsoleMembershipService],
})
export class MembershipModule {}
