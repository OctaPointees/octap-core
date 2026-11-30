import { Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { PaymentTransfersRepository, transferLabel } from '#infra/db/repositories/payment-transfers.repository.js';

const POLL_INTERVAL_MS = Number(process.env.PAYMENT_TRANSFER_POLL_INTERVAL_MS ?? 5_000);
/** Transfers one pass handles at most, so a backlog is worked through over a few passes. */
const BATCH = 100;

/**
 * Matches the transfers SePay reported to their orders (OCT-330 part 2): a match marks the order
 * PAID and grants or extends the license, in one transaction per transfer
 * (`PaymentTransfersRepository.processNext`). RECEIVED rows are the queue, so nothing is lost when
 * the worker is down: it catches up at start, then runs every `PAYMENT_TRANSFER_POLL_INTERVAL_MS`.
 * Several workers can run at once; each transfer is taken by one.
 */
@Injectable()
export class PaymentTransferWorker implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(PaymentTransferWorker.name);
  private timer?: NodeJS.Timeout;
  private polling = false;

  constructor(private readonly transfers: PaymentTransfersRepository) {}

  onModuleInit(): void {
    void this.pollOnce();
    this.timer = setInterval(() => void this.pollOnce(), POLL_INTERVAL_MS);
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
  }

  /** One pass; returns how many transfers it processed. Public for tests; the interval calls it. */
  async pollOnce(now = new Date()): Promise<number> {
    if (this.polling) return 0;
    this.polling = true;
    let processed = 0;
    try {
      while (processed < BATCH) {
        const transfer = await this.transfers.processNext(now);
        if (!transfer) break;
        processed += 1;
        this.logger.log(
          `SePay transfer ${transferLabel(transfer)}: ${transfer.status}${transfer.reason ? ` (${transfer.reason})` : ''}`,
        );
      }
    } catch (error) {
      this.logger.error(`poll failed: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      this.polling = false;
    }
    return processed;
  }
}
