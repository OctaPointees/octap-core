import { MailModule } from '#domain/mail/mail.module.js';
import { Module } from '@nestjs/common';
import { PostgresModule } from '#infra/db/postgres.module.js';
import { AdministrationService } from './administration.service.js';
@Module({ imports: [PostgresModule, MailModule], providers: [AdministrationService], exports: [AdministrationService] })
export class AdministrationModule {}
