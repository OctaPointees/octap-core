import { Injectable, Logger, Optional } from '@nestjs/common';
import { LevelCheckSignal } from '#domain/membership/level-check.signal.js';
import type { CreditAccountEvent, CreditAccountEventPage } from '@octap/chain';
import {
  CreditsRepository,
  POS_RESERVE_COMMAND_TYPE,
  VOUCHER_CLAIM_RESERVE_COMMAND_TYPE,
  parsePosRedemptionReference,
  parseVoucherClaimReference,
  voucherClaimReference,
} from '#infra/db/repositories/credits.repository.js';
import { OperationsRepository } from '#infra/db/repositories/operations.repository.js';
import { UnrecognisedActivityRepository } from '#infra/db/repositories/unrecognised-activity.repository.js';
import {
  RewardsRepository,
  VOUCHER_GRANT_COMMAND_TYPE,
  VOUCHER_USE_COMMAND_TYPE,
} from '#infra/db/repositories/rewards.repository.js';
import {
  CREDIT_ACCOUNT_STREAM,
  IndexerRepository,
  type WaitingChainRow,
} from '#infra/db/repositories/indexer.repository.js';
import { EARN_COMMAND_TYPE } from '#domain/credits/chain-outcome.reconciler.js';
import type { DrizzleDb } from '#infra/db/postgres.provider.js';
import { voucherClaimIssuedAt, voucherIssuedAt } from '#domain/rewards/voucher-issued-at.js';
import {
  ChainHistoryPrunedError,
  SuiTransactionBuilderClient,
  TRUSTED_CHAIN_HISTORY_MS,
} from '#infra/clients/sui/sui-transaction-builder.client.js';

const PAGE_SIZE = Number(process.env.INDEXER_PAGE_SIZE ?? 50);
/**
 * Subtracted from the chain height before it counts as caught up. The public endpoint balances
 * across nodes that lag each other, so the node answering the next `listEvents` may be a little
 * behind the one that reported the height. 1000 checkpoints is minutes on testnet, and the
 * retained window is days.
 */
const CAUGHT_UP_MARGIN = 1000n;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Written to `indexer_cursors.cursor` by hand to mean "a human confirmed it is fine to skip
 * ahead" — the only thing that makes `bootstrapOrRefuse` resume at the chain head once
 * `loyalty_transactions` already has rows. Deliberately not a real opaque cursor value (those are
 * base64-ish and never equal a plain word), so it can't collide with one by accident.
 */
const RESUME_AT_HEAD_SENTINEL = 'RESUME_AT_HEAD';

/** The fix the refusals point a human to, once they have checked nothing is stuck. */
const MANUAL_RESUME_HINT =
  'Check for stuck rows first (runbook: api/src/domain/indexer/README.md, "Pruned cursor"). Then, to read ' +
  "on from the node's oldest checkpoint (skipping only what the node pruned), run: " +
  `insert into indexer_cursors (stream_name, cursor) values ('${CREDIT_ACCOUNT_STREAM}', null) ` +
  'on conflict (stream_name) do update set cursor = null;';

/**
 * The commands whose operation an event settles (`markSubmittedFromChain`): an earn and a paid
 * redemption through their loyalty transaction's key, a free grant and a voucher use through the
 * ownership's `pendingOperationId`. Reversals, publishes and governance commands have no event here.
 */
export const EVENT_SETTLED_COMMAND_TYPES = [
  EARN_COMMAND_TYPE,
  POS_RESERVE_COMMAND_TYPE,
  VOUCHER_CLAIM_RESERVE_COMMAND_TYPE,
  VOUCHER_GRANT_COMMAND_TYPE,
  VOUCHER_USE_COMMAND_TYPE,
] as const;

const describeWaitingRow = (row: WaitingChainRow) =>
  `${row.table} ${row.id} (${row.status}, created ${row.createdAt.toISOString()})`;

export type EventOutcome = 'confirmed' | 'skipped';

/**
 * vector<u8> fields arrive base64-encoded over gRPC (confirmed live against testnet:
 * `operation_key: "ZGVtby1wb3MtMDAx"` is `demo-pos-001`); a number array is what JSON-RPC used to
 * return, accepted too so a transport swap doesn't silently skip every event.
 */
