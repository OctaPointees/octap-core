import { Injectable, BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { evaluateVoucherRefund } from '#domain/rewards/refund-policy.js';
import {
  CreditsRepository,
  VoucherClaimNotReversibleError,
  EarnNotReversibleError,
} from '#infra/db/repositories/credits.repository.js';
import type { TenantContext } from '#infra/auth/tenant-context.js';
import type { ReverseTransactionRequest, ReverseTransactionResponse } from '@octap/contracts';

@Injectable()
export class ReversalService {
  constructor(private readonly creditsRepo: CreditsRepository) {}

  async reverseTransaction(
    organizationId: string,
    request: ReverseTransactionRequest,
    credential?: Pick<TenantContext, 'credentialId'>,
    /**
     * Refund a voucher claim only while its copy is still unused (`AVAILABLE`, before its deadline),
     * whatever the policy allows for used or expired ones. "End now" refunds only unused copies, and
     * one may be used or expire between its list and its refund.
     *
     * `closing`: the organization is closing (#19), and every unused copy held at approval is refunded
     * whatever its refund policy says: the business closes, the member did nothing wrong. Still only an
     * unused (`AVAILABLE`) one; the closing chose it, its own deadline included.
     */
    options: { onlyUnused?: boolean; closing?: boolean } = {},
  ): Promise<ReverseTransactionResponse> {
    const existingByIdempotency = await this.creditsRepo.findTransactionByIdempotency(
      organizationId,
      request.idempotencyKey,
    );
    if (existingByIdempotency) {
      if (existingByIdempotency.transactionType !== 'REVERSAL' || !existingByIdempotency.reversesTransactionId) {
        throw new ConflictException('This idempotency key was already used for a different operation');
      }
      const ownership = await this.creditsRepo.getOrCreateCreditOwnership(
        organizationId,
        existingByIdempotency.organizationCustomerId,
      );
      const newBalance = Number(ownership.confirmedBalance);
      return {
        reversalTransactionId: existingByIdempotency.id,
        reversedTransactionId: existingByIdempotency.reversesTransactionId,
        organizationEndUserId: existingByIdempotency.organizationCustomerId,
        pointsAmount: Number(existingByIdempotency.pointsAmount),
        newBalance,
        idempotencyKey: existingByIdempotency.idempotencyKey,
      };
    }

    if (!request.reason?.trim()) {
      throw new BadRequestException('A reason is required to reverse a transaction');
    }

    const original = await this.creditsRepo.findTransactionByIdForOrganization(organizationId, request.transactionId);
    if (!original) {
      throw new NotFoundException(`Transaction ${request.transactionId} was not found for this organization`);
    }
    if (original.transactionType !== 'EARN' && original.transactionType !== 'REDEEM') {
      throw new BadRequestException(`Transactions of type ${original.transactionType} cannot be reversed`);
    }
    if (original.transactionType === 'EARN' && original.pointsAmount === 0)
      throw new BadRequestException('This purchase earned no points, so there is nothing to reverse');
    // Waiting for budget: nothing was credited, so there is nothing to take back. Cancel it instead.
    if (original.transactionType === 'EARN' && original.status === 'AWAITING_BUDGET') {
      const cancelled = await this.creditsRepo.cancelAwaitingEarn({
        organizationId,
        loyaltyTransactionId: original.id,
        idempotencyKey: request.idempotencyKey,
        reason: request.reason,
      });
      if (!cancelled) throw new ConflictException('The earn stopped waiting for budget meanwhile; try again');
      return {
        reversalTransactionId: cancelled.reversal.id,
        reversedTransactionId: original.id,
        organizationEndUserId: original.organizationCustomerId,
        pointsAmount: 0,
        newBalance: cancelled.newBalance,
        idempotencyKey: cancelled.reversal.idempotencyKey,
      };
    }
    if (original.status !== 'CONFIRMED') {
      throw new BadRequestException(
        original.status === 'REVERSED'
          ? 'This transaction has already been reversed'
          : `Only a CONFIRMED transaction can be reversed (current status: ${original.status})`,
      );
    }

    try {
      const { reversal, newBalance } = await this.creditsRepo.recordReversalTransaction({
        organizationId,
        original,
        idempotencyKey: request.idempotencyKey,
        reason: request.reason,
        refundedByCredentialId: credential?.credentialId,
        // Judged on the locked coupon's effective state, including AVAILABLE past expiry. The Owner's
        // refund policy is the only gate: any `write` key may refund what the policy allows.
        evaluateRefund: (coupon, nowMs) => {
          if (options.closing)
            return coupon.status === 'AVAILABLE'
              ? {
                  allowed: true,
                  nextStatus: 'CANCELLED',
                  restock: false,
                  reason: 'Refunded because the business is closing',
                }
              : { allowed: false, couponStatus: coupon.status, reason: 'It was used in the meantime' };
          const decision = evaluateVoucherRefund(coupon, nowMs);
          if (options.onlyUnused && decision.allowed && decision.nextStatus !== 'CANCELLED')
            return { allowed: false, couponStatus: coupon.status, reason: 'It was used or expired in the meantime' };
          return decision;
        },
      });

      return {
        reversalTransactionId: reversal.id,
        reversedTransactionId: original.id,
        organizationEndUserId: original.organizationCustomerId,
        pointsAmount: Number(reversal.pointsAmount),
        newBalance,
        idempotencyKey: reversal.idempotencyKey,
      };
    } catch (err: unknown) {
      if (err instanceof VoucherClaimNotReversibleError || err instanceof EarnNotReversibleError) {
        throw new ConflictException(err.message);
      }
      // Otherwise the most likely cause: a concurrent reversal of the same original already won
      // the race against the unique index on reverses_transaction_id.
      const message = err instanceof Error ? err.message : 'Failed to reverse transaction';
      throw new ConflictException(message);
    }
  }
}
