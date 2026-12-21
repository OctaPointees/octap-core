import {
  Controller,
  Post,
  Get,
  Patch,
  Query,
  ParseIntPipe,
  Body,
  Param,
  ParseUUIDPipe,
  BadRequestException,
  HttpCode,
  UseGuards,
} from '@nestjs/common';
import { LedgerEvidenceService } from '#domain/credits/ledger-evidence.service.js';
import { RefundPolicyService } from '#domain/rewards/refund-policy.service.js';
import { RewardsService } from '#domain/rewards/rewards.service.js';
import { VoucherUseService } from '#domain/rewards/voucher-use.service.js';
import { SandboxRewardsService } from '#domain/sandbox/sandbox-rewards.service.js';
import { isSandboxDigest } from '#domain/sandbox/sandbox-credits.service.js';
import { SandboxSupported } from '#infra/auth/sandbox.decorator.js';
import { Public } from '#infra/auth/public.decorator.js';
import { PublicRateLimitGuard } from '#infra/auth/public-rate-limit.guard.js';
import { Scopes } from '#infra/auth/scopes.decorator.js';
import { Tenant } from '#infra/auth/tenant.decorator.js';
import type { TenantContext } from '#infra/auth/tenant-context.js';
import type {
  CreateVoucherBodyDto,
  UpdateVoucherBodyDto,
  ClaimVoucherBodyDto,
  GrantVoucherBodyDto,
  ReissueVoucherBodyDto,
  PrepareVoucherUseBodyDto,
  FinalizeVoucherUseBodyDto,
  VoucherCopyQueryDto,
  CancelVoucherUseBodyDto,
} from '../dto/rewards.dto.js';
import type {
  VoucherDto,
  ClaimVoucherResponse,
  RedeemVoucherResponse,
  RedeemVouchersResponse,
  VoucherOwnershipDto,
  PrepareVoucherUseResponse,
  VoucherTermsEvidence,
  VoucherOwnershipEvidence,
  PrepareVoucherUsesResponse,
  VoucherCopyPage,
  CancelVoucherUseResponse,
} from '@octap/contracts';

@Controller('v1/rewards')
export class RewardsController {
  constructor(
    private readonly rewardsService: RewardsService,
    private readonly voucherUseService: VoucherUseService,
    private readonly refundPolicy: RefundPolicyService,
    private readonly evidence: LedgerEvidenceService,
    private readonly sandbox: SandboxRewardsService,
  ) {}

  /** Read-only with an API key; the Owner publishes from the console (`ConsoleRefundPolicyController`). */
  @Get('refund-policy')
  @Scopes('read')
  getRefundPolicy(@Tenant() tenant: TenantContext) {
    return this.refundPolicy.current(tenant.organizationId);
  }

  @Get('refund-policy/history')
  @Scopes('read')
  getRefundPolicyHistory(
    @Tenant() tenant: TenantContext,
    @Query('limit', new ParseIntPipe({ optional: true })) limit?: number,
    @Query('beforeVersion', new ParseIntPipe({ optional: true })) beforeVersion?: number,
  ) {
    return this.refundPolicy.history(tenant.organizationId, { limit, beforeVersion });
  }

  @Post('vouchers')
  @Scopes('write')
  async createVoucher(@Tenant() tenant: TenantContext, @Body() body: CreateVoucherBodyDto): Promise<VoucherDto> {
    return this.rewardsService.createVoucher(tenant.organizationId, body, {
      role: 'CREDENTIAL',
      credentialId: tenant.credentialId,
    });
  }

  @Get('vouchers')
  @Scopes('read')
  async listVouchers(@Tenant() tenant: TenantContext): Promise<VoucherDto[]> {
    return this.rewardsService.listVouchers(tenant.organizationId);
  }

  @Get('vouchers/:id')
  @Scopes('read')
  async getVoucher(@Tenant() tenant: TenantContext, @Param('id', new ParseUUIDPipe()) id: string): Promise<VoucherDto> {
    return this.rewardsService.getVoucher(tenant.organizationId, id);
  }

  /** The copies members hold of this voucher, newest first: who holds each, how they got it, and its chain records. */
  @Get('vouchers/:id/copies')
  @Scopes('read')
  async listVoucherCopies(
    @Tenant() tenant: TenantContext,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Query() query: VoucherCopyQueryDto,
  ): Promise<VoucherCopyPage> {
    return this.rewardsService.listVoucherCopies(tenant.organizationId, id, query);
  }

  /** The ledger behind a voucher's terms: the publish that froze them, and the Sui object holding them. */
  @Get('vouchers/:id/ledger')
  @Scopes('read')
  async getVoucherTermsLedger(
    @Tenant() tenant: TenantContext,
    @Param('id', new ParseUUIDPipe()) id: string,
  ): Promise<VoucherTermsEvidence> {
    return this.evidence.voucherTerms(tenant.organizationId, id);
  }

  @Patch('vouchers/:id')
  @Scopes('write')
  async updateVoucher(
    @Tenant() tenant: TenantContext,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() body: UpdateVoucherBodyDto,
  ): Promise<VoucherDto> {
    return this.rewardsService.updateVoucher(tenant.organizationId, id, body, {
      role: 'CREDENTIAL',
      credentialId: tenant.credentialId,
    });
  }

