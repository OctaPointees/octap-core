import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import type {
  CreditBalanceSnapshot,
  EarnPointsRequest,
  EarnPointsResponse,
  FinalizePosRedemptionRequest,
  FinalizePosRedemptionResponse,
  LoyaltyTransactionDto,
  LoyaltyTransactionPage,
  ReservePosRedemptionRequest,
  ReservePosRedemptionResponse,
  ReverseTransactionRequest,
  CancelRedemptionResponse,
  ReverseTransactionResponse,
} from '@octap/contracts';
import { mapSandboxVoucherError as mapRewardsError, placeholderBytes } from './sandbox-errors.js';
import type { TenantContext } from '#infra/auth/tenant-context.js';
import { CreditsRepository } from '#infra/db/repositories/credits.repository.js';
import { OperationPayloadConflictError } from '#infra/db/repositories/operations.repository.js';
import { ProgramsRepository } from '#infra/db/repositories/programs.repository.js';
import {
  SandboxHoldReleasedError,
  SandboxInsufficientPointsError,
  SandboxRepository,
  type SandboxBalance,
  type SandboxTransaction,
} from '#infra/db/repositories/sandbox.repository.js';
import { UUID_PATTERN } from '#infra/db/repositories/console-access.js';
import { requireProgramConfig } from '../programs/program-config.js';
import { pointsForPurchase } from '../credits/earn.service.js';
import { BASE_MULTIPLIER_BPS, campaignBoost, combinedMultiplierBps } from '../credits/campaign-boost.js';
import { MembershipRepository } from '#infra/db/repositories/membership.repository.js';
import { CampaignsRepository } from '#infra/db/repositories/campaigns.repository.js';
import { assertValidReserveRequest } from '../credits/pos-redemption.service.js';
import { parseReceiptReference, parseTransactionRange } from '../credits/transaction-range.js';
import { mapMemberEligibilityError } from '../credits/member-eligibility-error.js';
import { mapOrderAlreadyEarned } from '../credits/order-earn-error.js';

/** A digest the sandbox issued. Finalize routes on it, since a finalize carries no key. */
export const isSandboxDigest = (digest: string) => digest.startsWith('sandbox_');

/**
 * Earn and redeem for a SANDBOX key (OCT-297): the same request checks, program rules and response
 * shapes as live (`EarnService`, `PosRedemptionService`), against the sandbox ledger instead of
 * the real one. What is deliberately different:
 *
 * - Chain dispatch is replaced by nothing: an earn is CONFIRMED at once with a synthetic
 *   `sandbox_…` digest, and a redemption's "transaction bytes" are a placeholder any signature
 *   finalizes. No durable command, no worker, no `SuiClientService`, no Enoki.
 * - Points land in `sandbox_credit_balances`, never in `credit_ownerships`.
 * - No `organization_events` are recorded, so no webhook fires and the console stream stays quiet.
 * - The issuance budget is not checked or spent: nothing is issued.
 * - A level's extra points apply as live (OCT-411), but nothing about the earn is recorded for levels:
 *   a sandbox earn moves no one's level.
 *
 * Every response carries `isSandbox: true`.
 */
@Injectable()
export class SandboxCreditsService {
  constructor(
    private readonly sandbox: SandboxRepository,
    private readonly creditsRepo: CreditsRepository,
    private readonly programsRepo: ProgramsRepository,
    private readonly campaigns: CampaignsRepository,
    private readonly membership: MembershipRepository,
  ) {}

