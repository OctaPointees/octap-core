import { Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { OrganizationClosureService } from './organization-closure.service.js';

const POLL_INTERVAL_MS = Number(process.env.ORGANIZATION_SUSPENSION_POLL_INTERVAL_MS ?? 60_000);

/**
 * Runs approved closings (#19, `OrganizationClosureService`): each pass refunds what is still due, then
 * archives what came due. The two steps fail on their own, and within each one closing failing leaves
 * the others. Polls on the suspensions' interval (`ORGANIZATION_SUSPENSION_POLL_INTERVAL_MS`, a
 * minute), once at start to catch up. Several workers can run it at once: a closing's refund pass holds
 * its request's lock and another worker skips it, and the archive is applied under the organization's
 * lock, once.
 */
@Injectable()
export class OrganizationClosureWorker implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(OrganizationClosureWorker.name);
  private timer?: NodeJS.Timeout;
  private polling = false;

  constructor(private readonly closings: OrganizationClosureService) {}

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
      try {
        await this.closings.refundDue(now);
      } catch (error) {
        this.logger.error(`refund pass failed: ${error instanceof Error ? error.message : String(error)}`);
      }
      try {
        const applied = await this.closings.applyDue(now);
        if (applied > 0) this.logger.log(`archived ${applied} organizations whose closing came due`);
        return applied;
      } catch (error) {
        this.logger.error(`archive pass failed: ${error instanceof Error ? error.message : String(error)}`);
        return 0;
      }
    } finally {
      this.polling = false;
    }
  }
}
