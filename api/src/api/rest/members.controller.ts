import {
  Body,
  Controller,
  ForbiddenException,
  Get,
  Header,
  Param,
  ParseUUIDPipe,
  Patch,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { MembersService } from '#domain/members/members.service.js';
import { Public } from '#infra/auth/public.decorator.js';
import { SANDBOX_NOT_SUPPORTED } from '#infra/auth/sandbox.decorator.js';
import { ConsoleAccessGuard, McpWritable, type ConsoleRequest } from './console-access.guard.js';
import { Scopes } from '#infra/auth/scopes.decorator.js';
import { Tenant } from '#infra/auth/tenant.decorator.js';
import type { TenantContext } from '#infra/auth/tenant-context.js';
import type { LoyaltyTransactionPage, MemberProfile, VoucherOwnershipDto } from '@octap/contracts';
import type {
  MemberDirectoryQueryDto,
  MemberProfilePatchBodyDto,
  MemberTransactionQueryDto,
} from '../dto/console.dto.js';
@Public()
@UseGuards(ConsoleAccessGuard)
@Controller('v1/console/organizations/:organizationId/members')
export class MembersController {
  constructor(private readonly members: MembersService) {}
  @Get()
  @Header('Cache-Control', 'no-store')
  list(
    @Req() req: ConsoleRequest,
    @Param('organizationId', ParseUUIDPipe) orgId: string,
    @Query() query: MemberDirectoryQueryDto,
  ) {
    return this.members.list(req.consoleIdentity.user.id, orgId, query);
  }
  @Get(':memberId')
  @Header('Cache-Control', 'no-store')
  detail(
    @Req() req: ConsoleRequest,
    @Param('organizationId', ParseUUIDPipe) orgId: string,
    @Param('memberId', ParseUUIDPipe) memberId: string,
  ) {
    return this.members.detail(req.consoleIdentity.user.id, orgId, memberId);
  }
  @Get(':memberId/transactions')
  @Header('Cache-Control', 'no-store')
  transactions(
    @Req() req: ConsoleRequest,
    @Param('organizationId', ParseUUIDPipe) orgId: string,
    @Param('memberId', ParseUUIDPipe) memberId: string,
    @Query() query: MemberTransactionQueryDto,
  ): Promise<LoyaltyTransactionPage> {
    return this.members.transactions(req.consoleIdentity.user.id, orgId, memberId, query);
  }
  @Get(':memberId/vouchers')
  @Header('Cache-Control', 'no-store')
  vouchers(
    @Req() req: ConsoleRequest,
    @Param('organizationId', ParseUUIDPipe) orgId: string,
    @Param('memberId', ParseUUIDPipe) memberId: string,
  ): Promise<VoucherOwnershipDto[]> {
    return this.members.vouchers(req.consoleIdentity.user.id, orgId, memberId);
  }
  @Patch(':memberId')
  @McpWritable({ type: 'member', param: 'memberId' })
  @Header('Cache-Control', 'no-store')
  patch(
    @Req() req: ConsoleRequest,
    @Param('organizationId', ParseUUIDPipe) orgId: string,
    @Param('memberId', ParseUUIDPipe) memberId: string,
    @Body() input: MemberProfilePatchBodyDto,
  ) {
    return this.members.patch(req.consoleIdentity.user.id, orgId, memberId, input);
  }
}

/**
 * A member's profile with a merchant API key, for the business's own server: for example to email a
 * customer when a `membership.level.changed` webhook says they moved up.
 */
@Controller('v1/members')
export class MembersApiController {
  constructor(private readonly members: MembersService) {}
  @Get(':memberId')
  @Scopes('read')
  @Header('Cache-Control', 'no-store')
  profile(@Tenant() tenant: TenantContext, @Param('memberId', ParseUUIDPipe) memberId: string): Promise<MemberProfile> {
    // A profile is live contact data (email, consented phone): a sandbox key never reads it (OCT-297).
    if (tenant.environment === 'SANDBOX') {
      throw new ForbiddenException({
        statusCode: 403,
        error: 'Forbidden',
        code: SANDBOX_NOT_SUPPORTED,
        message: 'Member profiles are not available to sandbox keys; use a live key',
      });
    }
    return this.members.profile(tenant.organizationId, memberId);
  }
}
