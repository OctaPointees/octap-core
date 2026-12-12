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
import { readCustomerToken } from './customer-token.js';
import { customerPhoneNumber, phoneTaken, phoneTarget, requireConsent, wrongCode } from './customer-phone.js';

/**
 * A signed-in customer adds or changes their phone number (OCT-280), from the merchant's page through
 * `@octap/browser-sdk`: a code to the new number, then the code. The customer token Core signed at
 * sign-in says who they are. Verifying a new number replaces the old one, which is then free for
 * another customer.
 */
@Injectable()
export class CustomerPhoneService {
  constructor(
    private readonly repo: IdentityRepository,
    private readonly codes: OneTimeCodesService,
  ) {}

  /**
   * A code to the new number. A number another customer has gets one too, and is refused only after
   * the right code (`confirm`), so this never tells whose number belongs to an OctaP customer.
   */
  async send(
    body: { customerToken?: unknown; phoneNumber?: unknown; consent?: unknown },
    ip?: string,
  ): Promise<SentPhoneCode> {
    const customer = await this.customer(body.customerToken);
    const phoneNumber = customerPhoneNumber(body.phoneNumber);
    requireConsent(body.consent);
    if (phoneNumber === customer.phoneNumber) throw new BadRequestException('This is already your phone number.');
    const issued = await this.codes.issue(phoneTarget(phoneNumber), { id: customer.id, ip });
    return {
      phoneNumber,
      expiresAt: issued.expiresAt.toISOString(),
      resendAfter: issued.resendAfter.toISOString(),
    };
  }

  /**
   * The customer agreed to share the number when they asked for the code: with the business whose
   * customer token they used (OCT-424). A business they shared their number with before keeps
   * seeing it, now the new one; any other business doesn't.
   */
  async confirm(body: { customerToken?: unknown; phoneNumber?: unknown; code?: unknown }): Promise<CustomerPhone> {
    const { customer, organizationId } = await this.customerAndBusiness(body.customerToken);
    const phoneNumber = customerPhoneNumber(body.phoneNumber);
    if (!(await this.codes.verify(phoneTarget(phoneNumber), body.code))) throw wrongCode();
    const now = new Date();
    const set = await this.repo.setVerifiedPhone(
      customer.id,
      phoneNumber,
      { verifiedAt: now, consentAt: now },
      organizationId,
    );
    if (set === 'TAKEN') throw phoneTaken();
    return { phoneNumber, phoneVerifiedAt: now.toISOString() };
  }

  private async customer(token: unknown) {
    return (await this.customerAndBusiness(token)).customer;
  }

  /** The customer token Core signed at sign-in, for an active customer, and the business it is for. */
  private async customerAndBusiness(token: unknown) {
    const signingKey = process.env.CUSTOMER_TOKEN_SIGNING_KEY?.trim();
    if (!signingKey) throw new ServiceUnavailableException('Customer sign-in is not configured');
    const key = Buffer.from(signingKey, 'base64');
    const claims = readCustomerToken(key, token);
    if (!claims) throw new UnauthorizedException('Sign in again: the sign-in is missing, invalid or expired.');
    const customer = await this.repo.findCustomerById(claims.sub);
    if (!customer) throw new UnauthorizedException('Sign in again: the sign-in is missing, invalid or expired.');
    if (customer.status !== 'ACTIVE') throw new ForbiddenException('This customer account is not active');
    return { customer, organizationId: claims.aud };
  }
}
