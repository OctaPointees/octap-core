import { Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { OrganizationClosuresRepository } from '#infra/db/repositories/organization-closures.repository.js';
import { OutboundEmailsService } from '#domain/mail/outbound-emails.service.js';
import { closureEmailComposer } from './closure-email.js';

const POLL_INTERVAL_MS = Number(process.env.ORGANIZATION_SUSPENSION_POLL_INTERVAL_MS ?? 60_000);

/**
 * Archives the organizations whose approved closing came due (#19): `organization.closed` goes out,
 * then the API keys are revoked and the webhooks turned off. Polls on the suspensions' interval
 * (`ORGANIZATION_SUSPENSION_POLL_INTERVAL_MS`, a minute), once at start to catch up. Several workers
 * can run it at once: each closing is applied under its organization's lock, once.
 */
@Injectable()
export class OrganizationClosureWorker implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(OrganizationClosureWorker.name);
  private timer?: NodeJS.Timeout;
  private polling = false;

  constructor(
    private readonly closures: OrganizationClosuresRepository,
    /** Absent in tests that only apply: no email then. */
    private readonly outbound?: OutboundEmailsService,
  ) {}

  onModuleInit(): void {
    void this.pollOnce();
    this.timer = setInterval(() => void this.pollOnce(), POLL_INTERVAL_MS);
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
  }

  /** One pass; returns how many organizations it archived. Public for tests; the interval calls it. */
  async pollOnce(now = new Date()): Promise<number> {
    if (this.polling) return 0;
    this.polling = true;
    try {
      const applied = await this.closures.applyDue(now, this.outbound ? closureEmailComposer(this.outbound) : null);
      if (applied > 0) this.logger.log(`archived ${applied} organizations whose closing came due`);
      return applied;
    } catch (error) {
      this.logger.error(`poll failed: ${error instanceof Error ? error.message : String(error)}`);
      return 0;
    } finally {
      this.polling = false;
    }
  }
}
