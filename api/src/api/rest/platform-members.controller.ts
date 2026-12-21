import { Controller, Get, Header, Param, ParseUUIDPipe, Query, Req, UseGuards } from '@nestjs/common';
import type { LoyaltyTransactionPage } from '@octap/contracts';
import { MembersService } from '#domain/members/members.service.js';
import { Public } from '#infra/auth/public.decorator.js';
import { ConsoleAccessGuard, PlatformAdminOnly, type ConsoleRequest } from './console-access.guard.js';
import type { MemberDirectoryQueryDto, MemberTransactionQueryDto } from '../dto/console.dto.js';

/**
 * A System Admin reads any organization's members (role gaps, 2026-12-21): the list, one member
 * with their balance, and their points history, as that organization's console shows them, also
 * while it is suspended or closed. Read-only. Each read is recorded in that organization's audit
 * log (`platform.members.read`), so it sees that OctaP looked.
 */
@Public()
@UseGuards(ConsoleAccessGuard)
@PlatformAdminOnly()
@Controller('v1/platform/organizations/:organizationId/members')
export class PlatformMembersController {
  constructor(private readonly members: MembersService) {}

  /** The organization's members, with the console's search and filters. */
  @Get()
  @Header('Cache-Control', 'no-store')
  list(
    @Req() req: ConsoleRequest,
    @Param('organizationId', ParseUUIDPipe) organizationId: string,
    @Query() query: MemberDirectoryQueryDto,
  ) {
    return this.members.platformList(req.consoleIdentity.user.id, organizationId, query);
  }

  /** One member, with their balance. */
  @Get(':memberId')
  @Header('Cache-Control', 'no-store')
  detail(
    @Req() req: ConsoleRequest,
    @Param('organizationId', ParseUUIDPipe) organizationId: string,
    @Param('memberId', ParseUUIDPipe) memberId: string,
  ) {
    return this.members.platformDetail(req.consoleIdentity.user.id, organizationId, memberId);
  }

  /** One member's points history, newest first. */
  @Get(':memberId/transactions')
  @Header('Cache-Control', 'no-store')
  transactions(
    @Req() req: ConsoleRequest,
    @Param('organizationId', ParseUUIDPipe) organizationId: string,
    @Param('memberId', ParseUUIDPipe) memberId: string,
    @Query() query: MemberTransactionQueryDto,
  ): Promise<LoyaltyTransactionPage> {
    return this.members.platformTransactions(req.consoleIdentity.user.id, organizationId, memberId, query);
  }
}