function decodeBytesField(value: unknown): string | null {
  if (typeof value === 'string') {
    return Buffer.from(value, 'base64').toString('utf8');
  }
  if (Array.isArray(value) && value.every((b) => typeof b === 'number')) {
    return Buffer.from(value as number[]).toString('utf8');
  }
  return null;
}

/** postgres-js reports `code` directly; drizzle wraps it in a `DrizzleQueryError` whose `cause` carries it. */
function isUniqueViolation(err: unknown): boolean {
  const code = (e: unknown) => (e as { code?: unknown } | null)?.code;
  return code(err) === '23505' || code((err as { cause?: unknown } | null)?.cause) === '23505';
}

/**
 * Projects one page of `octap::credit_account` events onto PostgreSQL. Lifecycle (polling,
 * shutdown) stays in `checkpoint-indexer.worker.ts`.
 *
 * Only reconciles: a `CreditEarned`/`CreditRedeemed` whose loyalty transaction is still PENDING
 * (including one whose operation went UNKNOWN after a worker crash, OCT-43) is confirmed through
 * the same `confirmEarnOnChain`/`confirmPosRedemptionOnChain` the synchronous paths use. Anything
 * already resolved is skipped. (`CreditExpired` runs the same expiry sweep balance reads do, which
 * may record an EXPIRY row; see `applyExpired`.)
 *
 * A spend, claim or voucher use with no OctaP record at all is activity OctaP didn't prepare (T-L2):
 * the customer signed it, but not through OctaP. It is recorded once per event, with an ADJUSTMENT
 * that takes the points off as the chain did, and given back by `UnrecognisedRefundProcessor`. A
 * record in any state, even one OctaP gave up on, makes it OctaP's: a late real transaction keeps
 * the handling below.
 *
 * Sui only emits events for transactions that executed successfully (an aborted transaction's
 * events are discarded with the rest of its effects), so an event here is already proof of a
 * successful effect; there is no failed-transaction case to filter out.
 */
@Injectable()
export class CheckpointIndexerProcessor {
  private readonly logger = new Logger(CheckpointIndexerProcessor.name);

  constructor(
    private readonly indexerRepo: IndexerRepository,
    private readonly creditsRepo: CreditsRepository,
    private readonly operationsRepo: OperationsRepository,
    private readonly sui: SuiTransactionBuilderClient,
    private readonly rewardsRepo: RewardsRepository,
    private readonly unrecognised: UnrecognisedActivityRepository,
    /** Checks levels now rather than at the level worker's next poll, once the page commits. */
    @Optional() private readonly levelChecks?: LevelCheckSignal,
  ) {}

  /** Processes at most one page; returns whether another page is available right away. */
  async processNextPage(): Promise<boolean> {
    const state = await this.indexerRepo.getCursor(CREDIT_ACCOUNT_STREAM);
    if (!state) {
      await this.bootstrapOrRefuse();
      return true;
    }
    if (state.cursor === RESUME_AT_HEAD_SENTINEL) {
      this.logger.warn(`${CREDIT_ACCOUNT_STREAM} cursor was reset by hand; resuming at the current chain head`);
      const head = await this.streamHead();
      // Replaced in place: deleting first would leave no row if the head lookup failed, and a
      // missing row next to loyalty data makes the next poll refuse.
      await this.indexerRepo.replaceCursor(CREDIT_ACCOUNT_STREAM, {
        expectedCursor: RESUME_AT_HEAD_SENTINEL,
        cursor: head.cursor,
        lastCheckpoint: head.checkpoint,
      });
      return true;
    }

    // Read before listing, so an empty page proves "nothing up to here" (see `caughtUpMark`).
    const caughtUp = await this.caughtUpMark();
    let page: CreditAccountEventPage;
    try {
      page = await this.sui.listCreditAccountEvents({ after: state.cursor, limit: PAGE_SIZE });
    } catch (err: unknown) {
      if (!(err instanceof ChainHistoryPrunedError) || state.cursor === null) {
        throw err;
      }
      await this.resumePrunedCursor(state, err);
      return true;
    }
    if (!page.endCursor) {
      // Terminal page with nothing new: the stored cursor is still the right place to resume. The
      // cursor can't move without an event, so record how far the stream is known to be empty.
      if (caughtUp !== null) await this.indexerRepo.markCaughtUp(CREDIT_ACCOUNT_STREAM, state.cursor, caughtUp);
      return false;
    }

    const lastCheckpoint = [...page.events].reverse().find((e) => e.checkpoint !== null)?.checkpoint ?? null;
    const outcomes = await this.indexerRepo.commitPage(
      CREDIT_ACCOUNT_STREAM,
      {
        expectedCursor: state.cursor,
        nextCursor: page.endCursor,
        lastCheckpoint,
        caughtUpCheckpoint: page.hasNextPage ? null : caughtUp,
      },
      async (tx) => {
        const results: EventOutcome[] = [];
        for (const event of page.events) {
          results.push(await this.applyEvent(event, tx));
        }
        return results;
      },
    );

    const confirmed = outcomes.filter((o) => o === 'confirmed').length;
    // The page committed: any earn it confirmed marked its customer for a level check.
    if (confirmed > 0) this.levelChecks?.request();
    if (confirmed > 0) {
      this.logger.log(
        `confirmed ${confirmed} transaction(s) from ${page.events.length} event(s), checkpoint ${lastCheckpoint}`,
      );
    }
    return page.hasNextPage;
  }

