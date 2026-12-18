import { Injectable } from '@nestjs/common';

/**
 * Tells the worker's `MembershipLevelWorker` that customers were just marked for a level check, so it
 * runs now instead of at its next poll (up to `MEMBERSHIP_LEVEL_POLL_INTERVAL_MS`, a minute by default).
 * A customer who crosses a level on an earn sees it within seconds of the earn confirming.
 *
 * In-process only: the earn is confirmed in the worker process (chain submit, the indexer, the chain
 * outcome reconciler), the same process the level worker runs in. Ask only after the transaction that
 * marked the customer commits, or the check can't see the mark yet. The poll stays as the safety net:
 * a request nobody hears, or one that lands mid-commit, is picked up then.
 */
@Injectable()
export class LevelCheckSignal {
  private readonly listeners = new Set<() => void>();

  /** Customers were marked for a check and the marks are committed. */
  request(): void {
    for (const listener of this.listeners) listener();
  }

  /** Called on every request; returns the way to stop listening. */
  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
}
