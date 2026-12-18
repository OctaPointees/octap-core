import { Injectable, Logger } from '@nestjs/common';
import { BudgetAlertsRepository } from '#infra/db/repositories/budget-alerts.repository.js';
import { awaitingUntil, CreditsRepository } from '#infra/db/repositories/credits.repository.js';
import { OutboundEmailsService } from '#domain/mail/outbound-emails.service.js';
import { budgetAlertEmailComposer } from './budget-alert-email.js';

/**
 * Emails the Owners when an organization's earns start waiting for budget: once, as the first one
 * starts, with how many wait and when the oldest fails. The console bell and webhooks already have
 * `credits.earn.awaiting_budget` for each one. Never fails the caller: the earn is already held.
 */
@Injectable()
export class AwaitingBudgetNotifier {
  private readonly logger = new Logger(AwaitingBudgetNotifier.name);

  constructor(
    private readonly alerts: BudgetAlertsRepository,
    private readonly credits: CreditsRepository,
    private readonly outbound: OutboundEmailsService,
  ) {}

  async startedWaiting(organizationId: string): Promise<void> {
    try {
      const compose = budgetAlertEmailComposer(this.outbound);
      if (!compose) return;
      const waiting = await this.credits.awaitingBudgetSummary(organizationId);
      if (waiting.earns !== 1 || !waiting.oldestCreatedAt) return;
      await this.alerts.emailOwnersIfWanted(organizationId, compose, {
        type: 'credits.earn.awaiting_budget',
        data: {
          earns: waiting.earns,
          points: waiting.points,
          awaitingUntil: awaitingUntil(waiting.oldestCreatedAt).toISOString(),
        },
      });
    } catch (error) {
      this.logger.warn(
        `Could not email the Owners of ${organizationId} about earns waiting for budget: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }
}
