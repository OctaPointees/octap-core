import { ForbiddenException, Inject, Injectable, Logger, NotFoundException } from '@nestjs/common';
import type { Redis } from 'ioredis';
import type {
  BalanceReconciliation,
  BalanceReconciliationStatus,
  LedgerRecord,
  LoyaltyTransactionDto,
  LoyaltyTransactionPage,
  ProgramEvidence,
  VoucherOwnershipEvidence,
  VoucherTermsEvidence,
} from '@octap/contracts';
import { CreditsService } from './credits.service.js';
import { REDIS_CLIENT } from '#infra/cache/redis.provider.js';
import { SuiTransactionBuilderClient } from '#infra/clients/sui/sui-transaction-builder.client.js';
import { ConsoleAccessError } from '#infra/db/repositories/console-access.js';
import { ConsoleOrganizationsRepository } from '#infra/db/repositories/console-organizations.repository.js';
import { CreditsRepository } from '#infra/db/repositories/credits.repository.js';
import { LedgerRecordsRepository } from '#infra/db/repositories/ledger-records.repository.js';
import { ProgramsRepository } from '#infra/db/repositories/programs.repository.js';
import { ledgerRecordOfCommand, ledgerRecordOfTransaction } from './ledger-record.js';

/** A reconciliation is a live chain read: cached this long per member, so polling stays cheap. */
export const RECONCILIATION_CACHE_SECONDS = 30;
/** A published policy is frozen on-chain and never changes: its read is cached for an hour. */
const POLICY_CACHE_SECONDS = 3600;
/**
 * A not-found is cached only briefly: right after provisioning, a lagging fullnode may not have
 * the object yet, and an hour of MISMATCH for that would be wrong.
 */
const MISSING_POLICY_CACHE_SECONDS = 30;

type PolicyDetails = NonNullable<ProgramEvidence['policy']>;

/**
 * Evidence that what OctaP records is what the chain holds (OCT-334, for OCT-328's evidence views):
 * the program's published policy read from its frozen on-chain object, and a member's recorded
 * balance against their `CreditAccount`'s own `credit_account::spendable`. Read-only: a difference
 * is reported, never corrected. Served to API keys (`read`) and to the console's Owner and Business
 * Developers alike.
 */
@Injectable()
export class LedgerEvidenceService {
  private readonly logger = new Logger(LedgerEvidenceService.name);

  constructor(
    @Inject(REDIS_CLIENT) private readonly redis: Redis,
    private readonly creditsRepo: CreditsRepository,
    private readonly programsRepo: ProgramsRepository,
    private readonly chain: SuiTransactionBuilderClient,
    private readonly access: ConsoleOrganizationsRepository,
    private readonly credits: CreditsService,
    private readonly ledgerRecords: LedgerRecordsRepository,
  ) {}

  async program(organizationId: string): Promise<ProgramEvidence> {
    const program = await this.programsRepo.findByOrganization(organizationId);
    if (!program || program.status !== 'ACTIVE' || !program.programControlId || !program.policyVersionId) {
      throw new NotFoundException('This organization has no provisioned loyalty program yet');
    }
    const policy = await this.policy(program.policyVersionId);
    const policyStatus =
      policy === undefined
        ? 'UNAVAILABLE'
        : policy && policy.earnBps === program.earnBps && policy.expiryMs === Number(program.expiryMs)
          ? 'MATCH'
          : 'MISMATCH';
    return {
      programId: program.id,
      status: program.status,
      programControlId: program.programControlId,
      earnBps: program.earnBps,
      expiryMs: Number(program.expiryMs),
      pointValueVnd: program.pointValueVnd,
      pendingPointValue: await this.programsRepo.pendingPointValue(organizationId),
      provisionedAt: program.createdAt.toISOString(),
      policyStatus,
      policy: policy ?? null,
    };
  }

