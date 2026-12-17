import { Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { PointsExpiryRepository } from '#infra/db/repositories/points-expiry.repository.js';

const SWEEP_INTERVAL_MS = Number(process.env.POINTS_EXPIRING_SWEEP_INTERVAL_MS ?? 600_000);

/**
 * Reminds customers before their points expire: `points.expiring` at 30 and 7 days
 * (`PointsExpiryRepository.noticeExpiringPoints`). Runs once at start, then every
 * `POINTS_EXPIRING_SWEEP_INTERVAL_MS` (10 minutes). Several workers can run it at once: rows another
 * one holds are skipped, and each bucket remembers the last step sent, so nothing is sent twice.
 */
@Injectable()
export class PointsExpiringWorker implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(PointsExpiringWorker.name);
  private timer?: NodeJS.Timeout;
  private sweeping = false;

  constructor(private readonly pointsExpiry: PointsExpiryRepository) {}

  onModuleInit(): void {
    void this.sweepOnce();
    this.timer = setInterval(() => void this.sweepOnce(), SWEEP_INTERVAL_MS);
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
  }

  /** One sweep; returns how many reminders it sent. Public for tests; the interval calls it. */
  async sweepOnce(now = new Date()): Promise<number> {
    if (this.sweeping) return 0;
    this.sweeping = true;
    try {
      const sent = await this.pointsExpiry.noticeExpiringPoints(now);
      if (sent > 0) this.logger.log(`reminded ${sent} customers of points about to expire`);
      return sent;
    } catch (error: unknown) {
      this.logger.error(`sweep failed: ${error instanceof Error ? error.message : String(error)}`);
      return 0;
    } finally {
      this.sweeping = false;
    }
  }
}
