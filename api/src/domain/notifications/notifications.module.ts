import { Module } from '@nestjs/common';
import { PostgresModule } from '#infra/db/postgres.module.js';
import { NotificationsService } from './notifications.service.js';

/** In-app notifications (OCT-30): a reader of the outbox and of open records. Nothing runs in the worker. */
@Module({
  imports: [PostgresModule],
  providers: [NotificationsService],
  exports: [NotificationsService],
})
export class NotificationsModule {}
