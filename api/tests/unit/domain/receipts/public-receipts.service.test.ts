import { HttpStatus, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LoyaltyTransactionDto } from '@octap/contracts';
import type { CreditsService } from '#domain/credits/credits.service.js';
import {
  PublicReceiptsService,
  RECEIPT_MISS_WINDOW_SECONDS,
  RECEIPT_MISSES_ALLOWED,
} from '#domain/receipts/public-receipts.service.js';
import { signReceiptToken } from '#domain/receipts/receipt-links.js';
import type { LedgerRecordsRepository } from '#infra/db/repositories/ledger-records.repository.js';
import type {
  PublicReceiptsRepository,
  TransactionReceiptRow,
  VoucherReceiptRow,
} from '#infra/db/repositories/public-receipts.repository.js';
import { fakeRedis } from '../../../helpers/redis.js';
import { stub } from '../../../helpers/stub.js';

const KEY = Buffer.alloc(32, 7).toString('base64');
const TX = '11111111-2222-4333-8444-555555555555';
const SERIAL = 'SANG20-0123456789ABCDEF';
const DIGEST = '7xQmVNcPd3HsWdzEcQ6u1x2wMbF1gFJvRzZ7mU3cXsyA';
const CLAIMED = new Date('2026-12-01T00:00:00Z');
const issuer = { organizationId: 'org-1', name: 'Sáng Coffee', logoUrl: null };

function voucherRow(overrides: Partial<VoucherReceiptRow> = {}): VoucherReceiptRow {
  return {
    issuer,
    organizationEndUserId: 'member-1',
    voucherOwnershipId: 'own-1',
    status: 'AVAILABLE',
    pendingOperationId: null,
    claimedAt: CLAIMED,
    redeemedAt: null,
    expiresAt: null,
    title: 'Free drink',
    description: null,
    discountType: null,
    discountValue: null,
    creditAccountId: null,
    claimPoints: null,
    refund: null,
    ...overrides,
  } as VoucherReceiptRow;
}

function transaction(overrides: Partial<LoyaltyTransactionDto>): LoyaltyTransactionDto {
  return {
    transactionType: 'EARN',
    pointsAmount: null,
    estimatedPoints: null,
    createdAt: CLAIMED.toISOString(),
    ledger: null,
    ...overrides,
  } as LoyaltyTransactionDto;
}

function setup(
  options: {
    voucher?: VoucherReceiptRow | null;
    ledger?: unknown;
    txRow?: Partial<TransactionReceiptRow> | null;
    tx?: Partial<LoyaltyTransactionDto>;
    digest?: Awaited<ReturnType<PublicReceiptsRepository['subjectOfDigest']>>;
  } = {},
) {
  const redis = fakeRedis();
  const voucherBySerial = vi.fn(async () => (options.voucher === undefined ? voucherRow() : options.voucher));
  const transactionById = vi.fn(async () =>
    options.txRow === null
      ? null
      : { issuer, organizationEndUserId: 'member-1', creditAccountId: null, reversedType: null, ...options.txRow },
  );
  const subjectOfDigest = vi.fn(async () => options.digest ?? null);
  const service = new PublicReceiptsService(
    redis,
    stub<PublicReceiptsRepository>({ voucherBySerial, transactionById, subjectOfDigest }),
    stub<LedgerRecordsRepository>({ voucherOwnership: vi.fn(async () => options.ledger ?? null) }),
    stub<CreditsService>({ getOrganizationTransaction: vi.fn(async () => transaction(options.tx ?? {})) }),
  );
  return { service, redis, voucherBySerial, transactionById, subjectOfDigest };
}

