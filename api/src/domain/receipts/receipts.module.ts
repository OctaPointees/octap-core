import { Module } from '@nestjs/common';
import { CacheModule } from '#infra/cache/cache.module.js';
import { PostgresModule } from '#infra/db/postgres.module.js';
import { CreditsModule } from '../credits/credits.module.js';
import { PublicReceiptsService } from './public-receipts.service.js';

@Module({
  imports: [PostgresModule, CacheModule, CreditsModule],
  providers: [PublicReceiptsService],
  exports: [PublicReceiptsService],
})
export class ReceiptsModule {}
