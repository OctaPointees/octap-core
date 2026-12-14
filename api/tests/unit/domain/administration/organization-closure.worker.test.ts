import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CLOSURE_REFUND_REASON,
  OrganizationClosureWorker,
} from '#domain/administration/organization-closure.worker.js';
import type { OrganizationClosuresRepository } from '#infra/db/repositories/organization-closures.repository.js';
import type { RewardsRepository } from '#infra/db/repositories/rewards.repository.js';
import type { ReversalService } from '#domain/credits/reversal.service.js';
import type { OutboundEmailsService } from '#domain/mail/outbound-emails.service.js';

type Closures = Pick<OrganizationClosuresRepository, 'applyDue' | 'refundsDue' | 'endableVoucherIds' | 'refundsDone'>;

const closuresWith = (overrides: Partial<Closures> = {}): Closures => ({
  applyDue: vi.fn(async () => 0),
  refundsDue: vi.fn(async () => []),
  endableVoucherIds: vi.fn(async () => []),
  refundsDone: vi.fn(async () => undefined),
  ...overrides,
});

/** #19: the closing's refunds right after approval, and its archive when due. */
describe('OrganizationClosureWorker', () => {
  afterEach(() => vi.useRealTimers());

  it('archives what came due, and reports how many', async () => {
    const closures = closuresWith({ applyDue: vi.fn(async () => 2) });
    const now = new Date('2027-01-13T00:00:00Z');
    const worker = new OrganizationClosureWorker(closures as OrganizationClosuresRepository);
    await expect(worker.pollOnce(now)).resolves.toBe(2);
    expect(closures.applyDue).toHaveBeenCalledWith(now, null);
    // Without the rewards and reversals, nothing is ended.
    await expect(worker.refundDue(now)).resolves.toBe(0);
    expect(closures.refundsDue).not.toHaveBeenCalled();
  });

  it('survives a failed pass, and never runs two at once', async () => {
    const failing = closuresWith({
      applyDue: vi.fn(async () => {
        throw new Error('database down');
      }),
    });
    await expect(new OrganizationClosureWorker(failing as OrganizationClosuresRepository).pollOnce()).resolves.toBe(0);
    let release: (value: number) => void = () => undefined;
    const slow = closuresWith({ applyDue: () => new Promise<number>((resolve) => (release = resolve)) });
    const worker = new OrganizationClosureWorker(slow as OrganizationClosuresRepository);
    const first = worker.pollOnce();
    await expect(worker.pollOnce()).resolves.toBe(0);
    release(1);
    await expect(first).resolves.toBe(1);
  });

  it('ends each live voucher, refunds its unused paid copies, and records what it could not', async () => {
    const closures = closuresWith({
      refundsDue: vi.fn(async () => [{ id: 'cr-1', organizationId: 'org-1', approvedBy: 'admin-1' }]),
      endableVoucherIds: vi.fn(async () => ['v-1', 'v-2', 'v-3']),
    });
    const rewards = {
      endVoucherEarly: vi.fn(async (_org: string, id: string) => {
        if (id === 'v-3') throw new Error('This voucher has already ended');
        return {};
      }),
      voucherEndCopies: vi.fn(async (_org: string, id: string) => ({
        refundable:
          id === 'v-1'
            ? [
                { id: 'copy-1', serialCode: 'A-1', loyaltyTransactionId: 'tx-1' },
                { id: 'copy-2', serialCode: 'A-2', loyaltyTransactionId: 'tx-2' },
              ]
            : [],
      })),
    };
    const reversals = {
      reverseTransaction: vi.fn(async (_org: string, input: { transactionId: string }) => {
        if (input.transactionId === 'tx-2') throw new Error('chain down');
        return {};
      }),
    };
    const worker = new OrganizationClosureWorker(
      closures as OrganizationClosuresRepository,
      undefined,
      rewards as unknown as RewardsRepository,
      reversals as unknown as ReversalService,
    );
    const now = new Date('2026-12-15T00:00:00Z');
    await expect(worker.refundDue(now)).resolves.toBe(2);
    expect(rewards.endVoucherEarly).toHaveBeenCalledWith('org-1', 'v-1', 'admin-1', undefined, now);
    expect(reversals.reverseTransaction).toHaveBeenCalledWith(
      'org-1',
      { transactionId: 'tx-1', idempotencyKey: 'voucher-end:copy-1', reason: CLOSURE_REFUND_REASON },
      undefined,
      { onlyUnused: true },
    );
    expect(closures.refundsDone).toHaveBeenCalledWith(
      'cr-1',
      'org-1',
      {
        endedVouchers: 2,
        refundedCopies: 1,
        notRefunded: [
          { voucherId: 'v-1', voucherOwnershipId: 'copy-2', reason: 'It could not be refunded; try again' },
        ],
        failedToEnd: [{ voucherId: 'v-3', reason: 'This voucher has already ended' }],
      },
      now,
    );
  });

  it('polls on an interval it stops, sends email when it can, and reports a thrown non-error', async () => {
    vi.useFakeTimers();
    const closures = closuresWith();
    const worker = new OrganizationClosureWorker(
      closures as OrganizationClosuresRepository,
      { compose: vi.fn() } as unknown as OutboundEmailsService,
    );
    worker.onModuleDestroy();
    worker.onModuleInit();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(closures.applyDue).toHaveBeenCalledTimes(2);
    worker.onModuleDestroy();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(closures.applyDue).toHaveBeenCalledTimes(2);
    const throwing = closuresWith({
      applyDue: vi.fn(async () => {
        throw 'not an error';
      }),
    });
    await expect(new OrganizationClosureWorker(throwing as OrganizationClosuresRepository).pollOnce()).resolves.toBe(0);
  });

  it('marks a closing with nothing live as done, and records a voucher it could not end', async () => {
    const closures = closuresWith({
      refundsDue: vi.fn(async () => [
        { id: 'cr-empty', organizationId: 'org-1', approvedBy: 'admin-1' },
        { id: 'cr-odd', organizationId: 'org-2', approvedBy: 'admin-1' },
      ]),
      endableVoucherIds: vi.fn(async (organizationId: string) => (organizationId === 'org-2' ? ['v-9'] : [])),
    });
    const rewards = {
      endVoucherEarly: vi.fn(async () => {
        throw 'locked';
      }),
      voucherEndCopies: vi.fn(),
    };
    const worker = new OrganizationClosureWorker(
      closures as OrganizationClosuresRepository,
      undefined,
      rewards as unknown as RewardsRepository,
      { reverseTransaction: vi.fn() } as unknown as ReversalService,
    );
    await expect(worker.refundDue()).resolves.toBe(0);
    expect(closures.refundsDone).toHaveBeenCalledWith(
      'cr-empty',
      'org-1',
      { endedVouchers: 0, refundedCopies: 0, notRefunded: [], failedToEnd: [] },
      expect.any(Date),
    );
    expect(closures.refundsDone).toHaveBeenCalledWith(
      'cr-odd',
      'org-2',
      expect.objectContaining({ failedToEnd: [{ voucherId: 'v-9', reason: 'locked' }] }),
      expect.any(Date),
    );
    expect(rewards.voucherEndCopies).not.toHaveBeenCalled();
  });
});
