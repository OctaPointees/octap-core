import { Module } from '@nestjs/common';
import { CacheModule } from '#infra/cache/cache.module.js';
import { PostgresModule } from '#infra/db/postgres.module.js';
import { OneTimeCodesService } from './one-time-codes.service.js';
import { TestMessagesService } from './test-messages.service.js';

/**
 * One-time codes (OCT-423) for any channel and purpose, and the test-message page that shows what
 * mock delivery kept. The worker trims old codes (`OneTimeCodeRetentionWorker`).
 */
@Module({
  imports: [PostgresModule, CacheModule],
  providers: [OneTimeCodesService, TestMessagesService],
  exports: [OneTimeCodesService, TestMessagesService],
})
export class OtpModule {}
