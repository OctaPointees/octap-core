import { Injectable, Logger, Optional } from '@nestjs/common';
import { LevelCheckSignal } from '#domain/membership/level-check.signal.js';
import { purchaseUnits, voucherUseDurationMs } from '@octap/contracts';
import { CreditsRepository, voucherClaimReference } from '#infra/db/repositories/credits.repository.js';
// Not `import type`: NestJS DI resolves this constructor param by its runtime type (reflect-metadata),
// which an erased type-only import would turn into a bare `Function` and break resolution.
import { OperationsRepository } from '#infra/db/repositories/operations.repository.js';
import { ProgramsRepository } from '#infra/db/repositories/programs.repository.js';
import {
  RewardsRepository,
  VOUCHER_GRANT_COMMAND_TYPE,
  VOUCHER_PUBLISH_COMMAND_TYPE,
} from '#infra/db/repositories/rewards.repository.js';
import { buildVoucherTermsBytes } from '#domain/rewards/voucher-terms.js';
import { voucherIssuedAtIn } from '#domain/rewards/voucher-issued-at.js';
import type { operations } from '#infra/db/schema/operations.schema.js';
import { AwaitingBudgetNotifier } from './awaiting-budget-notifier.js';
import { SuiClientService, type ChainCallResult } from '#infra/clients/sui/sui.client.js';
import {
  moveAbortOf,
  sameSuiAddress,
  type ChainMoveAbort,
  type OctapProgramConfig,
  type SignedChainTransaction,
} from '@octap/chain';
import { resolveProgramConfig } from '../programs/program-config.js';
import { EARN_COMMAND_TYPE, REVERSAL_COMMAND_TYPE } from './chain-outcome.reconciler.js';
import { earnFailureCode } from './earn-failure.js';
import { BASE_MULTIPLIER_BPS } from './campaign-boost.js';

interface EarnChainSubmitPayload {
  loyaltyTransactionId: string;
  organizationEndUserId: string;
  purchaseAmount: number;
  /** The whole ₫ a point was worth at acceptance; absent is 1. The chain is sent the purchase in these units. */
  pointValueVnd?: number;
  /** A campaign's own boost (OCT-340); absent on commands accepted before campaigns, which are 1x. */
  multiplierBps?: number;
  /** The campaign behind the boost (OCT-340), named on-chain on `CreditEarned`; absent at 1x. */
  campaignId?: string;
  /** The customer's level's own boost (OCT-411); absent when no level boosted the earn. */
  levelMultiplierBps?: number;
  /** The level behind it, named on-chain on `CreditEarned`; absent with it. */
  levelId?: string;
}

export interface ReversalChainSubmitPayload {
  reversalTransactionId: string;
  reversedTransactionId: string;
  reversedTransactionType: 'EARN' | 'REDEEM';
  organizationEndUserId: string;
  /** The original's on-chain handle: an earn's `operation_key`, or a POS redemption's `reference`. */
  chainKey: string;
  /** An unused voucher's refund: the chain cancels the voucher and refunds its points together. */
  voucherAction?: 'CANCEL';
}

interface VoucherPublishPayload {
  voucherId: string;
}

interface VoucherGrantPayload {
  voucherOwnershipId: string;
  organizationEndUserId: string;
}

/**
 * `earn()` threw instead of returning a chain verdict (gRPC timeout, connection drop while waiting
 * for the checkpoint, ...): the transaction may or may not have landed. Only a returned
 * `status: 'failure'` is a definitive on-chain failure.
 */
class EarnOutcomeUnknownError extends Error {
  constructor(cause: unknown) {
    super(`earn outcome unknown: ${cause instanceof Error ? cause.message : String(cause)}`);
    this.name = 'EarnOutcomeUnknownError';
  }
}

/** A definitive on-chain `earn` failure: the chain's verdict, with its Move abort if it was one. */
/** A command settled while it was being signed (`recordBeforeSending`): not sent, nothing to do. */
class CommandSettledError extends Error {
  constructor() {
    super('command settled before it was sent');
    this.name = 'CommandSettledError';
  }
}

class EarnFailedError extends Error {
  constructor(
    message: string,
    readonly moveAbort?: ChainMoveAbort,
  ) {
    super(message);
    this.name = 'EarnFailedError';
  }
}

/**
 * `credit_account::earn`'s `EWrongProgram` (abort code 0, shared by its IssuerCap and account
 * checks), matched on the structured abort rather than the display message. It can surface either
 * while signing (building simulates the transaction, so this is where it usually appears) or as
 * the executed transaction's verdict, if the chain changed in between.
 */