  async earn(tenant: TenantContext, request: EarnPointsRequest): Promise<EarnPointsResponse> {
    await this.assertMember(tenant.organizationId, request.organizationEndUserId);
    const program = await requireProgramConfig(this.programsRepo, tenant.organizationId);
    // As live: a retry under an accepted key skips the campaign and level checks and reports the
    // original earn, even once its campaign has closed. Its `campaignId` still has to match, from the
    // payload hash. The customer's level boosts it under the same rules as live (`levelBoost`).
    const replayed = await this.sandbox.findByKey(tenant.organizationId, request.idempotencyKey);
    const boost = replayed ? null : await campaignBoost(this.campaigns, tenant.organizationId, request.campaignId);
    const level = boost
      ? await this.membership.findLevelBoost(tenant.organizationId, request.organizationEndUserId)
      : null;
    const points = boost
      ? pointsForPurchase(
          request.purchaseAmount,
          program.earnBps,
          combinedMultiplierBps(boost.multiplierBps, level?.multiplierBps ?? BASE_MULTIPLIER_BPS),
          program.pointValueVnd,
        )
      : replayed!.pointsAmount;
    const { transaction, balance } = await this.sandbox
      .earn({
        organizationId: tenant.organizationId,
        organizationEndUserId: request.organizationEndUserId,
        credentialId: tenant.credentialId,
        purchaseAmount: request.purchaseAmount,
        points,
        idempotencyKey: request.idempotencyKey,
        receiptReference: request.receiptReference,
        metadata: request.metadata,
        campaignId: typeof request.campaignId === 'string' ? request.campaignId : undefined,
        ...(boost?.autoApplied ? { autoCampaignId: boost.campaignId! } : {}),
      })
      .catch(mapWriteError);
    return {
      transactionId: transaction.id,
      organizationEndUserId: transaction.organizationCustomerId,
      purchaseAmount: transaction.purchaseAmount,
      estimatedPoints: null,
      pointsEarned: transaction.pointsAmount,
      newBalance: balance.confirmedBalance,
      status: transaction.status,
      idempotencyKey: transaction.idempotencyKey,
      isSandbox: true,
    };
  }

  async reserve(tenant: TenantContext, request: ReservePosRedemptionRequest): Promise<ReservePosRedemptionResponse> {
    assertValidReserveRequest(request);
    await this.assertMember(tenant.organizationId, request.organizationEndUserId);
    await requireProgramConfig(this.programsRepo, tenant.organizationId);
    const hold = await this.sandbox
      .reserve({
        organizationId: tenant.organizationId,
        organizationEndUserId: request.organizationEndUserId,
        credentialId: tenant.credentialId,
        points: request.pointsAmount,
        idempotencyKey: request.idempotencyKey,
        orderReference: request.orderReference,
        benefit: {
          orderReference: request.orderReference,
          discountAmount: request.discountAmount,
          currency: request.currency,
        },
      })
      .catch(mapWriteError);
    const pending = hold.status === 'PENDING';
    return {
      transactionId: hold.id,
      digest: pending ? hold.digest : null,
      transactionBytes: pending ? placeholderBytes(hold.digest) : null,
      status: hold.status,
      idempotencyKey: hold.idempotencyKey,
      isSandbox: true,
    };
  }

  /** Any non-empty signature finalizes a sandbox hold: there is nothing on-chain to verify it against. */
  async finalize(request: FinalizePosRedemptionRequest): Promise<FinalizePosRedemptionResponse> {
    let settled: Awaited<ReturnType<SandboxRepository['finalize']>>;
    try {
      settled = await this.sandbox.finalize(request.digest);
    } catch (error) {
      if (error instanceof SandboxHoldReleasedError) throw new ConflictException(error.message);
      throw error;
    }
    if (!settled) throw new NotFoundException('Reserved redemption not found or expired; reserve again');
    const { transaction, balance } = settled;
    return {
      transactionId: transaction.id,
      organizationEndUserId: transaction.organizationCustomerId,
      pointsRedeemed: transaction.pointsAmount,
      newBalance: balance.confirmedBalance,
      status: transaction.status,
      blockchainDigest: transaction.digest,
      isSandbox: true,
    };
  }

  /**
   * Reverses a CONFIRMED sandbox earn or redemption once (role gaps), by the live rules where the
   * sandbox can follow them: an earn only while the sandbox balance, less what is held, covers it; a
   * voucher claim by its copy's refund policy. The same key replays.
   */
  async reverse(tenant: TenantContext, request: ReverseTransactionRequest): Promise<ReverseTransactionResponse> {
    if (!request.reason?.trim()) throw new BadRequestException('A reason is required to reverse a transaction');
    const { reversal, original, balance } = await this.sandbox
      .reverse({
        organizationId: tenant.organizationId,
        credentialId: tenant.credentialId,
        transactionId: request.transactionId,
        idempotencyKey: request.idempotencyKey,
        reason: request.reason,
      })
      .catch(mapRewardsError);
    return {
      reversalTransactionId: reversal.id,
      reversedTransactionId: original.id,
      organizationEndUserId: original.organizationCustomerId,
      pointsAmount: reversal.pointsAmount,
      newBalance: balance.confirmedBalance,
      idempotencyKey: reversal.idempotencyKey,
      isSandbox: true,
    };
  }

