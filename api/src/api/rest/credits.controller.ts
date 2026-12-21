import {
  Controller,
  Post,
  Get,
  Body,
  Param,
  ParseUUIDPipe,
  Query,
  BadRequestException,
  HttpCode,
  UseGuards,
} from '@nestjs/common';
import { CreditsService } from '#domain/credits/credits.service.js';
import { EarnService } from '#domain/credits/earn.service.js';
import { IssuanceBudgetService } from '#domain/credits/issuance-budget.service.js';
import { ReversalService } from '#domain/credits/reversal.service.js';
import { PosRedemptionService } from '#domain/credits/pos-redemption.service.js';
import { isSandboxDigest, SandboxCreditsService } from '#domain/sandbox/sandbox-credits.service.js';
import { SandboxSupported } from '#infra/auth/sandbox.decorator.js';
import { LedgerEvidenceService } from '#domain/credits/ledger-evidence.service.js';
import { ProgramRulesService } from '#domain/programs/program-rules.service.js';
import { Public } from '#infra/auth/public.decorator.js';
import { UUID_PATTERN } from '#infra/db/repositories/console-access.js';
import { PublicRateLimitGuard } from '#infra/auth/public-rate-limit.guard.js';
import { Scopes } from '#infra/auth/scopes.decorator.js';
import { Tenant } from '#infra/auth/tenant.decorator.js';
import type { TenantContext } from '#infra/auth/tenant-context.js';
import type {
  EarnPointsBodyDto,
  ReverseTransactionBodyDto,
  ReservePosRedemptionBodyDto,
  FinalizePosRedemptionBodyDto,
  OrganizationTransactionQueryDto,
} from '../dto/credits.dto.js';
import type {
  ProgramRules,
  EarnPointsResponse,
  IssuanceBudgetDto,
  CreditBalanceSnapshot,
  LoyaltyTransactionPage,
  ReverseTransactionResponse,
  ReservePosRedemptionResponse,
  FinalizePosRedemptionResponse,
  BalanceReconciliation,
  ProgramEvidence,
  CancelRedemptionResponse,
} from '@octap/contracts';

@Controller('v1/credits')
export class CreditsController {
  constructor(
    private readonly creditsService: CreditsService,
    private readonly earnService: EarnService,
    private readonly reversalService: ReversalService,
    private readonly posRedemptionService: PosRedemptionService,
    private readonly issuanceBudget: IssuanceBudgetService,
    private readonly sandbox: SandboxCreditsService,
    private readonly evidence: LedgerEvidenceService,
    private readonly programRules: ProgramRulesService,
  ) {}

  @Post('earn')
  @Scopes('write')
  @SandboxSupported()
  async earn(@Tenant() tenant: TenantContext, @Body() body: EarnPointsBodyDto): Promise<EarnPointsResponse> {
    if (!body.organizationEndUserId || !body.purchaseAmount || !body.idempotencyKey) {
      throw new BadRequestException('organizationEndUserId, purchaseAmount, and idempotencyKey are required');
    }
    memberIdOf(body.organizationEndUserId, 'organizationEndUserId');
    if (tenant.environment === 'SANDBOX') return this.sandbox.earn(tenant, body);
    return this.earnService.executeEarn(tenant.organizationId, body);
  }

  /**
   * Customer-signed POS redemption. Paid voucher claims share the sponsorship/finalize
   * pipeline after atomically reserving their own stock and points. The merchant initiates;
   * the customer's device signs.
   */
  @Post('redeem/reserve')
  @Scopes('write')
  @SandboxSupported()
  async reservePosRedemption(
    @Tenant() tenant: TenantContext,
    @Body() body: ReservePosRedemptionBodyDto,
  ): Promise<ReservePosRedemptionResponse> {
    if (!body.organizationEndUserId || !body.pointsAmount || !body.idempotencyKey) {
      throw new BadRequestException('organizationEndUserId, pointsAmount, and idempotencyKey are required');
    }
    memberIdOf(body.organizationEndUserId, 'organizationEndUserId');
    if (tenant.environment === 'SANDBOX') return this.sandbox.reserve(tenant, body);
    return this.posRedemptionService.reserve(tenant.organizationId, body);
  }

  /**
   * `@Public()`, same reasoning as `IdentityController`: the caller here is the customer's own
   * device, which never holds a merchant API credential. The signature over the cached digest is
   * the proof of authorization — Enoki and the chain verify it, not an API key.
   */
  @Public()
  @UseGuards(PublicRateLimitGuard)
  @Post('redeem/finalize')
  async finalizePosRedemption(@Body() body: FinalizePosRedemptionBodyDto): Promise<FinalizePosRedemptionResponse> {
    if (!body.digest || !body.signature) {
      throw new BadRequestException('digest and signature are required');
    }
    if (isSandboxDigest(body.digest)) return this.sandbox.finalize(body);
    return this.posRedemptionService.finalize(body);
  }