function isWrongProgramEarnAbort(err: unknown): boolean {
  const abort = err instanceof EarnFailedError ? err.moveAbort : moveAbortOf(err);
  return abort?.module === 'credit_account' && abort.functionName === 'earn' && abort.abortCode === '0';
}

/**
 * `program_control::assert_policy_active`'s `EPolicyNotActive` (abort code 3), reached from `earn`:
 * the transaction named a policy that is no longer the program's active one.
 */
function isStalePolicyEarnAbort(err: unknown): boolean {
  const abort = err instanceof EarnFailedError ? err.moveAbort : moveAbortOf(err);
  return (
    abort?.module === 'program_control' && abort.functionName === 'assert_policy_active' && abort.abortCode === '3'
  );
}

/** Carries one durable command through its domain services. Lifecycle stays in `chain-submit.worker.ts`. */
@Injectable()
export class ChainSubmitProcessor {
  private readonly logger = new Logger(ChainSubmitProcessor.name);

  constructor(
    private readonly operationsRepo: OperationsRepository,
    private readonly creditsRepo: CreditsRepository,
    private readonly suiClient: SuiClientService,
    private readonly programsRepo: ProgramsRepository,
    private readonly rewardsRepo: RewardsRepository,
    private readonly awaitingBudget?: AwaitingBudgetNotifier,
    /** Checks the customer's level now rather than at the level worker's next poll. */
    @Optional() private readonly levelChecks?: LevelCheckSignal,
  ) {}

  async process(operation: typeof operations.$inferSelect): Promise<void> {
    if (operation.commandType === EARN_COMMAND_TYPE) {
      await this.processEarn(operation, operation.payload as unknown as EarnChainSubmitPayload);
      return;
    }
    if (operation.commandType === REVERSAL_COMMAND_TYPE) {
      await this.processReversal(operation, operation.payload as unknown as ReversalChainSubmitPayload);
      return;
    }
    if (operation.commandType === VOUCHER_PUBLISH_COMMAND_TYPE) {
      await this.processVoucherPublish(operation, operation.payload as unknown as VoucherPublishPayload);
      return;
    }
    if (operation.commandType === VOUCHER_GRANT_COMMAND_TYPE) {
      await this.processVoucherGrant(operation, operation.payload as unknown as VoucherGrantPayload);
      return;
    }
    await this.operationsRepo.markFailed(operation.id, `Unsupported commandType "${operation.commandType}"`);
  }

  /** Freezes a voucher's terms on-chain; it becomes ACTIVE once they are there. */
  private async processVoucherPublish(
    operation: typeof operations.$inferSelect,
    payload: VoucherPublishPayload,
  ): Promise<void> {
    await this.submitVoucherCommand(operation, {
      label: `voucher ${payload.voucherId} publish`,
      sign: async () => {
        const voucher = await this.rewardsRepo.findVoucherById(operation.tenantId, payload.voucherId);
        if (!voucher) throw new Error(`Voucher ${payload.voucherId} no longer exists`);
        const program = await resolveProgramConfig(this.programsRepo, operation.tenantId);
        return this.suiClient.signPublishVoucherTerms(program, {
          voucherId: voucher.id,
          terms: buildVoucherTermsBytes(voucher),
          pointsCost: Number(voucher.pointsCost),
          startsAtMs: voucher.startsAt?.getTime() ?? 0,
          expiresAtMs: voucher.expiresAt?.getTime() ?? 0,
          useDurationMs: voucherUseDurationMs(voucher),
        });
      },
      confirm: async (result) => {
        const termsId = result.eventField<string>('VoucherTermsPublished', 'terms_id');
        if (!termsId) throw new Error('publish_terms succeeded but emitted no VoucherTermsPublished event');
        await this.rewardsRepo.markVoucherPublished(payload.voucherId, termsId);
      },
      fail: () => this.rewardsRepo.failVoucherPublish(payload.voucherId),
    });
  }