  @Post('vouchers/:id/claim')
  @Scopes('write')
  @SandboxSupported()
  async claimVoucher(
    @Tenant() tenant: TenantContext,
    @Param('id', new ParseUUIDPipe()) voucherId: string,
    @Body() body: ClaimVoucherBodyDto,
  ): Promise<ClaimVoucherResponse> {
    if (!body?.organizationEndUserId) {
      throw new BadRequestException('organizationEndUserId is required');
    }
    if (tenant.environment === 'SANDBOX') return this.sandbox.claim(tenant, voucherId, body);
    return this.rewardsService.claimVoucher(tenant.organizationId, voucherId, body);
  }

  @Get('claims/:id')
  @Scopes('read')
  async getClaim(
    @Tenant() tenant: TenantContext,
    @Param('id', new ParseUUIDPipe()) id: string,
  ): Promise<ClaimVoucherResponse> {
    if (tenant.environment === 'SANDBOX') return this.sandbox.getClaim(tenant.organizationId, id);
    return this.rewardsService.getClaim(tenant.organizationId, id);
  }

  /**
   * Gives a customer a used voucher's benefit back as a new voucher (OCT-263), such as for a booking
   * cancelled in time. `:id` is the used voucher. The used one stays used.
   */
  @Post('claims/:id/reissue')
  @Scopes('write')
  async reissueVoucher(
    @Tenant() tenant: TenantContext,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() body: ReissueVoucherBodyDto,
  ): Promise<ClaimVoucherResponse> {
    if (!body?.idempotencyKey || !body.reason) {
      throw new BadRequestException('idempotencyKey and reason are required');
    }
    return this.rewardsService.reissueVoucher(tenant.organizationId, id, body);
  }

  /** Gives a customer a voucher without spending their points. */
  @Post('vouchers/:id/grant')
  @Scopes('write')
  async grantVoucher(
    @Tenant() tenant: TenantContext,
    @Param('id', new ParseUUIDPipe()) voucherId: string,
    @Body() body: GrantVoucherBodyDto,
  ): Promise<ClaimVoucherResponse> {
    if (!body?.organizationEndUserId || !body.idempotencyKey) {
      throw new BadRequestException('organizationEndUserId and idempotencyKey are required');
    }
    return this.rewardsService.grantVoucher(tenant.organizationId, voucherId, body);
  }

  /**
   * Returns bytes for the customer to sign. An API key alone cannot mark a voucher used. Send
   * `serialCode` for one voucher, or `serialCodes` (1–5) to use several of one customer's vouchers
   * with one signature: all of them or none.
   */
  @Post('vouchers/use')
  @Scopes('write')
  @SandboxSupported()
  async prepareVoucherUse(
    @Tenant() tenant: TenantContext,
    @Body() body: PrepareVoucherUseBodyDto,
  ): Promise<PrepareVoucherUseResponse | PrepareVoucherUsesResponse> {
    const serials = body as { serialCode?: unknown; serialCodes?: unknown } | undefined;
    if (!(serials?.serialCode || serials?.serialCodes) || !body.idempotencyKey) {
      throw new BadRequestException('serialCode and idempotencyKey are required');
    }
    if (tenant.environment === 'SANDBOX') return this.sandbox.prepareUse(tenant.organizationId, body);
    return this.voucherUseService.prepare(tenant.organizationId, body);
  }

  /**
   * Cancels a prepared voucher use the customer hasn't signed (role gaps), named by the key it was
   * prepared under: its vouchers can be used again at once. A 409 once the customer has signed.
   */
  @Post('vouchers/use/cancel')
  @HttpCode(200)
  @Scopes('write')
  @SandboxSupported()
  async cancelVoucherUse(
    @Tenant() tenant: TenantContext,
    @Body() body: CancelVoucherUseBodyDto,
  ): Promise<CancelVoucherUseResponse> {
    if (tenant.environment === 'SANDBOX') return this.sandbox.cancelUse(tenant.organizationId, body);
    return this.voucherUseService.cancel(tenant.organizationId, body);
  }

  /**
   * `@Public()`, same reasoning as `POST /v1/credits/redeem/finalize`: the caller is the customer's
   * own device, and the signature over the cached digest is the proof of authorization.
   */
  @Public()
  @UseGuards(PublicRateLimitGuard)
  @Post('vouchers/use/finalize')
  async finalizeVoucherUse(
    @Body() body: FinalizeVoucherUseBodyDto,
  ): Promise<RedeemVoucherResponse | RedeemVouchersResponse> {
    if (!body?.digest || !body.signature) {
      throw new BadRequestException('digest and signature are required');
    }
    if (isSandboxDigest(body.digest)) return this.sandbox.finalizeUse(body);
    return this.voucherUseService.finalize(body);
  }

  @Get('members/:memberId/vouchers')
  @Scopes('read')
  async listMemberVouchers(
    @Tenant() tenant: TenantContext,
    @Param('memberId', new ParseUUIDPipe()) memberId: string,
  ): Promise<VoucherOwnershipDto[]> {
    if (tenant.environment === 'SANDBOX') return this.sandbox.memberVouchers(tenant.organizationId, memberId);
    return this.rewardsService.listMemberVouchers(tenant.organizationId, memberId);
  }

  /** The ledger behind one member's voucher: how it was issued, its latest use, and any refund. */
  @Get('members/:memberId/vouchers/:voucherOwnershipId/ledger')
  @Scopes('read')
  async getVoucherOwnershipLedger(
    @Tenant() tenant: TenantContext,
    @Param('memberId', new ParseUUIDPipe()) memberId: string,
    @Param('voucherOwnershipId', new ParseUUIDPipe()) voucherOwnershipId: string,
  ): Promise<VoucherOwnershipEvidence> {
    return this.evidence.voucherOwnership(tenant.organizationId, memberId, voucherOwnershipId);
  }
}
