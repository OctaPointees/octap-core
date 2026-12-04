import { Inject, Injectable } from '@nestjs/common';
import { and, asc, eq, inArray, isNull, lt, sql, type SQL } from 'drizzle-orm';
import { DRIZZLE_DB, type DrizzleDb } from '../postgres.provider.js';
import { indexerCursors, type SkippedGap } from '../schema/indexer.schema.js';
import { loyaltyTransactions } from '../schema/credits.schema.js';
import { operations } from '../schema/operations.schema.js';
import { voucherOwnerships } from '../schema/rewards.schema.js';

/** The one stream `domain/indexer` projects today: every event `octap::credit_account` emits. */
export const CREDIT_ACCOUNT_STREAM = 'octap::credit_account';

/** Thrown by `commitPage` and `replaceCursor` when another indexer instance moved the cursor first. */
export class IndexerCursorMovedError extends Error {
  constructor(streamName: string) {
    super(`Cursor for "${streamName}" moved underneath this page; another indexer instance committed it first`);
    this.name = 'IndexerCursorMovedError';
  }
}

/** The row still holds `expected`: the guard every cursor write uses, so a second instance loses cleanly. */
function cursorIs(streamName: string, expected: string | null): SQL | undefined {
  return and(
    eq(indexerCursors.streamName, streamName),
    expected === null ? isNull(indexerCursors.cursor) : eq(indexerCursors.cursor, expected),
  );
}

/** `caught_up_checkpoint` only grows: never lower it when a slower poll lands after a faster one. */
function raiseCaughtUp(checkpoint: bigint) {
  return sql`greatest(coalesce(${indexerCursors.caughtUpCheckpoint}::numeric, 0), ${checkpoint.toString()}::numeric)::text`;
}

/** A row an event of the stream could still change: what blocks reading on past a pruned gap. */
export interface WaitingChainRow {
  table: 'loyalty_transactions' | 'operations' | 'voucher_ownerships';
  id: string;
  status: string;
  createdAt: Date;
}

/** How many waiting rows a refusal names; enough to start the runbook from. */
const WAITING_ROWS_SHOWN = 10;

/**
 * Every row a `credit_account` event can move, created before `createdBefore`, oldest first. Mirrors
 * what `CheckpointIndexerProcessor` matches; keep the two in step (its unit test pins the list):
 * - `loyalty_transactions` PENDING: `CreditEarned`/`CreditRedeemed` confirm them;
 * - `operations` not yet settled, of a command the indexer settles (`commandTypes`): every handler
 *   calls `markSubmittedFromChain`, which moves PENDING, PROCESSING and UNKNOWN;
 * - `voucher_ownerships` RESERVED by a free grant (no loyalty transaction): `VoucherGranted` confirms them.
 * Not counted: a `VoucherUsed` with no command behind it (accepted, see the README) and a CONFIRMED
 * earn with no bucket (only rows from before OCT-49, whose events belong to packages abandoned since).
 */
async function findWaitingChainRows(
  db: DrizzleDb,
  createdBefore: Date,
  commandTypes: readonly string[],
): Promise<WaitingChainRow[]> {
  // One after another: inside a transaction they share one connection anyway.
  const ledger = await db
    .select({
      id: loyaltyTransactions.id,
      status: loyaltyTransactions.status,
      createdAt: loyaltyTransactions.createdAt,
    })
    .from(loyaltyTransactions)
    .where(and(eq(loyaltyTransactions.status, 'PENDING'), lt(loyaltyTransactions.createdAt, createdBefore)))
    .orderBy(asc(loyaltyTransactions.createdAt))
    .limit(WAITING_ROWS_SHOWN);
  const commands = await db
    .select({ id: operations.id, status: operations.status, createdAt: operations.createdAt })
    .from(operations)
    .where(
      and(
        inArray(operations.status, ['PENDING', 'PROCESSING', 'UNKNOWN']),
        inArray(operations.commandType, [...commandTypes]),
        lt(operations.createdAt, createdBefore),
      ),
    )
    .orderBy(asc(operations.createdAt))
    .limit(WAITING_ROWS_SHOWN);
  const vouchers = await db
    .select({ id: voucherOwnerships.id, status: voucherOwnerships.status, createdAt: voucherOwnerships.createdAt })
    .from(voucherOwnerships)
    .where(
      and(
        eq(voucherOwnerships.status, 'RESERVED'),
        isNull(voucherOwnerships.loyaltyTransactionId),
        lt(voucherOwnerships.createdAt, createdBefore),
      ),
    )
    .orderBy(asc(voucherOwnerships.createdAt))
    .limit(WAITING_ROWS_SHOWN);
  return [
    ...ledger.map((row) => ({ table: 'loyalty_transactions' as const, ...row })),
    ...commands.map((row) => ({ table: 'operations' as const, ...row })),
    ...vouchers.map((row) => ({ table: 'voucher_ownerships' as const, ...row })),
  ]
    .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
    .slice(0, WAITING_ROWS_SHOWN);
}

@Injectable()
export class IndexerRepository {
  constructor(@Inject(DRIZZLE_DB) private readonly db: DrizzleDb) {}

