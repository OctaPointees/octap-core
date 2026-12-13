import { Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { OrganizationSuspensionsRepository } from '#infra/db/repositories/organization-suspensions.repository.js';
import { OutboundEmailsService } from '#domain/mail/outbound-emails.service.js';
import { suspensionEmailComposer } from './suspension-email.js';

const POLL_INTERVAL_MS = Number(process.env.ORGANIZATION_SUSPENSION_POLL_INTERVAL_MS ?? 60_000);

/**
 * Applies the suspensions OctaP scheduled once their notice has run out (OCT-439): the organization
 * becomes SUSPENDED and `organization.suspended` goes out. Polls, since nothing else happens at that
 * moment. Runs once at start, to catch up on what came due while no worker ran, then every
 * `ORGANIZATION_SUSPENSION_POLL_INTERVAL_MS` (a minute). Several workers can run it at once: each
 * suspension is applied under its organization's lock, once.
 */
@Injectable()
export class OrganizationSuspensionWorker implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(OrganizationSuspensionWorker.name);
  private timer?: NodeJS.Timeout;
  private polling = false;

  constructor(
    private readonly suspensions: OrganizationSuspensionsRepository,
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

  /** One pass; returns how many organizations it suspended. Public for tests; the interval calls it. */
  async pollOnce(now = new Date()): Promise<number> {
    if (this.polling) return 0;
    this.polling = true;
    try {
      const applied = await this.suspensions.applyDue(
        now,
        this.outbound ? suspensionEmailComposer(this.outbound) : null,
      );
      if (applied > 0) this.logger.log(`suspended ${applied} organizations whose notice ran out`);
      return applied;
    } catch (error) {
      this.logger.error(`poll failed: ${error instanceof Error ? error.message : String(error)}`);
      return 0;
    } finally {
      this.polling = false;
    }
  }
}
