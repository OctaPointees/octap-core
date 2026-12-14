import {
  Body,
  Controller,
  Get,
  Header,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import type { ClaimVoucherResponse, VoucherCopyPage, VoucherDto, VoucherEndResult } from '@octap/contracts';
import { ConsoleRewardsService } from '#domain/rewards/console-rewards.service.js';
import { Public } from '#infra/auth/public.decorator.js';
import { ConsoleAccessGuard, McpWritable, type ConsoleRequest } from './console-access.guard.js';
import type {
  ConsoleVoucherBodyDto,
  ConsoleVoucherPatchBodyDto,
  VoucherApproveBodyDto,
  VoucherEndBodyDto,
  VoucherGiveBodyDto,
  VoucherRejectBodyDto,
} from '../dto/console.dto.js';
import type { VoucherCopyQueryDto } from '../dto/rewards.dto.js';

/**
 * Owner or Business Developer reads and writes drafts; only the Owner pauses, changes a published
 * voucher, and approves or rejects one waiting for approval. See `ConsoleRewardsService`. Every write
 * is also open to an MCP host the user allowed to make changes, once confirmed (`@McpWritable`,
 * OCT-314); the same persona rules apply.
 */
@Public()
@UseGuards(ConsoleAccessGuard)
@Controller('v1/console/organizations/:organizationId/vouchers')
export class ConsoleRewardsController {
  constructor(private readonly rewards: ConsoleRewardsService) {}
  @Get()
  @Header('Cache-Control', 'no-store')
  list(@Req() req: ConsoleRequest, @Param('organizationId', ParseUUIDPipe) orgId: string): Promise<VoucherDto[]> {
    return this.rewards.list(req.consoleIdentity.user.id, orgId);
  }
  @Get(':id')
  @Header('Cache-Control', 'no-store')
  detail(
    @Req() req: ConsoleRequest,
    @Param('organizationId', ParseUUIDPipe) orgId: string,
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<VoucherDto> {
    return this.rewards.detail(req.consoleIdentity.user.id, orgId, id);
  }
  /** The copies members hold of this voucher, newest first. */
  @Get(':id/copies')
  @Header('Cache-Control', 'no-store')
  copies(
    @Req() req: ConsoleRequest,
    @Param('organizationId', ParseUUIDPipe) orgId: string,
    @Param('id', ParseUUIDPipe) id: string,
    @Query() query: VoucherCopyQueryDto,
  ): Promise<VoucherCopyPage> {
    return this.rewards.copies(req.consoleIdentity.user.id, orgId, id, query);
  }
  @Post()
  @McpWritable({ type: 'voucher', resultId: 'id' })
  @Header('Cache-Control', 'no-store')
  create(
    @Req() req: ConsoleRequest,
    @Param('organizationId', ParseUUIDPipe) orgId: string,
    @Body() body: ConsoleVoucherBodyDto,
  ): Promise<VoucherDto> {
    return this.rewards.create(req.consoleIdentity.user.id, orgId, body);
  }
  @Patch(':id')
  @McpWritable({ type: 'voucher', param: 'id' })
  @Header('Cache-Control', 'no-store')
  update(
    @Req() req: ConsoleRequest,
    @Param('organizationId', ParseUUIDPipe) orgId: string,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: ConsoleVoucherPatchBodyDto,
  ): Promise<VoucherDto> {
    return this.rewards.update(req.consoleIdentity.user.id, orgId, id, body);
  }
  @Post(':id/submit')
  @McpWritable({ type: 'voucher', param: 'id' })
  @Header('Cache-Control', 'no-store')
  submit(
    @Req() req: ConsoleRequest,
    @Param('organizationId', ParseUUIDPipe) orgId: string,
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<VoucherDto> {
    return this.rewards.submit(req.consoleIdentity.user.id, orgId, id);
  }
  @Post(':id/withdraw')
  @McpWritable({ type: 'voucher', param: 'id' })
  @Header('Cache-Control', 'no-store')
  withdraw(
    @Req() req: ConsoleRequest,
    @Param('organizationId', ParseUUIDPipe) orgId: string,
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<VoucherDto> {
    return this.rewards.withdraw(req.consoleIdentity.user.id, orgId, id);
  }
  @Post(':id/approve')
  @McpWritable({ type: 'voucher', param: 'id' })
  @Header('Cache-Control', 'no-store')
  approve(
    @Req() req: ConsoleRequest,
    @Param('organizationId', ParseUUIDPipe) orgId: string,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: VoucherApproveBodyDto,
  ): Promise<VoucherDto> {
    return this.rewards.approve(req.consoleIdentity.user.id, orgId, id, body);
  }
  @Post(':id/reject')
  @McpWritable({ type: 'voucher', param: 'id' })
  @Header('Cache-Control', 'no-store')
  reject(
    @Req() req: ConsoleRequest,
    @Param('organizationId', ParseUUIDPipe) orgId: string,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: VoucherRejectBodyDto,
  ): Promise<VoucherDto> {
    return this.rewards.reject(req.consoleIdentity.user.id, orgId, id, body);
  }
  /** The Owner gives one member a copy, with a reason (V3). Not MCP-writable: an Owner's own act. */
  @Post(':id/give')
  @Header('Cache-Control', 'no-store')
  give(
    @Req() req: ConsoleRequest,
    @Param('organizationId', ParseUUIDPipe) orgId: string,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: VoucherGiveBodyDto,
  ): Promise<ClaimVoucherResponse> {
    return this.rewards.give(req.consoleIdentity.user.id, orgId, id, body);
  }
  /**
   * The Owner ends a published voucher now ("End now"): `EXPIRED`, can't be restored. `refundUnused`
   * refunds the unused copies bought with points; `dryRun` only counts. Not MCP-writable: it can't be
   * undone, so it stays an Owner's own act in the console.
   */
  @Post(':id/end')
  @Header('Cache-Control', 'no-store')
  end(
    @Req() req: ConsoleRequest,
    @Param('organizationId', ParseUUIDPipe) orgId: string,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: VoucherEndBodyDto,
  ): Promise<VoucherEndResult> {
    return this.rewards.end(req.consoleIdentity.user.id, orgId, id, body);
  }
}
