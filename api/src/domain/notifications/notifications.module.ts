import { Module } from '@nestjs/common';
import { PostgresModule } from '#infra/db/postgres.module.js';
import { AnnouncementsService } from './announcements.service.js';
import { NotificationsService } from './notifications.service.js';

/**
 * In-app notifications (OCT-30): a reader of the outbox and of open records, and platform announcements
 * (OCT-396), which write to it. Nothing runs in the worker.
 */
@Module({
  imports: [PostgresModule],
  providers: [NotificationsService, AnnouncementsService],
  exports: [NotificationsService, AnnouncementsService],
})
export class NotificationsModule {}
