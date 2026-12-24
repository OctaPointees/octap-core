import { Controller, Get, Header, Param, ParseUUIDPipe, Query, Req, UseGuards } from '@nestjs/common';
import type { TraceResult } from '@octap/contracts';
import { TraceService } from '#domain/developer/trace.service.js';
import { Public } from '#infra/auth/public.decorator.js';
import { ConsoleAccessGuard, PlatformAdminOnly, type ConsoleRequest } from './console-access.guard.js';
import type { TraceQueryDto } from '../dto/console.dto.js';

/**
 * Trace by one key (T-C4), for the organization's Owner and Business Developers: a request id,
 * transaction id, voucher copy id, serial, Sui digest or order reference, followed from its API
 * call to the chain and its webhooks. See `TraceService`.
 */
@Public()
@UseGuards(ConsoleAccessGuard)
@Controller('v1/console/organizations/:organizationId/trace')
export class ConsoleTraceController {
  constructor(private readonly traces: TraceService) {}

  @Get()
  @Header('Cache-Control', 'no-store')
  trace(
    @Req() req: ConsoleRequest,
    @Param('organizationId', ParseUUIDPipe) orgId: string,
    @Query() query: TraceQueryDto,
  ): Promise<TraceResult> {
    return this.traces.trace(req.consoleIdentity.user.id, orgId, query);
  }
}

/**
 * The same trace for a System Admin, for any organization (disputes, suspension, closure). View only:
 * no Cancel or any other action is offered here. Each read is recorded in the organization's audit
 * log (`platform.trace.read`).
 */
@Public()
@UseGuards(ConsoleAccessGuard)
@PlatformAdminOnly()
@Controller('v1/platform/organizations/:organizationId/trace')
export class PlatformTraceController {
  constructor(private readonly traces: TraceService) {}

  @Get()
  @Header('Cache-Control', 'no-store')
  trace(
    @Req() req: ConsoleRequest,
    @Param('organizationId', ParseUUIDPipe) orgId: string,
    @Query() query: TraceQueryDto,
  ): Promise<TraceResult> {
    return this.traces.platformTrace(req.consoleIdentity.user.id, orgId, query);
  }
}
