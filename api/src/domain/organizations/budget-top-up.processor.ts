import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import type { OperationsRepository } from '#infra/db/repositories/operations.repository.js';
import { OrganizationsRepository } from '#infra/db/repositories/organizations.repository.js';
import { ProgramsService } from '../programs/programs.service.js';

type Operation = Awaited<ReturnType<OperationsRepository['claimNextPending']>>[number];

/**
 * Worker-only: executes a top-up that fit within the approved budget cap, telling the Owner how it ended
 * (`budget.topped_up` or `budget.top_up.failed`). An unknown outcome is never retried.
 */
@Injectable()
export class BudgetTopUpProcessor {
  private readonly logger = new Logger(BudgetTopUpProcessor.name);
  constructor(
    private readonly organizations: OrganizationsRepository,
    private readonly programs: ProgramsService,
  ) {}
  async process(operation: Operation) {
    const { amount } = operation.payload as { amount: number };
    try {
      const { digest } = await this.programs.topUpBudget({ organizationId: operation.tenantId, amount });
      await this.organizations.settle(operation, 'SUBMITTED', null, digest);
    } catch (error) {
      this.logger.error(`Budget top-up ${operation.id} failed`, error instanceof Error ? error.stack : String(error));
      if (error instanceof NotFoundException) {
        await this.organizations.settle(operation, 'FAILED', 'The organization no longer has an active program.');
      } else {
        await this.organizations.settle(
          operation,
          'UNKNOWN',
          'The top-up may have reached the chain. Operator reconciliation is required before another top-up.',
        );
      }
    }
  }
}
