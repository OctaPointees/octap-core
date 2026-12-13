import { BadRequestException, ForbiddenException, HttpException, Injectable, Logger } from '@nestjs/common';
import type { OnboardingWizardStep, PlatformOnboardingMetrics } from '@octap/contracts';
import {
  OnboardingEventsRepository,
  type OnboardingEvent,
  type OnboardingEventStep,
} from '#infra/db/repositories/onboarding-events.repository.js';
import { ConsoleAccessError, UUID_PATTERN } from '#infra/db/repositories/console-access.js';

const WIZARD_STEPS: Record<OnboardingWizardStep, OnboardingEventStep> = {
  TYPE: 'WIZARD_TYPE',
  DETAILS: 'WIZARD_DETAILS',
  REVIEW: 'WIZARD_REVIEW',
  VERIFY: 'VERIFY_OPENED',
};
const DAY_MS = 24 * 60 * 60 * 1000;
export const MAX_MONITOR_DAYS = 90;

/**
 * Why the details-step check refused, as a short code for the monitor (never what was typed). The
 * messages are this code base's own (`console-organizations.service`, `onboarding-rules`, the
 * website probe).
 */
export function refusalCode(error: unknown): string {
  const status = error instanceof HttpException ? error.getStatus() : 500;
  const message = error instanceof Error ? error.message : '';
  if (status === 503) return 'register_unreachable';
  if (/CCCD is registered to another account/.test(message)) return 'national_id_taken';
  if (/tax ID is registered to another account/.test(message)) return 'tax_id_taken';
  if (/not in the national business register/.test(message)) return 'tax_id_not_registered';
  if (/only an operating company/.test(message)) return 'company_not_operating';
  if (/same domain as your website/.test(message)) return 'terms_other_domain';
  if (/^The terms of use page/.test(message)) return 'terms_page_problem';
  if (/^The website/.test(message)) return 'website_problem';
  if (status === 409) return 'conflict';
  return status < 500 ? 'invalid_input' : 'error';
}

/**
 * The System Admin's onboarding monitor: records the steps of business onboarding that leave no
 * other trace, and reads where people stop and how eKYC, certificates and reviews are doing.
 */
@Injectable()
export class OnboardingMonitorService {
  private readonly logger = new Logger(OnboardingMonitorService.name);

  constructor(private readonly events: OnboardingEventsRepository) {}

  /** Records a step. Never fails the person's request: a lost event only makes the monitor less exact. */
  async record(event: OnboardingEvent): Promise<void> {
    try {
      await this.events.record(event);
    } catch (error) {
      this.logger.warn(`Onboarding event ${event.step} not recorded: ${(error as Error).message}`);
    }
  }

  /** A wizard page the console reports reaching. */
  async page(userId: string, body: { step?: unknown; organizationId?: unknown }): Promise<void> {
    const step = typeof body?.step === 'string' ? WIZARD_STEPS[body.step as OnboardingWizardStep] : undefined;
    if (!step || !Object.hasOwn(WIZARD_STEPS, body.step as string))
      throw new BadRequestException(`step must be one of ${Object.keys(WIZARD_STEPS).join(', ')}`);
    const organizationId =
      typeof body.organizationId === 'string' && UUID_PATTERN.test(body.organizationId)
        ? body.organizationId
        : undefined;
    try {
      await this.events.recordPage(userId, step, organizationId);
    } catch (error) {
      this.logger.warn(`Onboarding page ${step} not recorded: ${(error as Error).message}`);
    }
  }

  /** The last `days` days (1 to 90, 30 by default), up to now. */
  async metrics(adminId: string, days: unknown): Promise<PlatformOnboardingMetrics> {
    const period = days === undefined || days === '' ? 30 : Number(days);
    if (!Number.isInteger(period) || period < 1 || period > MAX_MONITOR_DAYS)
      throw new BadRequestException(`days must be a whole number from 1 to ${MAX_MONITOR_DAYS}`);
    const until = new Date();
    try {
      return await this.events.metrics(adminId, new Date(until.getTime() - period * DAY_MS), until);
    } catch (error) {
      if (error instanceof ConsoleAccessError) throw new ForbiddenException('System Admin role required');
      throw error;
    }
  }
}