  /**
   * A missing cursor is ambiguous: a genuinely fresh environment (nothing to catch up on, safe to
   * start at the chain head), or a cursor that was deleted/lost sitting next to loyalty
   * transactions this stream already confirmed (not safe — jumping to head would silently skip
   * every on-chain event between the lost cursor and now, the exact failure class a stale/pruned
   * cursor used to cause here: it threw "invalid cursor" forever until someone deleted the row by
   * hand, which happened to be safe only because this environment had no data worth losing yet).
   * Mirrors the ACL indexer's bootstrap guard in Harbor/Walrus Console
   * (`acl-indexer.service.ts`'s `resolveStartingCheckpoint`): only degrade to "start at head" when
   * local state proves nothing has run here before.
   */
  private async bootstrapOrRefuse(): Promise<void> {
    if (await this.creditsRepo.hasAnyLoyaltyTransactions()) {
      throw new Error(
        `${CREDIT_ACCOUNT_STREAM} cursor is unset but loyalty_transactions already has rows — refusing to ` +
          'start at the chain head, which would silently skip every on-chain event between the lost cursor ' +
          'and now. ' +
          MANUAL_RESUME_HINT,
      );
    }
    await this.bootstrap();
  }

  /**
   * First run starts at the stream's current head, not its first event: this demo has no
   * historical backlog worth replaying, and anything before the head was already resolved (or
   * left UNKNOWN for a human) by the synchronous path.
   */
  private async bootstrap(): Promise<void> {
    const head = await this.streamHead();
    await this.indexerRepo.initCursor(CREDIT_ACCOUNT_STREAM, head.cursor, head.checkpoint);
    this.logger.log(`initialized ${CREDIT_ACCOUNT_STREAM} cursor at checkpoint ${head.checkpoint ?? '(empty stream)'}`);
  }

  /**
   * The newest event's position, or null for none. The node finds it by scanning back from its
   * tip; with no event of this package in its retained window, that scan runs into the pruned range
   * and fails as `ChainHistoryPrunedError`. That means the same as an empty stream here: a null
   * cursor reads forward from the node's oldest checkpoint, where there is nothing yet either.
   */
  private async streamHead(): Promise<{ cursor: string | null; checkpoint: string | null }> {
    try {
      const head = await this.sui.listCreditAccountEvents({ order: 'descending', limit: 1 });
      const latest = head.events[0];
      return { cursor: latest ? head.startCursor : null, checkpoint: latest?.checkpoint ?? null };
    } catch (err: unknown) {
      if (!(err instanceof ChainHistoryPrunedError)) throw err;
      return { cursor: null, checkpoint: null };
    }
  }

