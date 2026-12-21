import { describe, expect, it } from 'vitest';
import {
  ledgerRecordOfCommand,
  ledgerRecordOfTransaction,
  timelineOf,
  waitingOfCommand,
} from '#domain/credits/ledger-record.js';
import { awaitingUntil, CANCELLED_BY, insufficientPoints } from '#infra/db/repositories/credits.repository.js';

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

  it.each([
    ['PENDING', 'QUEUED'],
    ['PROCESSING', 'SENT'],
    ['UNKNOWN', 'CHECKING'],
  ])('keeps %s PENDING, never claiming either outcome, and says it is %s', (status, reason) => {
    expect(ledgerRecordOfCommand({ status, suiTxDigest: null, updatedAt: AT })).toEqual({
      status: 'PENDING',
      digest: null,
      confirmedAt: null,
      waiting: { reason, since: AT.toISOString() },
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

describe('what a pending write waits for', () => {
  const MIN = 60_000;

  it('says a checkout redemption, a paid claim or a voucher use waits for the customer, until when', () => {
    for (const commandType of ['CREDIT_POS_REDEEM_RESERVE', 'VOUCHER_CLAIM_RESERVE', 'VOUCHER_USE_RESERVE'])
      expect(
        waitingOfCommand({ status: 'PENDING', suiTxDigest: null, updatedAt: AT, createdAt: AT, commandType }),
      ).toEqual({
        reason: 'CUSTOMER',
        since: AT.toISOString(),
        // The bytes the customer signs are kept 10 minutes; the hold goes 30 minutes after its last change.
        confirmBy: new Date(AT.getTime() + 10 * MIN).toISOString(),
        releasableFrom: new Date(AT.getTime() + 30 * MIN).toISOString(),
      });
  });

  it('says a customer-signed command with a digest was sent: the customer confirmed', () => {
    expect(
      waitingOfCommand({
        status: 'PENDING',
        suiTxDigest: 'D',
        updatedAt: AT,
        createdAt: AT,
        commandType: 'CREDIT_POS_REDEEM_RESERVE',
      }),
    ).toEqual({ reason: 'SENT', since: AT.toISOString() });
  });

  it('says nothing of a settled command', () => {
    for (const status of ['SUBMITTED', 'FAILED'])
      expect(waitingOfCommand({ status, suiTxDigest: 'D', updatedAt: AT })).toBeNull();
  });

  it('reads a pending earn or redemption from its command, and an earn waiting for budget from its creation', () => {
    const command = {
      status: 'PENDING',
      suiTxDigest: null,
      updatedAt: AT,
      createdAt: AT,
      commandType: 'CREDIT_POS_REDEEM_RESERVE',
    };
    expect(
      ledgerRecordOfTransaction({ transactionType: 'REDEEM', status: 'PENDING', createdAt: AT }, null, null, command),
    ).toMatchObject({ status: 'PENDING', digest: null, waiting: { reason: 'CUSTOMER' } });

    const waiting = ledgerRecordOfTransaction(
      { transactionType: 'EARN', status: 'AWAITING_BUDGET', createdAt: AT },
      null,
      null,
      { status: 'AWAITING_BUDGET', suiTxDigest: null, updatedAt: new Date(AT.getTime() + MIN) },
    );
    expect(waiting).toEqual({
      status: 'PENDING',
      digest: null,
      confirmedAt: null,
      waiting: {
        reason: 'BUDGET',
        since: new Date(AT.getTime() + MIN).toISOString(),
        until: awaitingUntil(AT).toISOString(),
      },
    });

    // Without its command OctaP can't say, and claims nothing.
    expect(
      ledgerRecordOfTransaction({ transactionType: 'EARN', status: 'PENDING', createdAt: AT }, null, null),
    ).toEqual({ status: 'PENDING', digest: null, confirmedAt: null, waiting: null });
  });
});

describe('insufficientPoints', () => {
  it('keeps its start, and names the points a redemption not finished yet holds', () => {
    expect(insufficientPoints(60, 40, 0)).toBe('Insufficient points: required 60, available 40');
    expect(insufficientPoints(60, 40, 50)).toBe(
      "Insufficient points: required 60, available 40; 50 more are held by a redemption not finished yet (released if it isn't confirmed)",
    );
  });
});

describe('timelineOf (Trace phase 2)', () => {
  const at = (iso: string) => new Date(iso);
  const confirmed = { status: 'CONFIRMED', digest: 'D', confirmedAt: '2026-12-21T10:05:00.000Z' } as const;

  it('lists a confirmed checkout redemption from the hold to the chain, oldest first', () => {
    expect(
      timelineOf({
        transaction: { createdAt: at('2026-12-21T10:00:00Z'), status: 'CONFIRMED', failureCode: null },
        command: {
          status: 'SUBMITTED',
          suiTxDigest: 'D',
          updatedAt: at('2026-12-21T10:05:00Z'),
          commandType: 'CREDIT_POS_REDEEM_RESERVE',
          customerAskedAt: at('2026-12-21T10:00:30Z'),
          digestRecordedAt: at('2026-12-21T10:01:00Z'),
        },
        record: confirmed,
      }),
    ).toEqual([
      { kind: 'HELD', at: '2026-12-21T10:00:00.000Z' },
      { kind: 'ASKED', at: '2026-12-21T10:00:30.000Z' },
      { kind: 'SIGNED', at: '2026-12-21T10:01:00.000Z' },
      { kind: 'CONFIRMED', at: '2026-12-21T10:05:00.000Z' },
    ]);
  });

  it('never shows it sent after it was verified, when the indexer learned the digest as it confirmed', () => {
    const timeline = timelineOf({
      transaction: { createdAt: at('2026-12-21T10:00:00Z'), status: 'CONFIRMED', failureCode: null },
      command: {
        status: 'SUBMITTED',
        suiTxDigest: 'D',
        updatedAt: at('2026-12-21T10:05:00Z'),
        commandType: 'CREDIT_EARN_CHAIN_SUBMIT',
        digestRecordedAt: at('2026-12-21T10:05:00.005Z'),
      },
      record: confirmed,
    });
    expect(timeline).toEqual([
      { kind: 'ACCEPTED', at: '2026-12-21T10:00:00.000Z' },
      { kind: 'SENT', at: '2026-12-21T10:05:00.000Z' },
      { kind: 'CONFIRMED', at: '2026-12-21T10:05:00.000Z' },
    ]);
  });

  it('ends a hold the customer never confirmed with RELEASED, and a cancelled one with CANCELLED', () => {
    const held = {
      status: 'FAILED',
      suiTxDigest: null,
      updatedAt: at('2026-12-21T10:31:00Z'),
      commandType: 'CREDIT_POS_REDEEM_RESERVE',
      customerAskedAt: at('2026-12-21T10:00:30Z'),
    };
    const failed = (failureCode: 'NOT_SIGNED' | 'CANCELLED') =>
      timelineOf({
        transaction: {
          createdAt: at('2026-12-21T10:00:00Z'),
          updatedAt: at('2026-12-21T10:31:00Z'),
          status: 'FAILED',
          failureCode,
        },
        command: held,
        record: { status: 'FAILED', digest: null, confirmedAt: null },
      }).map((moment) => moment.kind);
    expect(failed('NOT_SIGNED')).toEqual(['HELD', 'ASKED', 'RELEASED']);
    expect(failed('CANCELLED')).toEqual(['HELD', 'ASKED', 'CANCELLED']);
  });

  it('says ACCEPTED and SENT for a write OctaP sends itself, and leaves out a time it never kept', () => {
    expect(
      timelineOf({
        transaction: { createdAt: at('2026-12-21T09:00:00Z'), status: 'CONFIRMED', failureCode: null },
        // Kept before these times existed: no digest time.
        command: {
          status: 'SUBMITTED',
          suiTxDigest: 'D',
          updatedAt: at('2026-12-21T09:00:04Z'),
          commandType: 'CREDIT_EARN_CHAIN_SUBMIT',
        },
        record: { ...confirmed, confirmedAt: '2026-12-21T09:00:04.000Z' },
      }).map((moment) => moment.kind),
    ).toEqual(['ACCEPTED', 'CONFIRMED']);
  });

  it('tells a cancelled voucher use from one released unsigned', () => {
    const use = (errorMessage: string) =>
      timelineOf({
        command: {
          status: 'FAILED',
          suiTxDigest: null,
          updatedAt: at('2026-12-21T10:10:00Z'),
          createdAt: at('2026-12-21T10:00:00Z'),
          commandType: 'VOUCHER_USE_RESERVE',
          errorMessage,
        },
        record: { status: 'FAILED', digest: null, confirmedAt: null },
      }).map((moment) => moment.kind);
    expect(use(CANCELLED_BY.BUSINESS)).toEqual(['HELD', 'CANCELLED']);
    expect(use(CANCELLED_BY.CUSTOMER)).toEqual(['HELD', 'CANCELLED']);
    expect(use('no transaction was ever sent for this command')).toEqual(['HELD', 'RELEASED']);
  });

  it('says a write OctaP sends itself FAILED, never RELEASED, when it fails before sending', () => {
    expect(
      timelineOf({
        command: {
          status: 'FAILED',
          suiTxDigest: null,
          updatedAt: at('2026-12-21T10:00:02Z'),
          createdAt: at('2026-12-21T10:00:00Z'),
          commandType: 'VOUCHER_GRANT',
          errorMessage: 'InsufficientGas while resolving',
        },
        record: { status: 'FAILED', digest: null, confirmedAt: null },
      }).map((moment) => moment.kind),
    ).toEqual(['ACCEPTED', 'FAILED']);
  });

  it("says who cancelled a hold: the business or the customer in OctaP's box", () => {
    const cancelled = (errorMessage: string) =>
      timelineOf({
        transaction: {
          createdAt: at('2026-12-21T10:00:00Z'),
          updatedAt: at('2026-12-21T10:00:40Z'),
          status: 'FAILED',
          failureCode: 'CANCELLED',
        },
        command: {
          status: 'FAILED',
          suiTxDigest: null,
          updatedAt: at('2026-12-21T10:00:40Z'),
          commandType: 'CREDIT_POS_REDEEM_RESERVE',
          customerAskedAt: at('2026-12-21T10:00:20Z'),
          errorMessage,
        },
        record: { status: 'FAILED', digest: null, confirmedAt: null },
      }).at(-1);
    expect(cancelled(CANCELLED_BY.CUSTOMER)).toEqual({
      kind: 'CANCELLED',
      at: '2026-12-21T10:00:40.000Z',
      by: 'CUSTOMER',
    });
    expect(cancelled(CANCELLED_BY.BUSINESS)).toMatchObject({ kind: 'CANCELLED', by: 'BUSINESS' });
  });

  it('has no timeline for a write with no chain side', () => {
    expect(
      timelineOf({
        transaction: { createdAt: at('2026-12-21T09:00:00Z'), status: 'CONFIRMED' },
        command: null,
        record: null,
      }),
    ).toEqual([]);
  });
});