  /**
   * Compares the member's `confirmedBalance` with what the chain says is spendable now. The
   * recorded side is brought up to date first, exactly as a balance read does (due buckets
   * expired, abandoned holds released), so a stale projection is not reported as a difference.
   * Anything still on its way to the chain makes it PENDING rather than a false MISMATCH. A member
   * with no `CreditAccount` yet holds nothing on-chain, which is compared as 0.
   */
  async reconcile(organizationId: string, organizationEndUserId: string): Promise<BalanceReconciliation> {
    if ((await this.creditsRepo.findMemberOrganizationId(organizationEndUserId)) !== organizationId) {
      throw new NotFoundException(`Member ${organizationEndUserId} was not found for this organization`);
    }
    const key = `reconciliation:${organizationId}:${organizationEndUserId}`;
    const cached = await this.redis.get(key);
    if (cached) return JSON.parse(cached) as BalanceReconciliation;

    await this.creditsRepo.expireDueBucketsForMember({ organizationId, organizationEndUserId });
    await this.creditsRepo.releaseAbandonedPosHoldsForMember({ organizationId, organizationEndUserId });
    const ownership = await this.creditsRepo.getOrCreateCreditOwnership(organizationId, organizationEndUserId);
    const recordedBalance = Number(ownership.confirmedBalance);
    const inFlight =
      Number(ownership.pendingEarn) > 0 ||
      Number(ownership.pendingRedemption) > 0 ||
      (await this.creditsRepo.hasUnsettledChainWork(organizationId, organizationEndUserId));

    let ledgerBalance: number | null = null;
    try {
      ledgerBalance = ownership.suiCreditAccountId
        ? Number((await this.chain.creditAccountSpendable(ownership.suiCreditAccountId)) ?? 0n)
        : 0;
    } catch (error: unknown) {
      this.logger.warn(
        `Could not read CreditAccount ${ownership.suiCreditAccountId}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }

    const status: BalanceReconciliationStatus =
      ledgerBalance === null
        ? 'UNAVAILABLE'
        : inFlight
          ? 'PENDING'
          : ledgerBalance === recordedBalance
            ? 'MATCH'
            : 'MISMATCH';
    if (status === 'MISMATCH') {
      this.logger.error(
        `Balance mismatch for member ${organizationEndUserId}: recorded ${recordedBalance}, chain ${ledgerBalance}`,
      );
    }
    const result: BalanceReconciliation = {
      organizationEndUserId,
      status,
      creditAccountId: ownership.suiCreditAccountId,
      recordedBalance,
      ledgerBalance,
      difference: ledgerBalance === null ? null : ledgerBalance - recordedBalance,
      checkedAt: new Date().toISOString(),
    };
    // An unreadable chain is not cached: the next call tries again.
    if (status !== 'UNAVAILABLE') await this.redis.set(key, JSON.stringify(result), 'EX', RECONCILIATION_CACHE_SECONDS);
    return result;
  }

  /** The ledger behind a voucher's terms: the publish that froze them, and the object holding them. */
  async voucherTerms(organizationId: string, voucherId: string): Promise<VoucherTermsEvidence> {
    const row = await this.ledgerRecords.voucherTerms(organizationId, voucherId);
    if (!row) throw new NotFoundException(`Voucher ${voucherId} was not found for this organization`);
    return {
      voucherId: row.voucherId,
      termsObjectId: row.suiTermsId,
      published: row.publish && ledgerRecordOfCommand(row.publish),
    };
  }

  /**
   * The ledger behind one member's voucher: how it was issued (the paid claim's redemption, or the
   * free grant), its latest use, and the refund of a paid claim.
   */
  async voucherOwnership(
    organizationId: string,
    organizationEndUserId: string,
    voucherOwnershipId: string,
  ): Promise<VoucherOwnershipEvidence> {
    const row = await this.ledgerRecords.voucherOwnership(organizationId, organizationEndUserId, voucherOwnershipId);
    if (!row) throw new NotFoundException(`Voucher ${voucherOwnershipId} was not found for this member`);
    const issued: LedgerRecord | null = row.claim
      ? ledgerRecordOfTransaction(row.claim, chainOf(row.claim), null, row.claim.command)
      : row.grant && ledgerRecordOfCommand(row.grant);
    return {
      voucherOwnershipId: row.voucherOwnershipId,
      voucherId: row.voucherId,
      organizationEndUserId: row.organizationEndUserId,
      reason: row.reason,
      creditAccountId: row.creditAccountId,
      termsObjectId: row.suiTermsId,
      issued,
      used: row.use && ledgerRecordOfCommand(row.use),
      refunded: row.refund && ledgerRecordOfTransaction(row.refund, chainOf(row.refund), row.refund.mirror),
    };
  }

  /** The console's routes: Owner or Business Developer of an ACTIVE organization. */
  async programAsMember(userId: string, organizationId: string): Promise<ProgramEvidence> {
    await this.member(userId, organizationId);
    return this.program(organizationId);
  }

  async organizationTransactionsAsMember(
    userId: string,
    organizationId: string,
    query: Record<string, unknown>,
  ): Promise<LoyaltyTransactionPage> {
    await this.member(userId, organizationId);
    return this.credits.listOrganizationTransactions(organizationId, query);
  }

  async organizationTransactionAsMember(
    userId: string,
    organizationId: string,
    transactionId: string,
  ): Promise<LoyaltyTransactionDto> {
    await this.member(userId, organizationId);
    return this.credits.getOrganizationTransaction(organizationId, transactionId);
  }

  async reconcileAsMember(userId: string, organizationId: string, memberId: string): Promise<BalanceReconciliation> {
    await this.member(userId, organizationId);
    return this.reconcile(organizationId, memberId);
  }

  async voucherTermsAsMember(userId: string, organizationId: string, voucherId: string): Promise<VoucherTermsEvidence> {
    await this.member(userId, organizationId);
    return this.voucherTerms(organizationId, voucherId);
  }

  async voucherOwnershipAsMember(
    userId: string,
    organizationId: string,
    memberId: string,
    voucherOwnershipId: string,
  ): Promise<VoucherOwnershipEvidence> {
    await this.member(userId, organizationId);
    return this.voucherOwnership(organizationId, memberId, voucherOwnershipId);
  }

  private async member(userId: string, organizationId: string): Promise<void> {
    try {
      await this.access.withAccess(userId, organizationId, false, async () => undefined);
    } catch (error) {
      if (error instanceof ConsoleAccessError) throw new ForbiddenException('Organization access is required');
      throw error;
    }
  }

  /** The frozen policy as the chain holds it; null if there is no such object, undefined if unreadable. */
  private async policy(policyVersionId: string): Promise<PolicyDetails | null | undefined> {
    const key = `policy-version:${policyVersionId}`;
    const cached = await this.redis.get(key);
    if (cached) return JSON.parse(cached) as PolicyDetails | null;
    try {
      const details = await this.chain.policyVersionDetails(policyVersionId);
      const policy: PolicyDetails | null = details && {
        policyVersionId,
        version: Number(details.version),
        earnBps: Number(details.earnBps),
        expiryMs: Number(details.expiryMs),
        publishedDigest: details.publishedDigest,
        publishedAt: details.publishedAtMs === null ? null : new Date(details.publishedAtMs).toISOString(),
      };
      await this.redis.set(
        key,
        JSON.stringify(policy),
        'EX',
        policy ? POLICY_CACHE_SECONDS : MISSING_POLICY_CACHE_SECONDS,
      );
      return policy;
    } catch (error: unknown) {
      this.logger.warn(
        `Could not read PolicyVersion ${policyVersionId}: ${error instanceof Error ? error.message : String(error)}`,
      );
      return undefined;
    }
  }
}

/** A transaction's confirming chain transaction, if it has one. */
const chainOf = (row: { digest: string | null; confirmedAt: Date | null }) =>
  row.digest ? { digest: row.digest, confirmedAt: row.confirmedAt } : null;
