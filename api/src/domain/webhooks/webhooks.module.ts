import { Module } from '@nestjs/common';
import { PostgresModule } from '#infra/db/postgres.module.js';
import { WebhookEndpointsService } from './webhook-endpoints.service.js';
import { WebhookDeliveryService } from './webhook-delivery.service.js';
import { ConsoleWebhooksService } from './console-webhooks.service.js';
import { WebhookEventsService } from './webhook-events.service.js';

@Module({
  imports: [PostgresModule],
  providers: [WebhookEndpointsService, WebhookDeliveryService, ConsoleWebhooksService, WebhookEventsService],
  exports: [WebhookEndpointsService, WebhookDeliveryService, ConsoleWebhooksService, WebhookEventsService],
})
export class WebhooksModule {}
