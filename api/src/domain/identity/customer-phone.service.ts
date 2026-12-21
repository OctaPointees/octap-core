import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import type { CustomerPhone, SentPhoneCode } from '@octap/contracts';
import { IdentityRepository } from '#infra/db/repositories/identity.repository.js';
import { OneTimeCodesService } from '#domain/otp/one-time-codes.service.js';
import type { Locale } from '#domain/messages/locale.js';
import { readCustomerToken } from './customer-token.js';
import { customerPhoneNumber, phoneTaken, phoneTarget, requireConsent, wrongCode } from './customer-phone.js';

/**
 * A signed-in member adds or changes the number a business has for them (OCT-280), from the merchant's
 * page through `@octap/browser-sdk`: a code to the new number, then the code. The customer token Core
 * signed at sign-in says who they are and which business. Only that business's number changes; the
 * old one is then free for another of its members. Other businesses keep the number they have.
 */
@Injectable()
export class CustomerPhoneService {
  constructor(
    private readonly repo: IdentityRepository,
    private readonly codes: OneTimeCodesService,
  ) {}

  /**
   * A code to the new number. A number another member of the business has gets one too, and is
   * refused only after the right code (`confirm`), so this never tells whose number it is.
   */
  async send(
    body: { customerToken?: unknown; phoneNumber?: unknown; consent?: unknown },
    locale: Locale,
    ip?: string,
  ): Promise<SentPhoneCode> {
    const { customer, member, organizationId } = await this.member(body.customerToken);
    const phoneNumber = customerPhoneNumber(body.phoneNumber);
    requireConsent(body.consent);
    if (phoneNumber === member.phoneNumber) throw new BadRequestException('This is already your phone number.');
    const organization = await this.repo.findSignInOrganization(organizationId);
    const issued = await this.codes.issue(
      phoneTarget(phoneNumber),
      { template: 'otp.phone_verify.change', locale, organizationName: organization?.name ?? '' },
      { id: customer.id, ip },
    );
    return {
      phoneNumber,
      expiresAt: issued.expiresAt.toISOString(),
      resendAfter: issued.resendAfter.toISOString(),
    };
  }

  /** The customer agreed to give the number to this business when they asked for the code. */
  async confirm(body: { customerToken?: unknown; phoneNumber?: unknown; code?: unknown }): Promise<CustomerPhone> {
    const { customer, organizationId } = await this.member(body.customerToken);
    const phoneNumber = customerPhoneNumber(body.phoneNumber);
    if (!(await this.codes.verify(phoneTarget(phoneNumber), body.code))) throw wrongCode();
    const now = new Date();
    const set = await this.repo.setMemberPhone(organizationId, customer.id, phoneNumber, {
      verifiedAt: now,
      consentAt: now,
    });
    if (set === 'TAKEN') throw phoneTaken();
    if (set === 'NOT_MEMBER') throw signInAgain();
    return { phoneNumber, phoneVerifiedAt: now.toISOString() };
  }

  /** The customer token Core signed at sign-in, for an active customer who is a member of its business. */
  private async member(token: unknown) {
    const signingKey = process.env.CUSTOMER_TOKEN_SIGNING_KEY?.trim();
    if (!signingKey) throw new ServiceUnavailableException('Customer sign-in is not configured');
    const key = Buffer.from(signingKey, 'base64');
    const claims = readCustomerToken(key, token);
    if (!claims) throw signInAgain();
    const customer = await this.repo.findCustomerById(claims.sub);
    if (!customer) throw signInAgain();
    if (customer.status !== 'ACTIVE') throw new ForbiddenException('This customer account is not active');
    const member = await this.repo.findEnrollment(claims.aud, customer.id);
    if (!member) throw signInAgain();
    return { customer, member, organizationId: claims.aud };
  }
}

const signInAgain = () => new UnauthorizedException('Sign in again: the sign-in is missing, invalid or expired.');
