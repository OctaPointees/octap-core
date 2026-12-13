import { Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { EvidenceDriveDelivery } from './evidence-drive.delivery.js';
import { EvidenceSealProcessor } from './evidence-seal.processor.js';

const INTERVAL_MS = Number(process.env.EVIDENCE_SEAL_INTERVAL_MS ?? 60_000);

/**
 * Runs `EvidenceSealProcessor` on an interval (OCT-77), when `EVIDENCE_SEAL_ENABLED=true`, then saves
 * newly sealed periods to Owners' Google Drives and checks sealed periods against their seals again
 * (`EvidenceDriveDelivery`). Off by
 * default: a deployment turns it on once its issuer address holds the `SealerCap` and has gas.
 */
@Injectable()
export class EvidenceSealWorker implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(EvidenceSealWorker.name);
  private timer?: NodeJS.Timeout;
  private running = false;

  constructor(
    private readonly processor: EvidenceSealProcessor,
    private readonly delivery: EvidenceDriveDelivery,
  ) {}

  onModuleInit(): void {
    if (process.env.EVIDENCE_SEAL_ENABLED !== 'true') return;
    this.timer = setInterval(() => void this.tick(), INTERVAL_MS);
    void this.tick();
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
  }

  /** One run, skipped while the previous one is still going. Public for tests. */
  async tick(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      const { sealed, archived } = await this.processor.runOnce();
      if (sealed || archived) this.logger.log(`sealed ${sealed} and archived ${archived} evidence periods`);
      // Neither waits on the other: a Drive problem never holds the check, nor the check a save.
      await this.delivery.saveAll().catch((error: unknown) => this.fail('saving to Google Drive', error));
      const changed = await this.delivery.checkDue().catch((error: unknown) => this.fail('the daily check', error));
      if (changed) this.logger.error(`${changed} sealed evidence periods no longer match their seals`);
    } catch (error: unknown) {
      this.logger.error(`evidence run failed: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      this.running = false;
    }
  }

  private fail(what: string, error: unknown): number {
    this.logger.error(`${what} failed: ${error instanceof Error ? error.message : String(error)}`);
    return 0;
  }
}
