import { Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { LICENSE_PAYMENT_CODE_PREFIX } from '@octap/contracts';
import { SepayApiClient } from '#infra/clients/sepay/sepay-api.client.js';
import { PaymentTransfersRepository } from '#infra/db/repositories/payment-transfers.repository.js';

const INTERVAL_MS = Number(process.env.SEPAY_RECONCILE_INTERVAL_MS ?? 24 * 60 * 60 * 1000);
const HOUR_MS = 60 * 60 * 1000;
/** Read back this far each pass, so a pass missed (the worker down a day) is caught by the next. */
export const RECONCILE_LOOKBACK_MS = 72 * HOUR_MS;
/** The latest transfers are left to their webhook, so the two don't record one at the same time. */
export const RECONCILE_SETTLE_MS = 30 * 60 * 1000;

/**
 * The daily reconciliation with SePay (OCT-330 part 3): lists what came into the account over the
 * last 72 hours, bar the last 30 minutes, and records any transfer Core doesn't have yet, a webhook
 * SePay never delivered or gave up on. It only records: `PaymentTransferWorker` then matches each
 * one like a webhook's, by the same rules. Reading the same window again is harmless (a transfer is
 * recorded once), so nothing is kept between passes. Off without `SEPAY_API_TOKEN`.
 */
@Injectable()
export class SepayReconcileWorker implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(SepayReconcileWorker.name);
  private timer?: NodeJS.Timeout;
  private running = false;

  constructor(
    private readonly sepay: SepayApiClient,
    private readonly transfers: PaymentTransfersRepository,
  ) {}

  onModuleInit(): void {
    if (!this.sepay.enabled) {
      this.logger.warn('SEPAY_API_TOKEN is not set: reconciliation with SePay is off');
      return;
    }
    void this.reconcileOnce();
    this.timer = setInterval(() => void this.reconcileOnce(), INTERVAL_MS);
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
  }

  /** One pass; how many transfers it found and how many were new. Public for tests. */
  async reconcileOnce(now = new Date()): Promise<{ listed: number; recorded: number }> {
    if (this.running || !this.sepay.enabled) return { listed: 0, recorded: 0 };
    this.running = true;
    let listed = 0;
    let recorded = 0;
    try {
      const transactions = await this.sepay.listIncoming({
        from: new Date(now.getTime() - RECONCILE_LOOKBACK_MS),
        to: new Date(now.getTime() - RECONCILE_SETTLE_MS),
        search: LICENSE_PAYMENT_CODE_PREFIX,
      });
      for (const transaction of transactions) {
        if (transaction.transfer_type !== 'in' || !(transaction.amount_in > 0)) continue;
        listed += 1;
        const added = await this.transfers.recordReconciled(
          {
            id: transaction.id,
            transactionDate: transaction.transaction_date,
            accountNumber: transaction.account_number,
            transferType: 'in',
            amountVnd: transaction.amount_in,
            content: transaction.transaction_content ?? '',
            referenceCode: transaction.reference_number || null,
            code: transaction.code || null,
            gateway: transaction.bank_brand_name ?? '',
          },
          transaction,
        );
        if (added) recorded += 1;
      }
      this.logger.log(`reconciled with SePay: ${recorded} new of ${listed} transfers in`);
    } catch (error) {
      this.logger.error(`reconciliation failed: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      this.running = false;
    }
    return { listed, recorded };
  }
}
