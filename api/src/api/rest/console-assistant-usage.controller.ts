import { Controller, Get, Header, Param, ParseUUIDPipe, Query, Req, UseGuards } from '@nestjs/common';
import type { AssistantUsageSummary } from '@octap/contracts';
import { AssistantUsageService } from '#domain/assistant/assistant-usage.service.js';
import { Public } from '#infra/auth/public.decorator.js';
import { ConsoleAccessGuard, type ConsoleRequest } from './console-access.guard.js';
import type { AssistantUsageQueryDto } from '../dto/assistant.dto.js';

/**
 * The dashboard assistant's token usage in the organization: totals, by day, by user and by model.
 * Owner only. Not behind the assistant's license feature, so past usage stays readable without it.
 */
@Public()
@UseGuards(ConsoleAccessGuard)
@Controller('v1/console/organizations/:organizationId/assistant-usage')
export class ConsoleAssistantUsageController {
  constructor(private readonly usage: AssistantUsageService) {}

  @Get()
  @Header('Cache-Control', 'no-store')
  assistantUsage(
    @Req() req: ConsoleRequest,
    @Param('organizationId', ParseUUIDPipe) orgId: string,
    @Query() query: AssistantUsageQueryDto,
  ): Promise<AssistantUsageSummary> {
    return this.usage.summary(req.consoleIdentity.user.id, orgId, query);
  }
}
