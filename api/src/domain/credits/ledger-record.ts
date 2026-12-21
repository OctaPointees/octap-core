import type {
  CancelledBy,
  LedgerRecord,
  LedgerWaiting,
  LoyaltyTxStatus,
  LoyaltyTxType,
  TraceMoment,
  TraceMomentKind,
  TransactionFailureCode,
} from '@octap/contracts';
import {
  ABANDONED_POS_HOLD_GRACE_MS,
  awaitingUntil,
  cancelledByOf,
  CUSTOMER_REDEEM_COMMAND_TYPES,
} from '#infra/db/repositories/credits.repository.js';
import { VOUCHER_USE_COMMAND_TYPE } from '#infra/db/repositories/rewards.repository.js';
import { RESERVE_TTL_SECONDS } from './pos-redemption.service.js';

/** A durable command's columns that say how far its chain write got. */
export interface CommandProgress {
  status: string;
  suiTxDigest: string | null;
  updatedAt: Date;
  /** Set once when it became SUBMITTED; `updatedAt` stands in where it is not read. */
  confirmedAt?: Date | null;
  /** Read where a PENDING write should say what it waits for (`LedgerRecord.waiting`). */
  commandType?: string | null;
  createdAt?: Date | null;
  /** When the customer was shown it, and when its digest was recorded (the trace's timeline). */
  customerAskedAt?: Date | null;
  digestRecordedAt?: Date | null;
  errorMessage?: string | null;
}

/** Commands that wait for the customer to confirm in OctaP's box before anything is sent. */
const CUSTOMER_SIGNED: readonly string[] = [...CUSTOMER_REDEEM_COMMAND_TYPES, VOUCHER_USE_COMMAND_TYPE];

/**
 * What a write still on its way to the chain waits for, read from its command. Null when the
 * command isn't known or is settled.
 *
 * A customer-signed command stays PENDING with no digest until the customer confirms (the store's
 * finalize records the digest first, then sends). Unconfirmed past `ABANDONED_POS_HOLD_GRACE_MS`
 * from its last change, the reconciler's next pass releases it (`releaseAbandonedPosHolds` for a
 * checkout redemption), or sooner, on the member's next balance read, redemption or voucher claim. The bytes the customer signs are kept `RESERVE_TTL_SECONDS`.
 */
