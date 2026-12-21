import { describe, expect, it, vi } from 'vitest';
import { LevelCheckSignal } from '#domain/membership/level-check.signal.js';
import type { SubmittedChainTransaction } from '@octap/chain';
import {
  ChainOutcomeReconciler,
  EARN_COMMAND_TYPE,
  REVERSAL_COMMAND_TYPE,
} from '#domain/credits/chain-outcome.reconciler.js';
import {
  ABANDONED_POS_HOLD_GRACE_MS,
  CUSTOMER_REDEEM_COMMAND_TYPES,
  POS_RESERVE_COMMAND_TYPE,
  VOUCHER_CLAIM_RESERVE_COMMAND_TYPE,
  type CreditsRepository,
} from '#infra/db/repositories/credits.repository.js';
import type { OperationsRepository } from '#infra/db/repositories/operations.repository.js';
import {
  VOUCHER_GRANT_COMMAND_TYPE,
  VOUCHER_PUBLISH_COMMAND_TYPE,
  VOUCHER_USE_COMMAND_TYPE,
  type RewardsRepository,
} from '#infra/db/repositories/rewards.repository.js';
import type { SuiClientService } from '#infra/clients/sui/sui.client.js';
import {
  TRUSTED_CHAIN_HISTORY_MS,
  type SuiTransactionBuilderClient,
} from '#infra/clients/sui/sui-transaction-builder.client.js';
import { stub } from '../../../helpers/stub.js';
import { buildLoyaltyTransaction, buildOperation } from '../../../helpers/fixtures.js';

type Operation = ReturnType<typeof buildOperation>;

const unknownEarn = (overrides: Partial<Operation> = {}) =>
  buildOperation({ status: 'UNKNOWN', suiTxDigest: 'DIGEST-E', suiTxExpirationEpoch: 10n, ...overrides });

const posFinalize = (overrides: Partial<Operation> = {}) =>
  buildOperation({
    id: 'op-pos',
    commandType: POS_RESERVE_COMMAND_TYPE,
    idempotencyKey: 'pos-idem-1',
    status: 'PENDING',
    suiTxDigest: 'DIGEST-P',
    suiTxExpirationEpoch: 5n,
    payload: { organizationEndUserId: 'user-1', pointsAmount: 80 },
    ...overrides,
  });

const landed = (digest: string, events: SubmittedChainTransaction['events'] = []): SubmittedChainTransaction => ({
  digest,
  status: 'success',
  events,
});

function fixture({
  operations,
  outcomes = {},
  epoch = 10n,
  creditsRepo = {},
  rewardsRepo = {},
  levelChecks,
}: {
  levelChecks?: LevelCheckSignal;
  operations: Operation[];
  outcomes?: Record<string, SubmittedChainTransaction>;
  epoch?: bigint;
  creditsRepo?: { [K in keyof CreditsRepository]?: unknown };
  rewardsRepo?: { [K in keyof RewardsRepository]?: unknown };
}) {
  const ops = {
    listUnresolvedChainOutcomes: vi.fn(async () => operations),
    settleFromChain: vi.fn(async () => true),
    touch: vi.fn(async () => {}),
  };
  const credits = {
    confirmEarnOnChain: vi.fn(async () => ({ id: 'btx' })),
    failEarnOnChain: vi.fn(async () => {}),
    holdEarnForBudget: vi.fn(async () => ({ held: true, firstWaiting: false })),
    confirmPosRedemptionOnChain: vi.fn(async () => ({ id: 'btx' })),
    failPosRedemptionOnChain: vi.fn(async () => {}),
    findTransactionByIdempotency: vi.fn(async () =>
      buildLoyaltyTransaction({ id: 'tx-pos-1', transactionType: 'REDEEM' }),
    ),
    findBeneficiaryAddress: vi.fn(async () => '0xbeneficiary'),
    ...creditsRepo,
  };
  const reader = {
    findTransaction: vi.fn(async (digest: string) => outcomes[digest] ?? null),
    currentEpoch: vi.fn(async () => epoch),
  };
  const reconciler = new ChainOutcomeReconciler(
    stub<OperationsRepository>(ops),
    stub<CreditsRepository>(credits),
    stub<SuiTransactionBuilderClient>(reader),
    // Only the issuer address: reconciling never signs or sends anything.
    stub<SuiClientService>({ issuerAddress: () => '0xissuer' }),
    stub<RewardsRepository>(rewardsRepo),
    undefined,
    levelChecks,
  );
  return { ops, credits, reader, reconciler };
}

