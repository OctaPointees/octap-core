import { Body, Controller, Delete, Header, Param, ParseUUIDPipe, Post, Req, UseGuards } from '@nestjs/common';
import type { ConsoleSandboxEarnResult, ConsoleSandboxRedeemResult, ConsoleSandboxReset } from '@octap/contracts';
import { ConsoleSandboxService } from '#domain/sandbox/console-sandbox.service.js';
import { Public } from '#infra/auth/public.decorator.js';
import { ConsoleAccessGuard, McpWritable, type ConsoleRequest } from './console-access.guard.js';
import type { ConsoleSandboxEarnBodyDto, ConsoleSandboxRedeemBodyDto } from '../dto/console.dto.js';

/**
 * The organization's sandbox, from the console (OCT-433): Owner or Business Developer. An MCP client
 * with write access may use it too, once the user confirmed. Only the sandbox ledger changes.
 */
@Public()
@UseGuards(ConsoleAccessGuard)
@Controller('v1/console/organizations/:organizationId/sandbox')
export class ConsoleSandboxController {
  constructor(private readonly sandbox: ConsoleSandboxService) {}

  /** A sandbox earn for the member, as `POST /v1/credits/earn` with a sandbox key. */
  @Post('members/:memberId/earn')
  @McpWritable({ type: 'member', param: 'memberId' })
  @Header('Cache-Control', 'no-store')
  earn(
    @Req() req: ConsoleRequest,
    @Param('organizationId', ParseUUIDPipe) orgId: string,
    @Param('memberId', ParseUUIDPipe) memberId: string,
    @Body() body: ConsoleSandboxEarnBodyDto,
  ): Promise<ConsoleSandboxEarnResult> {
    return this.sandbox.earn(req.consoleIdentity.user.id, orgId, memberId, body);
  }

  /** A sandbox redemption for the member, reserved and settled at once. */
  @Post('members/:memberId/redeem')
  @McpWritable({ type: 'member', param: 'memberId' })
  @Header('Cache-Control', 'no-store')
  redeem(
    @Req() req: ConsoleRequest,
    @Param('organizationId', ParseUUIDPipe) orgId: string,
    @Param('memberId', ParseUUIDPipe) memberId: string,
    @Body() body: ConsoleSandboxRedeemBodyDto,
  ): Promise<ConsoleSandboxRedeemResult> {
    return this.sandbox.redeem(req.consoleIdentity.user.id, orgId, memberId, body);
  }

  /** Clears every sandbox balance and transaction of the organization. */
  @Delete()
  @McpWritable({ type: 'sandbox', param: 'organizationId' })
  @Header('Cache-Control', 'no-store')
  reset(
    @Req() req: ConsoleRequest,
    @Param('organizationId', ParseUUIDPipe) orgId: string,
  ): Promise<ConsoleSandboxReset> {
    return this.sandbox.reset(req.consoleIdentity.user.id, orgId);
  }
}
