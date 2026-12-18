import { Injectable, Logger, Optional, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { LEVEL_CHECK_BATCH_SIZE, MembershipRepository } from '#infra/db/repositories/membership.repository.js';
import { LevelCheckSignal } from './level-check.signal.js';

const POLL_INTERVAL_MS = Number(process.env.MEMBERSHIP_LEVEL_POLL_INTERVAL_MS ?? 60_000);
/** A request runs the check this soon, so the earns of one burst are checked together. */
export const LEVEL_CHECK_SOON_MS = 250;

/**
 * Moves customers between levels (OCT-408): those an earn, an enrollment or a settings change asked to
 * check, and those whose 12 months are over. Runs once at start, to catch up, then every
 * `MEMBERSHIP_LEVEL_POLL_INTERVAL_MS`, batch after batch, and right after a confirmed earn asks for it
 * (`LevelCheckSignal`), so a customer sees a new level within seconds. Several workers can run it at once: each
 * customer is checked under a lock, and the second check finds nothing left to do. One customer that
 * fails stays queued for the next poll and does not stop the rest of its batch.
 */
@Injectable()
export class MembershipLevelWorker implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(MembershipLevelWorker.name);
  private timer?: NodeJS.Timeout;
  private soonTimer?: NodeJS.Timeout;
  private unsubscribe?: () => void;
  private polling = false;
  /** A request came while a poll ran: that poll may have read before the new marks, so poll again. */
  private requestedDuringPoll = false;
  /** Set once the module stops: nothing is scheduled after that, not even by a poll still running. */
  private stopped = false;

  constructor(
    private readonly membership: MembershipRepository,
    @Optional() private readonly signal?: LevelCheckSignal,
  ) {}

  onModuleInit(): void {
    void this.pollOnce();
    this.timer = setInterval(() => void this.pollOnce(), POLL_INTERVAL_MS);
    this.unsubscribe = this.signal?.subscribe(() => this.soon());
  }

  onModuleDestroy(): void {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    if (this.soonTimer) clearTimeout(this.soonTimer);
    this.unsubscribe?.();
  }

  /** Runs a poll shortly, once for any number of requests in between. Public for tests. */
  soon(): void {
    if (this.stopped) return;
    if (this.polling) {
      this.requestedDuringPoll = true;
      return;
    }
    if (this.soonTimer) return;
    this.soonTimer = setTimeout(() => {
      this.soonTimer = undefined;
      void this.pollOnce();
    }, LEVEL_CHECK_SOON_MS);
  }

  /** One poll; returns how many customers changed level. Public for tests; the interval calls it. */
  async pollOnce(now = new Date()): Promise<number> {
    let moved = 0;
    if (this.polling) return moved;
    this.polling = true;
    try {
      for (;;) {
        const due = await this.membership.due(LEVEL_CHECK_BATCH_SIZE, now);
        let failed = 0;
        for (const { organizationId, memberId } of due) {
          try {
            if (await this.membership.checkCustomer(organizationId, memberId, now)) moved += 1;
          } catch (error: unknown) {
            failed += 1;
            this.logger.error(
              `check of member ${memberId} failed: ${error instanceof Error ? error.message : String(error)}`,
            );
          }
        }
        // A failed customer is still due: stop here, or this loop would never end.
        if (failed > 0 || due.length < LEVEL_CHECK_BATCH_SIZE) break;
      }
      if (moved > 0) this.logger.log(`${moved} customers changed level`);
    } catch (error: unknown) {
      this.logger.error(`poll failed: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      this.polling = false;
      if (this.requestedDuringPoll) {
        this.requestedDuringPoll = false;
        this.soon();
      }
    }
    return moved;
  }
}
