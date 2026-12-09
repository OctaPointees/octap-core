import { Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { UnrecognisedRefundProcessor } from './unrecognised-refund.processor.js';

const POLL_INTERVAL_MS = Number(process.env.UNRECOGNISED_REFUND_POLL_INTERVAL_MS ?? 15_000);

/**
 * Gives back what activity OctaP didn't prepare took (T-L2), a few seconds after the indexer records
 * it. Lifecycle only; the refund itself is `UnrecognisedRefundProcessor`.
 */
@Injectable()
export class UnrecognisedRefundWorker implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(UnrecognisedRefundWorker.name);
  private timer?: NodeJS.Timeout;
  private polling = false;

  constructor(private readonly processor: UnrecognisedRefundProcessor) {}

  onModuleInit(): void {
    this.timer = setInterval(() => void this.pollOnce(), POLL_INTERVAL_MS);
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
  }

  async pollOnce(): Promise<void> {
    if (this.polling) return;
    this.polling = true;
    try {
      await this.processor.runDue();
    } catch (error) {
      this.logger.error(`poll failed: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      this.polling = false;
    }
  }
}
