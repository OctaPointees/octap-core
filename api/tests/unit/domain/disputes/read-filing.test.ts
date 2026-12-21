import { describe, expect, it } from 'vitest';
import { readFiling } from '#domain/disputes/disputes.service.js';

const NOW = Date.parse('2026-12-21T20:00:00Z'); // 22 Dec, 03:00 in Vietnam
const LINE = '0b8a6a0e-6a8b-4c8e-9a2f-3d7b2c1e4f50';

describe('readFiling', () => {
  it('reads each kind with its own fields, trimming the order number and note', () => {
    expect(
      readFiling(
        {
          kind: 'NOT_CREDITED',
          orderReference: ' HD-1 ',
          purchasedOn: '2026-12-22',
          purchaseAmount: 1000,
          note: ' hi ',
        },
        NOW,
      ),
    ).toEqual({
      kind: 'NOT_CREDITED',
      orderReference: 'HD-1',
      purchasedOn: '2026-12-22',
      purchaseAmount: 1000,
      note: 'hi',
    });
    expect(readFiling({ kind: 'RETURNED', transactionId: LINE }, NOW)).toEqual({
      kind: 'RETURNED',
      transactionId: LINE,
      voucherOwnershipId: undefined,
      note: undefined,
    });
    expect(readFiling({ kind: 'NOT_ME', voucherOwnershipId: LINE }, NOW)).toMatchObject({ voucherOwnershipId: LINE });
  });

  it('counts the purchase date in Vietnam: today there is fine, tomorrow is not', () => {
    const order = { kind: 'NOT_CREDITED', orderReference: 'HD-1', purchaseAmount: 1000 };
    expect(() => readFiling({ ...order, purchasedOn: '2026-12-22' }, NOW)).not.toThrow();
    expect(() => readFiling({ ...order, purchasedOn: '2026-12-23' }, NOW)).toThrow('future');
  });

  it.each([
    [{}],
    [{ kind: 'NOT_ME', transactionId: LINE, voucherOwnershipId: LINE }],
    [{ kind: 'VOUCHER_BROKEN', voucherOwnershipId: LINE, purchaseAmount: 5 }],
    [{ kind: 'NOT_CREDITED', orderReference: 'x'.repeat(101), purchasedOn: '2026-12-01', purchaseAmount: 1 }],
    [{ kind: 'NOT_CREDITED', orderReference: 'HD', purchasedOn: '2026-12-01', purchaseAmount: 1.5 }],
    [{ kind: 'RETURNED', transactionId: LINE, note: 'x'.repeat(501) }],
  ])('refuses %j', (body) => {
    expect(() => readFiling(body, NOW)).toThrow();
  });
});
