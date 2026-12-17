import { describe, expect, it, vi } from 'vitest';
import { OrganizationClosureWorker } from '#domain/administration/organization-closure.worker.js';
import {
  CLOSURE_REFUND_REASON,
  OrganizationClosureService,
} from '#domain/administration/organization-closure.service.js';
import type {
  ClosureRefundPass,
  ClosureRefundsLeft,
  OrganizationClosuresRepository,
} from '#infra/db/repositories/organization-closures.repository.js';
import type { RewardsRepository } from '#infra/db/repositories/rewards.repository.js';
import type { ReversalService } from '#domain/credits/reversal.service.js';

type Closings = Pick<OrganizationClosureService, 'refundDue' | 'applyDue'>;

/** #19: each pass refunds what is due, then archives what came due, each step on its own. */
describe('OrganizationClosureWorker', () => {
  const closingsWith = (overrides: Partial<Closings> = {}): Closings => ({
    refundDue: vi.fn(async () => 0),
    applyDue: vi.fn(async () => 0),
    ...overrides,
  });

  it('refunds, then archives what came due, and reports how many it archived', async () => {
    const closings = closingsWith({ applyDue: vi.fn(async () => 2) });
    const now = new Date('2027-01-13T00:00:00Z');
    await expect(new OrganizationClosureWorker(closings as OrganizationClosureService).pollOnce(now)).resolves.toBe(2);
    expect(closings.refundDue).toHaveBeenCalledWith(now);
    expect(closings.applyDue).toHaveBeenCalledWith(now);
  });

  it('archives even when the refund step fails, survives a failed archive, and never runs two at once', async () => {
    const refundsDown = closingsWith({
      refundDue: vi.fn(async () => {
        throw new Error('database down');
      }),
      applyDue: vi.fn(async () => 1),
    });
    await expect(new OrganizationClosureWorker(refundsDown as OrganizationClosureService).pollOnce()).resolves.toBe(1);
    const archiveDown = closingsWith({
      applyDue: vi.fn(async () => {
        throw new Error('database down');
      }),
    });
    await expect(new OrganizationClosureWorker(archiveDown as OrganizationClosureService).pollOnce()).resolves.toBe(0);
    let release: (value: number) => void = () => undefined;
    const slow = closingsWith({ applyDue: () => new Promise<number>((resolve) => (release = resolve)) });
    const worker = new OrganizationClosureWorker(slow as OrganizationClosureService);
    const first = worker.pollOnce();
    await expect(worker.pollOnce()).resolves.toBe(0);
    release(1);
    await expect(first).resolves.toBe(1);
  });
});

/** #19: a closing's refund pass, and one closing failing while the others go on. */
describe('OrganizationClosureService', () => {
  type Closures = Pick<OrganizationClosuresRepository, 'refundsDue' | 'refundPass' | 'applyDue'>;
  type Pass = (left: ClosureRefundsLeft) => Promise<ClosureRefundPass>;
  const left: ClosureRefundsLeft = {
    vouchersToEnd: ['v-1', 'v-2'],
    copiesToRefund: [
      { id: 'copy-1', serialCode: 'A-1', loyaltyTransactionId: 'tx-1' },
      { id: 'copy-2', serialCode: 'A-2', loyaltyTransactionId: 'tx-2' },
    ],
    copiesSettling: 0,
  };
  const service = (closures: Closures) => {
    const rewards = {
      endVoucherEarly: vi.fn(async (_org: string, id: string) => {
        if (id === 'v-2') throw new Error('This voucher has already ended');
        return {};
      }),
    };
    const reversals = {
      reverseTransaction: vi.fn(async (_org: string, input: { transactionId: string }) => {
        if (input.transactionId === 'tx-2') throw new Error('chain down');
        return {};
      }),
    };
    return {
      rewards,
      reversals,
      closings: new OrganizationClosureService(
        closures as OrganizationClosuresRepository,
        rewards as unknown as RewardsRepository,
        reversals as unknown as ReversalService,
      ),
    };
  };

  it('ends the vouchers, refunds the copies in closing mode, and records what it could not', async () => {
    let recorded: ClosureRefundPass | undefined;
    const closures: Closures = {
      refundsDue: vi.fn(async () => [{ id: 'cr-1', organizationId: 'org-1', approvedBy: 'admin-1' }]),
      refundPass: vi.fn(async (_id: string, _now: Date, _compose: unknown, pass: Pass) => {
        const result = await pass(left);
        recorded = result;
        return { ...result, done: false };
      }),
      applyDue: vi.fn(async () => 0),
    };
    const { closings, rewards, reversals } = service(closures);
    await expect(closings.refundDue()).resolves.toBe(1);
    expect(rewards.endVoucherEarly).toHaveBeenCalledWith('org-1', 'v-1', 'admin-1', undefined, expect.any(Date));
    expect(reversals.reverseTransaction).toHaveBeenCalledWith(
      'org-1',
      { transactionId: 'tx-1', idempotencyKey: 'voucher-end:copy-1', reason: CLOSURE_REFUND_REASON },
      undefined,
      { closing: true },
    );
    expect(recorded).toEqual({
      endedVouchers: 1,
      refundedCopies: 1,
      failedToEnd: [{ voucherId: 'v-2', reason: 'This voucher has already ended' }],
      notRefunded: [
        { voucherOwnershipId: 'copy-2', serialCode: 'A-2', reason: 'It could not be refunded; trying again' },
      ],
    });
  });

  it('goes on to the next closing when one fails, and skips one another worker holds', async () => {
    const closures: Closures = {
      refundsDue: vi.fn(async () => [
        { id: 'cr-broken', organizationId: 'org-1', approvedBy: 'admin-1' },
        { id: 'cr-held', organizationId: 'org-2', approvedBy: 'admin-1' },
        { id: 'cr-fine', organizationId: 'org-3', approvedBy: 'admin-1' },
      ]),
      refundPass: vi.fn(async (id: string, _now: Date, _compose: unknown, pass: Pass) => {
        if (id === 'cr-broken') throw new Error('deadlock');
        if (id === 'cr-held') return null;
        return {
          ...(await pass({ vouchersToEnd: [], copiesToRefund: [left.copiesToRefund[0]], copiesSettling: 0 })),
          done: true,
        };
      }),
      applyDue: vi.fn(async () => 0),
    };
    await expect(service(closures).closings.refundDue()).resolves.toBe(1);
    expect(closures.refundPass).toHaveBeenCalledTimes(3);
  });

  it('closes one organization at once: its refunds, then its archive, and leaves a failure to the worker', async () => {
    const closures: Closures = {
      refundsDue: vi.fn(async () => []),
      refundPass: vi.fn(),
      applyDue: vi.fn(async () => 1),
    };
    const { closings } = service(closures);
    const now = new Date('2027-01-13T00:00:00Z');
    await closings.closeNow('org-1', now);
    expect(closures.refundsDue).toHaveBeenCalledWith('org-1');
    expect(closures.applyDue).toHaveBeenCalledWith(now, null, 'org-1');
    closures.applyDue = vi.fn(async () => {
      throw new Error('database down');
    });
    await expect(closings.closeNow('org-1', now)).resolves.toBeUndefined();
  });
});
