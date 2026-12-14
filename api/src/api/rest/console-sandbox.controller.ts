import {
  Body,
  Controller,
  Delete,
  Get,
  Header,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import type {
  ConsoleSandboxEarnResult,
  ConsoleSandboxRedeemResult,
  ConsoleSandboxReset,
  CreditBalanceSnapshot,
  LoyaltyTransactionPage,
} from '@octap/contracts';
import { ConsoleSandboxService } from '#domain/sandbox/console-sandbox.service.js';
import { Public } from '#infra/auth/public.decorator.js';
import { RequiresFeature } from '#infra/auth/requires-feature.decorator.js';
import { ConsoleAccessGuard, McpWritable, type ConsoleRequest } from './console-access.guard.js';
import { LicenseFeatureGuard } from './license-feature.guard.js';
import type { ConsoleSandboxEarnBodyDto, ConsoleSandboxRedeemBodyDto } from '../dto/console.dto.js';
import type { SandboxTransactionQueryDto } from '../dto/credits.dto.js';

/**
 * The organization's sandbox, from the console (OCT-433): Owner or Business Developer. An MCP client
 * with write access may use it too, once the user confirmed. Only the sandbox ledger changes. Anyone
 * on the team reads it: the history across members and a member's balance, for the console's
 * Live/Sandbox switch.
 *
 * Earning and redeeming need the license's sandbox, as a sandbox key does (402 without it). Reading
 * and resetting don't: an organization whose license lost the sandbox can still see and clear it.
 */
@Public()
@UseGuards(ConsoleAccessGuard)
@Controller('v1/console/organizations/:organizationId/sandbox')
export class ConsoleSandboxController {
  constructor(private readonly sandbox: ConsoleSandboxService) {}

  /** The sandbox history across members, newest first, filtered like the live `GET …/transactions`. */
  @Get('transactions')
  @Header('Cache-Control', 'no-store')
  transactions(
    @Req() req: ConsoleRequest,
    @Param('organizationId', ParseUUIDPipe) orgId: string,
    @Query() query: SandboxTransactionQueryDto,
  ): Promise<LoyaltyTransactionPage> {
    return this.sandbox.transactions(req.consoleIdentity.user.id, orgId, { ...query });
  }

  /** The member's sandbox balance. */
  @Get('members/:memberId/balance')
  @Header('Cache-Control', 'no-store')
  balance(
    @Req() req: ConsoleRequest,
    @Param('organizationId', ParseUUIDPipe) orgId: string,
    @Param('memberId', ParseUUIDPipe) memberId: string,
  ): Promise<CreditBalanceSnapshot> {
    return this.sandbox.balance(req.consoleIdentity.user.id, orgId, memberId);
  }

  /** A sandbox earn for the member, as `POST /v1/credits/earn` with a sandbox key. */
  @Post('members/:memberId/earn')
  @RequiresFeature('sandbox')
  @UseGuards(LicenseFeatureGuard)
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
  @RequiresFeature('sandbox')
  @UseGuards(LicenseFeatureGuard)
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
