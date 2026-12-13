import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import type { IdentityAccessReport, IdentityDataAlert } from '@octap/contracts';
import { IdentityAlertsRepository } from '#infra/db/repositories/identity-alerts.repository.js';
import {
  ConsoleAccessError,
  ConsoleConflictError,
  ConsoleNotFoundError,
} from '#infra/db/repositories/console-access.js';

/**
 * System Admins watching each other's looks at identity files: who looked at which eKYC photos and
 * certificates, and the alerts raised for many looks or looks outside a review.
 */
@Injectable()
export class IdentityAccessService {
  constructor(private readonly alerts: IdentityAlertsRepository) {}

  /** `GET /v1/platform/identity-access?days=`. */
  report(adminId: string, days: unknown): Promise<IdentityAccessReport> {
    const value = days === undefined || days === '' ? 30 : Number(days);
    if (!Number.isInteger(value) || value < 1 || value > 90)
      throw new BadRequestException('days is a whole number from 1 to 90');
    return this.run(() => this.alerts.report(adminId, value));
  }

  /** `POST /v1/platform/identity-alerts/:id/resolve`. */
  resolve(adminId: string, alertId: string, input: Record<string, unknown>): Promise<IdentityDataAlert> {
    const resolution = typeof input?.resolution === 'string' ? input.resolution.trim() : '';
    if (!resolution || resolution.length > 1000)
      throw new BadRequestException('Say what you found (up to 1000 characters)');
    return this.run(() => this.alerts.resolve(adminId, alertId, resolution));
  }

  private async run<T>(action: () => Promise<T>): Promise<T> {
    try {
      return await action();
    } catch (error) {
      if (error instanceof ConsoleAccessError) throw new ForbiddenException('Only a System Admin can do this');
      if (error instanceof ConsoleNotFoundError) throw new NotFoundException(error.message);
      if (error instanceof ConsoleConflictError) throw new ConflictException(error.message);
      throw error;
    }
  }
}