  /** Records a grant or free claim on-chain; the voucher stays RESERVED until then. */
  private async processVoucherGrant(
    operation: typeof operations.$inferSelect,
    payload: VoucherGrantPayload,
  ): Promise<void> {
    await this.submitVoucherCommand(operation, {
      label: `voucher ${payload.voucherOwnershipId} grant`,
      sign: async () => {
        const claim = await this.rewardsRepo.findOwnershipWithVoucher(payload.voucherOwnershipId);
        if (!claim?.voucher.suiTermsId) throw new Error('This voucher has no published terms to grant under');
        const program = await resolveProgramConfig(this.programsRepo, operation.tenantId);
        const ownership = await this.creditsRepo.getOrCreateCreditOwnership(
          operation.tenantId,
          payload.organizationEndUserId,
        );
        const accountId =
          ownership.suiCreditAccountId ??
          (await this.openCreditAccount(program, operation.tenantId, ownership.id, payload));
        return this.suiClient.signGrantVoucher(program, {
          accountId,
          termsId: claim.voucher.suiTermsId,
          reference: voucherClaimReference(payload.voucherOwnershipId),
        });
      },
      confirm: async (result) => {
        await this.rewardsRepo.confirmVoucherGrant({
          voucherOwnershipId: payload.voucherOwnershipId,
          digest: result.digest,
          issuedAt: voucherIssuedAtIn(result, 'VoucherGranted'),
        });
      },
      fail: () => this.rewardsRepo.failVoucherGrant(payload.voucherOwnershipId),
    });
  }

  /**
   * One worker-signed voucher command, digest-first like `submitEarn`. A failure before sending, or a
   * failure verdict, is definitive and runs `fail`. Otherwise the outcome stays UNKNOWN, for
   * `ChainOutcomeReconciler` and the indexer to settle.
   */
  private async submitVoucherCommand(
    operation: typeof operations.$inferSelect,
    command: {
      label: string;
      sign: () => Promise<SignedChainTransaction>;
      confirm: (result: ChainCallResult) => Promise<void>;
      fail: () => Promise<void>;
    },
  ): Promise<void> {
    const failDefinitively = async (message: string) => {
      this.logger.error(`${command.label} failed: ${message}`);
      await command.fail();
      await this.operationsRepo.markFailed(operation.id, message);
    };

    let signed: SignedChainTransaction;
    try {
      signed = await command.sign();
      if (!(await this.recordBeforeSending(operation.id, signed))) return;
    } catch (err: unknown) {
      await failDefinitively(err instanceof Error ? err.message : String(err));
      return;
    }

    let result: ChainCallResult;
    try {
      result = await this.suiClient.execute(signed);
    } catch (err: unknown) {
      const message = `${command.label} outcome unknown: ${err instanceof Error ? err.message : String(err)}`;
      this.logger.error(`operation ${operation.id}: ${message}; left for reconciliation`);
      await this.markUnknown(operation.id, message);
      return;
    }
    if (result.status !== 'success') {
      await failDefinitively(result.errorMessage ?? `${command.label} failed on-chain`);
      return;
    }

    try {
      await command.confirm(result);
      await this.operationsRepo.markSubmitted(operation.id, result.digest);
      this.logger.log(`${command.label} confirmed: digest=${result.digest}`);
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      this.logger.error(`${command.label} landed (digest=${result.digest}) but recording it failed: ${message}`);
      await this.markUnknown(operation.id, message, result.digest);
    }
  }

  /**
   * Mirrors an already-CONFIRMED Postgres reversal on-chain (OCT-50): `reverse_earn` or
   * `reverse_redeem`, signed with the IssuerCap. There is no hold to release on failure — the
   * Postgres reversal stands either way — so a definitive on-chain failure only marks the command
   * FAILED with the chain's reason. `recordReversalTransaction` only accepts what the chain does
   * (an earn's whole, unexpired bucket), so a failure here means something else went wrong.
   */
  private async processReversal(
    operation: typeof operations.$inferSelect,
    payload: ReversalChainSubmitPayload,
  ): Promise<void> {
    try {
      const program = await resolveProgramConfig(this.programsRepo, operation.tenantId);
      const ownership = await this.creditsRepo.getCreditOwnershipByEndUserId(
        operation.tenantId,
        payload.organizationEndUserId,
      );
      const accountId = ownership?.suiCreditAccountId;
      if (!accountId) {
        throw new Error(`No on-chain credit account for end user ${payload.organizationEndUserId}`);
      }

      const signed =
        payload.reversedTransactionType === 'EARN'
          ? await this.suiClient.signReverseEarn(program, { accountId, operationKey: payload.chainKey })
          : payload.voucherAction === 'CANCEL'
            ? await this.suiClient.signCancelVoucher(program, { accountId, reference: payload.chainKey })
            : await this.suiClient.signReverseRedeem(program, { accountId, reference: payload.chainKey });
      if (!(await this.recordBeforeSending(operation.id, signed))) return;

      let result: Awaited<ReturnType<SuiClientService['execute']>>;
      try {
        result = await this.suiClient.execute(signed);
      } catch (err: unknown) {
        const message = `reversal outcome unknown: ${err instanceof Error ? err.message : String(err)}`;
        this.logger.error(`operation ${operation.id}: ${message}; left for reconciliation`);
        await this.markUnknown(operation.id, message);
        return;
      }
      if (result.status !== 'success') {
        throw new Error(result.errorMessage ?? 'reversal failed on-chain');
      }

      try {
        await this.creditsRepo.recordReversalOnChain({
          reversalTransactionId: payload.reversalTransactionId,
          digest: result.digest,
          sender: await this.suiClient.issuerAddress(),
        });
        await this.operationsRepo.markSubmitted(operation.id, result.digest);
        this.logger.log(`reversal ${payload.reversalTransactionId} mirrored on-chain: digest=${result.digest}`);
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        this.logger.error(`reversal landed (digest=${result.digest}) but recording it failed: ${message}`);
        await this.markUnknown(operation.id, message, result.digest);
      }
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      this.logger.error(`reversal ${payload.reversalTransactionId} not mirrored on-chain: ${message}`);
      await this.operationsRepo.markFailed(operation.id, message);
    }
  }

