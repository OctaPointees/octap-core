import { Body, Controller, Get, Header, Param, ParseUUIDPipe, Post, Query, Req, UseGuards } from '@nestjs/common';
import { AdministrationService } from '#domain/administration/administration.service.js';
import { Public } from '#infra/auth/public.decorator.js';
import { ConsoleAccessGuard, PlatformAdminOnly, type ConsoleRequest } from './console-access.guard.js';
import type { CapRaiseCode, ConsoleChangeRequestPage } from '@octap/contracts';
import type {
  ConsoleChangeRequestListQueryDto,
  GovernanceProposalBodyDto,
  GovernanceRequestListQueryDto,
  ReviewDecisionBodyDto,
} from '../dto/console.dto.js';
@Public()
@UseGuards(ConsoleAccessGuard)
@Controller('v1/console/organizations/:organizationId/change-requests')
export class ConsoleChangeRequestsController {
  constructor(private readonly administration: AdministrationService) {}
  @Post()
  @Header('Cache-Control', 'no-store')
  propose(
    @Req() req: ConsoleRequest,
    @Param('organizationId', ParseUUIDPipe) orgId: string,
    @Body() body: GovernanceProposalBodyDto,
  ) {
    const { user } = req.consoleIdentity;
    return this.administration.propose(user.id, orgId, body, false, user.email);
  }
  /**
   * Sends the Owner a code at their own sign-in email; with it, a `PROGRAM_CAP_CHANGE` that raises the
   * cap applies without review (`verificationCode`).
   */
  @Post('cap-raise-code')
  @Header('Cache-Control', 'no-store')
  capRaiseCode(
    @Req() req: ConsoleRequest & { ip?: string },
    @Param('organizationId', ParseUUIDPipe) orgId: string,
  ): Promise<CapRaiseCode> {
    return this.administration.capRaiseCode(req.consoleIdentity, orgId, req.ip);
  }
  /** The organization's own requests, for its Owner and Business Developers. */
  @Get()
  @Header('Cache-Control', 'no-store')
  list(
    @Req() req: ConsoleRequest,
    @Param('organizationId', ParseUUIDPipe) orgId: string,
    @Query() query: ConsoleChangeRequestListQueryDto,
  ): Promise<ConsoleChangeRequestPage> {
    return this.administration.listOwn(req.consoleIdentity.user.id, orgId, query);
  }
}
@Public()
@UseGuards(ConsoleAccessGuard)
@PlatformAdminOnly()
@Controller('v1/platform')
export class PlatformChangeRequestsController {
  constructor(private readonly administration: AdministrationService) {}
  @Get('change-requests')
  @Header('Cache-Control', 'no-store')
  list(@Req() req: ConsoleRequest, @Query() query: GovernanceRequestListQueryDto) {
    return this.administration.list(req.consoleIdentity.user.id, query);
  }
  @Post('organizations/:organizationId/change-requests')
  @Header('Cache-Control', 'no-store')
  propose(
    @Req() req: ConsoleRequest,
    @Param('organizationId', ParseUUIDPipe) orgId: string,
    @Body() body: GovernanceProposalBodyDto,
  ) {
    return this.administration.propose(req.consoleIdentity.user.id, orgId, body, true);
  }
  @Post('change-requests/:id/approve')
  @Header('Cache-Control', 'no-store')
  approve(@Req() req: ConsoleRequest, @Param('id', ParseUUIDPipe) id: string, @Body() body: ReviewDecisionBodyDto) {
    return this.administration.decide(req.consoleIdentity.user.id, id, true, body?.reason);
  }
  @Post('change-requests/:id/reject')
  @Header('Cache-Control', 'no-store')
  reject(@Req() req: ConsoleRequest, @Param('id', ParseUUIDPipe) id: string, @Body() body: ReviewDecisionBodyDto) {
    return this.administration.decide(req.consoleIdentity.user.id, id, false, body?.reason);
  }
}
