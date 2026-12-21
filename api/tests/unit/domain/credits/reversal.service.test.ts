import { describe, expect, it, vi } from 'vitest';
import { ReversalService } from '#domain/credits/reversal.service.js';
import {
  EarnNotReversibleError,
  VoucherClaimNotReversibleError,
  type CreditsRepository,
} from '#infra/db/repositories/credits.repository.js';
import type { ConsoleOrganizationsRepository } from '#infra/db/repositories/console-organizations.repository.js';
import { stub } from '../../../helpers/stub.js';
import { buildLoyaltyTransaction } from '../../../helpers/fixtures.js';

const confirmedEarn = buildLoyaltyTransaction;
/** The API key path never reads the console's Owner check. */
const service = (repo: CreditsRepository) => new ReversalService(repo, stub<ConsoleOrganizationsRepository>({}));
const reverse = (overrides: Partial<{ transactionId: string; idempotencyKey: string; reason: string }> = {}) => ({
  transactionId: 'tx-earn-1',
  idempotencyKey: 'reverse-1',
  reason: 'Chargeback from payment provider',
  ...overrides,
});

describe('ReversalService', () => {
  it('reverses a CONFIRMED earn', async () => {
    const recordReversalTransaction = vi.fn(
      async (params: { idempotencyKey: string; original: { pointsAmount: number } }) => ({
        reversal: buildLoyaltyTransaction({
          id: 'tx-reversal-1',
          transactionType: 'REVERSAL',
          idempotencyKey: params.idempotencyKey,
          pointsAmount: params.original.pointsAmount,
        }),
        reversedOriginal: confirmedEarn({ status: 'REVERSED' }),
        newBalance: 20,
      }),
    );
    const repo = stub<CreditsRepository>({
      findTransactionByIdempotency: async () => undefined,
      findTransactionByIdForOrganization: async (orgId: string, id: string) =>
        orgId === 'org-1' && id === 'tx-earn-1' ? confirmedEarn() : undefined,
      recordReversalTransaction,
    });

    const result = await service(repo).reverseTransaction('org-1', reverse());

    expect(result).toEqual({
      reversalTransactionId: 'tx-reversal-1',
      reversedTransactionId: 'tx-earn-1',
      organizationEndUserId: 'user-1',
      pointsAmount: 50,
      newBalance: 20,
      idempotencyKey: 'reverse-1',
    });
    expect(recordReversalTransaction).toHaveBeenCalledWith({
      organizationId: 'org-1',
      original: confirmedEarn(),
      idempotencyKey: 'reverse-1',
      reason: 'Chargeback from payment provider',
      evaluateRefund: expect.any(Function),
    });
  });

  it('reverses a CONFIRMED redeem', async () => {
    const repo = stub<CreditsRepository>({
      findTransactionByIdempotency: async () => undefined,
      findTransactionByIdForOrganization: async () => confirmedEarn({ transactionType: 'REDEEM' }),
      recordReversalTransaction: async () => ({
        reversal: buildLoyaltyTransaction({ id: 'tx-reversal-2', idempotencyKey: 'reverse-1', pointsAmount: 50 }),
        reversedOriginal: confirmedEarn({ status: 'REVERSED' }),
        newBalance: 80,
      }),
    });

    const result = await service(repo).reverseTransaction('org-1', reverse());

    expect(result.newBalance).toBe(80);
  });

  it('onlyUnused refunds an unused copy, but not a used or expired one the policy would refund', async () => {
    let evaluate!: (coupon: never, nowMs: number) => { allowed: boolean; reason: string };
    const repo = stub<CreditsRepository>({
      findTransactionByIdempotency: async () => undefined,
      findTransactionByIdForOrganization: async () => confirmedEarn({ transactionType: 'REDEEM' }),
      recordReversalTransaction: async (params: { evaluateRefund: typeof evaluate }) => {
        evaluate = params.evaluateRefund;
        return {
          reversal: buildLoyaltyTransaction({ id: 'tx-reversal-3', idempotencyKey: 'reverse-1', pointsAmount: 50 }),
          reversedOriginal: confirmedEarn({ status: 'REVERSED' }),
          newBalance: 80,
        };
      },
    });
    await service(repo).reverseTransaction('org-1', reverse(), undefined, { onlyUnused: true });

    const now = Date.parse('2026-12-14T00:00:00Z');
    const generous = {
      version: 1,
      allowUnused: true,
      allowExpired: true,
      allowRedeemed: true,
      restockUnused: true,
      refundWindowDays: null,
    };
    const coupon = (status: string, expiresAt: Date | null) =>
      ({ status, claimedAt: new Date(now - 1000), expiresAt, refundPolicySnapshot: generous }) as never;
    expect(evaluate(coupon('AVAILABLE', new Date(now + 1000)), now).allowed).toBe(true);
    expect(evaluate(coupon('REDEEMED', null), now)).toMatchObject({ allowed: false, reason: /used or expired/ });
    expect(evaluate(coupon('AVAILABLE', new Date(now - 1000)), now)).toMatchObject({ allowed: false });
  });

  it('the same idempotency key replays the same result instead of reversing twice', async () => {
    const repo = stub<CreditsRepository>({
      findTransactionByIdempotency: async (_orgId: string, key: string) =>
        key === 'reverse-1'
          ? buildLoyaltyTransaction({
              id: 'tx-reversal-1',
              transactionType: 'REVERSAL',
              idempotencyKey: 'reverse-1',
              reversesTransactionId: 'tx-earn-1',
            })
          : undefined,
      recordReversalTransaction: () => expect.fail('should not be called on idempotent replay'),
      getOrCreateCreditOwnership: async () => ({ confirmedBalance: 30 }),
    });

    const result = await service(repo).reverseTransaction('org-1', reverse());

    expect(result).toMatchObject({
      reversalTransactionId: 'tx-reversal-1',
      reversedTransactionId: 'tx-earn-1',
      newBalance: 30,
    });
  });

  it('a spent or expired earn is a 409, as the chain would refuse it', async () => {
    const repo = stub<CreditsRepository>({
      findTransactionByIdempotency: async () => undefined,
      findTransactionByIdForOrganization: async () => confirmedEarn(),
      recordReversalTransaction: async () => {
        throw new EarnNotReversibleError('some of its points were already spent');
      },
    });

    await expect(service(repo).reverseTransaction('org-1', reverse())).rejects.toMatchObject({
      name: 'ConflictException',
      message: expect.stringMatching(/already spent/),
    });
  });

  it('an idempotency key already used by a non-reversal operation is a conflict', async () => {
    const repo = stub<CreditsRepository>({
      findTransactionByIdempotency: async () => confirmedEarn({ transactionType: 'EARN' }),
    });

    await expect(service(repo).reverseTransaction('org-1', reverse())).rejects.toMatchObject({
      name: 'ConflictException',
      message: expect.stringMatching(/already used for a different operation/),
    });
  });

  it('rejects reversing a transaction that is not CONFIRMED', async () => {
    const repo = stub<CreditsRepository>({
      findTransactionByIdempotency: async () => undefined,
      findTransactionByIdForOrganization: async () => confirmedEarn({ status: 'REVERSED' }),
    });

    await expect(
      service(repo).reverseTransaction('org-1', reverse({ idempotencyKey: 'reverse-2' })),
    ).rejects.toThrow(/already been reversed/);
  });

  it('rejects reversing a PENDING transaction with its current status in the message', async () => {
    const repo = stub<CreditsRepository>({
      findTransactionByIdempotency: async () => undefined,
      findTransactionByIdForOrganization: async () => confirmedEarn({ status: 'PENDING' }),
    });

    await expect(service(repo).reverseTransaction('org-1', reverse())).rejects.toThrow(
      /Only a CONFIRMED transaction can be reversed \(current status: PENDING\)/,
    );
  });

  it('rejects reversing a transaction belonging to another organization', async () => {
    const repo = stub<CreditsRepository>({
      findTransactionByIdempotency: async () => undefined,
      findTransactionByIdForOrganization: async (orgId: string) => (orgId === 'org-1' ? confirmedEarn() : undefined),
    });

    await expect(
      service(repo).reverseTransaction('org-2', reverse({ idempotencyKey: 'reverse-3' })),
    ).rejects.toThrow(/was not found/);
  });

  it.each(['REVERSAL', 'EXPIRY'] as const)('a %s transaction cannot itself be reversed', async (transactionType) => {
    const repo = stub<CreditsRepository>({
      findTransactionByIdempotency: async () => undefined,
      findTransactionByIdForOrganization: async () => confirmedEarn({ transactionType }),
    });

    await expect(
      service(repo).reverseTransaction('org-1', reverse({ transactionId: 'tx-reversal-1' })),
    ).rejects.toThrow(/cannot be reversed/);
  });

  it('requires a non-blank reason', async () => {
    const repo = stub<CreditsRepository>({
      findTransactionByIdempotency: async () => undefined,
      findTransactionByIdForOrganization: () => expect.fail('reason is validated before the lookup'),
    });

    await expect(service(repo).reverseTransaction('org-1', reverse({ reason: '  ' }))).rejects.toThrow(
      /reason is required/,
    );
  });

  it('a concurrent double reversal is rejected (race caught by the unique index)', async () => {
    const repo = stub<CreditsRepository>({
      findTransactionByIdempotency: async () => undefined,
      findTransactionByIdForOrganization: async () => confirmedEarn(),
      recordReversalTransaction: async () => {
        throw new Error(
          'duplicate key value violates unique constraint "loyalty_transactions_reverses_transaction_id_unique"',
        );
      },
    });

    await expect(
      service(repo).reverseTransaction('org-1', reverse({ idempotencyKey: 'reverse-6' })),
    ).rejects.toMatchObject({
      name: 'ConflictException',
      message: expect.stringMatching(/unique constraint/),
    });
  });

  it('a voucher claim whose coupon was already used is a conflict naming the coupon status', async () => {
    const repo = stub<CreditsRepository>({
      findTransactionByIdempotency: async () => undefined,
      findTransactionByIdForOrganization: async () => confirmedEarn({ transactionType: 'REDEEM' }),
      recordReversalTransaction: async () => {
        throw new VoucherClaimNotReversibleError('REDEEMED', 'Redeemed coupon refunds are disabled');
      },
    });

    await expect(service(repo).reverseTransaction('org-1', reverse())).rejects.toMatchObject({
      name: 'ConflictException',
      message:
        'This voucher claim cannot be reversed: Redeemed coupon refunds are disabled (coupon status: REDEEMED). Check the coupon refund terms or issue separate compensation.',
    });
  });

  it('a non-Error failure becomes a generic conflict', async () => {
    const repo = stub<CreditsRepository>({
      findTransactionByIdempotency: async () => undefined,
      findTransactionByIdForOrganization: async () => confirmedEarn(),
      recordReversalTransaction: async () => {
        throw 42;
      },
    });

    await expect(service(repo).reverseTransaction('org-1', reverse())).rejects.toThrow(
      'Failed to reverse transaction',
    );
  });
});