  /**
   * Opens the member's `CreditAccount` in `program` and records its id. Real zkLogin address, not
   * a placeholder (OCT-55): `organization_customers` can only exist via
   * `IdentityService.completeSignIn`, which requires a valid Google sign-in, so this is always
   * populated by the time a member can earn at all. Opening the account under anything else would
   * permanently block redeem later (credit_account.move's `beneficiary` field is set once at
   * `open_account` and has no entry point to change it).
   */
  private async openCreditAccount(
    program: OctapProgramConfig,
    organizationId: string,
    ownershipId: string,
    payload: { organizationEndUserId: string },
  ): Promise<string> {
    const beneficiaryAddress = await this.creditsRepo.findBeneficiaryAddress(
      organizationId,
      payload.organizationEndUserId,
    );
    if (!beneficiaryAddress) {
      throw new Error(`No real Sui address on file for end user ${payload.organizationEndUserId}`);
    }
    const opened = await this.suiClient.openAccount(program, beneficiaryAddress);
    if (opened.status !== 'success') {
      throw new Error(opened.errorMessage ?? 'open_account failed on-chain');
    }
    const accountId = opened.eventField<string>('CreditAccountOpened', 'account_id');
    if (!accountId) {
      throw new Error('open_account did not emit CreditAccountOpened');
    }
    await this.creditsRepo.setSuiCreditAccountId(ownershipId, accountId);
    return accountId;
  }

  /**
   * Signs, records and sends one `earn`, returning only a successful one. The chain credits the
   * program policy's `earn_bps` share of the purchase amount (see credits.repository.ts's
   * confirmEarnOnChain), not the raw number. A failure verdict throws
   * `EarnFailedError`; a send whose outcome is unknown throws `EarnOutcomeUnknownError`; anything
   * thrown while signing (including a simulated abort) means nothing was sent.
   */
  private async submitEarn(
    operation: typeof operations.$inferSelect,
    program: OctapProgramConfig,
    accountId: string,
    payload: EarnChainSubmitPayload,
  ): Promise<ChainCallResult> {
    // Signed but not sent yet: a failure up to here is definitive, nothing reached the chain.
    const campaignMultiplierBps = payload.multiplierBps ?? BASE_MULTIPLIER_BPS;
    const levelMultiplierBps = payload.levelMultiplierBps ?? BASE_MULTIPLIER_BPS;
    const signed = await this.suiClient.signEarn(program, {
      accountId,
      // Counted in whole point-values: the policy's `earn_bps` is the % back at any point value.
      purchaseAmount: purchaseUnits(payload.purchaseAmount, payload.pointValueVnd ?? 1),
      campaignMultiplierBps,
      // Each id only with its boost: the chain refuses one on a 1x boost.
      ...(payload.campaignId && campaignMultiplierBps > BASE_MULTIPLIER_BPS ? { campaignId: payload.campaignId } : {}),
      levelMultiplierBps,
      ...(payload.levelId && levelMultiplierBps > BASE_MULTIPLIER_BPS ? { levelId: payload.levelId } : {}),
      operationKey: operation.idempotencyKey,
    });
    // Persisted before sending, so whatever happens to `execute` below, `ChainOutcomeReconciler`
    // can ask the chain about exactly this digest instead of guessing.
    if (!(await this.recordBeforeSending(operation.id, signed))) throw new CommandSettledError();

    let result: ChainCallResult;
    try {
      result = await this.suiClient.execute(signed);
    } catch (err: unknown) {
      throw new EarnOutcomeUnknownError(err);
    }
    if (result.status !== 'success') {
      throw new EarnFailedError(result.errorMessage ?? 'earn failed on-chain', result.moveAbort);
    }
    return result;
  }

