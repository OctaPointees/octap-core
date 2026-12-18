import { describe, expect, it } from 'vitest';
import { ledgerRecordOfCommand, ledgerRecordOfTransaction } from '#domain/credits/ledger-record.js';

const AT = new Date('2026-12-01T10:00:00Z');

describe('ledgerRecordOfCommand', () => {
  it('is CONFIRMED only once SUBMITTED, at its last update', () => {
    expect(ledgerRecordOfCommand({ status: 'SUBMITTED', suiTxDigest: 'D', updatedAt: AT })).toEqual({
      status: 'CONFIRMED',
      digest: 'D',
      confirmedAt: AT.toISOString(),
    });
  });

  it('keeps a FAILED command FAILED, with whatever digest it had', () => {
    expect(ledgerRecordOfCommand({ status: 'FAILED', suiTxDigest: 'D', updatedAt: AT })).toEqual({
      status: 'FAILED',
      digest: 'D',
      confirmedAt: null,
    });
  });

  it.each(['PENDING', 'PROCESSING', 'UNKNOWN'])('keeps %s PENDING, never claiming either outcome', (status) => {
    expect(ledgerRecordOfCommand({ status, suiTxDigest: null, updatedAt: AT })).toEqual({
      status: 'PENDING',
      digest: null,
      confirmedAt: null,
    });
  });
});

describe('ledgerRecordOfTransaction', () => {
  const chain = { digest: 'D', confirmedAt: AT };

  it('is CONFIRMED by its chain transaction, even once REVERSED', () => {
    expect(ledgerRecordOfTransaction({ transactionType: 'EARN', status: 'REVERSED' }, chain, null)).toEqual({
      status: 'CONFIRMED',
      digest: 'D',
      confirmedAt: AT.toISOString(),
    });
  });

  it('follows an earn or redemption still waiting for, or refused by, the chain', () => {
    expect(ledgerRecordOfTransaction({ transactionType: 'EARN', status: 'PENDING' }, null, null)).toMatchObject({
      status: 'PENDING',
    });
    expect(ledgerRecordOfTransaction({ transactionType: 'REDEEM', status: 'FAILED' }, null, null)).toMatchObject({
      status: 'FAILED',
    }); // Waiting for budget: queued for the chain, not refused.
    expect(ledgerRecordOfTransaction({ transactionType: 'EARN', status: 'AWAITING_BUDGET' }, null, null)).toMatchObject(
      { status: 'PENDING' },
    );
  });

  it("follows a reversal's mirror, not its own CONFIRMED status", () => {
    const reversal = { transactionType: 'REVERSAL', status: 'CONFIRMED' } as const;
    expect(
      ledgerRecordOfTransaction(reversal, null, { status: 'PROCESSING', suiTxDigest: null, updatedAt: AT }),
    ).toMatchObject({ status: 'PENDING' });
    expect(
      ledgerRecordOfTransaction(reversal, null, { status: 'FAILED', suiTxDigest: null, updatedAt: AT }),
    ).toMatchObject({ status: 'FAILED' });
    // Nothing to mirror: what it reversed never reached the chain.
    expect(ledgerRecordOfTransaction(reversal, null, null)).toBeNull();
  });

  it('has no record for what never goes to the chain', () => {
    expect(ledgerRecordOfTransaction({ transactionType: 'EXPIRY', status: 'CONFIRMED' }, null, null)).toBeNull();
    expect(ledgerRecordOfTransaction({ transactionType: 'EARN', status: 'CONFIRMED' }, null, null)).toBeNull();
  });
});
