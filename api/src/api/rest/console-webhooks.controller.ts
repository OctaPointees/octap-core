import {
  Body,
  Controller,
  Delete,
  Get,
  Header,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Put,
  Query,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import { ConsoleWebhooksService } from '#domain/webhooks/console-webhooks.service.js';
import { TestEventThrottledException } from '#domain/webhooks/webhook-endpoints.service.js';
import { Public } from '#infra/auth/public.decorator.js';
import { ConsoleAccessGuard, McpWritable, type ConsoleRequest } from './console-access.guard.js';
import type {
  ChangeWebhookEndpointUrlBodyDto,
  ConsoleWebhookDeliveryQueryDto,
  RegisterWebhookEndpointBodyDto,
  ReplayWebhookDeliveriesBodyDto,
  SendWebhookTestEventBodyDto,
  UpdateWebhookEndpointBodyDto,
} from '../dto/webhooks.dto.js';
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

  /** Which events it receives, and its description (OCT-429). Owner only. */
  @Patch('endpoints/:id')
  @McpWritable({ type: 'webhook_endpoint', param: 'id' })
  @Header('Cache-Control', 'no-store')
  updateEndpoint(
    @Req() req: ConsoleRequest,
    @Param('organizationId', ParseUUIDPipe) orgId: string,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: UpdateWebhookEndpointBodyDto,
  ) {
    return this.webhooks.updateEndpoint(req.consoleIdentity.user.id, orgId, id, body);
  }

  /**
   * Where its events go from now on; its secret stays. Owner only, from the console: never through MCP,
   * like registering, since it chooses where the organization's events are sent.
   */
  @Put('endpoints/:id/url')
  @Header('Cache-Control', 'no-store')
  changeEndpointUrl(
    @Req() req: ConsoleRequest,
    @Param('organizationId', ParseUUIDPipe) orgId: string,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: ChangeWebhookEndpointUrlBodyDto,
  ) {
    return this.webhooks.changeEndpointUrl(req.consoleIdentity.user.id, orgId, id, body);
  }

  /** Deletes it with its deliveries and their attempts. Owner only, from the console: never through MCP. */
  @Delete('endpoints/:id')
  @Header('Cache-Control', 'no-store')
  deleteEndpoint(
    @Req() req: ConsoleRequest,
    @Param('organizationId', ParseUUIDPipe) orgId: string,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.webhooks.deleteEndpoint(req.consoleIdentity.user.id, orgId, id);
  }

  /**
   * Sends again every DEAD_LETTER delivery of this endpoint since `since`, up to 1000 at a time
   * (`more` says whether to call again). The endpoint must be on (OCT-429).
   */
  @Post('endpoints/:id/replay')
  @McpWritable({ type: 'webhook_endpoint', param: 'id' })
  @Header('Cache-Control', 'no-store')
  replayDeliveries(
    @Req() req: ConsoleRequest,
    @Param('organizationId', ParseUUIDPipe) orgId: string,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: ReplayWebhookDeliveriesBodyDto,
  ) {
    return this.webhooks.replayDeliveries(req.consoleIdentity.user.id, orgId, id, body);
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
  listDeliveries(
    @Req() req: ConsoleRequest,
    @Param('organizationId', ParseUUIDPipe) orgId: string,
    @Query() query: ConsoleWebhookDeliveryQueryDto,
  ) {
    return this.webhooks.listDeliveries(req.consoleIdentity.user.id, orgId, query as Record<string, unknown>);
  }

  /** A delivery's HTTP attempts, newest first: status, time taken and the start of the answer (OCT-429). */
  @Get('deliveries/:id/attempts')
  @Header('Cache-Control', 'no-store')
  listAttempts(
    @Req() req: ConsoleRequest,
    @Param('organizationId', ParseUUIDPipe) orgId: string,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.webhooks.listAttempts(req.consoleIdentity.user.id, orgId, id);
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
