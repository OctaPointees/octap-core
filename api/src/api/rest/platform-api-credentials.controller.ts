import { Body, Controller, Get, Header, HttpCode, Param, ParseUUIDPipe, Post, Req, UseGuards } from '@nestjs/common';
import type { PlatformApiCredential } from '@octap/contracts';
import { ApiKeyBlocksService } from '#domain/developer/api-key-blocks.service.js';
import { Public } from '#infra/auth/public.decorator.js';
import { ConsoleAccessGuard, PlatformAdminOnly, type ConsoleRequest } from './console-access.guard.js';
import type { BlockApiCredentialBodyDto, UnblockApiCredentialBodyDto } from '../dto/console.dto.js';

/**
 * A System Admin's hold on one organization's API keys (role gaps, 2026-12-21): the keys with their
 * block, and blocking or unblocking one with a reason. A blocked key is refused (403
 * `API_KEY_BLOCKED`) until it is unblocked; the organization's Owners are emailed each time.
 */
@Public()
@UseGuards(ConsoleAccessGuard)
@PlatformAdminOnly()
@Controller('v1/platform/organizations/:organizationId/api-credentials')
export class PlatformApiCredentialsController {
  constructor(private readonly blocks: ApiKeyBlocksService) {}

  /** The organization's active keys, block and full reason included. The read is recorded in its audit log. */
  @Get()
  @Header('Cache-Control', 'no-store')
  list(
    @Req() req: ConsoleRequest,
    @Param('organizationId', ParseUUIDPipe) organizationId: string,
  ): Promise<PlatformApiCredential[]> {
    return this.blocks.list(req.consoleIdentity.user.id, organizationId);
  }

  /** Blocks the key, with `reasonCode` from `API_KEY_BLOCK_REASONS` and a note (`OTHER` needs it). */
  @Post(':credentialId/block')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  block(
    @Req() req: ConsoleRequest,
    @Param('organizationId', ParseUUIDPipe) organizationId: string,
    @Param('credentialId', ParseUUIDPipe) credentialId: string,
    @Body() body: BlockApiCredentialBodyDto,
  ): Promise<PlatformApiCredential> {
    return this.blocks.block(req.consoleIdentity.user.id, organizationId, credentialId, body);
  }

  /** Unblocks the key; an optional internal note. */
  @Post(':credentialId/unblock')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  unblock(
    @Req() req: ConsoleRequest,
    @Param('organizationId', ParseUUIDPipe) organizationId: string,
    @Param('credentialId', ParseUUIDPipe) credentialId: string,
    @Body() body: UnblockApiCredentialBodyDto,
  ): Promise<PlatformApiCredential> {
    return this.blocks.unblock(req.consoleIdentity.user.id, organizationId, credentialId, body);
  }
}