describe('PublicReceiptsService', () => {
  beforeEach(() => vi.stubEnv('RECEIPT_LINK_KEY', KEY));
  afterEach(() => vi.unstubAllEnvs());

  describe('looking up', () => {
    it('refuses a malformed serial without reading the database, and counts the miss once with a window', async () => {
      const { service, redis, voucherBySerial } = setup();
      await expect(service.voucher('ip', 'not a serial')).rejects.toBeInstanceOf(NotFoundException);
      await expect(service.voucher('ip', 'nope')).rejects.toBeInstanceOf(NotFoundException);
      expect(voucherBySerial).not.toHaveBeenCalled();
      expect(redis.store.get('receipt-misses:ip')).toBe('2');
      expect(redis.ttls.get('receipt-misses:ip')).toBe(RECEIPT_MISS_WINDOW_SECONDS);
    });

    it('answers an unknown serial exactly like a malformed one', async () => {
      const { service } = setup({ voucher: null });
      await expect(service.voucher('ip', SERIAL)).rejects.toThrow('No receipt matches this link');
    });

    it('refuses a bare transaction id and a forged signature without reading the database', async () => {
      const { service, transactionById } = setup();
      const forged = `${TX}.${'A'.repeat(22)}`;
      await expect(service.transaction('ip', TX)).rejects.toBeInstanceOf(NotFoundException);
      await expect(service.transaction('ip', forged)).rejects.toBeInstanceOf(NotFoundException);
      expect(transactionById).not.toHaveBeenCalled();
    });

    it('counts a well-signed link to a transaction that no longer exists as a miss', async () => {
      const { service, redis } = setup({ txRow: null });
      await expect(service.transaction('ip', signReceiptToken(TX))).rejects.toBeInstanceOf(NotFoundException);
      expect(redis.store.get('receipt-misses:ip')).toBe('1');
    });

    it('locks a client out after too many misses, even for a real receipt', async () => {
      const { service, redis } = setup();
      redis.store.set('receipt-misses:ip', String(RECEIPT_MISSES_ALLOWED));
      await expect(service.voucher('ip', SERIAL)).rejects.toMatchObject({ status: HttpStatus.TOO_MANY_REQUESTS });
      await expect(service.voucher('other', SERIAL)).resolves.toMatchObject({ kind: 'VOUCHER' });
    });

    it('fails closed when the miss counter is unreachable', async () => {
      const { service, redis } = setup();
      redis.get = vi.fn(async () => {
        throw new Error('down');
      }) as typeof redis.get;
      await expect(service.voucher('ip', SERIAL)).rejects.toBeInstanceOf(ServiceUnavailableException);
    });

    it('fails closed when a miss cannot be counted', async () => {
      const { service, redis } = setup({ voucher: null });
      redis.incr = vi.fn(async () => {
        throw 'down';
      }) as typeof redis.incr;
      await expect(service.voucher('ip', SERIAL)).rejects.toBeInstanceOf(ServiceUnavailableException);
    });

    it('is unavailable, not open, without a link key', async () => {
      const { service } = setup();
      vi.stubEnv('RECEIPT_LINK_KEY', '');
      await expect(service.transaction('ip', `${TX}.${'A'.repeat(22)}`)).rejects.toBeInstanceOf(
        ServiceUnavailableException,
      );
    });
  });

  describe('voucher receipts', () => {
    it.each([
      // A claim or grant the chain has not confirmed yet.
      ['RESERVED', 'claim-1', null, 'ISSUING'],
      // A use the customer signed that the chain has not confirmed yet.
      ['AVAILABLE', 'use-1', null, 'IN_USE'],
      ['REDEEMED', null, null, 'USED'],
      ['EXPIRED', null, null, 'EXPIRED'],
      ['AVAILABLE', null, new Date('2020-01-01T00:00:00Z'), 'EXPIRED'],
      ['AVAILABLE', null, new Date('2999-01-01T00:00:00Z'), 'AVAILABLE'],
    ] as const)(
      'shows a %s voucher (settling %s, ends %s) as %s',
      async (status, pendingOperationId, expiresAt, shown) => {
        const { service } = setup({ voucher: voucherRow({ status, pendingOperationId, expiresAt }) });
        const receipt = await service.voucher('ip', SERIAL.toLowerCase());
        expect(receipt.voucher.status).toBe(shown);
      },
    );

    it('shows a gift, its value and a use the chain has not confirmed yet', async () => {
      const updatedAt = new Date('2026-12-02T00:00:00Z');
      const { service } = setup({
        voucher: voucherRow({
          status: 'AVAILABLE',
          pendingOperationId: 'use-1',
          discountType: 'FIXED_AMOUNT',
          discountValue: '50000',
        }),
        ledger: { suiTermsId: '0xterms', grant: null, use: { status: 'QUEUED', suiTxDigest: null, updatedAt } },
      });
      const receipt = await service.voucher('ip', SERIAL);
      expect(receipt.voucher).toMatchObject({ discountValue: 50000, termsObjectId: '0xterms' });
      expect(receipt.steps).toEqual([
        {
          kind: 'VOUCHER_GRANTED',
          points: null,
          signedBy: 'OCTAP_FOR_BUSINESS',
          at: CLAIMED.toISOString(),
          ledger: null,
        },
        {
          kind: 'VOUCHER_USED',
          points: null,
          signedBy: 'CUSTOMER',
          at: updatedAt.toISOString(),
          ledger: { status: 'PENDING', digest: null, confirmedAt: null },
        },
      ]);
    });

    it('shows no use for a voucher whose last use ended without landing', async () => {
      const updatedAt = new Date('2026-12-02T00:00:00Z');
      const { service } = setup({
        voucher: voucherRow({ status: 'AVAILABLE', pendingOperationId: null }),
        ledger: { suiTermsId: '0xterms', grant: null, use: { status: 'FAILED', suiTxDigest: null, updatedAt } },
      });
      const receipt = await service.voucher('ip', SERIAL);
      expect(receipt.voucher.status).toBe('AVAILABLE');
      expect(receipt.steps.map((step) => step.kind)).toEqual(['VOUCHER_GRANTED']);
    });

    it('shows a paid voucher cancelled with its points given back, each with its chain record', async () => {
      const confirmedAt = new Date('2026-12-01T00:01:00Z');
      const refundedAt = new Date('2026-12-03T00:00:00Z');
      const { service } = setup({
        voucher: voucherRow({ status: 'CANCELLED', claimPoints: 200, refund: { points: -200, createdAt: refundedAt } }),
        ledger: {
          suiTermsId: null,
          claim: { transactionType: 'REDEEM', status: 'CONFIRMED', digest: 'CLAIM', confirmedAt },
          refund: { transactionType: 'REVERSAL', status: 'CONFIRMED', digest: null, confirmedAt: null, mirror: null },
        },
      });
      const receipt = await service.voucher('ip', SERIAL);
      expect(receipt.steps).toEqual([
        {
          kind: 'VOUCHER_CLAIMED',
          points: 200,
          signedBy: 'CUSTOMER',
          at: CLAIMED.toISOString(),
          ledger: { status: 'CONFIRMED', digest: 'CLAIM', confirmedAt: confirmedAt.toISOString() },
        },
        {
          kind: 'VOUCHER_CANCELLED',
          points: 200,
          signedBy: 'OCTAP_FOR_BUSINESS',
          at: refundedAt.toISOString(),
          ledger: null,
        },
      ]);
    });

    it('shows a cancelled gift with no points given back', async () => {
      const { service } = setup({ voucher: voucherRow({ status: 'CANCELLED' }) });
      const receipt = await service.voucher('ip', SERIAL);
      expect(receipt.steps.at(-1)).toEqual({
        kind: 'VOUCHER_CANCELLED',
        points: null,
        signedBy: 'OCTAP_FOR_BUSINESS',
        at: CLAIMED.toISOString(),
        ledger: null,
      });
    });
  });

  describe('transaction receipts', () => {
    it.each([
      [{ transactionType: 'REDEEM', pointsAmount: -300 }, null, 'POINTS_SPENT', 'CUSTOMER', 300],
      [{ transactionType: 'EXPIRY', pointsAmount: -50 }, null, 'POINTS_EXPIRED', null, 50],
      [{ transactionType: 'ADJUSTMENT', pointsAmount: 20 }, null, 'POINTS_ADJUSTED', 'OCTAP_FOR_BUSINESS', 20],
      [{ transactionType: 'REVERSAL', pointsAmount: 300 }, 'REDEEM', 'POINTS_RETURNED', 'OCTAP_FOR_BUSINESS', 300],
      [{ transactionType: 'REVERSAL', pointsAmount: -400 }, 'EARN', 'POINTS_TAKEN_BACK', 'OCTAP_FOR_BUSINESS', 400],
      [{ transactionType: 'EARN', estimatedPoints: 40 }, null, 'POINTS_EARNED', 'OCTAP_FOR_BUSINESS', 40],
      [{ transactionType: 'EARN' }, null, 'POINTS_EARNED', 'OCTAP_FOR_BUSINESS', null],
    ] as const)('shows %o (reversing %s) as %s signed by %s', async (tx, reversedType, kind, signedBy, points) => {
      const { service } = setup({ tx, txRow: { reversedType } });
      const receipt = await service.transaction('ip', signReceiptToken(TX.toUpperCase()));
      expect(receipt.step).toMatchObject({ kind, signedBy, points });
      expect(receipt.chain.network).toBe('testnet');
    });

    it('names the network the deployment runs on', async () => {
      vi.stubEnv('SUI_NETWORK', 'mainnet');
      const { service } = setup();
      const receipt = await service.transaction('ip', signReceiptToken(TX));
      expect(receipt.chain.network).toBe('mainnet');
    });
  });

  describe('receipts by Sui digest', () => {
    it('opens the voucher a digest issued, used or paid for', async () => {
      const { service, subjectOfDigest, voucherBySerial } = setup({ digest: { kind: 'voucher', serialCode: SERIAL } });
      const receipt = await service.chain('ip', ` ${DIGEST} `);
      expect(subjectOfDigest).toHaveBeenCalledWith(DIGEST);
      expect(voucherBySerial).toHaveBeenCalledWith(SERIAL);
      expect(receipt).toMatchObject({ kind: 'VOUCHER', voucher: { title: 'Free drink' } });
    });

    it('opens the points change a digest records, with no signed link', async () => {
      const { service, transactionById } = setup({
        digest: { kind: 'transaction', transactionId: TX },
        tx: { transactionType: 'EARN', pointsAmount: 40 },
      });
      const receipt = await service.chain('ip', DIGEST);
      expect(transactionById).toHaveBeenCalledWith(TX);
      expect(receipt).toMatchObject({ kind: 'TRANSACTION', step: { kind: 'POINTS_EARNED', points: 40 } });
    });

    it('refuses what is not a digest without reading the database, and counts it as a miss', async () => {
      const { service, redis, subjectOfDigest } = setup();
      for (const value of ['', 'not a digest', '0OIl'.repeat(11), `${DIGEST}/../x`])
        await expect(service.chain('ip', value)).rejects.toBeInstanceOf(NotFoundException);
      expect(subjectOfDigest).not.toHaveBeenCalled();
      expect(redis.store.get('receipt-misses:ip')).toBe('4');
    });

    it('answers a digest OctaP never sent like a malformed one, and one whose record is gone too', async () => {
      await expect(setup().service.chain('ip', DIGEST)).rejects.toThrow('No receipt matches this link');
      const gone = setup({ digest: { kind: 'voucher', serialCode: SERIAL }, voucher: null });
      await expect(gone.service.chain('ip', DIGEST)).rejects.toBeInstanceOf(NotFoundException);
      expect(gone.redis.store.get('receipt-misses:ip')).toBe('1');
    });

    it('locks a client out after too many misses', async () => {
      const { service, redis } = setup({ digest: { kind: 'voucher', serialCode: SERIAL } });
      redis.store.set('receipt-misses:ip', String(RECEIPT_MISSES_ALLOWED));
      await expect(service.chain('ip', DIGEST)).rejects.toMatchObject({ status: HttpStatus.TOO_MANY_REQUESTS });
    });
  });
});
