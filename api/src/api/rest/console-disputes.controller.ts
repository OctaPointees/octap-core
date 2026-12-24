import {
  Body,
  Controller,
  Get,
  Header,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import type { ConsoleDispute, ConsoleDisputesResponse } from '@octap/contracts';
import { DisputesService } from '#domain/disputes/disputes.service.js';
import { Public } from '#infra/auth/public.decorator.js';
import { ConsoleAccessGuard, PlatformAdminOnly, type ConsoleRequest } from './console-access.guard.js';
import type {
  ConsoleCreditDisputeBodyDto,
  ConsoleDisputesQueryDto,
  ConsoleRejectDisputeBodyDto,
  ConsoleReissueDisputeBodyDto,
  ConsoleResolveDisputeBodyDto,
  ConsoleReverseDisputeBodyDto,
} from '../dto/disputes.dto.js';

/**
 * Members' disputes (role gaps, Hiếu 2026-12-21). The Owner and Business Developers read the inbox,
 * reject one with a reason or mark it handled. Reverse, reissue and earn for the order are the Owner's,
 * with a code from their email. Never through an AI app.
 */
@Public()
@UseGuards(ConsoleAccessGuard)
@Controller('v1/console/organizations/:organizationId/disputes')
export class ConsoleDisputesController {
  constructor(private readonly disputes: DisputesService) {}

  @Get()
  @Header('Cache-Control', 'no-store')
  list(
    @Req() req: ConsoleRequest,
    @Param('organizationId', ParseUUIDPipe) orgId: string,
    @Query() query: ConsoleDisputesQueryDto,
  ): Promise<ConsoleDisputesResponse> {
    return this.disputes.list(req.consoleIdentity.user.id, orgId, query?.status);
  }

  @Post(':disputeId/reject')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  reject(
    @Req() req: ConsoleRequest,
    @Param('organizationId', ParseUUIDPipe) orgId: string,
    @Param('disputeId', ParseUUIDPipe) disputeId: string,
    @Body() body: ConsoleRejectDisputeBodyDto,
  ): Promise<ConsoleDispute> {
    return this.disputes.reject(req.consoleIdentity.user.id, orgId, disputeId, body);
  }

  @Post(':disputeId/resolve')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  resolve(
    @Req() req: ConsoleRequest,
    @Param('organizationId', ParseUUIDPipe) orgId: string,
    @Param('disputeId', ParseUUIDPipe) disputeId: string,
    @Body() body: ConsoleResolveDisputeBodyDto,
  ): Promise<ConsoleDispute> {
    return this.disputes.resolve(req.consoleIdentity.user.id, orgId, disputeId, body);
  }

  @Post(':disputeId/reverse')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  reverse(
    @Req() req: ConsoleRequest,
    @Param('organizationId', ParseUUIDPipe) orgId: string,
    @Param('disputeId', ParseUUIDPipe) disputeId: string,
    @Body() body: ConsoleReverseDisputeBodyDto,
  ): Promise<ConsoleDispute> {
    return this.disputes.reverse(req.consoleIdentity.user.id, orgId, disputeId, body);
  }

  @Post(':disputeId/reissue')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  reissue(
    @Req() req: ConsoleRequest,
    @Param('organizationId', ParseUUIDPipe) orgId: string,
    @Param('disputeId', ParseUUIDPipe) disputeId: string,
    @Body() body: ConsoleReissueDisputeBodyDto,
  ): Promise<ConsoleDispute> {
    return this.disputes.reissue(req.consoleIdentity.user.id, orgId, disputeId, body);
  }

  /** Earns for the disputed order; the dispute closes when the earn is confirmed. */
  @Post(':disputeId/credit')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  credit(
    @Req() req: ConsoleRequest,
    @Param('organizationId', ParseUUIDPipe) orgId: string,
    @Param('disputeId', ParseUUIDPipe) disputeId: string,
    @Body() body: ConsoleCreditDisputeBodyDto,
  ): Promise<ConsoleDispute> {
    return this.disputes.credit(req.consoleIdentity.user.id, orgId, disputeId, body);
  }
}

/**
 * A System Admin's view of one organization's disputes, in any status of the organization: how many
 * are open, how old, and how the closed ones ended. View only; OctaP never resolves one for the
 * business. Each read is recorded in the organization's audit log (`platform.disputes.read`).
 */
@Public()
@UseGuards(ConsoleAccessGuard)
@PlatformAdminOnly()
@Controller('v1/platform/organizations/:organizationId/disputes')
export class PlatformDisputesController {
  constructor(private readonly disputes: DisputesService) {}

  @Get()
  @Header('Cache-Control', 'no-store')
  list(
    @Req() req: ConsoleRequest,
    @Param('organizationId', ParseUUIDPipe) orgId: string,
    @Query() query: ConsoleDisputesQueryDto,
  ): Promise<ConsoleDisputesResponse> {
    return this.disputes.platformList(req.consoleIdentity.user.id, orgId, query?.status);
  }
}
