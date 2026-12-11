import { BadRequestException, ConflictException, Injectable } from '@nestjs/common';
import type { ConsoleOnboarding, ConsolePhone, SentPhoneCode } from '@octap/contracts';
import { ConsoleOnboardingRepository } from '#infra/db/repositories/console-onboarding.repository.js';
import { OneTimeCodesService } from '#domain/otp/one-time-codes.service.js';
import { customerPhoneNumber, phoneTarget, wrongCode } from './customer-phone.js';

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
  ) {}

  onboarding(userId: string): Promise<ConsoleOnboarding> {
    return this.onboardingRepo.onboarding(userId);
  }

  /** A code to the number. One already on another account gets a code too, and is refused after it. */
  async send(userId: string, body: { phoneNumber?: unknown }, ip?: string): Promise<SentPhoneCode> {
    const phoneNumber = customerPhoneNumber(body?.phoneNumber);
    if (phoneNumber === (await this.onboardingRepo.phoneNumberOf(userId)))
      throw new BadRequestException('This is already your phone number.');
    const issued = await this.codes.issue(phoneTarget(phoneNumber), { id: userId, ip });
    return {
      phoneNumber,
      expiresAt: issued.expiresAt.toISOString(),
      resendAfter: issued.resendAfter.toISOString(),
    };
  }

  async confirm(userId: string, body: { phoneNumber?: unknown; code?: unknown }): Promise<ConsolePhone> {
    const phoneNumber = customerPhoneNumber(body?.phoneNumber);
    if (!(await this.codes.verify(phoneTarget(phoneNumber), body?.code))) throw wrongCode();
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