  /**
   * Cancels a redemption still waiting for the customer's signature (role gaps): a checkout redemption
   * or a paid voucher claim. Its points are spendable again at once and `credits.redemption.failed`
   * fires with `CANCELLED`. A 409 once the customer has signed: reverse it after it settles.
   */
  @Post('redeem/:transactionId/cancel')
  @HttpCode(200)
  @Scopes('write')
  @SandboxSupported()
  async cancelRedemption(
    @Tenant() tenant: TenantContext,
    @Param('transactionId', ParseUUIDPipe) transactionId: string,
  ): Promise<CancelRedemptionResponse> {
    if (tenant.environment === 'SANDBOX') return this.sandbox.cancel(tenant.organizationId, transactionId);
    return this.posRedemptionService.cancel(tenant.organizationId, transactionId);
  }

  @Post('transactions/:transactionId/reverse')
  @Scopes('write')
  @SandboxSupported()
  async reverseTransaction(
    @Tenant() tenant: TenantContext,
    @Param('transactionId', ParseUUIDPipe) transactionId: string,
    @Body() body: ReverseTransactionBodyDto,
  ): Promise<ReverseTransactionResponse> {
    if (!body.idempotencyKey || !body.reason) {
      throw new BadRequestException('idempotencyKey and reason are required');
    }
    if (tenant.environment === 'SANDBOX') return this.sandbox.reverse(tenant, { ...body, transactionId });
    return this.reversalService.reverseTransaction(tenant.organizationId, { ...body, transactionId }, tenant);
  }

  @Get('budget')
  @Scopes('read')
  async getBudget(@Tenant() tenant: TenantContext): Promise<IssuanceBudgetDto> {
    return this.issuanceBudget.read(tenant.organizationId);
  }

  /**
   * The organization's points history, newest first, with each confirmed row's digest and time. A
   * sandbox key reads the sandbox history instead, as it does a member's: `credentialId` is the sandbox
   * key a row was made under.
   */
  @Get('transactions')
  @Scopes('read')
  async getOrganizationTransactions(
    @Tenant() tenant: TenantContext,
    @Query() query: OrganizationTransactionQueryDto,
  ): Promise<LoyaltyTransactionPage> {
    if (tenant.environment === 'SANDBOX')
      return this.sandbox.listOrganizationTransactions(tenant.organizationId, { ...query });
    return this.creditsService.listOrganizationTransactions(tenant.organizationId, { ...query });
  }

  /** The program and its published on-chain policy, compared with the rules OctaP applies. */
  @Get('program')
  @Scopes('read')
  async getProgram(@Tenant() tenant: TenantContext): Promise<ProgramEvidence> {
    return this.evidence.program(tenant.organizationId);
  }

  /**
   * The program's rules over time: the version in force, those announced for a later date (an
   * unfavourable change waits out its notice), and every version before, for the merchant to show
   * its customers.
   */
  @Get('program/rules')
  @Scopes('read')
  async getProgramRules(@Tenant() tenant: TenantContext): Promise<ProgramRules> {
    return this.programRules.rules(tenant.organizationId);
  }

  /** The member's recorded balance against their `CreditAccount` on Sui. Cached 30 seconds. */
  @Get('members/:memberId/reconciliation')
  @Scopes('read')
  async getReconciliation(
    @Tenant() tenant: TenantContext,
    @Param('memberId', ParseUUIDPipe) memberId: string,
  ): Promise<BalanceReconciliation> {
    return this.evidence.reconcile(tenant.organizationId, memberId);
  }

  @Get('members/:memberId/balance')
  @Scopes('read')
  async getBalance(
    @Tenant() tenant: TenantContext,
    @Param('memberId', ParseUUIDPipe) memberId: string,
    @Query('programId') programId?: string,
  ): Promise<CreditBalanceSnapshot> {
    if (tenant.environment === 'SANDBOX') return this.sandbox.balance(tenant.organizationId, memberId);
    return this.creditsService.getBalance(tenant.organizationId, memberId, programId);
  }

  @Get('members/:memberId/transactions')
  @Scopes('read')
  async getTransactions(
    @Tenant() tenant: TenantContext,
    @Param('memberId', ParseUUIDPipe) memberId: string,
    @Query('limit') limit?: string,
    @Query('cursor') cursor?: string,
    @Query('from') from?: string,
    @Query('to') to?: string,
  ): Promise<LoyaltyTransactionPage> {
    if (tenant.environment === 'SANDBOX')
      return this.sandbox.listTransactions(tenant.organizationId, memberId, { limit, cursor, from, to });
    return this.creditsService.listTransactions(tenant.organizationId, memberId, { limit, cursor, from, to });
  }
}

/**
 * A member id sent in a body, checked before it reaches the database: a value that isn't a UUID is the
 * caller's mistake (400), never a server error (OCT-425). Route params use `ParseUUIDPipe` the same way.
 */
function memberIdOf(value: unknown, field: string): string {
  if (typeof value !== 'string' || !UUID_PATTERN.test(value)) throw new BadRequestException(`${field} must be a UUID`);
  return value;
}
