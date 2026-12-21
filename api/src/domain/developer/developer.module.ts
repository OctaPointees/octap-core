import { Module, RequestMethod, type MiddlewareConsumer, type NestModule } from '@nestjs/common';
import { PostgresModule } from '#infra/db/postgres.module.js';
import { MailModule } from '../mail/mail.module.js';
import { ApiKeyBlocksService } from './api-key-blocks.service.js';
import { RequestLogMiddleware } from './request-log.middleware.js';
import { RequestLogsService } from './request-logs.service.js';
import { TraceService } from './trace.service.js';

/**
 * The developer hub's server side (OCT-46): the request log (OCT-298), Trace by one key (T-C4), and a
 * System Admin's block on one key (role gaps). The middleware is
 * applied to every route; it records only calls made with an API key. The retention sweep is a
 * worker (`worker.module.ts`), not provided here.
 */
@Module({
  imports: [PostgresModule, MailModule],
  providers: [RequestLogsService, RequestLogMiddleware, TraceService, ApiKeyBlocksService],
  exports: [RequestLogsService, TraceService, ApiKeyBlocksService],
})
export class DeveloperModule implements NestModule {
  configure(consumer: MiddlewareConsumer): void {
    consumer.apply(RequestLogMiddleware).forRoutes({ path: '*splat', method: RequestMethod.ALL });
  }
}