describe('ChainOutcomeReconciler', () => {
  it('lists unresolved earns and POS finalizes past the grace period', async () => {
    const { ops, reconciler } = fixture({ operations: [] });

    await expect(reconciler.reconcileOnce()).resolves.toEqual([]);
    expect(ops.listUnresolvedChainOutcomes).toHaveBeenCalledWith({
      unknownCommandTypes: [
        EARN_COMMAND_TYPE,
        REVERSAL_COMMAND_TYPE,
        VOUCHER_PUBLISH_COMMAND_TYPE,
        VOUCHER_GRANT_COMMAND_TYPE,
      ],
      customerRedeemCommandTypes: [...CUSTOMER_REDEEM_COMMAND_TYPES, VOUCHER_USE_COMMAND_TYPE],
      abandonedUnsignedCommandTypes: [
        POS_RESERVE_COMMAND_TYPE,
        VOUCHER_CLAIM_RESERVE_COMMAND_TYPE,
        VOUCHER_USE_COMMAND_TYPE,
      ],
      abandonedAfterMs: ABANDONED_POS_HOLD_GRACE_MS,
      olderThanMs: 5 * 60 * 1000,
      limit: 20,
    });
  });

  const unsignedClaim = () =>
    posFinalize({ commandType: VOUCHER_CLAIM_RESERVE_COMMAND_TYPE, suiTxDigest: null, suiTxExpirationEpoch: null });

  const unsignedCheckout = () => posFinalize({ suiTxDigest: null, suiTxExpirationEpoch: null, tenantId: 'org-1' });

  it('releases a checkout redemption the customer never confirmed, as the member’s next visit would', async () => {
    const releaseAbandonedPosHoldsForMember = vi.fn(async () => 80);
    const { reconciler, ops, reader } = fixture({
      operations: [unsignedCheckout()],
      creditsRepo: {
        releaseAbandonedPosHoldsForMember,
        failPosRedemptionOnChain: () => expect.fail('released by the shared path'),
      },
    });
    await expect(reconciler.reconcileOnce()).resolves.toEqual(['failed']);
    expect(releaseAbandonedPosHoldsForMember).toHaveBeenCalledWith({
      organizationId: 'org-1',
      organizationEndUserId: 'user-1',
    });
    // The shared release settles the command itself; nothing is asked of the chain.
    expect(ops.settleFromChain).not.toHaveBeenCalled();
    expect(reader.findTransaction).not.toHaveBeenCalled();
  });

  it('leaves a checkout redemption whose finalize recorded its digest first to the digest path', async () => {
    const { reconciler, ops } = fixture({
      operations: [unsignedCheckout()],
      creditsRepo: { releaseAbandonedPosHoldsForMember: vi.fn(async () => 0) },
    });
    await expect(reconciler.reconcileOnce()).resolves.toEqual(['waiting']);
    expect(ops.settleFromChain).not.toHaveBeenCalled();
    expect(ops.touch).toHaveBeenCalledWith('op-pos');
  });

  it('abandons an unsigned voucher claim, releasing its hold before settling the command', async () => {
    const failPosRedemptionOnChain = vi.fn(async () => true);
    const { reconciler, ops, reader } = fixture({
      operations: [unsignedClaim()],
      creditsRepo: { failPosRedemptionOnChain },
    });
    await expect(reconciler.reconcileOnce()).resolves.toEqual(['failed']);
    expect(failPosRedemptionOnChain).toHaveBeenCalledWith({
      loyaltyTransactionId: 'tx-pos-1',
      organizationEndUserId: 'user-1',
      pointsAmount: 80,
      onlyIfUnsubmitted: true,
    });
    expect(ops.settleFromChain).toHaveBeenCalledWith('op-pos', 'FAILED', expect.stringMatching(/ever sent/));
    expect(reader.findTransaction).not.toHaveBeenCalled();
  });

  it('abandons an unsigned voucher claim but yields if finalize has already pinned its digest', async () => {
    const operation = unsignedClaim();
    const failPosRedemptionOnChain = vi.fn(async () => false);
    const { reconciler, ops } = fixture({ operations: [operation], creditsRepo: { failPosRedemptionOnChain } });
    await expect(reconciler.reconcileOnce()).resolves.toEqual(['waiting']);
    expect(failPosRedemptionOnChain).toHaveBeenCalledWith(expect.objectContaining({ onlyIfUnsubmitted: true }));
    expect(ops.settleFromChain).not.toHaveBeenCalled();
  });

  it("asks for the customer's level check once a landed earn is confirmed", async () => {
    const levelChecks = new LevelCheckSignal();
    const request = vi.spyOn(levelChecks, 'request');
    const { reconciler } = fixture({
      levelChecks,
      operations: [unknownEarn()],
      outcomes: {
        'DIGEST-E': landed('DIGEST-E', [{ type: 'pkg::credit_account::CreditEarned', parsedJson: { amount: '100' } }]),
      },
    });
    await expect(reconciler.reconcileOnce()).resolves.toEqual(['confirmed']);
    expect(request).toHaveBeenCalledOnce();
  });

  it('confirms a timed-out earn that landed from its digest, never sending it again', async () => {
    const { ops, credits, reconciler } = fixture({
      operations: [unknownEarn()],
      outcomes: {
        'DIGEST-E': landed('DIGEST-E', [
          {
            type: 'pkg::credit_account::CreditEarned',
            parsedJson: { amount: '100', bucket_expires_at_ms: '1700000000000' },
          },
        ]),
      },
    });

    await expect(reconciler.reconcileOnce()).resolves.toEqual(['confirmed']);
    expect(credits.confirmEarnOnChain).toHaveBeenCalledWith({
      loyaltyTransactionId: 'tx-1',
      organizationEndUserId: 'user-1',
      confirmedPointsAmount: 100,
      bucketExpiresAtMs: 1700000000000,
      digest: 'DIGEST-E',
      sender: '0xissuer',
    });
    expect(ops.settleFromChain).toHaveBeenCalledWith('op-1', 'SUBMITTED');
    expect(credits.failEarnOnChain).not.toHaveBeenCalled();
  });

  it('a landed earn without a bucket expiry confirms with no bucket', async () => {
    const { credits, reconciler } = fixture({
      operations: [unknownEarn()],
      outcomes: {
        'DIGEST-E': landed('DIGEST-E', [{ type: 'pkg::credit_account::CreditEarned', parsedJson: { amount: '100' } }]),
      },
    });

    await reconciler.reconcileOnce();
    expect(credits.confirmEarnOnChain).toHaveBeenCalledWith(expect.objectContaining({ bucketExpiresAtMs: null }));
  });

  it('a landed earn with no CreditEarned event is left for a human, not guessed', async () => {
    const { ops, credits, reconciler } = fixture({
      operations: [unknownEarn()],
      outcomes: { 'DIGEST-E': landed('DIGEST-E') },
    });

    await expect(reconciler.reconcileOnce()).resolves.toEqual(['waiting']);
    expect(credits.confirmEarnOnChain).not.toHaveBeenCalled();
    expect(ops.settleFromChain).not.toHaveBeenCalled();
    expect(ops.touch).toHaveBeenCalledWith('op-1');
  });

  it('a digest that failed on-chain releases the hold and goes FAILED', async () => {
    const { ops, credits, reconciler } = fixture({
      operations: [unknownEarn()],
      outcomes: {
        'DIGEST-E': { digest: 'DIGEST-E', status: 'failure', errorMessage: 'MoveAbort EBudgetExhausted', events: [] },
      },
    });

    await expect(reconciler.reconcileOnce()).resolves.toEqual(['failed']);
    expect(credits.failEarnOnChain).toHaveBeenCalledWith({
      loyaltyTransactionId: 'tx-1',
      organizationEndUserId: 'user-1',
      failureCode: 'REJECTED',
    });
    expect(ops.settleFromChain).toHaveBeenCalledWith('op-1', 'FAILED', 'MoveAbort EBudgetExhausted');
  });

  it('reports an exhausted budget from the failed digest', async () => {
    const { credits, reconciler } = fixture({
      operations: [unknownEarn()],
      outcomes: {
        'DIGEST-E': {
          digest: 'DIGEST-E',
          status: 'failure',
          errorMessage: 'MoveAbort',
          moveAbort: { module: 'budget_shard', functionName: 'debit', abortCode: '2' },
          events: [],
        },
      },
    });

    await expect(reconciler.reconcileOnce()).resolves.toEqual(['waiting']);
    expect(credits.holdEarnForBudget).toHaveBeenCalledWith({ loyaltyTransactionId: 'tx-1', operationId: 'op-1' });
    expect(credits.failEarnOnChain).not.toHaveBeenCalled();
  });

  it('fails an exhausted earn that no longer waits (it settled meanwhile)', async () => {
    const { credits, reconciler } = fixture({
      operations: [unknownEarn()],
      outcomes: {
        'DIGEST-E': {
          digest: 'DIGEST-E',
          status: 'failure',
          errorMessage: 'MoveAbort',
          moveAbort: { module: 'budget_shard', functionName: 'debit', abortCode: '2' },
          events: [],
        },
      },
      creditsRepo: { holdEarnForBudget: vi.fn(async () => ({ held: false, firstWaiting: false })) },
    });
    await reconciler.reconcileOnce();
    expect(credits.failEarnOnChain).toHaveBeenCalledWith(expect.objectContaining({ failureCode: 'BUDGET_EXHAUSTED' }));
  });

  it('an on-chain failure without a message still names the digest', async () => {
    const { ops, reconciler } = fixture({
      operations: [unknownEarn()],
      outcomes: { 'DIGEST-E': { digest: 'DIGEST-E', status: 'failure', events: [] } },
    });

    await reconciler.reconcileOnce();
    expect(ops.settleFromChain).toHaveBeenCalledWith('op-1', 'FAILED', 'DIGEST-E failed on-chain');
  });

  it('a digest never seen waits while within its expiration, and is FAILED once the chain is past it', async () => {
    const waiting = fixture({ operations: [unknownEarn({ suiTxExpirationEpoch: 10n })], epoch: 10n });
    await expect(waiting.reconciler.reconcileOnce()).resolves.toEqual(['waiting']);
    expect(waiting.credits.failEarnOnChain).not.toHaveBeenCalled();
    expect(waiting.ops.touch).toHaveBeenCalledWith('op-1');

    const expired = fixture({ operations: [unknownEarn({ suiTxExpirationEpoch: 10n })], epoch: 11n });
    await expect(expired.reconciler.reconcileOnce()).resolves.toEqual(['failed']);
    expect(expired.ops.settleFromChain).toHaveBeenCalledWith(
      'op-1',
      'FAILED',
      'DIGEST-E never landed and expired after epoch 10',
    );
  });

  it('an expired digest older than the trusted history is not found but never FAILED: it may have been pruned', async () => {
    const old = new Date(Date.now() - TRUSTED_CHAIN_HISTORY_MS - 60_000);
    for (const operation of [unknownEarn({ createdAt: old }), posFinalize({ createdAt: old })]) {
      const { ops, credits, reconciler } = fixture({ operations: [operation], epoch: 11n });

      await expect(reconciler.reconcileOnce()).resolves.toEqual(['waiting']);
      expect(ops.settleFromChain).not.toHaveBeenCalled();
      expect(credits.failEarnOnChain).not.toHaveBeenCalled();
      expect(credits.failPosRedemptionOnChain).not.toHaveBeenCalled();
      expect(ops.touch).toHaveBeenCalledWith(operation.id);
    }
  });

  it('an old digest that is found still settles from it', async () => {
    const old = new Date(Date.now() - TRUSTED_CHAIN_HISTORY_MS - 60_000);
    const { ops, reconciler } = fixture({
      operations: [unknownEarn({ createdAt: old })],
      outcomes: { 'DIGEST-E': { digest: 'DIGEST-E', status: 'failure', errorMessage: 'MoveAbort', events: [] } },
      epoch: 11n,
    });

    await expect(reconciler.reconcileOnce()).resolves.toEqual(['failed']);
    expect(ops.settleFromChain).toHaveBeenCalledWith('op-1', 'FAILED', 'MoveAbort');
  });

  it('a digest with no expiration is never declared dead; it waits for a human', async () => {
    const { ops, reader, reconciler } = fixture({ operations: [unknownEarn({ suiTxExpirationEpoch: null })] });

    await expect(reconciler.reconcileOnce()).resolves.toEqual(['waiting']);
    expect(reader.currentEpoch).not.toHaveBeenCalled();
    expect(ops.settleFromChain).not.toHaveBeenCalled();
  });

  it('an UNKNOWN earn with no digest never sent anything and is released', async () => {
    const { ops, credits, reader, reconciler } = fixture({
      operations: [unknownEarn({ suiTxDigest: null, suiTxExpirationEpoch: null })],
    });

    await expect(reconciler.reconcileOnce()).resolves.toEqual(['failed']);
    expect(reader.findTransaction).not.toHaveBeenCalled();
    expect(credits.failEarnOnChain).toHaveBeenCalledOnce();
    expect(ops.settleFromChain).toHaveBeenCalledWith('op-1', 'FAILED', 'no transaction was ever sent for this command');
  });

  it('reads the current epoch at most once per pass', async () => {
    const { reader, reconciler } = fixture({
      operations: [unknownEarn({ id: 'a', suiTxDigest: 'A' }), unknownEarn({ id: 'b', suiTxDigest: 'B' })],
      epoch: 11n,
    });

    await expect(reconciler.reconcileOnce()).resolves.toEqual(['failed', 'failed']);
    expect(reader.currentEpoch).toHaveBeenCalledOnce();
  });

  it('confirms a POS finalize that landed against its loyalty row and beneficiary', async () => {
    const { ops, credits, reconciler } = fixture({
      operations: [posFinalize()],
      outcomes: { 'DIGEST-P': landed('DIGEST-P') },
    });

    await expect(reconciler.reconcileOnce()).resolves.toEqual(['confirmed']);
    expect(credits.findTransactionByIdempotency).toHaveBeenCalledWith('org-1', 'pos-idem-1');
    expect(credits.confirmPosRedemptionOnChain).toHaveBeenCalledWith({
      loyaltyTransactionId: 'tx-pos-1',
      organizationEndUserId: 'user-1',
      pointsAmount: 80,
      digest: 'DIGEST-P',
      sender: '0xbeneficiary',
    });
    expect(ops.settleFromChain).toHaveBeenCalledWith('op-pos', 'SUBMITTED');
  });

  it('settles a failed POS operation after its loyalty transaction was already settled before a crash', async () => {
    const { ops, reconciler } = fixture({
      operations: [posFinalize()],
      epoch: 6n,
      creditsRepo: { failPosRedemptionOnChain: async () => 'already-settled' },
    });

    await expect(reconciler.reconcileOnce()).resolves.toEqual(['failed']);
    expect(ops.settleFromChain).toHaveBeenCalledWith('op-pos', 'FAILED', expect.stringMatching(/never landed/));
  });

  it('a landed POS finalize with no loyalty row or beneficiary is left for a human', async () => {
    const { ops, credits, reconciler } = fixture({
      operations: [posFinalize()],
      outcomes: { 'DIGEST-P': landed('DIGEST-P') },
      creditsRepo: { findTransactionByIdempotency: async () => undefined },
    });

    await expect(reconciler.reconcileOnce()).resolves.toEqual(['waiting']);
    expect(credits.confirmPosRedemptionOnChain).not.toHaveBeenCalled();
    expect(ops.touch).toHaveBeenCalledWith('op-pos');
  });

  it('releases a POS hold whose digest expired without landing', async () => {
    const { ops, credits, reconciler } = fixture({ operations: [posFinalize()], epoch: 6n });

    await expect(reconciler.reconcileOnce()).resolves.toEqual(['failed']);
    expect(credits.failPosRedemptionOnChain).toHaveBeenCalledWith({
      loyaltyTransactionId: 'tx-pos-1',
      organizationEndUserId: 'user-1',
      pointsAmount: 80,
    });
    expect(ops.settleFromChain).toHaveBeenCalledWith('op-pos', 'FAILED', expect.stringMatching(/never landed/));
  });

  it('settles a failed POS operation even when its loyalty row is gone', async () => {
    const { ops, credits, reconciler } = fixture({
      operations: [posFinalize()],
      epoch: 6n,
      creditsRepo: { findTransactionByIdempotency: async () => undefined },
    });

    await expect(reconciler.reconcileOnce()).resolves.toEqual(['failed']);
    expect(credits.failPosRedemptionOnChain).not.toHaveBeenCalled();
    expect(ops.settleFromChain).toHaveBeenCalledWith('op-pos', 'FAILED', expect.any(String));
  });

  it('an error on one operation is retried later without blocking the rest', async () => {
    const { ops, reader, reconciler } = fixture({
      operations: [unknownEarn({ id: 'op-bad', suiTxDigest: 'BAD' }), unknownEarn({ id: 'op-ok', suiTxDigest: 'OK' })],
      outcomes: { OK: { digest: 'OK', status: 'failure', events: [] } },
    });
    reader.findTransaction.mockRejectedValueOnce(new Error('UNAVAILABLE')).mockRejectedValueOnce('not an Error');

    await expect(reconciler.reconcileOnce()).resolves.toEqual(['waiting', 'waiting']);
    expect(ops.touch.mock.calls).toEqual([['op-bad'], ['op-ok']]);
  });
});