export function waitingOfCommand(command: CommandProgress): LedgerWaiting | null {
  const since = command.updatedAt.toISOString();
  if (command.status === 'UNKNOWN') return { reason: 'CHECKING', since };
  if (command.status === 'PROCESSING') return { reason: 'SENT', since };
  if (command.status !== 'PENDING') return null;
  if (command.suiTxDigest) return { reason: 'SENT', since };
  if (command.commandType && CUSTOMER_SIGNED.includes(command.commandType))
    return {
      reason: 'CUSTOMER',
      since: (command.createdAt ?? command.updatedAt).toISOString(),
      confirmBy: command.createdAt
        ? new Date(command.createdAt.getTime() + RESERVE_TTL_SECONDS * 1000).toISOString()
        : null,
      releasableFrom: new Date(command.updatedAt.getTime() + ABANDONED_POS_HOLD_GRACE_MS).toISOString(),
    };
  return { reason: 'QUEUED', since };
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
  return { status: 'PENDING', digest: command.suiTxDigest, confirmedAt: null, waiting: waitingOfCommand(command) };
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
 *
 * A pending earn or redemption says what it waits for when its `command` (same idempotency key) is
 * given: the customer, its turn, the chain, or budget.
 */
export function ledgerRecordOfTransaction(
  transaction: { transactionType: LoyaltyTxType; status: LoyaltyTxStatus; createdAt?: Date },
  chain: ConfirmedChainTransaction | null,
  reversalMirror: CommandProgress | null,
  command?: CommandProgress | null,
): LedgerRecord | null {
  if (chain) return ledgerRecordOfChainTransaction(chain);
  if (transaction.transactionType === 'REVERSAL') return reversalMirror && ledgerRecordOfCommand(reversalMirror);
  if (transaction.transactionType === 'EARN' || transaction.transactionType === 'REDEEM') {
    if (transaction.status === 'AWAITING_BUDGET')
      return { status: 'PENDING', digest: null, confirmedAt: null, waiting: budgetWait(transaction, command) };
    if (transaction.status === 'PENDING')
      return {
        status: 'PENDING',
        digest: command?.suiTxDigest ?? null,
        confirmedAt: null,
        waiting: command ? waitingOfCommand(command) : null,
      };
    if (transaction.status === 'FAILED') return { status: 'FAILED', digest: null, confirmedAt: null };
  }
  return null;
}

/** An earn waiting for budget: since it started waiting, until it fails without a top-up (counted from its creation). */
function budgetWait(
  transaction: { createdAt?: Date },
  command: CommandProgress | null | undefined,
): LedgerWaiting | null {
  if (!transaction.createdAt) return null;
  return {
    reason: 'BUDGET',
    since: (command?.updatedAt ?? transaction.createdAt).toISOString(),
    until: awaitingUntil(transaction.createdAt).toISOString(),
  };
}

/** What ended a failed write, from its code (a transaction) or its command (a voucher use). */
function endOf(failureCode: TransactionFailureCode | null | undefined): TraceMomentKind {
  if (failureCode === 'NOT_SIGNED') return 'RELEASED';
  if (failureCode === 'CANCELLED') return 'CANCELLED';
  return 'FAILED';
}

/**
 * A write's timeline (`TraceWrite.timeline`), from the times OctaP keeps: when it was accepted (and
 * what it held), when the customer was shown it, when it was signed or sent, and how it ended.
 * Oldest first. Nothing is guessed: a time not recorded (a write from before these were kept, a
 * customer who never saw the box) is simply left out.
 */
export function timelineOf(write: {
  transaction?: { createdAt: Date; updatedAt?: Date; status: string; failureCode?: TransactionFailureCode | null };
  command: CommandProgress | null;
  record: LedgerRecord | null;
}): TraceMoment[] {
  const { transaction, command, record } = write;
  const customer = !!command?.commandType && CUSTOMER_SIGNED.includes(command.commandType);
  const moments: { kind: TraceMomentKind; at: Date; by?: CancelledBy }[] = [];
  // Who cancelled a hold, from its command (either cancel writes its own note there).
  const by = cancelledByOf(command?.errorMessage);
  const start = transaction?.createdAt ?? command?.createdAt;
  // A write with no chain side (an expiry kept before records existed) has no timeline.
  if (start && (command || record)) moments.push({ kind: customer ? 'HELD' : 'ACCEPTED', at: start });
  if (customer && command?.customerAskedAt) moments.push({ kind: 'ASKED', at: command.customerAskedAt });
  const confirmed = record?.status === 'CONFIRMED' && record.confirmedAt ? new Date(record.confirmedAt) : null;
  if (command?.digestRecordedAt)
    moments.push({
      kind: customer ? 'SIGNED' : 'SENT',
      // Never after it was verified: when the indexer learns the digest as it confirms the write, the
      // two times come from different clocks and can be milliseconds apart either way.
      at: confirmed && command.digestRecordedAt > confirmed ? confirmed : command.digestRecordedAt,
    });
  if (confirmed) moments.push({ kind: 'CONFIRMED', at: confirmed });
  if (transaction?.status === 'FAILED') {
    const kind = endOf(transaction.failureCode);
    moments.push({
      kind,
      at: transaction.updatedAt ?? command?.updatedAt ?? start!,
      ...(kind === 'CANCELLED' && by ? { by } : {}),
    });
  } else if (!transaction && command?.status === 'FAILED')
    moments.push(
      by
        ? { kind: 'CANCELLED', at: command.updatedAt, by }
        : {
            // Released only what the customer held: a write OctaP sends itself just failed.
            kind: command.suiTxDigest || !customer ? 'FAILED' : 'RELEASED',
            at: command.updatedAt,
          },
    );
  return moments
    .map((moment, order) => ({ ...moment, order }))
    .sort((a, b) => a.at.getTime() - b.at.getTime() || a.order - b.order)
    .map(({ kind, at, by: who }) => ({ kind, at: at.toISOString(), ...(who ? { by: who } : {}) }));
}
