import { MailModule } from '#domain/mail/mail.module.js';
import { Module } from '@nestjs/common';
import { PostgresModule } from '#infra/db/postgres.module.js';
import { CreditsModule } from '../credits/credits.module.js';
import { AdministrationService } from './administration.service.js';
import { OrganizationClosureService } from './organization-closure.service.js';
@Module({
  imports: [PostgresModule, MailModule, CreditsModule],
  providers: [AdministrationService, OrganizationClosureService],
  exports: [AdministrationService, OrganizationClosureService],
})
export class AdministrationModule {}
