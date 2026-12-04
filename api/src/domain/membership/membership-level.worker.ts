import { Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { LEVEL_CHECK_BATCH_SIZE, MembershipRepository } from '#infra/db/repositories/membership.repository.js';

const POLL_INTERVAL_MS = Number(process.env.MEMBERSHIP_LEVEL_POLL_INTERVAL_MS ?? 60_000);

/**
 * Moves customers between levels (OCT-408): those an earn, an enrollment or a settings change asked to
 * check, and those whose 12 months are over. Runs once at start, to catch up, then every
 * `MEMBERSHIP_LEVEL_POLL_INTERVAL_MS`, batch after batch. Several workers can run it at once: each
 * customer is checked under a lock, and the second check finds nothing left to do. One customer that
 * fails stays queued for the next poll and does not stop the rest of its batch.
 */
@Injectable()
export class MembershipLevelWorker implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(MembershipLevelWorker.name);
  private timer?: NodeJS.Timeout;
  private polling = false;

  constructor(private readonly membership: MembershipRepository) {}

  onModuleInit(): void {
    void this.pollOnce();
    this.timer = setInterval(() => void this.pollOnce(), POLL_INTERVAL_MS);
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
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
    }
    return moved;
  }
}