  /**
   * Re-provisioning recovery (OCT-244). An `EWrongProgram` abort in `earn` has two possible
   * causes sharing abort code 0: the IssuerCap isn't for `program` (a bug on our side), or the
   * member's `CreditAccount` was opened in the organization's *previous* program. Only the second
   * is recoverable, and the abort can't tell them apart, so the account's own on-chain
   * `program_id` decides: if it differs from the organization's current program, a new account is
   * opened in `program` and replaces the stored id. Otherwise nothing changes and the earn fails as
   * it would have. Returns the new account id, or null when nothing was reopened.
   *
   * The stale id is only replaced once the new account exists: if opening fails, the member keeps
   * pointing at their old account (and its credits), and the next earn tries again. The old
   * account and its credits stay in the old program on-chain; Postgres balances are untouched (see
   * docs/roadmap.md).
   */
  private async reopenIfStale(
    program: OctapProgramConfig,
    organizationId: string,
    ownershipId: string,
    staleAccountId: string,
    payload: EarnChainSubmitPayload,
  ): Promise<string | null> {
    let accountProgramId: string | null;
    try {
      accountProgramId = await this.suiClient.creditAccountProgramId(staleAccountId);
    } catch (err: unknown) {
      // The earn already failed definitively; keep its abort as the reason rather than this read's.
      this.logger.error(
        `earn aborted with EWrongProgram; could not read account ${staleAccountId}'s program: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
      return null;
    }
    if (!accountProgramId || sameSuiAddress(accountProgramId, program.programControlId)) {
      const where = accountProgramId ? `already in program ${program.programControlId}` : 'not on-chain';
      this.logger.error(
        `earn aborted with EWrongProgram, but account ${staleAccountId} is ${where}; not reopening it, needs a human`,
      );
      return null;
    }

    this.logger.warn(
      `account ${staleAccountId} belongs to program ${accountProgramId}, not the organization's current ` +
        `${program.programControlId} (re-provisioned); reopening it for end user ${payload.organizationEndUserId}`,
    );
    return this.openCreditAccount(program, organizationId, ownershipId, payload);
  }

  private async processEarn(operation: typeof operations.$inferSelect, payload: EarnChainSubmitPayload): Promise<void> {
    try {
      // The operation's own tenant, never a shared default: an organization without a provisioned
      // program fails here, before anything is sent on-chain.
      const program = await resolveProgramConfig(this.programsRepo, operation.tenantId);

      const ownership = await this.creditsRepo.getCreditOwnershipByEndUserId(
        operation.tenantId,
        payload.organizationEndUserId,
      );
      if (!ownership) {
        throw new Error(`No credit ownership for end user ${payload.organizationEndUserId}`);
      }

      const accountId =
        ownership.suiCreditAccountId ??
        (await this.openCreditAccount(program, operation.tenantId, ownership.id, payload));

      let result: ChainCallResult;
      try {
        result = await this.submitEarn(operation, program, accountId, payload);
      } catch (err: unknown) {
        if (isStalePolicyEarnAbort(err)) {
          // The program's policy was rotated (OCT-341) between reading the row and the chain
          // checking it. Retry once against the row as it is now; a row still naming the same
          // policy is not a rotation in progress, so the abort stands.
          const current = await resolveProgramConfig(this.programsRepo, operation.tenantId);
          if (current.policyVersionId === program.policyVersionId) throw err;
          this.logger.warn(
            `earn ${operation.id} hit a rotated policy; resubmitting against policy ${current.policyVersionId}`,
          );
          result = await this.submitEarn(operation, current, accountId, payload);
        } else {
          const reopenedId = isWrongProgramEarnAbort(err)
            ? await this.reopenIfStale(program, operation.tenantId, ownership.id, accountId, payload)
            : null;
          if (!reopenedId) {
            throw err;
          }
          result = await this.submitEarn(operation, program, reopenedId, payload);
        }
      }

      const confirmedPointsAmount = result.eventField<string>('CreditEarned', 'amount');
      if (confirmedPointsAmount === undefined) {
        throw new Error('earn succeeded but emitted no CreditEarned event');
      }

      const bucketExpiresAtMs = result.eventField<string>('CreditEarned', 'bucket_expires_at_ms');
      await this.recordLandedEarn(
        operation,
        payload,
        result.digest,
        Number(confirmedPointsAmount),
        bucketExpiresAtMs === undefined ? null : Number(bucketExpiresAtMs),
      );
    } catch (err: unknown) {
      // Settled while it was signed: nothing was sent, and the books already say what happened.
      if (err instanceof CommandSettledError) return;
      const message = err instanceof Error ? err.message : String(err);
      if (err instanceof EarnOutcomeUnknownError) {
        // Releasing the hold here could under-credit a member whose earn did land, and a FAILED
        // status invites the merchant to retry under a new key: a second on-chain earn. The
        // indexer confirms it if it landed; `ChainOutcomeReconciler` settles it by digest either way.
        this.logger.error(`earn outcome unknown for operation ${operation.id}; left for reconciliation: ${message}`);
        await this.markUnknown(operation.id, message);
        return;
      }
      const failureCode = earnFailureCode(err instanceof EarnFailedError ? err.moveAbort : moveAbortOf(err));
      if (failureCode === 'BUDGET_EXHAUSTED') {
        // Its shard ran dry after it was accepted: it waits for a top-up instead of failing.
        const { held, firstWaiting } = await this.creditsRepo.holdEarnForBudget({
          loyaltyTransactionId: payload.loyaltyTransactionId,
          operationId: operation.id,
        });
        if (held) {
          this.logger.warn(`earn ${operation.id} waits for budget: ${message}`);
          if (firstWaiting) await this.awaitingBudget?.startedWaiting(operation.tenantId);
          return;
        }
      }
      this.logger.error(`earn chain submit failed for operation ${operation.id}: ${message}`);
      await this.creditsRepo.failEarnOnChain({
        loyaltyTransactionId: payload.loyaltyTransactionId,
        organizationEndUserId: payload.organizationEndUserId,
        failureCode,
      });
      await this.operationsRepo.markFailed(operation.id, message);
    }
  }

  /**
   * The earn already landed on-chain, so a PG error from here on must never reach
   * `failEarnOnChain` — that would release a hold for points the member really has. Instead the
   * row stays PENDING and the operation goes UNKNOWN, and `domain/indexer` confirms it from the
   * `CreditEarned` event.
   */
  private async recordLandedEarn(
    operation: typeof operations.$inferSelect,
    payload: EarnChainSubmitPayload,
    digest: string,
    confirmedPointsAmount: number,
    bucketExpiresAtMs: number | null,
  ): Promise<void> {
    try {
      const confirmed = await this.creditsRepo.confirmEarnOnChain({
        loyaltyTransactionId: payload.loyaltyTransactionId,
        organizationEndUserId: payload.organizationEndUserId,
        confirmedPointsAmount,
        bucketExpiresAtMs,
        digest,
        sender: await this.suiClient.issuerAddress(),
      });
      await this.operationsRepo.markSubmitted(operation.id, digest);
      // The confirm committed, and marked the customer: their new level shows now, not in a minute.
      if (confirmed) this.levelChecks?.request();
      this.logger.log(
        confirmed
          ? `earn confirmed: tx=${payload.loyaltyTransactionId} digest=${digest}`
          : `earn already confirmed by the indexer: tx=${payload.loyaltyTransactionId} digest=${digest}`,
      );
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      this.logger.error(`earn landed (digest=${digest}) but recording it failed; left for the indexer: ${message}`);
      await this.markUnknown(operation.id, message, digest);
    }
  }

  /**
   * Records the digest, and says whether to send. A command settled while it was being signed (the
   * reconciler failed it after a recovery sweep, the indexer confirmed it) is never sent: the books
   * already say what happened to it.
   */
  private async recordBeforeSending(operationId: string, signed: SignedChainTransaction): Promise<boolean> {
    if (await this.operationsRepo.recordSubmitDigest(operationId, signed.digest, signed.expirationEpoch)) return true;
    this.logger.warn(`operation ${operationId} was settled before it was sent; not sending ${signed.digest}`);
    return false;
  }

  private async markUnknown(operationId: string, message: string, digest?: string): Promise<void> {
    if (!(await this.operationsRepo.markUnknown(operationId, message, digest))) {
      this.logger.warn(
        `operation ${operationId} was no longer PROCESSING (already settled, likely by the indexer); left as is`,
      );
    }
  }
}