  /** Cancels a sandbox redemption still waiting for a signature (role gaps), as live answers. */
  async cancel(organizationId: string, transactionId: string): Promise<CancelRedemptionResponse> {
    const hold = await this.sandbox.cancelHold(organizationId, transactionId);
    if (!hold) throw new NotFoundException('No redemption or voucher use waiting to be signed was found');
    if (hold.status !== 'FAILED' || hold.failureCode !== 'CANCELLED')
      throw new ConflictException(`It already ended (current status: ${hold.status}); there is nothing to cancel`);
    return {
      transactionId: hold.id,
      idempotencyKey: hold.idempotencyKey,
      status: 'FAILED',
      failureCode: 'CANCELLED',
      isSandbox: true,
    };
  }

  async balance(organizationId: string, organizationEndUserId: string): Promise<CreditBalanceSnapshot> {
    await this.assertMember(organizationId, organizationEndUserId);
    return toBalance(organizationEndUserId, await this.sandbox.balance(organizationId, organizationEndUserId));
  }

  async listTransactions(
    organizationId: string,
    organizationEndUserId: string,
    query: { limit?: unknown; cursor?: unknown; from?: unknown; to?: unknown } = {},
  ): Promise<LoyaltyTransactionPage> {
    const limit = query.limit === undefined || query.limit === '' ? 25 : Number(query.limit);
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new BadRequestException('limit must be 1–100');
    const cursor = query.cursor === undefined || query.cursor === '' ? undefined : query.cursor;
    if (cursor !== undefined && (typeof cursor !== 'string' || !UUID_PATTERN.test(cursor)))
      throw new BadRequestException('Invalid cursor');
    const range = parseTransactionRange(query);
    await this.assertMember(organizationId, organizationEndUserId);
    const page = await this.sandbox.listByMember(organizationId, organizationEndUserId, limit, cursor, range);
    if (!page) throw new BadRequestException('Invalid cursor');
    return { items: page.rows.map(toTransactionDto), nextCursor: page.nextCursor };
  }

  /**
   * The organization's sandbox history across members, newest first (the console's Sandbox view of
   * Transactions, and `GET /v1/credits/transactions` with a sandbox key). Same paging and filters as
   * the live `listOrganizationTransactions`: `type`, `status`, `memberId`, `credentialId` (the sandbox
   * key a row was made under), `campaignId` (the earns it boosted, named or applied on its own),
   * `from`/`to`.
   */
  async listOrganizationTransactions(
    organizationId: string,
    query: Record<string, unknown> = {},
  ): Promise<LoyaltyTransactionPage> {
    const unknown = Object.keys(query).filter(
      (key) =>
        ![
          'limit',
          'cursor',
          'type',
          'status',
          'memberId',
          'campaignId',
          'credentialId',
          'receiptReference',
          'from',
          'to',
        ].includes(key),
    );
    if (unknown.length) throw new BadRequestException(`Unsupported query fields: ${unknown.join(', ')}`);
    const limit = query.limit === undefined || query.limit === '' ? 25 : Number(query.limit);
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new BadRequestException('limit must be 1–100');
    const cursor = query.cursor === undefined || query.cursor === '' ? undefined : query.cursor;
    if (cursor !== undefined && (typeof cursor !== 'string' || !UUID_PATTERN.test(cursor)))
      throw new BadRequestException('Invalid cursor');
    // The sandbox ledger only ever holds earns and redemptions; any other type is simply empty.
    if (query.type !== undefined && !TX_TYPES.includes(query.type as never))
      throw new BadRequestException(`type must be one of ${TX_TYPES.join(', ')}`);
    if (query.status !== undefined && !TX_STATUSES.includes(query.status as never))
      throw new BadRequestException(`status must be one of ${TX_STATUSES.join(', ')}`);
    if (query.memberId !== undefined && (typeof query.memberId !== 'string' || !UUID_PATTERN.test(query.memberId)))
      throw new BadRequestException('memberId must be a UUID');
    if (
      query.campaignId !== undefined &&
      (typeof query.campaignId !== 'string' || !UUID_PATTERN.test(query.campaignId))
    )
      throw new BadRequestException('campaignId must be a UUID');
    if (
      query.credentialId !== undefined &&
      (typeof query.credentialId !== 'string' || !UUID_PATTERN.test(query.credentialId))
    )
      throw new BadRequestException('credentialId must be a UUID');
    const receiptReference = parseReceiptReference(query.receiptReference);
    const range = parseTransactionRange(query);
    const page = await this.sandbox.listByOrganization(
      organizationId,
      {
        type: query.type as SandboxTransaction['transactionType'] | undefined,
        status: query.status as SandboxTransaction['status'] | undefined,
        memberId: query.memberId as string | undefined,
        campaignId: query.campaignId as string | undefined,
        credentialId: query.credentialId as string | undefined,
        receiptReference,
        ...range,
      },
      limit,
      cursor,
    );
    if (!page) throw new BadRequestException('Invalid cursor');
    return { items: page.rows.map(toTransactionDto), nextCursor: page.nextCursor };
  }

