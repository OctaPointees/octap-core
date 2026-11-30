import { Body, Controller, Get, Header, Param, ParseUUIDPipe, Post, Req, Res, UseGuards } from '@nestjs/common';
import { ConsoleWebhooksService } from '#domain/webhooks/console-webhooks.service.js';
import { TestEventThrottledException } from '#domain/webhooks/webhook-endpoints.service.js';
import { Public } from '#infra/auth/public.decorator.js';
import { ConsoleAccessGuard, McpWritable, type ConsoleRequest } from './console-access.guard.js';
import type { RegisterWebhookEndpointBodyDto, SendWebhookTestEventBodyDto } from '../dto/webhooks.dto.js';
import { RequiresFeature } from '#infra/auth/requires-feature.decorator.js';
import { LicenseFeatureGuard } from './license-feature.guard.js';

/**
 * Owner or Business Developer reads, sends a test event and replays a delivery; only the Owner
 * registers, disables, enables or rotates a secret. See `ConsoleWebhooksService`.
 */
@Public()
@UseGuards(ConsoleAccessGuard)
@Controller('v1/console/organizations/:organizationId/webhooks')
export class ConsoleWebhooksController {
  constructor(private readonly webhooks: ConsoleWebhooksService) {}

  @Get('endpoints')
  @Header('Cache-Control', 'no-store')
  listEndpoints(@Req() req: ConsoleRequest, @Param('organizationId', ParseUUIDPipe) orgId: string) {
    return this.webhooks.listEndpoints(req.consoleIdentity.user.id, orgId);
  }

  /** Returns the signing secret, this once. */
  @Post('endpoints')
  @RequiresFeature('webhooks')
  @UseGuards(LicenseFeatureGuard)
  @Header('Cache-Control', 'no-store')
  registerEndpoint(
    @Req() req: ConsoleRequest,
    @Param('organizationId', ParseUUIDPipe) orgId: string,
    @Body() body: RegisterWebhookEndpointBodyDto,
  ) {
    return this.webhooks.registerEndpoint(req.consoleIdentity.user.id, orgId, body);
  }

  @Post('endpoints/:id/disable')
  @McpWritable({ type: 'webhook_endpoint', param: 'id' })
  @Header('Cache-Control', 'no-store')
  disableEndpoint(
    @Req() req: ConsoleRequest,
    @Param('organizationId', ParseUUIDPipe) orgId: string,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.webhooks.disableEndpoint(req.consoleIdentity.user.id, orgId, id);
  }

  @Post('endpoints/:id/enable')
  @McpWritable({ type: 'webhook_endpoint', param: 'id' })
  @RequiresFeature('webhooks')
  @UseGuards(LicenseFeatureGuard)
  @Header('Cache-Control', 'no-store')
  enableEndpoint(
    @Req() req: ConsoleRequest,
    @Param('organizationId', ParseUUIDPipe) orgId: string,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.webhooks.enableEndpoint(req.consoleIdentity.user.id, orgId, id);
  }

  /** Returns the new signing secret, this once. */
  @Post('endpoints/:id/rotate-secret')
  @Header('Cache-Control', 'no-store')
  rotateSecret(
    @Req() req: ConsoleRequest,
    @Param('organizationId', ParseUUIDPipe) orgId: string,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.webhooks.rotateSecret(req.consoleIdentity.user.id, orgId, id);
  }

  /**
   * Sends a `webhook.test` event carrying `message` to this endpoint only, signed like any delivery
   * and tried once. One per endpoint every 10 seconds: 429 with `Retry-After` otherwise.
   */
  @Post('endpoints/:id/test')
  @McpWritable({ type: 'webhook_endpoint', param: 'id' })
  @Header('Cache-Control', 'no-store')
  async sendTestEvent(
    @Req() req: ConsoleRequest,
    @Param('organizationId', ParseUUIDPipe) orgId: string,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: SendWebhookTestEventBodyDto,
    @Res({ passthrough: true }) res: { setHeader(name: string, value: string): void },
  ) {
    try {
      return await this.webhooks.sendTestEvent(req.consoleIdentity.user.id, orgId, id, body);
    } catch (error) {
      if (error instanceof TestEventThrottledException) res.setHeader('Retry-After', String(error.retryAfterSeconds));
      throw error;
    }
  }

  @Get('deliveries')
  @Header('Cache-Control', 'no-store')
  listDeliveries(@Req() req: ConsoleRequest, @Param('organizationId', ParseUUIDPipe) orgId: string) {
    return this.webhooks.listDeliveries(req.consoleIdentity.user.id, orgId);
  }

  /** Re-queues a DEAD_LETTER delivery, same event id. */
  @Post('deliveries/:id/replay')
  @McpWritable({ type: 'webhook_delivery', param: 'id' })
  @Header('Cache-Control', 'no-store')
  replayDelivery(
    @Req() req: ConsoleRequest,
    @Param('organizationId', ParseUUIDPipe) orgId: string,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.webhooks.replayDelivery(req.consoleIdentity.user.id, orgId, id);
  }
}
