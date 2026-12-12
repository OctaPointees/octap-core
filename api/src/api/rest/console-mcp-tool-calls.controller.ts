import { Controller, Get, Header, Param, ParseUUIDPipe, Query, Req, UseGuards } from '@nestjs/common';
import type { McpToolCallPage, McpToolCallSummary } from '@octap/contracts';
import { McpToolCallsService } from '#domain/mcp-auth/mcp-tool-calls.service.js';
import { Public } from '#infra/auth/public.decorator.js';
import { ConsoleAccessGuard, type ConsoleRequest } from './console-access.guard.js';
import type { McpToolCallQueryDto, McpToolCallSummaryQueryDto } from '../dto/console.dto.js';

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

  /** Calls per day, per tool and per person, by outcome (OCT-437). Owner only. */
  @Get('summary')
  @Header('Cache-Control', 'no-store')
  mcpToolCallSummary(
    @Req() req: ConsoleRequest,
    @Param('organizationId', ParseUUIDPipe) orgId: string,
    @Query() query: McpToolCallSummaryQueryDto,
  ): Promise<McpToolCallSummary> {
    return this.toolCalls.summary(req.consoleIdentity.user.id, orgId, query);
  }
}
