import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import type {
  CancelVoucherUseRequest,
  CancelVoucherUseResponse,
  ClaimVoucherRequest,
  ClaimVoucherResponse,
  FinalizeVoucherUseRequest,
  PrepareVoucherUseRequest,
  PrepareVoucherUseResponse,
  PrepareVoucherUsesRequest,
  PrepareVoucherUsesResponse,
  RedeemVoucherResponse,
  RedeemVouchersResponse,
  VoucherOwnershipDto,
  VoucherRefundPolicySnapshot,
  VoucherUseItem,
} from '@octap/contracts';
import type { TenantContext } from '#infra/auth/tenant-context.js';
import { CreditsRepository } from '#infra/db/repositories/credits.repository.js';
import { UUID_PATTERN } from '#infra/db/repositories/console-access.js';
import {
  SandboxHoldReleasedError,
  SandboxRepository,
  type SandboxTransaction,
  type SandboxVoucherCopy,
  type SandboxVoucherUseItem,
} from '#infra/db/repositories/sandbox.repository.js';
import { readVoucherUseRequest } from '../rewards/voucher-use.service.js';
import { mapSandboxVoucherError as mapError, placeholderBytes } from './sandbox-errors.js';

const IDEMPOTENCY_KEY = /^[a-zA-Z0-9:_-]{1,100}$/;

/**
 * Voucher claim and use for a SANDBOX key (role gaps, Hiếu 2026-12-21): the live routes' checks and
 * response shapes, against `sandbox_voucher_ownerships`. The voucher is the live one, read only: no
 * unit leaves its stock, nothing reaches the chain, no webhook fires. A paid claim returns a
 * `sandbox_…` digest and placeholder bytes that `POST /v1/credits/redeem/finalize` settles with any
 * signature, as a sandbox redemption; a use does the same through `POST /v1/rewards/vouchers/use/finalize`.
 * Only sandbox copies can be used with a sandbox key. Every response carries `isSandbox: true`.
 */
@Injectable()
export class SandboxRewardsService {
  constructor(
    private readonly sandbox: SandboxRepository,
    private readonly creditsRepo: CreditsRepository,
  ) {}

  async claim(tenant: TenantContext, voucherId: string, request: ClaimVoucherRequest): Promise<ClaimVoucherResponse> {
    if (typeof request?.organizationEndUserId !== 'string' || !UUID_PATTERN.test(request.organizationEndUserId))
      throw new BadRequestException('organizationEndUserId must be a UUID');
    if (typeof request.idempotencyKey !== 'string' || !IDEMPOTENCY_KEY.test(request.idempotencyKey))
      throw new BadRequestException(
        'idempotencyKey must contain 1-100 letters, numbers, colons, underscores or hyphens',
      );
    if ((await this.creditsRepo.findMemberOrganizationId(request.organizationEndUserId)) !== tenant.organizationId)
      throw new NotFoundException(`Member ${request.organizationEndUserId} was not found for this organization`);
    const { copy, hold } = await this.sandbox
      .claimVoucher({
        organizationId: tenant.organizationId,
        organizationEndUserId: request.organizationEndUserId,
        credentialId: tenant.credentialId,
        voucherId,
        idempotencyKey: request.idempotencyKey,
      })
      .catch(mapError);
    return toClaim(copy, hold);
  }

  async getClaim(organizationId: string, copyId: string): Promise<ClaimVoucherResponse> {
    const found = await this.sandbox.findVoucherCopy(organizationId, copyId);
    if (!found) throw new NotFoundException('Sandbox voucher not found');
    return toClaim(found.copy, found.hold);
  }

  async memberVouchers(organizationId: string, memberId: string): Promise<VoucherOwnershipDto[]> {
    if ((await this.creditsRepo.findMemberOrganizationId(memberId)) !== organizationId)
      throw new NotFoundException(`Member ${memberId} was not found for this organization`);
    const rows = await this.sandbox.memberVoucherCopies(organizationId, memberId);
    return rows.map(({ copy }) => ({
      id: copy.id,
      voucherId: copy.voucherId,
      organizationEndUserId: copy.organizationCustomerId,
      serialCode: copy.serialCode,
      status: copy.status,
      claimedAt: copy.claimedAt.toISOString(),
      redeemedAt: copy.redeemedAt?.toISOString() ?? null,
      expiresAt: copy.expiresAt?.toISOString() ?? null,
      reissuedFromOwnershipId: null,
      refundPolicy: copy.refundPolicySnapshot as VoucherRefundPolicySnapshot,
      isSandbox: true,
    }));
  }

