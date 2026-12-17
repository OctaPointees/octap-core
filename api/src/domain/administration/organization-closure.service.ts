import { HttpException, Injectable, Logger, Optional } from '@nestjs/common';
import {
  OrganizationClosuresRepository,
  type ClosureRefundPass,
  type ClosureRefundsLeft,
} from '#infra/db/repositories/organization-closures.repository.js';
import { RewardsRepository } from '#infra/db/repositories/rewards.repository.js';
import { OutboundEmailsService } from '#domain/mail/outbound-emails.service.js';
import { ReversalService } from '../credits/reversal.service.js';
import { closureEmailComposer } from './closure-email.js';

/** The reason each refunded copy's reversal records. */
export const CLOSURE_REFUND_REASON = 'Refunded because the business is closing its loyalty program';

/**
 * Carries out an approved closing (#19):
 * - Right after approval, ends every voucher live then ("End now", #254), and refunds every unused
 *   copy members held then that they bought with points, whatever its refund policy: the business
 *   closes, the member did nothing wrong. Each refund is a reversal through `ReversalService`, one
 *   idempotency key per copy (the same as End now's, so one End now already made is found). A pass
 *   that leaves something (a failure, a copy whose use is still settling) is tried again on each poll
 *   until the closing date; the first failure is reported to the Owners and OctaP's support.
 * - When the date comes, archives the organization: `organization.closed` goes out, then the API keys
 *   are revoked and the webhooks turned off. What still isn't refunded then is recorded and reported.
 * A System Admin's immediate closing runs both at once, right after its approval.
 */
@Injectable()
export class OrganizationClosureService {
  private readonly logger = new Logger(OrganizationClosureService.name);

  constructor(
    private readonly closures: OrganizationClosuresRepository,
    private readonly rewards: RewardsRepository,
    private readonly reversals: ReversalService,
    /** Absent in tests: no email then. */
    @Optional() private readonly outbound?: OutboundEmailsService,
  ) {}

  private compose() {
    return this.outbound ? closureEmailComposer(this.outbound) : null;
  }

  /**
   * One refund pass of each closing whose refunds aren't done (of one organization's, with
   * `organizationId`), each on its own: one that fails leaves the others. Returns how many copies it
   * refunded.
   */
  async refundDue(now = new Date(), organizationId?: string): Promise<number> {
    let refunded = 0;
    for (const closing of await this.closures.refundsDue(organizationId)) {
      try {
        const pass = await this.closures.refundPass(closing.id, now, this.compose(), (left) =>
          this.endAndRefund(closing.organizationId, closing.approvedBy, left, now),
        );
        if (!pass) continue;
        refunded += pass.refundedCopies;
        if (pass.endedVouchers + pass.refundedCopies > 0)
          this.logger.log(
            `closing ${closing.id}: ended ${pass.endedVouchers} vouchers, refunded ${pass.refundedCopies} copies`,
          );
      } catch (error) {
        this.logger.error(`closing ${closing.id}: refunds failed: ${messageOf(error)}`);
      }
    }
    return refunded;
  }

  /** Archives what came due (of one organization, with `organizationId`). Returns how many it archived. */
  applyDue(now = new Date(), organizationId?: string): Promise<number> {
    return this.closures.applyDue(now, this.compose(), organizationId);
  }

  /**
   * A System Admin's immediate closing, right after its approval: the refunds, then the archive. If
   * either fails here, the worker's next pass does it.
   */
  async closeNow(organizationId: string, now = new Date()): Promise<void> {
    try {
      await this.refundDue(now, organizationId);
      await this.applyDue(now, organizationId);
    } catch (error) {
      this.logger.error(`closing ${organizationId} at once failed, left to the worker: ${messageOf(error)}`);
    }
  }

  private async endAndRefund(
    organizationId: string,
    approvedBy: string | null,
    left: ClosureRefundsLeft,
    now: Date,
  ): Promise<ClosureRefundPass> {
    const pass: ClosureRefundPass = { endedVouchers: 0, refundedCopies: 0, failedToEnd: [], notRefunded: [] };
    for (const voucherId of left.vouchersToEnd) {
      try {
        // Recorded as ended by the System Admin who approved the closing.
        await this.rewards.endVoucherEarly(organizationId, voucherId, approvedBy as string, undefined, now);
        pass.endedVouchers += 1;
      } catch (error) {
        pass.failedToEnd.push({ voucherId, reason: messageOf(error) });
      }
    }
    for (const copy of left.copiesToRefund) {
      try {
        await this.reversals.reverseTransaction(
          organizationId,
          {
            transactionId: copy.loyaltyTransactionId,
            idempotencyKey: `voucher-end:${copy.id}`,
            reason: CLOSURE_REFUND_REASON,
          },
          undefined,
          { closing: true },
        );
        pass.refundedCopies += 1;
      } catch (error) {
        pass.notRefunded.push({
          voucherOwnershipId: copy.id,
          serialCode: copy.serialCode,
          // Core's own refusals say why (a use in flight); anything else stays generic.
          reason: error instanceof HttpException ? error.message : 'It could not be refunded; trying again',
        });
      }
    }
    return pass;
  }
}

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));
