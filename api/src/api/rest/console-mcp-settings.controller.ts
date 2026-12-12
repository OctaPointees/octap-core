import {
  Body,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  Header,
  HttpCode,
  NotFoundException,
  Param,
  ParseUUIDPipe,
  Put,
  Req,
  UseGuards,
} from '@nestjs/common';
import type {
  McpConnectionsSignedOut,
  McpPeopleList,
  McpPersonAccessUpdated,
  McpSettings,
  McpSettingsUpdated,
  McpTeamConnectionList,
} from '@octap/contracts';
import { McpOAuthService } from '#domain/mcp-auth/mcp-oauth.service.js';
import { McpSettingsService } from '#domain/mcp-auth/mcp-settings.service.js';
import { Public } from '#infra/auth/public.decorator.js';
import { ConsoleAccessGuard, type ConsoleRequest } from './console-access.guard.js';
import type { McpPersonAccessBodyDto, McpSettingsBodyDto } from '../dto/console.dto.js';

/**
 * An Owner's MCP controls for the organization (OCT-437): whether MCP hosts may use it, and make
 * changes in it, each person's own access, and the team's live connections. None opts in to MCP writes, so an MCP token can't
 * change the settings or sign anyone out.
 */
@Public()
@UseGuards(ConsoleAccessGuard)
@Controller('v1/console/organizations/:organizationId')
export class ConsoleMcpSettingsController {
  constructor(
    private readonly settings: McpSettingsService,
    private readonly oauth: McpOAuthService,
  ) {}

  /** Owner or Business Developer. */
  @Get('mcp-settings')
  @Header('Cache-Control', 'no-store')
  getMcpSettings(
    @Req() request: ConsoleRequest,
    @Param('organizationId', ParseUUIDPipe) orgId: string,
  ): Promise<McpSettings> {
    return this.settings.get(request.consoleIdentity.user.id, orgId);
  }

  /** Owner only. Turning MCP off signs out every connection to the organization. */
  @Put('mcp-settings')
  @Header('Cache-Control', 'no-store')
  updateMcpSettings(
    @Req() request: ConsoleRequest,
    @Param('organizationId', ParseUUIDPipe) orgId: string,
    @Body() body: McpSettingsBodyDto,
  ): Promise<McpSettingsUpdated> {
    return this.settings.update(request.consoleIdentity.user.id, orgId, body);
  }

  /** Owner only: every live connection in the organization, whoever signed in. */
  @Get('mcp/connections')
  @Header('Cache-Control', 'no-store')
  listTeamMcpConnections(
    @Req() request: ConsoleRequest,
    @Param('organizationId', ParseUUIDPipe) orgId: string,
  ): Promise<McpTeamConnectionList> {
    // Like the user's own list (OCT-305): an MCP host doesn't see the other connections.
    if (request.mcpToken) throw new ForbiddenException('MCP access cannot list MCP connections');
    return this.oauth.listOrganizationConnections(request.consoleIdentity.user.id, orgId);
  }

  /** Owner only: everyone who could use MCP here, with their own access and open connections. */
  @Get('mcp/people')
  @Header('Cache-Control', 'no-store')
  listMcpPeople(
    @Req() request: ConsoleRequest,
    @Param('organizationId', ParseUUIDPipe) orgId: string,
  ): Promise<McpPeopleList> {
    if (request.mcpToken) throw new ForbiddenException("MCP access cannot list people's MCP access");
    return this.settings.people(request.consoleIdentity.user.id, orgId);
  }

  /** Owner only, for someone else: ALLOWED, READ_ONLY or BLOCKED. Blocking signs them out of MCP. */
  @Put('mcp/people/:userId')
  @Header('Cache-Control', 'no-store')
  setMcpPersonAccess(
    @Req() request: ConsoleRequest,
    @Param('organizationId', ParseUUIDPipe) orgId: string,
    @Param('userId', ParseUUIDPipe) userId: string,
    @Body() body: McpPersonAccessBodyDto,
  ): Promise<McpPersonAccessUpdated> {
    return this.settings.setPersonAccess(request.consoleIdentity.user.id, orgId, userId, body);
  }

  /** Owner only: signs out one connection in the organization, anyone's. */
  @Delete('mcp/connections/:connectionId')
  @HttpCode(200)
  async signOutTeamMcpConnection(
    @Req() request: ConsoleRequest,
    @Param('organizationId', ParseUUIDPipe) orgId: string,
    @Param('connectionId') connectionId: string,
  ): Promise<McpConnectionsSignedOut> {
    if (!/^[A-Za-z0-9_-]{43}$/.test(connectionId)) throw new NotFoundException('No such MCP connection.');
    await this.oauth.signOutOrganizationConnection(request.consoleIdentity.user.id, orgId, connectionId);
    return { signedOut: 1 };
  }
}