  /**
   * The checkpoint an empty poll now proves clean: the chain height read just before listing, less
   * `CAUGHT_UP_MARGIN`, since the next request may reach a node lagging behind the one that answered
   * this. Null when the height can't be read; then this poll proves nothing and records nothing.
   */
  private async caughtUpMark(): Promise<bigint | null> {
    try {
      const height = await this.sui.latestCheckpoint();
      return height > CAUGHT_UP_MARGIN ? height - CAUGHT_UP_MARGIN : null;
    } catch (err: unknown) {
      this.logger.warn(`could not read the chain height: ${err instanceof Error ? err.message : String(err)}`);
      return null;
    }
  }

  /**
   * The stored cursor is older than the node's retained window, so `listEvents` can't continue from
   * it. Events after the cursor sit above `caughtUpCheckpoint` (an empty poll saw none up to there).
   * When that mark reaches the node's lowest checkpoint, every one of them is still retained, and
   * a null cursor (read forward from that lowest checkpoint) skips none: resume, no human needed.
   *
   * Otherwise the worker was down for longer than the window and the gap may hold events this
   * indexer will never read. An event only changes a row that is waiting for it, so the gap can only
   * cost something if such a row exists. A row created within `TRUSTED_CHAIN_HISTORY_MS` can't be
   * one: its transaction was built after that, so its events are in every node's history. With no
   * older waiting row, read on and record the skip (OCT-418); with one, refuse and name it.
   */
  private async resumePrunedCursor(
    state: { cursor: string | null; lastCheckpoint: string | null; caughtUpCheckpoint: string | null },
    err: ChainHistoryPrunedError,
  ): Promise<void> {
    const lowest = err.lowestAvailableCheckpoint;
    const caughtUp = state.caughtUpCheckpoint == null ? null : BigInt(state.caughtUpCheckpoint);
    if (lowest !== null && caughtUp !== null && caughtUp >= lowest - 1n) {
      this.logger.warn(
        `${CREDIT_ACCOUNT_STREAM} cursor was pruned (node keeps checkpoints from ${lowest}); no event is ` +
          `missing below ${caughtUp + 1n}, so reading on from the node's oldest checkpoint`,
      );
      await this.indexerRepo.replaceCursor(CREDIT_ACCOUNT_STREAM, { expectedCursor: state.cursor, cursor: null });
      return;
    }

    const createdBefore = new Date(Date.now() - TRUSTED_CHAIN_HISTORY_MS);
    const waiting = await this.indexerRepo.skipPrunedGapIfNothingWaits(CREDIT_ACCOUNT_STREAM, {
      expectedCursor: state.cursor,
      createdBefore,
      commandTypes: EVENT_SETTLED_COMMAND_TYPES,
      gap: { fromCheckpoint: state.lastCheckpoint, toCheckpoint: lowest?.toString() ?? null },
    });
    if (waiting.length === 0) {
      this.logger.warn(
        `${CREDIT_ACCOUNT_STREAM} cursor was pruned and the gap after checkpoint ${state.lastCheckpoint ?? 'unknown'} ` +
          `(node keeps checkpoints from ${lowest ?? 'an unknown point'}) is unread, but no row created before ` +
          `${createdBefore.toISOString()} is waiting for an event, so nothing in it could change this database: ` +
          "reading on from the node's oldest checkpoint (recorded in indexer_cursors.last_skipped_gap)",
      );
      return;
    }
    throw new Error(
      `${CREDIT_ACCOUNT_STREAM} cursor was pruned by the node (it keeps checkpoints from ${lowest ?? 'an unknown point'}), ` +
        `and events after the cursor (last at checkpoint ${state.lastCheckpoint ?? 'unknown'}) are only known to be ` +
        `absent up to ${caughtUp ?? 'nowhere'}: the gap may hold events the indexer can no longer read, and these ` +
        `rows may be waiting for one: ${waiting.map(describeWaitingRow).join('; ')}. ` +
        MANUAL_RESUME_HINT,
    );
  }

