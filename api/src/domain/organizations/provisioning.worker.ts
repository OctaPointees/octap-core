import { Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { OperationsRepository } from '#infra/db/repositories/operations.repository.js';
import {
  ORGANIZATION_ADMIN_COMMANDS,
  ORGANIZATION_BUDGET_TOP_UP_COMMAND,
  ORGANIZATION_EARN_RATE_CHANGE_COMMAND,
  OrganizationsRepository,
} from '#infra/db/repositories/organizations.repository.js';
import { BudgetTopUpProcessor } from './budget-top-up.processor.js';
import { EarnRateChangeProcessor } from './earn-rate-change.processor.js';
import { OrganizationProvisioningProcessor } from './provisioning.processor.js';
import { ProgramsRepository } from '#infra/db/repositories/programs.repository.js';

/** Runs the commands that need the program admin key. */
@Injectable()
export class OrganizationProvisioningWorker implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(OrganizationProvisioningWorker.name);
  private timer?: ReturnType<typeof setInterval>;
  private running = false;
  constructor(
    private readonly operations: OperationsRepository,
    private readonly organizations: OrganizationsRepository,
    private readonly processor: OrganizationProvisioningProcessor,
    private readonly topUps: BudgetTopUpProcessor,
    private readonly earnRates: EarnRateChangeProcessor,
    private readonly programs: ProgramsRepository,
  ) {}
  onModuleInit() {
    if (process.env.ORG_PROVISION_WORKER_ENABLED !== 'true') return;
    const interval = Number(process.env.ORG_PROVISION_POLL_INTERVAL_MS ?? 3000);
    this.timer = setInterval(
      () => {
        void this.pollOnce();
      },
      Number.isFinite(interval) && interval >= 100 ? interval : 3000,
    );
    void this.pollOnce();
  }
  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
  }
  async pollOnce() {
    if (this.running) return;
    this.running = true;
    try {
      await this.organizations.recoverStale(30 * 60 * 1000);
      // Changes whose notice ended go first, so the rotation one queues runs in this same tick.
      await this.programs.applyDueRuleChanges();
      const jobs = await this.operations.claimNextPending(ORGANIZATION_ADMIN_COMMANDS, 1);
      for (const job of jobs) {
        const processor =
          job.commandType === ORGANIZATION_BUDGET_TOP_UP_COMMAND
            ? this.topUps
            : job.commandType === ORGANIZATION_EARN_RATE_CHANGE_COMMAND
              ? this.earnRates
              : this.processor;
        await processor.process(job);
      }
    } catch {
      this.logger.error('Organization provisioning poll failed; durable command state will be recovered.');
    } finally {
      this.running = false;
    }
  }
}
