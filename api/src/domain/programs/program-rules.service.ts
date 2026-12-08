import { ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import type { ProgramRules } from '@octap/contracts';
import { ProgramsRepository } from '#infra/db/repositories/programs.repository.js';
import { ConsoleOrganizationsRepository } from '#infra/db/repositories/console-organizations.repository.js';
import { ConsoleAccessError } from '#infra/db/repositories/console-access.js';

/**
 * A program's rules over time (`program_rule_changes`): the version in force, those announced and
 * waiting for their date, and every version before, each with the date it took effect. The member
 * portal shows them to members; the console to the organization; an API key to the merchant's app.
 */
@Injectable()
export class ProgramRulesService {
  constructor(
    private readonly programs: ProgramsRepository,
    private readonly access: ConsoleOrganizationsRepository,
  ) {}

  async rules(organizationId: string): Promise<ProgramRules> {
    const rules = await this.programs.rulesOf(organizationId);
    if (!rules) throw new NotFoundException('This organization has no live loyalty program yet');
    return rules;
  }

  /** The console's route: any member of the organization. */
  async rulesAsMember(userId: string, organizationId: string): Promise<ProgramRules> {
    try {
      await this.access.withAccess(userId, organizationId, false, async () => undefined);
    } catch (error) {
      if (error instanceof ConsoleAccessError) throw new ForbiddenException('Organization access is required');
      throw error;
    }
    return this.rules(organizationId);
  }
}
