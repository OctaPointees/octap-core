import { Injectable, Logger, ServiceUnavailableException, UnauthorizedException } from '@nestjs/common';
import { PaymentTransfersRepository, type SepayTransfer } from '#infra/db/repositories/payment-transfers.repository.js';
import { verifySepayWebhook } from './sepay-signature.js';

/**
 * Receives SePay's transfer notifications (OCT-330 part 2): checks the signature, records the
 * transfer and answers at once. Matching it to an order and granting the license happen later, in
 * `PaymentTransferWorker`, so the reply never waits on that work and SePay's 30 seconds hold.
 */
@Injectable()
export class SepayWebhookService {
  private readonly logger = new Logger(SepayWebhookService.name);

  constructor(private readonly transfers: PaymentTransfersRepository) {}

  /** Throws 503 (SePay retries later) until the secret is set, and 401 on a bad signature. */
  authenticate(rawBody: Buffer | undefined, signature: string | undefined, timestamp: string | undefined): void {
    const secret = process.env.SEPAY_WEBHOOK_SECRET;
    if (!secret) throw new ServiceUnavailableException('License payments are not configured');
    if (!verifySepayWebhook({ rawBody, signature, timestamp, secret })) {
      this.logger.warn('Refused a SePay webhook with a missing, stale or wrong signature');
      throw new UnauthorizedException('Invalid SePay signature');
    }
  }

  /** Records the transfer once; a resent one is already there and changes nothing. */
  async receive(transfer: SepayTransfer, raw: Record<string, unknown>): Promise<{ success: true }> {
    const recorded = await this.transfers.record(transfer, raw, 'WEBHOOK');
    if (!recorded) this.logger.log(`SePay transfer ${transfer.id} was already recorded`);
    return { success: true };
  }
}