  async applyEvent(event: CreditAccountEvent, tx: DrizzleDb): Promise<EventOutcome> {
    if (event.name === 'VoucherGranted' || event.name === 'VoucherUsed') {
      return this.applyVoucherEvent(event, tx);
    }
    if (event.name !== 'CreditEarned' && event.name !== 'CreditRedeemed' && event.name !== 'CreditExpired') {
      return 'skipped';
    }

    const accountId = event.json?.account_id;
    const amount = Number(event.json?.amount);
    if (typeof accountId !== 'string' || !Number.isSafeInteger(amount)) {
      this.logger.warn(`${event.name} ${event.transactionDigest}#${event.eventIndex} has no usable account_id/amount`);
      return 'skipped';
    }

    const ownership = await this.creditsRepo.findCreditOwnershipBySuiAccountId(accountId);
    if (!ownership) {
      // Not an account this deployment opened (another environment sharing the package).
      return 'skipped';
    }

    try {
      if (event.name === 'CreditExpired') {
        return await this.applyExpired(tx, ownership.organizationCustomerId);
      }
      return event.name === 'CreditEarned'
        ? await this.applyEarned(event, tx, ownership.organizationCustomerId, amount)
        : await this.applyRedeemed(event, tx, ownership.organizationCustomerId, amount);
    } catch (err: unknown) {
      if (isUniqueViolation(err)) {
        // `blockchain_transactions.digest` is unique: this digest is already recorded, so
        // whatever recorded it already applied the effect. Rolled back to the savepoint only.
        return 'skipped';
      }
      throw err;
    }
  }

  private async applyEarned(
    event: CreditAccountEvent,
    tx: DrizzleDb,
    organizationEndUserId: string,
    amount: number,
  ): Promise<EventOutcome> {
    const operationKey = decodeBytesField(event.json?.operation_key);
    if (!operationKey) {
      return 'skipped';
    }
    const loyaltyTx = await this.creditsRepo.findTransactionByMemberAndIdempotency(organizationEndUserId, operationKey);
    if (!loyaltyTx || loyaltyTx.transactionType !== 'EARN') {
      return 'skipped';
    }
    const expiresAtMs = Number(event.json?.bucket_expires_at_ms);
    const bucketExpiresAtMs = Number.isSafeInteger(expiresAtMs) ? expiresAtMs : null;

    if (loyaltyTx.status === 'CONFIRMED') {
      // Confirmed before buckets existed (or by the sync path): make sure its bucket is there.
      if (bucketExpiresAtMs !== null) {
        await this.creditsRepo.ensureEarnBucket(
          { organizationEndUserId, earnTransactionId: loyaltyTx.id, amount, expiresAtMs: bucketExpiresAtMs },
          tx,
        );
      }
      await this.settleOperation(loyaltyTx, event, tx);
      return 'skipped';
    }
    if (loyaltyTx.status !== 'PENDING') {
      return 'skipped';
    }

    const confirmed = await this.creditsRepo.confirmEarnOnChain(
      {
        loyaltyTransactionId: loyaltyTx.id,
        organizationEndUserId,
        confirmedPointsAmount: amount,
        bucketExpiresAtMs,
        digest: event.transactionDigest,
        sender: event.sender,
      },
      tx,
    );
    if (!confirmed) {
      return 'skipped';
    }
    await this.operationsRepo.markSubmittedFromChain(
      {
        tenantId: loyaltyTx.organizationId,
        idempotencyKey: loyaltyTx.idempotencyKey,
        suiTxDigest: event.transactionDigest,
      },
      tx,
    );
    return 'confirmed';
  }

  /**
   * The chain pruned this account's expired buckets. PG expires by clock already (lazily, on
   * every balance read/spend), so this just runs the same sweep now — a no-op if a read got there
   * first, which is what makes replaying the event harmless.
   */
  private async applyExpired(tx: DrizzleDb, organizationEndUserId: string): Promise<EventOutcome> {
    const organizationId = await this.creditsRepo.findMemberOrganizationId(organizationEndUserId);
    if (!organizationId) {
      return 'skipped';
    }
    const forfeited = await this.creditsRepo.expireDueBucketsForMember({ organizationId, organizationEndUserId }, tx);
    return forfeited > 0 ? 'confirmed' : 'skipped';
  }

