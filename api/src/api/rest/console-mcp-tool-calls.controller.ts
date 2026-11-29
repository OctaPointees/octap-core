import { Controller, Get, Header, Param, ParseUUIDPipe, Query, Req, UseGuards } from '@nestjs/common';
import type { McpToolCallPage } from '@octap/contracts';
import { McpToolCallsService } from '#domain/mcp-auth/mcp-tool-calls.service.js';
import { Public } from '#infra/auth/public.decorator.js';
import { ConsoleAccessGuard, type ConsoleRequest } from './console-access.guard.js';
import type { McpToolCallQueryDto } from '../dto/console.dto.js';

/** Who used which MCP tool in the organization (OCT-296), newest first. Owner only. */
@Public()
@UseGuards(ConsoleAccessGuard)
@Controller('v1/console/organizations/:organizationId/mcp-tool-calls')
export class ConsoleMcpToolCallsController {
  constructor(private readonly toolCalls: McpToolCallsService) {}

  @Get()
  @Header('Cache-Control', 'no-store')
  list(
    @Req() req: ConsoleRequest,
    @Param('organizationId', ParseUUIDPipe) orgId: string,
    @Query() query: McpToolCallQueryDto,
  ): Promise<McpToolCallPage> {
    return this.toolCalls.list(req.consoleIdentity.user.id, orgId, query);
  }
}
