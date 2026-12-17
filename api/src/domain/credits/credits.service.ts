import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { ProgramsRepository } from '#infra/db/repositories/programs.repository.js';
import { CreditsRepository } from '#infra/db/repositories/credits.repository.js';
import { CREDIT_ACCOUNT_STREAM, IndexerRepository } from '#infra/db/repositories/indexer.repository.js';
import type {
  CreditBalanceSnapshot,
  LoyaltyTransactionDto,
  LoyaltyTransactionPage,
  LoyaltyTxStatus,
  LoyaltyTxType,
} from '@octap/contracts';
import type { loyaltyTransactions } from '#infra/db/schema/credits.schema.js';
import { parseTransactionRange } from './transaction-range.js';
import { ledgerRecordOfTransaction } from './ledger-record.js';
import { UUID_PATTERN } from '#infra/db/repositories/console-access.js';

/** An earn the chain hasn't confirmed: on its way, or waiting for budget. */
const unconfirmed = (status: LoyaltyTxStatus) => status === 'PENDING' || status === 'AWAITING_BUDGET';

@Injectable()
export class CreditsService {
  constructor(
    private readonly creditsRepo: CreditsRepository,
    private readonly indexerRepo: IndexerRepository,
    private readonly programsRepo: ProgramsRepository,
  ) {}

  /**
   * `asOfCheckpoint` is the indexer's stream-wide progress (last checkpoint it projected), not
   * per-member. `stale` is the simple, literal rule: any pending amount means part of this balance
   * can still change. Comparing the indexer against the chain's current tip is future work.
   */
  async getBalance(
    organizationId: string,
    organizationEndUserId: string,
    programId?: string,
  ): Promise<CreditBalanceSnapshot> {
    await this.assertMemberBelongsToOrganization(organizationId, organizationEndUserId);
    if (programId !== undefined) {
      const program = await this.programsRepo.findByOrganization(organizationId);
      if (!program || (program.id !== programId && program.programControlId !== programId)) {
        throw new NotFoundException('Program was not found for this organization');
      }
    }
    // Lazy expiry: a bucket past its `expires_at_ms` must not count, even before the chain says so.
    await this.creditsRepo.expireDueBucketsForMember({ organizationId, organizationEndUserId });
    // Same lazy rule for an abandoned POS reserve (OCT-244): its hold must not linger in `pendingRedemption`.
    await this.creditsRepo.releaseAbandonedPosHoldsForMember({ organizationId, organizationEndUserId });
    const [ownership, cursor] = await Promise.all([
      this.creditsRepo.getOrCreateCreditOwnership(organizationId, organizationEndUserId),
      this.indexerRepo.getCursor(CREDIT_ACCOUNT_STREAM),
    ]);
    const pendingEarn = Number(ownership.pendingEarn);
    const pendingRedemption = Number(ownership.pendingRedemption);

    return {
      organizationEndUserId,
      confirmedBalance: Number(ownership.confirmedBalance),
      pendingEarn,
      pendingRedemption,
      lifetimeEarned: Number(ownership.lifetimeEarned),
      lifetimeRedeemed: Number(ownership.lifetimeRedeemed),
      asOfCheckpoint: cursor?.lastCheckpoint ?? null,
      observedAt: new Date().toISOString(),
      stale: pendingEarn > 0 || pendingRedemption > 0,
      creditAccountId: ownership.suiCreditAccountId,
    };
  }

  /**
   * One page of a member's history, newest first, for both the API-key and console routes.
   * `limit` 1–100 (default 25); `cursor` is the previous page's `nextCursor`. A cursor that is not
   * one of this member's transactions is a 400, never an empty page that looks like the end. `from`
   * (included) and `to` (excluded) keep the transactions created in that window.
   */
  async listTransactions(
    organizationId: string,
    organizationEndUserId: string,
    query: { limit?: unknown; cursor?: unknown; from?: unknown; to?: unknown } = {},
    options: { hideZeroEarns?: boolean } = {},
  ): Promise<LoyaltyTransactionPage> {
    const limit = query.limit === undefined || query.limit === '' ? 25 : Number(query.limit);
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new BadRequestException('limit must be 1–100');
    const cursor = query.cursor === undefined || query.cursor === '' ? undefined : query.cursor;
    if (cursor !== undefined && (typeof cursor !== 'string' || !UUID_PATTERN.test(cursor)))
      throw new BadRequestException('Invalid cursor');
    const range = parseTransactionRange(query);
    await this.assertMemberBelongsToOrganization(organizationId, organizationEndUserId);
    const page = await this.creditsRepo.listTransactionPageByMember(
      organizationId,
      organizationEndUserId,
      limit,
      cursor,
      range,
      options,
    );
    if (!page) throw new BadRequestException('Invalid cursor');
    return { items: page.rows.map(toPageItem), nextCursor: page.nextCursor };
  }

