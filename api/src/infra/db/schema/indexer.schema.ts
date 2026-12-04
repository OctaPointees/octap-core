import { jsonb, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core';

/** What the indexer skipped the last time it read on past a pruned gap with no row waiting (OCT-418). */
export interface SkippedGap {
  /** The cursor it left, and the checkpoint of the last event projected before it. */
  fromCursor: string | null;
  fromCheckpoint: string | null;
  /** The refusing node's oldest checkpoint: reading went on from there. Null if the node didn't say. */
  toCheckpoint: string | null;
  /** Waiting rows created before this would have blocked the skip; there were none. */
  noWaitingRowsBefore: string;
  skippedAt: string;
}

/**
 * INDEXER CURSOR: resume point for one Sui event stream (`domain/indexer`). Global, not
 * tenant-scoped — one chain stream covers every organization — so no RLS policy.
 */
export const indexerCursors = pgTable('indexer_cursors', {
  id: uuid('id').defaultRandom().primaryKey(),
  streamName: text('stream_name').notNull().unique(),
  /** Opaque `listEvents` cursor; null means "read this stream from its very first event". */
  cursor: text('cursor'),
  /** Checkpoint of the newest event projected so far — what balance reads report as `asOfCheckpoint`. */
  lastCheckpoint: text('last_checkpoint'),
  /**
   * The stream has no unprojected event at or below this checkpoint: a poll after `cursor` came back
   * empty while the chain was at least this far. Only grows. Lets the indexer prove that a pruned
   * cursor lost nothing (see the `domain/indexer` README, "Pruned cursor").
   */
  caughtUpCheckpoint: text('caught_up_checkpoint'),
  /**
   * The last pruned gap the indexer read past on its own, because no row could have been waiting for
   * an event in it (see the `domain/indexer` README, "Pruned cursor"). Kept for a human; null if never.
   */
  lastSkippedGap: jsonb('last_skipped_gap').$type<SkippedGap>(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
});
