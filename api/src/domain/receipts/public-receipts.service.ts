import {
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import type { Redis } from 'ioredis';
import type {
  LoyaltyTransactionDto,
  LoyaltyTxType,
  ReceiptChain,
  ReceiptIssuer,
  ReceiptSigner,
  ReceiptStep,
  ReceiptStepKind,
  ReceiptVoucherStatus,
  TransactionReceipt,
  VoucherReceipt,
} from '@octap/contracts';
import { CreditsService } from '#domain/credits/credits.service.js';
import { ledgerRecordOfCommand, ledgerRecordOfTransaction } from '#domain/credits/ledger-record.js';
import { REDIS_CLIENT } from '#infra/cache/redis.provider.js';
import { LedgerRecordsRepository } from '#infra/db/repositories/ledger-records.repository.js';
import {
  PublicReceiptsRepository,
  type ReceiptIssuerRow,
  type VoucherReceiptRow,
} from '#infra/db/repositories/public-receipts.repository.js';
import { transactionIdOfReceiptToken } from './receipt-links.js';

/** A voucher's serial: its code, a hyphen, 16 random hex digits (`RewardsRepository`). */
const SERIAL = /^[A-Z0-9_-]{1,100}-[0-9A-F]{16}$/;

/** A Sui transaction digest: 32 bytes in base58. */
const DIGEST = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

/** Lookups that found nothing, per client, before it is refused for a while. */
export const RECEIPT_MISSES_ALLOWED = 20;
export const RECEIPT_MISS_WINDOW_SECONDS = 600;

const NOT_FOUND = 'No receipt matches this link';

/**
 * Public receipts (no sign-in): one voucher by its serial, one points change by a signed link, or
 * either by the Sui digest that records it (`/verify/<digest>` on the member portal).
 * Only what the receipt page shows leaves here. The chain details it carries are public on Sui
 * already, and the page checks them there itself.
 *
 * Besides the per-address limit on every public route, a client that keeps missing is locked out
 * for a while, so serials can't be guessed by volume.
 */
/** The Sui network the public record lives on, as receipts and the member portal name it. */
export const ledgerNetwork = (): ReceiptChain['network'] =>
  process.env.SUI_NETWORK === 'mainnet' ? 'mainnet' : 'testnet';

@Injectable()
export class PublicReceiptsService {
  private readonly logger = new Logger(PublicReceiptsService.name);
  private readonly network = ledgerNetwork();

  constructor(
    @Inject(REDIS_CLIENT) private readonly redis: Redis,
    private readonly receipts: PublicReceiptsRepository,
    private readonly ledgerRecords: LedgerRecordsRepository,
    private readonly credits: CreditsService,
  ) {}

  async voucher(client: string, serialCode: string): Promise<VoucherReceipt> {
    await this.refuseLockedOut(client);
    const serial = serialCode.trim().toUpperCase();
    const receipt = SERIAL.test(serial) ? await this.voucherReceipt(serial) : null;
    return receipt ?? this.miss(client);
  }

  async transaction(client: string, token: string): Promise<TransactionReceipt> {
    await this.refuseLockedOut(client);
    const transactionId = transactionIdOfReceiptToken(token);
    const receipt = transactionId ? await this.transactionReceipt(transactionId) : null;
    return receipt ?? this.miss(client);
  }

  /**
   * The receipt of whatever a Sui digest records: the voucher it issued, used or paid for, or the
   * points change. A digest is public on the chain, so this opens a receipt to anyone who reads one
   * there; misses count like a serial's.
   */
  async chain(client: string, digest: string): Promise<VoucherReceipt | TransactionReceipt> {
    await this.refuseLockedOut(client);
    const value = digest.trim();
    const subject = DIGEST.test(value) ? await this.receipts.subjectOfDigest(value) : null;
    const receipt = !subject
      ? null
      : subject.kind === 'voucher'
        ? await this.voucherReceipt(subject.serialCode)
        : await this.transactionReceipt(subject.transactionId);
    return receipt ?? this.miss(client);
  }

  private async voucherReceipt(serial: string): Promise<VoucherReceipt | null> {
    const row = await this.receipts.voucherBySerial(serial);
    if (!row) return null;
    const ledger = await this.ledgerRecords.voucherOwnership(
      row.issuer.organizationId,
      row.organizationEndUserId,
      row.voucherOwnershipId,
    );
    return {
      kind: 'VOUCHER',
      issuer: issuerOf(row.issuer),
      chain: { network: this.network, creditAccountId: row.creditAccountId },
      voucher: {
        title: row.title,
        description: row.description,
        discountType: row.discountType,
        discountValue: row.discountValue === null ? null : Number(row.discountValue),
        status: voucherStatusOf(row),
        expiresAt: row.expiresAt?.toISOString() ?? null,
        termsObjectId: ledger?.suiTermsId ?? null,
      },
      steps: voucherSteps(row, ledger),
    };
  }

  private async transactionReceipt(transactionId: string): Promise<TransactionReceipt | null> {
    const row = await this.receipts.transactionById(transactionId);
    if (!row) return null;
    const transaction = await this.credits.getOrganizationTransaction(row.issuer.organizationId, transactionId);
    return {
      kind: 'TRANSACTION',
      issuer: issuerOf(row.issuer),
      chain: { network: this.network, creditAccountId: row.creditAccountId },
      transactionType: transaction.transactionType,
      step: transactionStep(transaction, row.reversedType),
    };
  }

  private async refuseLockedOut(client: string): Promise<void> {
    const misses = await this.counter(() => this.redis.get(missKey(client)));
    if (Number(misses ?? 0) >= RECEIPT_MISSES_ALLOWED) {
      throw new HttpException(
        'Too many receipt links that match nothing; try again later',
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
  }

  private async miss(client: string): Promise<never> {
    await this.counter(async () => {
      const key = missKey(client);
      const count = await this.redis.incr(key);
      if (count === 1) await this.redis.expire(key, RECEIPT_MISS_WINDOW_SECONDS);
      return count;
    });
    throw new NotFoundException(NOT_FOUND);
  }

  /** Fails closed, like the public rate limit: no counting means no lookups. */
  private async counter<T>(work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (error) {
      this.logger.error(`receipt lookup limit unavailable: ${error instanceof Error ? error.message : String(error)}`);
      throw new ServiceUnavailableException('Receipts are not available right now');
    }
  }
}

function missKey(client: string): string {
  return `receipt-misses:${client}`;
}

function issuerOf(row: ReceiptIssuerRow): ReceiptIssuer {
  // Verified only once the business's identity check (KYB) reports it; it doesn't exist yet.
  return { name: row.name, logoUrl: row.logoUrl, verifiedBusiness: false };
}

/**
 * What the customer sees of a voucher's state: one rule for receipts and the member portal. A
 * RESERVED copy is a claim or grant the chain has not confirmed; an AVAILABLE one with a command
 * still settling it is a use the customer signed that the chain has not confirmed.
 */
export function voucherStatusOf(
  row: Pick<VoucherReceiptRow, 'status' | 'expiresAt' | 'pendingOperationId'>,
): ReceiptVoucherStatus {
  switch (row.status) {
    case 'RESERVED':
      return 'ISSUING';
    case 'REDEEMED':
      return 'USED';
    case 'EXPIRED':
    case 'CANCELLED':
      return row.status;
    case 'AVAILABLE':
      if (row.pendingOperationId) return 'IN_USE';
      return row.expiresAt && row.expiresAt.getTime() <= Date.now() ? 'EXPIRED' : 'AVAILABLE';
  }
}

type VoucherLedger = Awaited<ReturnType<LedgerRecordsRepository['voucherOwnership']>>;

/**
 * Issued (claimed with the customer's signature, or granted by OctaP for the business), used (only
 * the customer can sign a use) and cancelled (OctaP, giving a paid voucher's points back).
 */
function voucherSteps(row: VoucherReceiptRow, ledger: VoucherLedger): ReceiptStep[] {
  const steps: ReceiptStep[] = [];
  const paid = row.claimPoints !== null;
  steps.push(
    paid
      ? {
          kind: 'VOUCHER_CLAIMED',
          points: row.claimPoints,
          signedBy: 'CUSTOMER',
          at: row.claimedAt.toISOString(),
          ledger: ledger?.claim ? ledgerRecordOfTransaction(ledger.claim, chainOf(ledger.claim), null) : null,
        }
      : {
          kind: 'VOUCHER_GRANTED',
          points: null,
          signedBy: 'OCTAP_FOR_BUSINESS',
          at: row.claimedAt.toISOString(),
          ledger: ledger?.grant ? ledgerRecordOfCommand(ledger.grant) : null,
        },
  );
  // Used, or a use on its way: the latest use command is the one settling this copy.
  if (ledger?.use && (row.status === 'REDEEMED' || (row.status === 'AVAILABLE' && row.pendingOperationId))) {
    steps.push({
      kind: 'VOUCHER_USED',
      points: null,
      signedBy: 'CUSTOMER',
      at: (row.redeemedAt ?? ledger.use.updatedAt).toISOString(),
      ledger: ledgerRecordOfCommand(ledger.use),
    });
  }
  if (row.status === 'CANCELLED') {
    const refund = ledger?.refund ?? null;
    steps.push({
      kind: 'VOUCHER_CANCELLED',
      points: row.refund ? Math.abs(row.refund.points ?? 0) || null : null,
      signedBy: 'OCTAP_FOR_BUSINESS',
      at: (row.refund?.createdAt ?? row.claimedAt).toISOString(),
      ledger: refund ? ledgerRecordOfTransaction(refund, chainOf(refund), refund.mirror) : null,
    });
  }
  return steps;
}

function chainOf(row: { digest: string | null; confirmedAt: Date | null }) {
  return row.digest ? { digest: row.digest, confirmedAt: row.confirmedAt } : null;
}

const STEP_OF_TYPE: Record<Exclude<LoyaltyTxType, 'REVERSAL'>, [ReceiptStepKind, ReceiptSigner | null]> = {
  // Earning is recorded by OctaP for the business; a redemption only the customer's key can sign.
  EARN: ['POINTS_EARNED', 'OCTAP_FOR_BUSINESS'],
  REDEEM: ['POINTS_SPENT', 'CUSTOMER'],
  // The chain applies an expiry by its own clock: nobody signs it.
  EXPIRY: ['POINTS_EXPIRED', null],
  TRANSFER: ['POINTS_ADJUSTED', 'OCTAP_FOR_BUSINESS'],
  ADJUSTMENT: ['POINTS_ADJUSTED', 'OCTAP_FOR_BUSINESS'],
};

/** One points change as a receipt step: one rule for receipts and the member portal's history. */
export function transactionStep(transaction: LoyaltyTransactionDto, reversedType: LoyaltyTxType | null): ReceiptStep {
  const [kind, signedBy]: [ReceiptStepKind, ReceiptSigner | null] =
    transaction.transactionType === 'REVERSAL'
      ? [reversedType === 'EARN' ? 'POINTS_TAKEN_BACK' : 'POINTS_RETURNED', 'OCTAP_FOR_BUSINESS']
      : STEP_OF_TYPE[transaction.transactionType];
  return {
    kind,
    // An earn still on its way has only its estimate.
    points: pointsOf(transaction.pointsAmount ?? transaction.estimatedPoints ?? null),
    signedBy,
    at: transaction.createdAt,
    ledger: transaction.ledger,
  };
}

function pointsOf(amount: number | null): number | null {
  return amount === null ? null : Math.abs(amount);
}
