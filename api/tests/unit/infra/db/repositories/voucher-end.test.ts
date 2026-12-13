import { describe, expect, it } from 'vitest';
import { classifyEndCopies, endRefusal, type EndCopyRow } from '#infra/db/repositories/voucher-end.js';

const now = new Date('2026-12-14T10:00:00Z');
const later = new Date('2026-12-20T00:00:00Z');
const earlier = new Date('2026-12-01T00:00:00Z');

function copy(overrides: Partial<EndCopyRow>): EndCopyRow {
  return {
    id: 'own',
    serialCode: 'S',
    status: 'AVAILABLE',
    loyaltyTransactionId: null,
    pendingOperationId: null,
    expiresAt: later,
    ...overrides,
  };
}

describe('classifyEndCopies', () => {
  it('sorts copies by what ending the voucher does to them', () => {
    const { copies, refundable } = classifyEndCopies(
      [
        copy({ id: 'paid', serialCode: 'P', loyaltyTransactionId: 'tx' }),
        copy({ id: 'given' }),
        copy({ id: 'used', status: 'REDEEMED', loyaltyTransactionId: 'tx-2' }),
        copy({ id: 'reserved', status: 'RESERVED', loyaltyTransactionId: 'tx-3' }),
        copy({ id: 'in-use', loyaltyTransactionId: 'tx-4', pendingOperationId: 'op' }),
        copy({ id: 'past-deadline', loyaltyTransactionId: 'tx-5', expiresAt: earlier }),
        copy({ id: 'cancelled', status: 'CANCELLED', loyaltyTransactionId: 'tx-6' }),
        copy({ id: 'expired', status: 'EXPIRED' }),
      ],
      now,
    );
    expect(copies).toEqual({ paidUnused: 1, freeUnused: 1, used: 1, pending: 2 });
    expect(refundable).toEqual([{ id: 'paid', serialCode: 'P', loyaltyTransactionId: 'tx' }]);
  });
});

describe('endRefusal', () => {
  const live = { status: 'ACTIVE', publishStatus: 'PUBLISHED', expiresAt: later, endedEarly: false };

  it('takes a live, paused or sold-out voucher whose terms are on-chain and still open', () => {
    for (const status of ['ACTIVE', 'PAUSED', 'DEPLETED']) expect(endRefusal({ ...live, status }, now)).toBeNull();
    expect(endRefusal({ ...live, expiresAt: null }, now)).toBeNull();
  });

  it('lets one the Owner already ended through, so a retry can finish its refunds', () => {
    expect(endRefusal({ ...live, status: 'EXPIRED', endedEarly: true }, now)).toBeNull();
  });

  it.each([
    [{ status: 'EXPIRED' }, /already ended/],
    [{ expiresAt: earlier }, /already ended/],
    [{ status: 'DRAFT', publishStatus: 'NOT_PUBLISHED' }, /live, paused or sold-out/],
    [{ status: 'ARCHIVED' }, /live, paused or sold-out/],
    [{ status: 'PAUSED', publishStatus: 'PUBLISHING' }, /not live on-chain yet/],
    [{ status: 'DRAFT', publishStatus: 'PUBLISHING' }, /not live on-chain yet/],
    [{ status: 'PAUSED', publishStatus: 'FAILED' }, /not live on-chain yet/],
  ])('refuses %j', (overrides, message) => {
    expect(endRefusal({ ...live, ...overrides }, now)).toMatch(message);
  });
});
