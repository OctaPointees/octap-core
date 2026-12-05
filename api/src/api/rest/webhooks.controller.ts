import { Controller, Get, Query } from '@nestjs/common';
import { WebhookEventsService } from '#domain/webhooks/webhook-events.service.js';
import { WebhookEndpointsService } from '#domain/webhooks/webhook-endpoints.service.js';
import { WebhookDeliveryService } from '#domain/webhooks/webhook-delivery.service.js';
import { Scopes } from '#infra/auth/scopes.decorator.js';
import { Tenant } from '#infra/auth/tenant.decorator.js';
import type { TenantContext } from '#infra/auth/tenant-context.js';

/**
 * Read-only with an API key. Registering, enabling, disabling, rotating a secret and replaying a
 * delivery are the Owner's, from the console (`ConsoleWebhooksController`).
 */
@Controller('v1/webhooks')
export class WebhooksController {
  constructor(
    private readonly endpoints: WebhookEndpointsService,
    private readonly deliveries: WebhookDeliveryService,
  ) {}

  @Get('endpoints')
  @Scopes('read')
  async listEndpoints(@Tenant() tenant: TenantContext) {
    return this.endpoints.list(tenant.organizationId);
  }

  @Get('deliveries')
  @Scopes('read')
  async listDeliveries(@Tenant() tenant: TenantContext) {
    // A delivery carries its live event's data (OCT-297): a sandbox key sees none.
    if (tenant.environment === 'SANDBOX') return [] as Awaited<ReturnType<WebhookDeliveryService['list']>>;
    return this.deliveries.list(tenant.organizationId);
  }
}

/**
 * The organization's webhook events, in order (OCT-429): what a receiver missed while it was down.
 * `after` is the last `sequence` it handled (0 or nothing from the start); `nextAfter` the next page's.
 * Events are live data (member ids, points, phone consent), so a sandbox key gets an empty page
 * marked `isSandbox` (OCT-297).
 */
@Controller('v1/events')
export class EventsController {
  constructor(private readonly events: WebhookEventsService) {}

  @Get()
  @Scopes('read')
  async list(@Tenant() tenant: TenantContext, @Query('after') after?: string, @Query('limit') limit?: string) {
    if (tenant.environment === 'SANDBOX') {
      const items: Awaited<ReturnType<WebhookEventsService['list']>>['items'] = [];
      return { items, nextAfter: null, isSandbox: true as const };
    }
    return this.events.list(tenant.organizationId, { after, limit });
  }
}