  /**
   * The organization's whole points history, newest first (OCT-334), for API keys and the console.
   * Same paging rules as a member's history; `type`, `status`, `memberId`, `campaignId` (the earns a
   * campaign boosted), `credentialId` (what one API key wrote) and the `from`/`to` window narrow it.
   */
  async listOrganizationTransactions(
    organizationId: string,
    query: Record<string, unknown> = {},
  ): Promise<LoyaltyTransactionPage> {
    const unknown = Object.keys(query).filter(
      (key) =>
        !['limit', 'cursor', 'type', 'status', 'memberId', 'campaignId', 'credentialId', 'from', 'to'].includes(key),
    );
    if (unknown.length) throw new BadRequestException(`Unsupported query fields: ${unknown.join(', ')}`);
    const limit = query.limit === undefined || query.limit === '' ? 25 : Number(query.limit);
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new BadRequestException('limit must be 1–100');
    const cursor = query.cursor === undefined || query.cursor === '' ? undefined : query.cursor;
    if (cursor !== undefined && (typeof cursor !== 'string' || !UUID_PATTERN.test(cursor)))
      throw new BadRequestException('Invalid cursor');
    if (query.type !== undefined && !TX_TYPES.includes(query.type as LoyaltyTxType))
      throw new BadRequestException(`type must be one of ${TX_TYPES.join(', ')}`);
    if (query.status !== undefined && !TX_STATUSES.includes(query.status as LoyaltyTxStatus))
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
    const range = parseTransactionRange(query);
    const page = await this.creditsRepo.listTransactionPageByOrganization(
      organizationId,
      {
        type: query.type as LoyaltyTxType | undefined,
        status: query.status as LoyaltyTxStatus | undefined,
        memberId: query.memberId as string | undefined,
        campaignId: query.campaignId as string | undefined,
        credentialId: query.credentialId as string | undefined,
        ...range,
      },
      limit,
      cursor,
    );
    if (!page) throw new BadRequestException('Invalid cursor');
    return { items: page.rows.map(toPageItem), nextCursor: page.nextCursor };
  }

  /** One of the organization's transactions, with its ledger record (OCT-328). */
  async getOrganizationTransaction(organizationId: string, transactionId: string): Promise<LoyaltyTransactionDto> {
    const found = await this.creditsRepo.findTransactionWithLedger(organizationId, transactionId);
    if (!found) throw new NotFoundException(`Transaction ${transactionId} was not found for this organization`);
    return toPageItem(found);
  }

  private async assertMemberBelongsToOrganization(organizationId: string, organizationEndUserId: string) {
    const memberOrgId = await this.creditsRepo.findMemberOrganizationId(organizationEndUserId);
    if (memberOrgId !== organizationId) {
      throw new NotFoundException(`Member ${organizationEndUserId} was not found for this organization`);
    }
  }
}

const TX_TYPES: LoyaltyTxType[] = ['EARN', 'REDEEM', 'REVERSAL', 'TRANSFER', 'EXPIRY', 'ADJUSTMENT'];
const TX_STATUSES: LoyaltyTxStatus[] = ['PENDING', 'AWAITING_BUDGET', 'CONFIRMED', 'FAILED', 'REVERSED'];

function toPageItem(item: {
  row: typeof loyaltyTransactions.$inferSelect;
  digest: string | null;
  confirmedAt: Date | null;
  reversalMirror: { status: string | null; suiTxDigest: string | null; updatedAt: Date | null } | null;
}): LoyaltyTransactionDto {
  const mirror = item.reversalMirror;
  const ledger = ledgerRecordOfTransaction(
    item.row,
    item.digest ? { digest: item.digest, confirmedAt: item.confirmedAt } : null,
    mirror?.status && mirror.updatedAt
      ? { status: mirror.status, suiTxDigest: mirror.suiTxDigest, updatedAt: mirror.updatedAt }
      : null,
  );
  return { ...toTransactionDto(item.row, item.digest), confirmedAt: item.confirmedAt?.toISOString() ?? null, ledger };
}

/** An unconfirmed earn shows no points yet, only its estimate: the chain decides the final amount. */
function toTransactionDto(
  tx: typeof loyaltyTransactions.$inferSelect,
  digest: string | null,
): Omit<LoyaltyTransactionDto, 'ledger'> {
  return {
    id: tx.id,
    organizationId: tx.organizationId,
    organizationEndUserId: tx.organizationCustomerId,
    createdByMembershipId: tx.createdByMembershipId,
    blockchainTransactionId: tx.blockchainTransactionId,
    blockchainDigest: digest,
    transactionType: tx.transactionType,
    pointsAmount:
      tx.transactionType === 'EARN' && (unconfirmed(tx.status) || tx.status === 'FAILED')
        ? null
        : Number(tx.pointsAmount),
    purchaseAmount: tx.purchaseAmount,
    // Until the chain confirms an earn (also while it waits for budget), its points are an estimate.
    estimatedPoints: tx.transactionType === 'EARN' && unconfirmed(tx.status) ? Number(tx.pointsAmount) : null,
    idempotencyKey: tx.idempotencyKey,
    receiptReference: tx.receiptReference,
    status: tx.status,
    failureCode: tx.status === 'FAILED' ? tx.failureCode : null,
    metadata: tx.metadata as Record<string, unknown> | null,
    campaignId: tx.campaignId,
    campaignAutoApplied: tx.campaignAutoApplied,
    multiplierBps: tx.multiplierBps,
    level: tx.levelId === null ? null : { id: tx.levelId, name: tx.levelName!, multiplierBps: tx.levelMultiplierBps! },
    createdAt: tx.createdAt.toISOString(),
    updatedAt: tx.updatedAt.toISOString(),
  };
}
