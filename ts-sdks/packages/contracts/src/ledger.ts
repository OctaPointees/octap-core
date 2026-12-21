/**
 * Ledger records: what OctaP wrote to the chain for one business fact, and how far that write got.
 * The console's evidence views (OCT-328) show these instead of guessing from business statuses,
 * which can run ahead of the chain (a refund is CONFIRMED in OctaP before its mirror lands).
 */

/**
 * - `PENDING`: queued, sent, or being checked; the chain has not confirmed it yet.
 * - `CONFIRMED`: the chain executed it. Only this state proves anything.
 * - `FAILED`: it never took effect on the chain.
 */
export type LedgerRecordStatus = 'PENDING' | 'CONFIRMED' | 'FAILED';

/** One write to the chain. */
export interface LedgerRecord {
  status: LedgerRecordStatus;
  /**
   * The Sui transaction digest. Set once a transaction was built for it, so a `PENDING` or `FAILED`
   * write may carry one too; a `CONFIRMED` write recorded before digests were kept may not.
   */
  digest: string | null;
  /** When OctaP saw the chain confirm it; null unless `CONFIRMED`. */
  confirmedAt: string | null;
  /**
   * What a `PENDING` write waits for, so a reader can tell why without the logs. Null when it is not
   * `PENDING`, or OctaP can't say (a write recorded before its command was kept). Left out by the
   * views that don't read it.
   */
  waiting?: LedgerWaiting | null;
}

/**
 * Why a `PENDING` write is not confirmed yet:
 * - `CUSTOMER`: a checkout redemption, a paid voucher claim or a voucher use waits for the customer
 *   to confirm it in OctaP's box. Nothing was sent. The customer can confirm until `confirmBy`; after
 *   it the store must start again. From `releasableFrom` what was held can be released and the write
 *   becomes `FAILED` with `NOT_SIGNED`: a paid claim or a voucher use within about a minute; a
 *   checkout redemption's points on the member's next balance read, redemption or voucher claim, so
 *   it can stay `PENDING` past that time until the member comes back.
 * - `QUEUED`: accepted and waiting its turn to be sent. OctaP sends within seconds.
 * - `SENT`: being sent to the chain, or sent and waiting for its confirmation.
 * - `CHECKING`: sent, but the answer was lost (a restart, a timeout). OctaP asks the chain about it
 *   every minute and settles it as confirmed or failed; it is never sent twice.
 * - `BUDGET`: an earn the program's budget can't cover. It is sent once a top-up covers it, in the
 *   order earns arrived, and fails with `BUDGET_EXHAUSTED` at `until` if none does.
 */
export type LedgerWaiting =
  | { reason: 'CUSTOMER'; since: string; confirmBy: string | null; releasableFrom: string }
  | { reason: 'QUEUED'; since: string }
  | { reason: 'SENT'; since: string }
  | { reason: 'CHECKING'; since: string }
  | { reason: 'BUDGET'; since: string; until: string };

export type LedgerWaitingReason = LedgerWaiting['reason'];

/** The ledger behind a voucher's terms: frozen on the chain when the voucher goes live. */
export interface VoucherTermsEvidence {
  voucherId: string;
  /** The `VoucherTerms` object holding the frozen terms; null until a publish succeeds. */
  termsObjectId: string | null;
  /** The latest attempt to publish the terms; null for a voucher that was never taken live. */
  published: LedgerRecord | null;
}

/**
 * The ledger behind one member's voucher. The chain keeps it inside the member's `CreditAccount`,
 * under the voucher's `VoucherTerms`. Each step is null when it never happened or never reaches the
 * chain (a used voucher can't be refunded unused, a free voucher has no points to give back).
 */
export interface VoucherOwnershipEvidence {
  voucherOwnershipId: string;
  voucherId: string;
  organizationEndUserId: string;
  /**
   * Why the business gave it: the Owner's reason for a give from the console, or a reissue's. Kept
   * by OctaP only, never on chain. Null for a claim or an API grant.
   */
  reason?: string | null;
  /** The member's `CreditAccount`; null before the account exists. */
  creditAccountId: string | null;
  termsObjectId: string | null;
  /** Claimed with points, or granted for free. */
  issued: LedgerRecord | null;
  /** The latest use. */
  used: LedgerRecord | null;
  /** The refund of a voucher claimed with points. */
  refunded: LedgerRecord | null;
}
