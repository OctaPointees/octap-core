import {
  Injectable,
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import { REVERSAL_REASONS, type ReversalReason } from '@octap/contracts';
import { readReason, type Reason } from '#domain/reasons/reason-input.js';
import type { DrizzleDb } from '#infra/db/postgres.provider.js';
import { ConsoleAccessError } from '#infra/db/repositories/console-access.js';
import { ConsoleOrganizationsRepository } from '#infra/db/repositories/console-organizations.repository.js';
import { evaluateVoucherRefund } from '#domain/rewards/refund-policy.js';
import {
  CreditsRepository,
  VoucherClaimNotReversibleError,
  EarnNotReversibleError,
} from '#infra/db/repositories/credits.repository.js';
import type { TenantContext } from '#infra/auth/tenant-context.js';
import type { ReverseTransactionRequest, ReverseTransactionResponse } from '@octap/contracts';

/** The reversal reason's text, as the transaction's `reason`: what the business's own screens show. */
const REVERSAL_REASON_TEXT: Record<ReversalReason, string> = {
  CUSTOMER_RETURN: 'Customer returned the order',
  ORDER_CANCELLED: 'Order cancelled',
  WRONG_ORDER: 'Earned on the wrong order',
  OTHER: 'Other',
};

@Injectable()
export class ReversalService {
  constructor(
    private readonly creditsRepo: CreditsRepository,
    private readonly organizations: ConsoleOrganizationsRepository,
  ) {}

  /**
   * An Owner reverses one transaction from the console (role gaps, 2026-12-21), by the API's rules
   * (`reverseTransaction`), with a reason from `REVERSAL_REASONS` and a note. Owner only, of an active
   * organization; the console guard has already asked for the code from their email.
   */
  async reverseFromConsole(
    userId: string,
    organizationId: string,
    transactionId: string,
    input: unknown,
    inTransaction?: (tx: DrizzleDb, reversalId: string) => Promise<void>,
  ): Promise<ReverseTransactionResponse> {
    const reason = readReason(input, REVERSAL_REASONS, ['idempotencyKey']);
    const idempotencyKey = (input as { idempotencyKey?: unknown }).idempotencyKey;
    if (typeof idempotencyKey !== 'string' || !idempotencyKey.trim() || idempotencyKey.length > 200)
      throw new BadRequestException('idempotencyKey must be 1–200 characters');
    // Checked first, in its own transaction: the reversal runs under the tenant's RLS, which can't read
    // memberships. An Owner removed in the moment between still reverses this once (accepted gap).
    try {
      await this.organizations.withOwnerAccess(userId, organizationId, async () => undefined);
    } catch (error) {
      if (error instanceof ConsoleAccessError)
        throw new ForbiddenException('Only an active Owner of an active organization can reverse a transaction');
      throw error;
    }
    const text = REVERSAL_REASON_TEXT[reason.reasonCode];
    return this.reverseTransaction(
      organizationId,
      {
        transactionId,
        idempotencyKey,
        reason: reason.note && reason.reasonCode === 'OTHER' ? `${text}: ${reason.note}` : text,
      },
      undefined,
      { reason, ...(inTransaction ? { inTransaction } : {}) },
    );
  }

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
    options: {
      onlyUnused?: boolean;
      closing?: boolean;
      reason?: Reason<ReversalReason>;
      /** Runs in the reversal's transaction once it is recorded (a dispute closes with it). */
      inTransaction?: (tx: DrizzleDb, reversalId: string) => Promise<void>;
    } = {},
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
        ...(options.reason ? { reasonCode: options.reason.reasonCode, note: options.reason.note } : {}),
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
        ...(options.reason ? { reasonCode: options.reason.reasonCode, note: options.reason.note } : {}),
        ...(options.inTransaction ? { inTransaction: options.inTransaction } : {}),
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
