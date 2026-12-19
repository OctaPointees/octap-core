import { Body, Controller, Get, Header, Param, ParseUUIDPipe, Post, Query, Req, UseGuards } from '@nestjs/common';
import { AdministrationService } from '#domain/administration/administration.service.js';
import { Public } from '#infra/auth/public.decorator.js';
import { ConsoleAccessGuard, PlatformAdminOnly, type ConsoleRequest } from './console-access.guard.js';
import type {
  ConsoleChangeRequestPage,
  OrganizationClosure,
  OrganizationSuspendResult,
  OrganizationSuspensionImpact,
} from '@octap/contracts';
import type {
  ConsoleChangeRequestListQueryDto,
  GovernanceProposalBodyDto,
  GovernanceRequestListQueryDto,
  OrganizationReinstateBodyDto,
  OrganizationSuspendBodyDto,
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
    return this.administration.propose(req.consoleIdentity.user.id, orgId, body, false, req.emailCodeVerified === true);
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
/**
 * A business closing itself (#19): what it would end, and any Owner taking the request back. Any
 * Owner asks with a `DEACTIVATE` change request (above).
 */
@Public()
@UseGuards(ConsoleAccessGuard)
@Controller('v1/console/organizations/:organizationId/closure')
export class ConsoleClosureController {
  constructor(private readonly administration: AdministrationService) {}
  @Get()
  @Header('Cache-Control', 'no-store')
  closure(
    @Req() req: ConsoleRequest,
    @Param('organizationId', ParseUUIDPipe) orgId: string,
  ): Promise<OrganizationClosure> {
    return this.administration.closure(req.consoleIdentity.user.id, orgId);
  }
  @Post('cancel')
  @Header('Cache-Control', 'no-store')
  cancelClosure(
    @Req() req: ConsoleRequest,
    @Param('organizationId', ParseUUIDPipe) orgId: string,
  ): Promise<OrganizationClosure> {
    return this.administration.cancelClosure(req.consoleIdentity.user.id, orgId);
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
  /** What suspending the organization would stop: customers, points, vouchers, money, keys (OCT-439). */
  @Get('organizations/:organizationId/suspension-impact')
  @Header('Cache-Control', 'no-store')
  suspensionImpact(
    @Req() req: ConsoleRequest,
    @Param('organizationId', ParseUUIDPipe) orgId: string,
  ): Promise<OrganizationSuspensionImpact> {
    return this.administration.suspensionImpact(req.consoleIdentity.user.id, orgId);
  }
  /**
   * Suspends the organization after its notice (7 days by default), or at once for fraud, a security
   * incident or a legal request, with an internal reason code and a notice for its team (OCT-439).
   */
  @Post('organizations/:organizationId/suspend')
  @Header('Cache-Control', 'no-store')
  suspend(
    @Req() req: ConsoleRequest,
    @Param('organizationId', ParseUUIDPipe) orgId: string,
    @Body() body: OrganizationSuspendBodyDto,
  ): Promise<OrganizationSuspendResult> {
    return this.administration.suspend(req.consoleIdentity.user.id, orgId, body);
  }
  /** Cancels a suspension still waiting for its date (OCT-439). */
  @Post('organizations/:organizationId/suspension/cancel')
  @Header('Cache-Control', 'no-store')
  cancelSuspension(
    @Req() req: ConsoleRequest,
    @Param('organizationId', ParseUUIDPipe) orgId: string,
    @Body() body: OrganizationReinstateBodyDto,
  ) {
    return this.administration.cancelSuspension(req.consoleIdentity.user.id, orgId, body);
  }
  /** Lifts a suspension at once (OCT-439). */
  @Post('organizations/:organizationId/reinstate')
  @Header('Cache-Control', 'no-store')
  reinstate(
    @Req() req: ConsoleRequest,
    @Param('organizationId', ParseUUIDPipe) orgId: string,
    @Body() body: OrganizationReinstateBodyDto,
  ) {
    return this.administration.reinstate(req.consoleIdentity.user.id, orgId, body);
  }
  @Post('change-requests/:id/approve')
  @Header('Cache-Control', 'no-store')
  approve(@Req() req: ConsoleRequest, @Param('id', ParseUUIDPipe) id: string, @Body() body: ReviewDecisionBodyDto) {
    return this.administration.decide(req.consoleIdentity.user.id, id, true, body?.reason, body?.authorization);
  }
  @Post('change-requests/:id/reject')
  @Header('Cache-Control', 'no-store')
  reject(@Req() req: ConsoleRequest, @Param('id', ParseUUIDPipe) id: string, @Body() body: ReviewDecisionBodyDto) {
    return this.administration.decide(req.consoleIdentity.user.id, id, false, body?.reason);
  }
}
