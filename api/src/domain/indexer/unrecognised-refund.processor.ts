import { Injectable, Logger } from '@nestjs/common';
import { moveAbortOf, type ChainMoveAbort, type SignedChainTransaction } from '@octap/chain';
import { SuiClientService } from '#infra/clients/sui/sui.client.js';
import { ProgramsRepository } from '#infra/db/repositories/programs.repository.js';
import { RewardsRepository } from '#infra/db/repositories/rewards.repository.js';
import {
  UnrecognisedActivityRepository,
  type UnrecognisedActivity,
} from '#infra/db/repositories/unrecognised-activity.repository.js';
import { resolveProgramConfig } from '../programs/program-config.js';

/** Attempts before a refund is left FAILED for a System Admin. */
export const MAX_REFUND_ATTEMPTS = 8;
/** A few minutes after the first failure, doubling, at most six hours apart. */
const retryDelayMs = (attempt: number) => Math.min(2 ** attempt * 60_000, 6 * 60 * 60 * 1000);

/** The reason a voucher replacing a used one carries, shown with it like a reissue's. */
const REPLACEMENT_REASON = "Activity OctaP didn't prepare";

/** `credit_account` abort codes the refund reads. */
const E_REDEMPTION_ALREADY_REVERSED = '8';
const E_VOUCHER_NOT_AVAILABLE = '12';

/**
 * Gives back what activity OctaP didn't prepare took (T-L2), automatically and once:
 *
 * - a spend: `reverse_redeem`, which returns the points as `non_expiring`;
 * - a claim: `cancel_voucher` (the voucher goes and its points come back), or `reverse_redeem`
 *   if the voucher was already used;
 * - a use: a replacement copy of the voucher, like a reissue (no points, stock or limit).
 *
 * Retrying is always safe: the chain refuses a second `reverse_redeem` or `cancel_voucher` of the
 * same reference, and the replacement goes through a fixed idempotency key. So a refund whose
 * record was lost to a crash is found already done on the next attempt, never given twice, and an
 * outcome-unknown send is simply tried again.
 */
@Injectable()
export class UnrecognisedRefundProcessor {
  private readonly logger = new Logger(UnrecognisedRefundProcessor.name);

  constructor(
    private readonly repo: UnrecognisedActivityRepository,
    private readonly rewardsRepo: RewardsRepository,
    private readonly programsRepo: ProgramsRepository,
    private readonly sui: SuiClientService,
  ) {}

  /** Works through the refunds due at `now`; returns how many it claimed. */
  async runDue(now = new Date(), limit = 10): Promise<number> {
    const claimed = await this.repo.claimDue(now, limit);
    for (const activity of claimed) {
      try {
        await this.refund(activity);
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        const final = activity.refundAttempts >= MAX_REFUND_ATTEMPTS;
        this.logger.error(
          `refund of unrecognised activity ${activity.id} failed (attempt ${activity.refundAttempts}): ${message}`,
        );
        await this.repo.failAttempt(
          activity.id,
          message,
          new Date(now.getTime() + retryDelayMs(activity.refundAttempts)),
          final,
        );
      }
    }
    return claimed.length;
  }

  private async refund(activity: UnrecognisedActivity): Promise<void> {
    if (activity.kind === 'USE') {
      const replacement = await this.rewardsRepo.reissueVoucher(
        activity.organizationId,
        activity.voucherOwnershipId!,
        `unrecognised-use:${activity.id}`,
        REPLACEMENT_REASON,
      );
      await this.repo.completeReplacement(activity.id, replacement.voucherOwnershipId);
      return;
    }

    const accountId = await this.repo.creditAccountId(activity.organizationCustomerId);
    if (!accountId) throw new Error(`No on-chain account for member ${activity.organizationCustomerId}`);
    const program = await resolveProgramConfig(this.programsRepo, activity.organizationId);
    const params = { accountId, reference: activity.reference };

    if (activity.kind === 'CLAIM') {
      const cancelled = await this.send(await this.sui.signCancelVoucher(program, params));
      if (cancelled.landed || cancelled.abort?.abortCode === E_REDEMPTION_ALREADY_REVERSED) {
        await this.repo.completePointsRefund(activity.id, cancelled.landed ? cancelled.digest : null);
        return;
      }
      // Already used (or cancelled by an earlier attempt): only the points can come back.
      if (cancelled.abort?.abortCode !== E_VOUCHER_NOT_AVAILABLE) throw new Error(cancelled.error);
    }

    const reversed = await this.send(await this.sui.signReverseRedeem(program, params));
    if (reversed.landed) {
      await this.repo.completePointsRefund(activity.id, reversed.digest);
      return;
    }
    if (reversed.abort?.abortCode === E_REDEMPTION_ALREADY_REVERSED) {
      // An earlier attempt landed and its record was lost: done, without a second refund.
      await this.repo.completePointsRefund(activity.id, null);
      return;
    }
    throw new Error(reversed.error);
  }

  /** Sends it; a Move abort is an answer, anything else (no answer) throws and is retried. */
  private async send(
    signed: SignedChainTransaction,
  ): Promise<{ landed: boolean; digest: string; abort: ChainMoveAbort | undefined; error: string }> {
    try {
      const result = await this.sui.execute(signed);
      return {
        landed: result.status === 'success',
        digest: result.digest,
        abort: result.moveAbort,
        error: result.errorMessage ?? `${result.digest} failed on-chain`,
      };
    } catch (err: unknown) {
      const abort = moveAbortOf(err);
      if (!abort) throw err;
      return { landed: false, digest: signed.digest, abort, error: err instanceof Error ? err.message : String(err) };
    }
  }
}
