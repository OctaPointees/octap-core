import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import {
  BUDGET_ALERT_LIMITS,
  type BudgetAlertSettings,
  type BudgetAlertsDto,
  type UpdateBudgetAlertsRequest,
} from '@octap/contracts';
import {
  ConsoleAccessError,
  ConsoleOrganizationsRepository,
} from '#infra/db/repositories/console-organizations.repository.js';
import { BudgetAlertsRepository, settingsOf } from '#infra/db/repositories/budget-alerts.repository.js';

type Program = NonNullable<Awaited<ReturnType<BudgetAlertsRepository['programOf']>>>;

const toDto = (program: Program): BudgetAlertsDto => ({
  organizationId: program.organizationId,
  ...settingsOf(program),
  updatedAt: program.budgetAlertsUpdatedAt?.toISOString() ?? null,
});

/**
 * Checks the Owner's alert settings: every field present, in its bounds (`BUDGET_ALERT_LIMITS`),
 * at least one percentage. Percentages come back sorted, each once.
 */
export function parseBudgetAlerts(body: unknown): BudgetAlertSettings {
  if (!body || typeof body !== 'object') throw new BadRequestException('A body with the alert settings is required');
  const input = body as Record<string, unknown>;
  const { usedPercents: percents, daysLeft, dailyPoints, quietHours } = BUDGET_ALERT_LIMITS;

  if (!Array.isArray(input.usedPercents) || input.usedPercents.length === 0)
    throw new BadRequestException('usedPercents needs at least one percentage');
  const usedPercents = [...new Set(input.usedPercents)].sort((a, b) => Number(a) - Number(b));
  if (usedPercents.length > percents.count)
    throw new BadRequestException(`usedPercents takes at most ${percents.count} percentages`);
  for (const percent of usedPercents)
    if (!Number.isInteger(percent) || (percent as number) < percents.min || (percent as number) > percents.max)
      throw new BadRequestException(
        `Each of usedPercents must be a whole number from ${percents.min} to ${percents.max}`,
      );

  const optional = (name: string, bounds: { min: number; max: number }): number | null => {
    const value = input[name];
    if (value === null) return null;
    if (!Number.isSafeInteger(value) || (value as number) < bounds.min || (value as number) > bounds.max)
      throw new BadRequestException(`${name} must be null (off) or a whole number from ${bounds.min} to ${bounds.max}`);
    return value as number;
  };
  if (typeof input.email !== 'boolean') throw new BadRequestException('email must be true or false');
  return {
    usedPercents: usedPercents as number[],
    daysLeft: optional('daysLeft', daysLeft),
    dailyPoints: optional('dailyPoints', dailyPoints),
    quietHours: optional('quietHours', quietHours),
    email: input.email,
  };
}

/**
 * The issuance budget's alerts (`BudgetAlertSettings`): every member reads them, only an Owner
 * changes them, and every change goes to the audit log with its old and new values. No review: they
 * decide who is told what, not what the program does.
 */
@Injectable()
export class BudgetAlertsService {
  constructor(
    private readonly access: ConsoleOrganizationsRepository,
    private readonly alerts: BudgetAlertsRepository,
  ) {}

  read(userId: string, organizationId: string): Promise<BudgetAlertsDto> {
    return this.guard(
      this.access.withAccess(userId, organizationId, false, async (tx) =>
        toDto(await this.programIn(tx, organizationId)),
      ),
    );
  }

  update(userId: string, organizationId: string, body: UpdateBudgetAlertsRequest): Promise<BudgetAlertsDto> {
    const settings = parseBudgetAlerts(body);
    return this.guard(
      this.access.withAccess(userId, organizationId, true, async (tx) =>
        toDto(await this.alerts.update(tx, await this.programIn(tx, organizationId), settings)),
      ),
    );
  }

  private async programIn(tx: Parameters<BudgetAlertsRepository['programOf']>[0], organizationId: string) {
    const program = await this.alerts.programOf(tx, organizationId);
    if (!program || program.status === 'PROVISIONING' || program.status === 'FAILED')
      throw new NotFoundException('This organization has no program yet');
    return program;
  }

  private async guard<T>(work: Promise<T>): Promise<T> {
    try {
      return await work;
    } catch (error) {
      if (error instanceof ConsoleAccessError)
        throw new ForbiddenException(error.message || 'Only an Owner can change the budget alerts');
      throw error;
    }
  }
}