  private async applyRedeemed(
    event: CreditAccountEvent,
    tx: DrizzleDb,
    organizationEndUserId: string,
    amount: number,
  ): Promise<EventOutcome> {
    // The `reference` is the redemption's receipt reference: `posRedemptionReference` for POS,
    // `voucherClaimReference` for a paid voucher claim.
    const reference = decodeBytesField(event.json?.reference);
    const claimId = parseVoucherClaimReference(reference);
    const posTransactionId = parsePosRedemptionReference(reference);
    const id = claimId ?? posTransactionId;
    if (!id || !UUID_PATTERN.test(id)) {
      return this.recordUnrecognisedSpend(event, tx, organizationEndUserId, amount, reference);
    }
    const loyaltyTx = claimId
      ? await this.creditsRepo.findVoucherClaimTransaction(id)
      : await this.creditsRepo.getLoyaltyTransactionById(id);
    if (
      !loyaltyTx ||
      loyaltyTx.transactionType !== 'REDEEM' ||
      loyaltyTx.receiptReference !== reference ||
      loyaltyTx.organizationCustomerId !== organizationEndUserId
    ) {
      return this.recordUnrecognisedSpend(event, tx, organizationEndUserId, amount, reference);
    }
    if (loyaltyTx.status === 'CONFIRMED') {
      await this.settleOperation(loyaltyTx, event, tx);
      return 'skipped';
    }
    if (loyaltyTx.status !== 'PENDING') {
      return 'skipped';
    }
    if (Number(loyaltyTx.pointsAmount) !== amount) {
      // `redeem` debits exactly the reserved cost or aborts, so this can't happen for a row this
      // codebase created; refuse to guess which side is right.
      this.logger.error(
        `CreditRedeemed ${event.transactionDigest} amount ${amount} != reserved ${loyaltyTx.pointsAmount} for tx ${loyaltyTx.id}; left PENDING`,
      );
      return 'skipped';
    }

    // A paid claim's `VoucherClaimed` follows this event in the same transaction, maybe on the next
    // page: read its issue time from the transaction itself.
    let voucherIssuedAt: Date | undefined;
    if (claimId) {
      const claimTx = await this.sui.findTransaction(event.transactionDigest);
      if (!claimTx) throw new Error(`voucher claim ${event.transactionDigest} is not readable yet`);
      voucherIssuedAt = voucherClaimIssuedAt(claimTx);
    }
    const confirmed = await this.creditsRepo.confirmPosRedemptionOnChain(
      {
        loyaltyTransactionId: loyaltyTx.id,
        organizationEndUserId,
        pointsAmount: amount,
        digest: event.transactionDigest,
        sender: event.sender,
        voucherIssuedAt,
      },
      tx,
    );
    if (!confirmed) {
      return 'skipped';
    }
    await this.operationsRepo.markSubmittedFromChain(
      {
        tenantId: loyaltyTx.organizationId,
        idempotencyKey: loyaltyTx.idempotencyKey,
        suiTxDigest: event.transactionDigest,
      },
      tx,
    );
    return 'confirmed';
  }