describe('ChainOutcomeReconciler reversals (OCT-50)', () => {
  const unknownReversal = (overrides: Partial<Operation> = {}) =>
    buildOperation({
      id: 'op-rev',
      commandType: REVERSAL_COMMAND_TYPE,
      status: 'UNKNOWN',
      suiTxDigest: 'DIGEST-R',
      suiTxExpirationEpoch: 10n,
      payload: { reversalTransactionId: 'rev-1' },
      ...overrides,
    });

  it('links a reversal that landed and settles it SUBMITTED', async () => {
    const recordReversalOnChain = vi.fn(async () => ({ id: 'btx' }));
    const { ops, reconciler } = fixture({
      operations: [unknownReversal()],
      outcomes: { 'DIGEST-R': landed('DIGEST-R') },
      creditsRepo: { recordReversalOnChain },
    });

    await expect(reconciler.reconcileOnce()).resolves.toEqual(['confirmed']);
    expect(recordReversalOnChain).toHaveBeenCalledWith({
      reversalTransactionId: 'rev-1',
      digest: 'DIGEST-R',
      sender: '0xissuer',
    });
    expect(ops.settleFromChain).toHaveBeenCalledWith('op-rev', 'SUBMITTED');
  });

  it('a reversal that failed or never landed is only marked FAILED: no hold to release', async () => {
    const { ops, credits, reconciler } = fixture({
      operations: [unknownReversal(), unknownReversal({ id: 'op-rev-2', suiTxDigest: null })],
      outcomes: {
        'DIGEST-R': { digest: 'DIGEST-R', status: 'failure', errorMessage: 'EBucketUnavailable', events: [] },
      },
    });

    await expect(reconciler.reconcileOnce()).resolves.toEqual(['failed', 'failed']);
    expect(ops.settleFromChain).toHaveBeenCalledWith('op-rev', 'FAILED', 'EBucketUnavailable');
    expect(ops.settleFromChain).toHaveBeenCalledWith(
      'op-rev-2',
      'FAILED',
      'no transaction was ever sent for this command',
    );
    expect(credits.failEarnOnChain).not.toHaveBeenCalled();
    expect(credits.failPosRedemptionOnChain).not.toHaveBeenCalled();
  });
});

