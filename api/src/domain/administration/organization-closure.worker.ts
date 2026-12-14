import { Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { OrganizationClosuresRepository } from '#infra/db/repositories/organization-closures.repository.js';
import { RewardsRepository } from '#infra/db/repositories/rewards.repository.js';
import { OutboundEmailsService } from '#domain/mail/outbound-emails.service.js';
import { ReversalService } from '../credits/reversal.service.js';
import { refundUnusedCopies } from '../rewards/voucher-end-refunds.js';
import { closureEmailComposer } from './closure-email.js';

/** The reason each refunded copy's reversal records. */
export const CLOSURE_REFUND_REASON = 'Refunded because the business is closing its loyalty program';

const POLL_INTERVAL_MS = Number(process.env.ORGANIZATION_SUSPENSION_POLL_INTERVAL_MS ?? 60_000);

/**
 * Carries out an approved closing (#19), in two steps:
 * - Right after approval, ends every live voucher ("End now", #254) and refunds each unused copy bought
 *   with points, so customers get their points back to spend before the date. Given and free copies
 *   stay usable until their own deadline. Each refund is a reversal through `ReversalService`; one that
 *   fails is listed in the `organization.closure_refunds` audit row, not retried forever.
 * - When the date comes, archives the organization: `organization.closed` goes out, then the API keys
 *   are revoked and the webhooks turned off.
 * Polls on the suspensions' interval (`ORGANIZATION_SUSPENSION_POLL_INTERVAL_MS`, a minute), once at
 * start to catch up. Several workers can run it at once: the archive is applied under the
 * organization's lock, once, and the refunds are idempotent per copy.
 */
@Injectable()
export class OrganizationClosureWorker implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(OrganizationClosureWorker.name);
  private timer?: NodeJS.Timeout;
  private polling = false;

  constructor(
    private readonly closures: OrganizationClosuresRepository,
    /** Absent in tests that only apply: no email then. */
    private readonly outbound?: OutboundEmailsService,
    /** Absent in tests that only archive: no voucher is ended then. */
    private readonly rewards?: RewardsRepository,
    private readonly reversals?: ReversalService,
  ) {}

  onModuleInit(): void {
    void this.pollOnce();
    this.timer = setInterval(() => void this.pollOnce(), POLL_INTERVAL_MS);
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
  }

  /** One pass; returns how many organizations it archived. Public for tests; the interval calls it. */
  async pollOnce(now = new Date()): Promise<number> {
    if (this.polling) return 0;
    this.polling = true;
    try {
      await this.refundDue(now);
      const applied = await this.closures.applyDue(now, this.outbound ? closureEmailComposer(this.outbound) : null);
      if (applied > 0) this.logger.log(`archived ${applied} organizations whose closing came due`);
      return applied;
    } catch (error) {
      this.logger.error(`poll failed: ${error instanceof Error ? error.message : String(error)}`);
      return 0;
    } finally {
      this.polling = false;
    }
  }

  /**
   * Ends the live vouchers of each closing just approved and refunds their unused paid copies. Returns
   * how many vouchers it ended. Public for tests.
   */
  async refundDue(now = new Date()): Promise<number> {
    if (!this.rewards || !this.reversals) return 0;
    let total = 0;
    for (const closing of await this.closures.refundsDue()) {
      let ended = 0;
      const failedToEnd: { voucherId: string; reason: string }[] = [];
      const notRefunded: { voucherId: string; voucherOwnershipId: string; reason: string }[] = [];
      let refunded = 0;
      for (const voucherId of await this.closures.endableVoucherIds(closing.organizationId)) {
        try {
          // Recorded as ended by the System Admin who approved the closing.
          await this.rewards.endVoucherEarly(
            closing.organizationId,
            voucherId,
            closing.approvedBy as string,
            undefined,
            now,
          );
          ended += 1;
        } catch (error) {
          failedToEnd.push({ voucherId, reason: error instanceof Error ? error.message : String(error) });
          continue;
        }
        const result = await refundUnusedCopies(
          this.rewards,
          this.reversals,
          closing.organizationId,
          voucherId,
          CLOSURE_REFUND_REASON,
        );
        refunded += result.refunded;
        notRefunded.push(
          ...result.notRefunded.map((copy) => ({
            voucherId,
            voucherOwnershipId: copy.voucherOwnershipId,
            reason: copy.reason,
          })),
        );
      }
      await this.closures.refundsDone(
        closing.id,
        closing.organizationId,
        { endedVouchers: ended, refundedCopies: refunded, notRefunded, failedToEnd },
        now,
      );
      if (ended > 0) this.logger.log(`closing ${closing.id}: ended ${ended} vouchers, refunded ${refunded} copies`);
      total += ended;
    }
    return total;
  }
}