  /**
   * A grant or use reached the chain, so PostgreSQL follows. A use is applied even with no command
   * behind it: the customer signed it and the chain recorded it, however it was sent.
   */
  private async applyVoucherEvent(event: CreditAccountEvent, tx: DrizzleDb): Promise<EventOutcome> {
    const voucherOwnershipId = parseVoucherClaimReference(decodeBytesField(event.json?.reference));
    const accountId = event.json?.account_id;
    if (!voucherOwnershipId || !UUID_PATTERN.test(voucherOwnershipId) || typeof accountId !== 'string') {
      return 'skipped';
    }
    const account = await this.creditsRepo.findCreditOwnershipBySuiAccountId(accountId);
    const voucher = account ? await this.rewardsRepo.findOwnershipWithVoucher(voucherOwnershipId) : null;
    if (!account || !voucher || voucher.organizationCustomerId !== account.organizationCustomerId) {
      this.logger.warn(`${event.name} ${event.transactionDigest} matches no voucher here; left for a human`);
      return 'skipped';
    }

    const params = { voucherOwnershipId, digest: event.transactionDigest };
    const settled =
      event.name === 'VoucherGranted'
        ? await this.rewardsRepo.confirmVoucherGrant(
            { ...params, issuedAt: voucherIssuedAt(event.json?.issued_at_ms) },
            tx,
          )
        : await this.rewardsRepo.confirmVoucherUse(params, tx);
    if (!settled) {
      this.logger.warn(`${event.name} ${event.transactionDigest} found voucher ${voucherOwnershipId} already settled`);
      return 'skipped';
    }
    if (settled.key) {
      await this.operationsRepo.markSubmittedFromChain({ ...settled.key, suiTxDigest: event.transactionDigest }, tx);
    } else if (
      event.name === 'VoucherUsed' &&
      !(await this.unrecognised.isPreparedUse(tx, voucher.voucher.organizationId, voucherOwnershipId))
    ) {
      await this.unrecognised.record(tx, {
        organizationId: voucher.voucher.organizationId,
        organizationEndUserId: account.organizationCustomerId,
        kind: 'USE',
        digest: event.transactionDigest,
        eventIndex: event.eventIndex,
        reference: voucherClaimReference(voucherOwnershipId),
        pointsAmount: 0,
        voucherOwnershipId,
        ...(await this.signersOf(event)),
      });
    }
    return 'confirmed';
  }

  /** Who signed and who paid gas for an event's transaction, read once from the transaction (T-L2). */
  private async signersOf(event: CreditAccountEvent): Promise<{ sender: string; gasOwner: string | null }> {
    const transaction = await this.sui.findTransaction(event.transactionDigest);
    if (!transaction) throw new Error(`${event.transactionDigest} is not readable yet`);
    return { sender: transaction.sender ?? event.sender, gasOwner: transaction.gasOwner ?? null };
  }

  /**
   * A `CreditRedeemed` with no OctaP redemption behind it (T-L2). A claim when the same transaction
   * also claimed a voucher under this reference, otherwise a spend.
   */
  private async recordUnrecognisedSpend(
    event: CreditAccountEvent,
    tx: DrizzleDb,
    organizationEndUserId: string,
    amount: number,
    reference: string | null,
  ): Promise<EventOutcome> {
    const organizationId = await this.creditsRepo.findMemberOrganizationId(organizationEndUserId);
    if (!organizationId || amount <= 0) return 'skipped';
    const onChainReference = reference ?? String(event.json?.reference ?? '');
    const transaction = await this.sui.findTransaction(event.transactionDigest);
    if (!transaction) throw new Error(`${event.transactionDigest} is not readable yet`);
    const claimed = transaction.events.some(
      (e) =>
        e.type.endsWith('::VoucherClaimed') &&
        decodeBytesField((e.parsedJson as Record<string, unknown> | null)?.reference) === onChainReference,
    );
    this.logger.warn(
      `${event.name} ${event.transactionDigest}#${event.eventIndex} on member ${organizationEndUserId} was not prepared by OctaP`,
    );
    const recorded = await this.unrecognised.record(tx, {
      organizationId,
      organizationEndUserId,
      kind: claimed ? 'CLAIM' : 'SPEND',
      digest: event.transactionDigest,
      eventIndex: event.eventIndex,
      reference: onChainReference,
      pointsAmount: amount,
      voucherOwnershipId: null,
      sender: transaction.sender ?? event.sender,
      gasOwner: transaction.gasOwner ?? null,
    });
    return recorded ? 'confirmed' : 'skipped';
  }

  /**
   * The ledger row is already CONFIRMED, but the operation behind it may not be: the sync path
   * can commit `confirm*OnChain` and then fail on `markSubmitted`, leaving it UNKNOWN. This
   * event proves the effect landed, so settle the operation too. A no-op once it is SUBMITTED.
   */
  private async settleOperation(
    loyaltyTx: { organizationId: string; idempotencyKey: string },
    event: CreditAccountEvent,
    tx: DrizzleDb,
  ): Promise<void> {
    await this.operationsRepo.markSubmittedFromChain(
      {
        tenantId: loyaltyTx.organizationId,
        idempotencyKey: loyaltyTx.idempotencyKey,
        suiTxDigest: event.transactionDigest,
      },
      tx,
    );
  }
}
