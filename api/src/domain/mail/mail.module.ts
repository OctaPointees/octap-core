import { Module } from '@nestjs/common';
import { Mailer } from '#infra/clients/mail/mailer.js';
import { PostgresModule } from '#infra/db/postgres.module.js';
import { OutboundEmailsService } from './outbound-emails.service.js';

/**
 * Email out: the SMTP sender (`Mailer`) for codes sent within a request, and the queue for email
 * that can wait (`OutboundEmailsService`). The worker sends the queue (`OutboundEmailWorker`).
 */
@Module({
  imports: [PostgresModule],
  providers: [Mailer, OutboundEmailsService],
  exports: [Mailer, OutboundEmailsService],
})
export class MailModule {}
