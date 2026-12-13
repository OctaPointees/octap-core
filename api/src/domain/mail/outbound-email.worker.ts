import { Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { emailQueueConfigured, OutboundEmailsService } from './outbound-emails.service.js';

const POLL_INTERVAL_MS = Number(process.env.OUTBOUND_EMAIL_POLL_INTERVAL_MS ?? 15_000);

/**
 * Sends queued email (`outbound_emails`): what the API's immediate try didn't get out, and the
 * retries. Without SMTP or `OUTBOUND_EMAIL_KEY` it does nothing, and the queue waits.
 */
@Injectable()
export class OutboundEmailWorker implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(OutboundEmailWorker.name);
  private timer?: NodeJS.Timeout;
  private polling = false;

  constructor(private readonly emails: OutboundEmailsService) {}

  onModuleInit(): void {
    if (!emailQueueConfigured()) {
      this.logger.log('email delivery is not set up (SMTP_*, OUTBOUND_EMAIL_KEY): queued emails wait');
      return;
    }
    this.timer = setInterval(() => void this.pollOnce(), POLL_INTERVAL_MS);
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
  }

  /** One pass over what is due. Public for tests; the interval calls it. */
  async pollOnce(now = new Date()): Promise<number> {
    if (this.polling) return 0;
    this.polling = true;
    try {
      return await this.emails.sendDue(now);
    } catch (error: unknown) {
      this.logger.error(`email poll failed: ${error instanceof Error ? error.message : String(error)}`);
      return 0;
    } finally {
      this.polling = false;
    }
  }
}
