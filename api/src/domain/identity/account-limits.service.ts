import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { MAX_ORGANIZATIONS_PER_ACCOUNT, type PlatformAccountLimit } from '@octap/contracts';
import { AccountLimitsRepository } from '#infra/db/repositories/account-limits.repository.js';
import {
  ConsoleAccessError,
  ConsoleNotFoundError,
  ConsoleValidationError,
} from '#infra/db/repositories/console-access.js';

/**
 * A System Admin's control of how many organizations one account may hold: every account has the
 * default (Core's `ORGANIZATIONS_PER_ACCOUNT` setting, 5 unless set), and one can be given its own.
 */
@Injectable()
export class AccountLimitsService {
  constructor(private readonly accounts: AccountLimitsRepository) {}

  /** `GET /v1/platform/users?email=`. */
  find(adminId: string, email: unknown): Promise<PlatformAccountLimit> {
    if (typeof email !== 'string' || !email.includes('@') || email.length > 320)
      throw new BadRequestException('Give the account’s email');
    return this.run(() => this.accounts.byEmail(adminId, email));
  }

  /** `PUT /v1/platform/users/:userId/organization-limit`. */
  setLimit(adminId: string, userId: string, input: Record<string, unknown>): Promise<PlatformAccountLimit> {
    const limit = input?.limit;
    if (
      limit !== null &&
      (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > MAX_ORGANIZATIONS_PER_ACCOUNT)
    )
      throw new BadRequestException(
        `The limit is a whole number from 1 to ${MAX_ORGANIZATIONS_PER_ACCOUNT}, or null for the default`,
      );
    const reason = typeof input?.reason === 'string' ? input.reason.trim() : '';
    if (!reason || reason.length > 1000) throw new BadRequestException('Say why (up to 1000 characters)');
    return this.run(() => this.accounts.setLimit(adminId, userId, limit, reason));
  }

  private async run<T>(action: () => Promise<T>): Promise<T> {
    try {
      return await action();
    } catch (error) {
      if (error instanceof ConsoleAccessError) throw new ForbiddenException('Only a System Admin can do this');
      if (error instanceof ConsoleNotFoundError) throw new NotFoundException(error.message);
      if (error instanceof ConsoleValidationError) throw new BadRequestException(error.message);
      throw error;
    }
  }
}