  private async assertMember(organizationId: string, organizationEndUserId: string): Promise<void> {
    if ((await this.creditsRepo.findMemberOrganizationId(organizationEndUserId)) !== organizationId) {
      throw new NotFoundException(`Member ${organizationEndUserId} was not found for this organization`);
    }
  }
}

const TX_TYPES = ['EARN', 'REDEEM', 'REVERSAL', 'TRANSFER', 'EXPIRY', 'ADJUSTMENT'] as const;
const TX_STATUSES = ['PENDING', 'AWAITING_BUDGET', 'CONFIRMED', 'FAILED', 'REVERSED'] as const;

function mapWriteError(error: unknown): never {
  if (error instanceof OperationPayloadConflictError) throw new ConflictException(error.message);
  if (error instanceof SandboxInsufficientPointsError) throw new BadRequestException(error.message);
  throw mapMemberEligibilityError(mapOrderAlreadyEarned(error));
}

function toBalance(organizationEndUserId: string, balance: SandboxBalance): CreditBalanceSnapshot {
  return {
    organizationEndUserId,
    confirmedBalance: balance.confirmedBalance,
    pendingEarn: 0,
    pendingRedemption: balance.pendingRedemption,
    lifetimeEarned: balance.lifetimeEarned,
    lifetimeRedeemed: balance.lifetimeRedeemed,
    asOfCheckpoint: null,
    observedAt: new Date().toISOString(),
    stale: balance.pendingRedemption > 0,
    // The sandbox opens no CreditAccount on Sui. A store gates redemption on this field (live, the first
    // earn opens the account), so it reads as open after the first sandbox earn, under a `sandbox_` id
    // that names nothing on-chain, like a sandbox digest.
    creditAccountId: balance.lifetimeEarned > 0 ? `sandbox_${organizationEndUserId}` : null,
    isSandbox: true,
  };
}

function toTransactionDto(tx: SandboxTransaction): LoyaltyTransactionDto {
  return {
    id: tx.id,
    organizationId: tx.organizationId,
    organizationEndUserId: tx.organizationCustomerId,
    createdByMembershipId: null,
    blockchainTransactionId: null,
    blockchainDigest: tx.status === 'CONFIRMED' ? tx.digest : null,
    // A sandbox digest is synthetic: nothing reached the chain.
    ledger: null,
    transactionType: tx.transactionType,
    pointsAmount: tx.pointsAmount,
    purchaseAmount: tx.purchaseAmount,
    estimatedPoints: null,
    idempotencyKey: tx.idempotencyKey,
    receiptReference: tx.receiptReference,
    status: tx.status,
    // A sandbox write never fails on the chain: only a cancelled hold has a code.
    failureCode: tx.failureCode ?? null,
    metadata: tx.metadata as Record<string, unknown> | null,
    campaignId: tx.campaignId,
    campaignAutoApplied: tx.campaignAutoApplied,
    createdAt: tx.createdAt.toISOString(),
    updatedAt: tx.updatedAt.toISOString(),
    isSandbox: true,
  };
}
