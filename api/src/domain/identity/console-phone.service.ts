import { BadRequestException, ConflictException, Injectable, Optional } from '@nestjs/common';
import { OnboardingMonitorService } from './onboarding-monitor.service.js';
import { ConsoleConflictError } from '#infra/db/repositories/console-access.js';
import type { ConsoleOnboarding, ConsolePhone, ConsoleProfile, SentPhoneCode } from '@octap/contracts';
import { ConsoleOnboardingRepository } from '#infra/db/repositories/console-onboarding.repository.js';
import { OneTimeCodesService } from '#domain/otp/one-time-codes.service.js';
import type { Locale } from '#domain/messages/locale.js';
import { consolePhoneTarget, customerPhoneNumber, wrongCode } from './customer-phone.js';

const phoneTaken = () =>
  new ConflictException('This phone number belongs to another OctaP account. Use a different number.');

/**
 * A business user's own phone number (onboarding): a 6-digit code by SMS, then the code. Applying for
 * an organization needs a verified number, and one number belongs to one account.
 */
@Injectable()
export class ConsolePhoneService {
  constructor(
    private readonly onboardingRepo: ConsoleOnboardingRepository,
    private readonly codes: OneTimeCodesService,
    @Optional() private readonly monitor?: OnboardingMonitorService,
  ) {}

  onboarding(userId: string): Promise<ConsoleOnboarding> {
    return this.onboardingRepo.onboarding(userId);
  }

  /** The person's own first and last name (onboarding): 1 to 80 characters each. */
  async profile(userId: string, body: { firstName?: unknown; lastName?: unknown }): Promise<ConsoleProfile> {
    const name = (value: unknown, what: string) => {
      if (typeof value !== 'string' || !value.trim() || value.trim().length > 80)
        throw new BadRequestException(`${what} is required: 1 to 80 characters`);
      return value.trim().replace(/\s+/g, ' ');
    };
    const firstName = name(body?.firstName, 'First name');
    const lastName = name(body?.lastName, 'Last name');
    try {
      return await this.onboardingRepo.setProfile(userId, firstName, lastName);
    } catch (error) {
      if (error instanceof ConsoleConflictError) throw new ConflictException(error.message);
      throw error;
    }
  }

  /** A code to the number. One already on another account gets a code too, and is refused after it. */
  async send(userId: string, body: { phoneNumber?: unknown }, locale: Locale, ip?: string): Promise<SentPhoneCode> {
    const phoneNumber = customerPhoneNumber(body?.phoneNumber);
    if (phoneNumber === (await this.onboardingRepo.phoneNumberOf(userId)))
      throw new BadRequestException('This is already your phone number.');
    const issued = await this.codes.issue(
      consolePhoneTarget(phoneNumber, userId),
      { template: 'otp.phone_verify.onboarding', locale },
      { id: userId, ip },
    );
    await this.monitor?.record({ userId, step: 'PHONE_CODE_SENT' });
    return {
      phoneNumber,
      expiresAt: issued.expiresAt.toISOString(),
      resendAfter: issued.resendAfter.toISOString(),
    };
  }

  async confirm(userId: string, body: { phoneNumber?: unknown; code?: unknown }): Promise<ConsolePhone> {
    const phoneNumber = customerPhoneNumber(body?.phoneNumber);
    if (!(await this.codes.verify(consolePhoneTarget(phoneNumber, userId), body?.code))) throw wrongCode();
    const now = new Date();
    let set: 'SET' | 'TAKEN';
    try {
      set = await this.onboardingRepo.setVerifiedPhone(userId, phoneNumber, now);
    } catch (error) {
      const failure = error as { code?: string; cause?: { code?: string } };
      if ((failure.cause?.code ?? failure.code) === '23505') throw phoneTaken();
      throw error;
    }
    if (set === 'TAKEN') throw phoneTaken();
    return { phoneNumber, phoneVerifiedAt: now.toISOString() };
  }
}
