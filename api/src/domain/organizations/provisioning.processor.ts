import { Injectable, Logger } from '@nestjs/common';
import { OrganizationsRepository } from '#infra/db/repositories/organizations.repository.js';
import type { OperationsRepository } from '#infra/db/repositories/operations.repository.js';
import { ProgramsRepository } from '#infra/db/repositories/programs.repository.js';
import { SuiClientService } from '#infra/clients/sui/sui.client.js';
import { ProgramsService } from '../programs/programs.service.js';
import {
  budgetCapOf,
  expiryMsOf,
  programShardCount,
  programTermsProblem,
  type ProgramTermsInput,
} from './program-terms.js';
import { NOTICE_DAYS } from '@octap/contracts';
type Operation = Awaited<ReturnType<OperationsRepository['claimNextPending']>>[number];
/**
 * Worker-only: sets up the program an approved `PROVISION_PROGRAM` request describes, telling the
 * Owner how it ended (`program.provisioned` or `program.provision.failed`). Three chain stages can
 * partially succeed, so an unknown outcome is never retried.
 */
@Injectable()
export class OrganizationProvisioningProcessor {
  private readonly logger = new Logger(OrganizationProvisioningProcessor.name);
  constructor(
    private readonly organizations: OrganizationsRepository,
    private readonly programs: ProgramsService,
    private readonly programRepo: ProgramsRepository,
    private readonly sui: SuiClientService,
  ) {}
  async process(operation: Operation) {
    let attempted = false;
    try {
      if (!(await this.organizations.active(operation.tenantId))) throw new Error('Inactive organization');
      if (await this.programRepo.findByOrganization(operation.tenantId)) throw new Error('Program already reserved');
      const terms = operation.payload as Record<string, unknown>;
      // The bands only: the Owner's reasons stayed on the request the System Admin approved.
      const problem = programTermsProblem(terms, false);
      if (problem) throw new Error(problem);
      const { earnBps, pointValueVnd, noticeDays, totalBudget, budgetCap } = terms as unknown as ProgramTermsInput;
      const issuerRecipient = await this.sui.issuerAddress();
      attempted = true;
      await this.programs.provisionForOrganization({
        organizationId: operation.tenantId,
        earnBps,
        pointValueVnd: pointValueVnd ?? 1,
        noticeDays: noticeDays ?? NOTICE_DAYS.default,
        expiryMs: expiryMsOf(terms as unknown as ProgramTermsInput),
        totalBudget,
        budgetCap: budgetCapOf({ totalBudget, budgetCap }),
        shardCount: programShardCount(),
        issuerRecipient,
      });
      await this.organizations.settle(operation, 'SUBMITTED');
    } catch (error) {
      this.logger.error(
        `Organization provisioning ${operation.id} failed (chain attempted: ${attempted})`,
        error instanceof Error ? error.stack : String(error),
      );
      if (attempted)
        await this.organizations.settle(
          operation,
          'UNKNOWN',
          'Provisioning may have partially executed on chain. Operator reconciliation is required before retrying.',
        );
      else
        await this.organizations.settle(
          operation,
          'FAILED',
          'Provisioning prerequisites are unavailable or organization/program state changed. No chain provisioning was attempted.',
        );
    }
  }
}