  async getCursor(streamName: string) {
    return this.db.query.indexerCursors.findFirst({ where: eq(indexerCursors.streamName, streamName) });
  }

  /**
   * Creates the stream's cursor row on first run. `onConflictDoNothing` + re-read so two
   * instances bootstrapping at once both end up on whichever row won, instead of one failing.
   */
  async initCursor(
    streamName: string,
    cursor: string | null,
    lastCheckpoint: string | null,
    caughtUpCheckpoint: bigint | null = null,
  ) {
    await this.db
      .insert(indexerCursors)
      .values({ streamName, cursor, lastCheckpoint, caughtUpCheckpoint: caughtUpCheckpoint?.toString() ?? null })
      .onConflictDoNothing();
    const row = await this.getCursor(streamName);
    if (!row) {
      throw new Error(`Cursor row for "${streamName}" missing right after insert`);
    }
    return row;
  }

  /**
   * Moves the cursor somewhere no page led to: resuming a pruned cursor from the node's oldest
   * checkpoint, or the hand-written resume-at-head sentinel. One conditional update, so the row is
   * never missing in between (a missing row next to loyalty data makes the next poll refuse).
   */
  async replaceCursor(
    streamName: string,
    change: { expectedCursor: string | null; cursor: string | null; lastCheckpoint?: string | null },
  ) {
    const [moved] = await this.db
      .update(indexerCursors)
      .set({
        cursor: change.cursor,
        ...(change.lastCheckpoint !== undefined ? { lastCheckpoint: change.lastCheckpoint } : {}),
        updatedAt: new Date(),
      })
      .where(cursorIs(streamName, change.expectedCursor))
      .returning({ id: indexerCursors.id });
    if (!moved) {
      throw new IndexerCursorMovedError(streamName);
    }
  }

  /**
   * Reads on past a pruned gap when no row could have been waiting for an event in it: moves the
   * cursor to null (the node's oldest checkpoint) and records the skip. Returns the waiting rows
   * instead, leaving the cursor as it was, when there are any. One transaction, and the cursor
   * update is conditional, so a second instance still loses cleanly.
   */
  async skipPrunedGapIfNothingWaits(
    streamName: string,
    params: {
      expectedCursor: string | null;
      createdBefore: Date;
      commandTypes: readonly string[];
      gap: Omit<SkippedGap, 'fromCursor' | 'noWaitingRowsBefore' | 'skippedAt'>;
    },
  ): Promise<WaitingChainRow[]> {
    return this.db.transaction(async (tx) => {
      const waiting = await findWaitingChainRows(tx, params.createdBefore, params.commandTypes);
      if (waiting.length > 0) return waiting;
      const lastSkippedGap: SkippedGap = {
        fromCursor: params.expectedCursor,
        ...params.gap,
        noWaitingRowsBefore: params.createdBefore.toISOString(),
        skippedAt: new Date().toISOString(),
      };
      const [moved] = await tx
        .update(indexerCursors)
        .set({ cursor: null, lastSkippedGap, updatedAt: new Date() })
        .where(cursorIs(streamName, params.expectedCursor))
        .returning({ id: indexerCursors.id });
      if (!moved) {
        throw new IndexerCursorMovedError(streamName);
      }
      return [];
    });
  }

  /**
   * Records that a poll after `expectedCursor` found nothing up to `checkpoint`. A no-op when the
   * cursor has moved since: that instance's own poll records its own progress.
   */
  async markCaughtUp(streamName: string, expectedCursor: string | null, checkpoint: bigint) {
    await this.db
      .update(indexerCursors)
      .set({ caughtUpCheckpoint: raiseCaughtUp(checkpoint), updatedAt: new Date() })
      .where(cursorIs(streamName, expectedCursor));
  }

  /**
   * Runs `work` (the page's business writes, on the transaction handle it's given) and advances
   * the cursor in one transaction: either both commit or neither does, so a crash mid-page
   * replays the whole page from the previous cursor instead of skipping or double-applying it.
   * The update is conditional on the cursor still being `expectedCursor` — a second instance
   * that read the same page loses here and rolls its writes back, rather than racing this one.
   * `caughtUpCheckpoint` is set on the stream's last page, when nothing lies beyond it.
   */
  async commitPage<T>(
    streamName: string,
    page: {
      expectedCursor: string | null;
      nextCursor: string;
      lastCheckpoint: string | null;
      caughtUpCheckpoint?: bigint | null;
    },
    work: (tx: DrizzleDb) => Promise<T>,
  ): Promise<T> {
    return this.db.transaction(async (tx) => {
      const result = await work(tx);

      const [advanced] = await tx
        .update(indexerCursors)
        .set({
          cursor: page.nextCursor,
          ...(page.lastCheckpoint !== null ? { lastCheckpoint: page.lastCheckpoint } : {}),
          ...(page.caughtUpCheckpoint != null ? { caughtUpCheckpoint: raiseCaughtUp(page.caughtUpCheckpoint) } : {}),
          updatedAt: new Date(),
        })
        .where(cursorIs(streamName, page.expectedCursor))
        .returning({ id: indexerCursors.id });
      if (!advanced) {
        throw new IndexerCursorMovedError(streamName);
      }

      return result;
    });
  }
}
