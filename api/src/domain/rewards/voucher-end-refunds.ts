import { HttpException } from '@nestjs/common';
import type { VoucherEndNotRefunded } from '@octap/contracts';
import type { RewardsRepository } from '#infra/db/repositories/rewards.repository.js';
import type { ReversalService } from '../credits/reversal.service.js';

/**
 * Refunds each unused copy of an ended voucher bought with points, one at a time, through the reversal
 * of its claim (its refund policy decides). The End now path (#254), shared by the Owner's "End now"
 * and an organization closing (#19). A copy that can't be refunded is reported, not fatal; running it
 * again finds the refunds already made (one idempotency key per copy) and retries the rest.
 */
export async function refundUnusedCopies(
  rewards: Pick<RewardsRepository, 'voucherEndCopies'>,
  reversals: Pick<ReversalService, 'reverseTransaction'>,
  organizationId: string,
  voucherId: string,
  reason: string,
): Promise<{ refunded: number; notRefunded: VoucherEndNotRefunded[] }> {
  let refunded = 0;
  const notRefunded: VoucherEndNotRefunded[] = [];
  const { refundable } = await rewards.voucherEndCopies(organizationId, voucherId);
  for (const copy of refundable) {
    try {
      await reversals.reverseTransaction(
        organizationId,
        {
          transactionId: copy.loyaltyTransactionId,
          // One per copy: a retry finds the refund already made rather than making another.
          idempotencyKey: `voucher-end:${copy.id}`,
          reason,
        },
        undefined,
        { onlyUnused: true },
      );
      refunded += 1;
    } catch (error) {
      notRefunded.push({
        voucherOwnershipId: copy.id,
        serialCode: copy.serialCode,
        // Core's own refusals say why (its refund policy, a use in flight); anything else stays generic.
        reason: error instanceof HttpException ? error.message : 'It could not be refunded; try again',
      });
    }
  }
  return { refunded, notRefunded };
}