  async prepareUse(
    organizationId: string,
    request: PrepareVoucherUseRequest | PrepareVoucherUsesRequest,
  ): Promise<PrepareVoucherUseResponse | PrepareVoucherUsesResponse> {
    const { single, serials, orderReference } = readVoucherUseRequest(request);
    const { items, digest } = await this.sandbox
      .prepareVoucherUse({
        organizationId,
        serialCodes: serials,
        idempotencyKey: request.idempotencyKey,
        ...(orderReference !== undefined ? { orderReference } : {}),
      })
      .catch(mapError);
    const vouchers = items.map(toUseItem);
    const use: PrepareVoucherUsesResponse = {
      vouchers,
      digest,
      transactionBytes: digest ? placeholderBytes(digest) : null,
      orderReference: orderReference ?? null,
      isSandbox: true,
    };
    return single ? { ...vouchers[0], ...use } : use;
  }

  /** Cancels a prepared sandbox use (role gaps); one already used is a 409, as live. */
  async cancelUse(organizationId: string, request: CancelVoucherUseRequest): Promise<CancelVoucherUseResponse> {
    if (typeof request?.idempotencyKey !== 'string' || !IDEMPOTENCY_KEY.test(request.idempotencyKey))
      throw new BadRequestException(
        'idempotencyKey must contain 1-100 letters, numbers, colons, underscores or hyphens',
      );
    const outcome = await this.sandbox.cancelVoucherUse(organizationId, request.idempotencyKey);
    if (!outcome) throw new NotFoundException('No redemption or voucher use waiting to be signed was found');
    if (outcome === 'USED')
      throw new ConflictException('It already ended (current status: REDEEMED); there is nothing to cancel');
    return { idempotencyKey: request.idempotencyKey, status: 'CANCELLED', isSandbox: true };
  }

  /** Any non-empty signature finalizes a sandbox use: there is nothing on-chain to verify it against. */
  async finalizeUse(request: FinalizeVoucherUseRequest): Promise<RedeemVoucherResponse | RedeemVouchersResponse> {
    let items: SandboxVoucherUseItem[] | undefined;
    try {
      items = await this.sandbox.finalizeVoucherUse(request.digest);
    } catch (error) {
      if (error instanceof SandboxHoldReleasedError) throw new ConflictException(error.message);
      throw error;
    }
    if (!items) throw new NotFoundException('Prepared voucher use not found or expired; prepare it again');
    const vouchers = items.map(({ copy, voucher }) => ({
      voucherOwnershipId: copy.id,
      voucherId: copy.voucherId,
      serialCode: copy.serialCode,
      status: copy.status,
      redeemedAt: copy.redeemedAt!.toISOString(),
      voucherTitle: voucher.title,
      discountType: voucher.discountType,
      discountValue: voucher.discountValue,
      blockchainDigest: request.digest,
    }));
    const use: RedeemVouchersResponse = {
      vouchers,
      blockchainDigest: request.digest,
      orderReference: items[0].copy.useOrderReference,
      isSandbox: true,
    };
    return vouchers.length === 1 ? { ...vouchers[0], ...use } : use;
  }
}

function toClaim(copy: SandboxVoucherCopy, hold: SandboxTransaction | null): ClaimVoucherResponse {
  const pending = hold?.status === 'PENDING';
  return {
    voucherOwnershipId: copy.id,
    voucherId: copy.voucherId,
    organizationEndUserId: copy.organizationCustomerId,
    serialCode: copy.serialCode,
    status: copy.status,
    pointsDeducted: hold?.status === 'CONFIRMED' || hold?.status === 'REVERSED' ? copy.pointsCost : 0,
    pointsCost: copy.pointsCost,
    transactionId: hold?.id ?? null,
    digest: pending ? hold.digest : null,
    transactionBytes: pending ? placeholderBytes(hold.digest) : null,
    claimedAt: copy.claimedAt.toISOString(),
    expiresAt: copy.expiresAt?.toISOString() ?? null,
    reissuedFromOwnershipId: null,
    refundPolicy: copy.refundPolicySnapshot as VoucherRefundPolicySnapshot,
    isSandbox: true,
  };
}

function toUseItem({ copy, voucher }: SandboxVoucherUseItem): VoucherUseItem {
  return {
    voucherOwnershipId: copy.id,
    voucherId: copy.voucherId,
    serialCode: copy.serialCode,
    status: copy.status,
    voucherTitle: voucher.title,
    discountType: voucher.discountType,
    discountValue: voucher.discountValue,
  };
}