describe('ChainOutcomeReconciler voucher commands', () => {
  const op = (commandType: string, payload: Record<string, unknown>, overrides = {}) =>
    buildOperation({
      id: 'op-v',
      commandType,
      status: 'UNKNOWN',
      suiTxDigest: 'DIGEST-V',
      suiTxExpirationEpoch: 5n,
      payload,
      ...overrides,
    });
  const published = landed('DIGEST-V', [
    { type: '0xpkg::voucher_terms::VoucherTermsPublished', parsedJson: { terms_id: '0xterms' } } as never,
  ]);
  const failed = { digest: 'DIGEST-V', status: 'failure', errorMessage: 'aborted', events: [] } as never;

  it('confirms a publish from its event, and leaves one with no event for a human', async () => {
    const markVoucherPublished = vi.fn(async () => {});
    const operation = op(VOUCHER_PUBLISH_COMMAND_TYPE, { voucherId: 'v-1' });
    const ok = fixture({
      operations: [operation],
      outcomes: { 'DIGEST-V': published },
      rewardsRepo: { markVoucherPublished },
    });
    expect(await ok.reconciler.reconcileOnce()).toEqual(['confirmed']);
    expect(markVoucherPublished).toHaveBeenCalledWith('v-1', '0xterms');

    const silent = fixture({
      operations: [operation],
      outcomes: { 'DIGEST-V': landed('DIGEST-V') },
      rewardsRepo: { markVoucherPublished },
    });
    expect(await silent.reconciler.reconcileOnce()).toEqual(['waiting']);
    expect(markVoucherPublished).toHaveBeenCalledTimes(1);
  });

  it('fails a publish and a grant on a failure verdict', async () => {
    const failVoucherPublish = vi.fn(async () => {});
    const failVoucherGrant = vi.fn(async () => {});
    const rewardsRepo = { failVoucherPublish, failVoucherGrant };
    await fixture({
      operations: [op(VOUCHER_PUBLISH_COMMAND_TYPE, { voucherId: 'v-1' })],
      outcomes: { 'DIGEST-V': failed },
      rewardsRepo,
    }).reconciler.reconcileOnce();
    expect(failVoucherPublish).toHaveBeenCalledWith('v-1');
    await fixture({
      operations: [op(VOUCHER_GRANT_COMMAND_TYPE, { voucherOwnershipId: 'own-1' })],
      outcomes: { 'DIGEST-V': failed },
      rewardsRepo,
    }).reconciler.reconcileOnce();
    expect(failVoucherGrant).toHaveBeenCalledWith('own-1');
  });

  it('confirms a grant from its digest', async () => {
    const confirmVoucherGrant = vi.fn(async () => ({ key: null }));
    const { reconciler } = fixture({
      operations: [op(VOUCHER_GRANT_COMMAND_TYPE, { voucherOwnershipId: 'own-1' })],
      outcomes: {
        'DIGEST-V': landed('DIGEST-V', [
          { type: 'pkg::credit_account::VoucherGranted', parsedJson: { issued_at_ms: '1767225600000' } },
        ]),
      },
      rewardsRepo: { confirmVoucherGrant },
    });
    expect(await reconciler.reconcileOnce()).toEqual(['confirmed']);
    // The chain's issue time, not the reconciler's clock: this confirmation may run hours late.
    expect(confirmVoucherGrant).toHaveBeenCalledWith({
      voucherOwnershipId: 'own-1',
      digest: 'DIGEST-V',
      issuedAt: new Date(1767225600000),
    });
  });

  it('confirms a use from its digest, even when the voucher here was already taken back', async () => {
    const confirmVoucherUse = vi.fn(async () => null);
    const { reconciler, ops } = fixture({
      operations: [op(VOUCHER_USE_COMMAND_TYPE, { voucherOwnershipId: 'own-1' })],
      outcomes: { 'DIGEST-V': landed('DIGEST-V') },
      rewardsRepo: { confirmVoucherUse },
    });
    expect(await reconciler.reconcileOnce()).toEqual(['confirmed']);
    expect(ops.settleFromChain).toHaveBeenCalledWith('op-v', 'SUBMITTED');
  });

  it('confirms every voucher of a use from its one digest when finalize never arrived', async () => {
    const confirmVoucherUse = vi.fn<(params: { voucherOwnershipId: string; digest: string }) => Promise<{ key: null }>>(
      async () => ({ key: null }),
    );
    const { reconciler, ops } = fixture({
      operations: [op(VOUCHER_USE_COMMAND_TYPE, { voucherOwnershipIds: ['own-1', 'own-2', 'own-3'] })],
      outcomes: { 'DIGEST-V': landed('DIGEST-V') },
      rewardsRepo: { confirmVoucherUse },
    });
    expect(await reconciler.reconcileOnce()).toEqual(['confirmed']);
    expect(confirmVoucherUse.mock.calls.map(([params]) => params)).toEqual([
      { voucherOwnershipId: 'own-1', digest: 'DIGEST-V' },
      { voucherOwnershipId: 'own-2', digest: 'DIGEST-V' },
      { voucherOwnershipId: 'own-3', digest: 'DIGEST-V' },
    ]);
    expect(ops.settleFromChain).toHaveBeenCalledWith('op-v', 'SUBMITTED');
  });

  it('an abandoned unsigned use of several vouchers frees all of them', async () => {
    const ended = vi.fn(async () => true);
    const { reconciler } = fixture({
      operations: [
        op(
          VOUCHER_USE_COMMAND_TYPE,
          { voucherOwnershipIds: ['own-1', 'own-2'] },
          { status: 'PENDING', suiTxDigest: null },
        ),
      ],
      rewardsRepo: { failVoucherUse: ended },
    });
    expect(await reconciler.reconcileOnce()).toEqual(['failed']);
    expect(ended).toHaveBeenCalledWith({
      operationId: 'op-v',
      voucherOwnershipIds: ['own-1', 'own-2'],
      onlyIfUnsubmitted: true,
    });
  });

  it('ends an abandoned unsigned use, and yields if finalize pinned a digest first', async () => {
    const operation = op(
      VOUCHER_USE_COMMAND_TYPE,
      { voucherOwnershipId: 'own-1' },
      { status: 'PENDING', suiTxDigest: null },
    );
    const ended = vi.fn(async () => true);
    const released = fixture({ operations: [operation], rewardsRepo: { failVoucherUse: ended } });
    expect(await released.reconciler.reconcileOnce()).toEqual(['failed']);
    expect(ended).toHaveBeenCalledWith({
      operationId: 'op-v',
      voucherOwnershipIds: ['own-1'],
      onlyIfUnsubmitted: true,
    });

    const yielded = fixture({ operations: [operation], rewardsRepo: { failVoucherUse: async () => false } });
    expect(await yielded.reconciler.reconcileOnce()).toEqual(['waiting']);
    expect(yielded.ops.settleFromChain).not.toHaveBeenCalled();
  });
});
