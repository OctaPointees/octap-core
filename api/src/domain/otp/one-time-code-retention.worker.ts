import { Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { TEST_MESSAGE_RETENTION_MS } from '@octap/contracts';
import { OneTimeCodesRepository } from '#infra/db/repositories/one-time-codes.repository.js';

const SWEEP_INTERVAL_MS = Number(process.env.ONE_TIME_CODE_RETENTION_SWEEP_INTERVAL_MS ?? 3_600_000);
const BATCH_SIZE = 5000;

/**
 * Trims `one_time_codes` (OCT-423): every sweep deletes codes sent more than a day ago, and their
 * test messages with them, in batches. A code works 5 minutes, so nothing still usable is lost.
 */
@Injectable()
export class OneTimeCodeRetentionWorker implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(OneTimeCodeRetentionWorker.name);
  private timer?: NodeJS.Timeout;
  private sweeping = false;

  constructor(private readonly codes: OneTimeCodesRepository) {}

  onModuleInit(): void {
    this.timer = setInterval(() => void this.sweepOnce(), SWEEP_INTERVAL_MS);
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
  }

  /** One sweep; returns how many codes it deleted. Public for tests; the interval calls it. */
  async sweepOnce(now = new Date()): Promise<number> {
    if (this.sweeping) return 0;
    this.sweeping = true;
    const before = new Date(now.getTime() - TEST_MESSAGE_RETENTION_MS);
    let total = 0;
    try {
      for (;;) {
        const deleted = await this.codes.deleteSentBefore(before, BATCH_SIZE);
        total += deleted;
        if (deleted < BATCH_SIZE) break;
      }
      if (total > 0) this.logger.log(`deleted ${total} one-time codes sent before ${before.toISOString()}`);
    } catch (error: unknown) {
      this.logger.error(`sweep failed: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      this.sweeping = false;
    }
    return total;
  }
}
