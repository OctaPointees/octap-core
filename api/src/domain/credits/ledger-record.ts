import type { LedgerRecord, LoyaltyTxStatus, LoyaltyTxType } from '@octap/contracts';

/** A durable command's columns that say how far its chain write got. */
export interface CommandProgress {
  status: string;
  suiTxDigest: string | null;
  updatedAt: Date;
  /** Set once when it became SUBMITTED; `updatedAt` stands in where it is not read. */
  confirmedAt?: Date | null;
}

/** A `blockchain_transactions` row: written only once the chain has confirmed the transaction. */
export interface ConfirmedChainTransaction {
  digest: string;
  confirmedAt: Date | null;
}

/**
 * A durable command as a ledger record. SUBMITTED is only ever set once the chain executed the
 * transaction (the worker saw its effects succeed, or the indexer saw its event), so it is the one
 * status that proves anything; `confirmedAt` is when OctaP learned that. UNKNOWN is still being
 * checked, so it stays PENDING rather than claim either outcome.
 */
export function ledgerRecordOfCommand(command: CommandProgress): LedgerRecord {
  if (command.status === 'SUBMITTED')
    return {
      status: 'CONFIRMED',
      digest: command.suiTxDigest,
      confirmedAt: (command.confirmedAt ?? command.updatedAt).toISOString(),
    };
  if (command.status === 'FAILED') return { status: 'FAILED', digest: command.suiTxDigest, confirmedAt: null };
  return { status: 'PENDING', digest: command.suiTxDigest, confirmedAt: null };
}

/** A confirmed chain transaction as a ledger record. */
export function ledgerRecordOfChainTransaction(chain: ConfirmedChainTransaction): LedgerRecord {
  return { status: 'CONFIRMED', digest: chain.digest, confirmedAt: chain.confirmedAt?.toISOString() ?? null };
}

/**
 * Where a loyalty transaction's chain write stands.
 *
 * - A linked chain transaction is the proof: CONFIRMED, whatever happened to the row since (a
 *   REVERSED earn or redemption did land).
 * - A reversal is CONFIRMED in OctaP at once and mirrored on the chain afterwards (OCT-50), so its
 *   mirror command decides; without one, what it reversed never reached the chain either.
 * - An earn or a redemption waits for the chain while PENDING (an earn waiting for budget too: it is
 *   queued, not refused), and a FAILED one never landed.
 * - Anything else never goes to the chain: an expiry is applied by the chain's own clock.
 */
export function ledgerRecordOfTransaction(
  transaction: { transactionType: LoyaltyTxType; status: LoyaltyTxStatus },
  chain: ConfirmedChainTransaction | null,
  reversalMirror: CommandProgress | null,
): LedgerRecord | null {
  if (chain) return ledgerRecordOfChainTransaction(chain);
  if (transaction.transactionType === 'REVERSAL') return reversalMirror && ledgerRecordOfCommand(reversalMirror);
  if (transaction.transactionType === 'EARN' || transaction.transactionType === 'REDEEM') {
    if (transaction.status === 'PENDING' || transaction.status === 'AWAITING_BUDGET')
      return { status: 'PENDING', digest: null, confirmedAt: null };
    if (transaction.status === 'FAILED') return { status: 'FAILED', digest: null, confirmedAt: null };
  }
  return null;
}
