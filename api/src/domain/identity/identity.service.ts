import {
  Inject,
  Injectable,
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { createHash, randomBytes } from 'node:crypto';
import type { Redis } from 'ioredis';
import type {
  CustomerSignInPhoneRequired,
  CustomerSignInResult,
  MarketingChannel,
  SentPhoneCode,
  SignInProfileField,
  VerifyCustomerResponse,
  ZkLoginProofInputs,
} from '@octap/contracts';
import { REDIS_CLIENT } from '#infra/cache/redis.provider.js';
import {
  EnrollmentRefusedError,
  IdentityRepository,
  PhoneTakenError,
  type MemberDetails,
} from '#infra/db/repositories/identity.repository.js';
import { EnokiClient, EnokiTokenRejectedError } from '#infra/clients/enoki/enoki.client.js';
import { GoogleIdentityClient, type VerifiedGoogleCustomer } from '#infra/clients/google/google-identity.client.js';
import { OneTimeCodesService, oneTimeCodeDelivery } from '#domain/otp/one-time-codes.service.js';
import { customerProfile, type CustomerProfileInput } from './sign-in-profile.js';
import { readCustomerToken, signCustomerToken } from './customer-token.js';
import { canonicalOrigin } from './sign-in-origins.js';
import { shortLivedNonce } from './session-key-life.js';
import { customerPhoneNumber, phoneTaken, phoneTarget, requireConsent, wrongCode } from './customer-phone.js';
import type { Locale } from '#domain/messages/locale.js';

const organizationNotActive = () => new ConflictException('This organization is not accepting members');
const customerNotActive = () => new ForbiddenException('This customer account is not active');
const originNotAllowed = () =>
  new ForbiddenException(
    'This website is not allowed to sign customers in to this organization. Its Owner or Developer adds it under sign-in origins in the console.',
  );
const signInExpired = () => new NotFoundException('This sign-in expired. Close this window and sign in again.');
/** Codes are off here (OCT-280): a new customer can't verify a phone number, so can't sign up yet. */
const signUpUnavailable = () =>
  new ServiceUnavailableException("New accounts can't be created here right now. Please try again later.");
const invalidToken = () => new UnauthorizedException('The sign-in token is invalid or has expired; sign in again');

/** How long a started sign-in waits for Google, and the longest a customer token lasts. */
export const SIGN_IN_REQUEST_TTL_SECONDS = 600;
export const CUSTOMER_TOKEN_TTL_SECONDS = 3600;

/** A Sui-flagged public key in base64: an Ed25519 key is 44 characters, other schemes a few more. */
const EPHEMERAL_PUBLIC_KEY = /^[A-Za-z0-9+/]{40,120}={0,2}$/;

interface PendingSignIn {
  organizationId: string;
  origin: string;
  ephemeralPublicKey: string;
  nonce: string;
  randomness: string;
  maxEpoch: number;
  estimatedExpiration: number;
  /** When the request stops working (epoch ms): the phone step gets only what is left of it. */
  expiresAt?: number;
}

/**
 * A customer past Google, new to this business, waiting on the phone step: they give it a name and a
 * number, and verify the number (OCT-280). Nothing is enrolled yet. The proof is kept rather than
 * Google's token: it is useless without the merchant page's ephemeral key. `SHARE` was the share
 * step of OCT-424, gone: one still in Redis from before is refused.
 */
interface PendingPhone {
  step?: 'VERIFY' | 'SHARE';
  organizationId: string;
  origin: string;
  endUserId: string;
  suiAddress: string;
  proof: ZkLoginProofInputs;
  maxEpoch: number;
  estimatedExpiration: number;
  /** The number the last code went to, and when the customer agreed to give the business their details. */
  phoneNumber?: string;
  consentAt?: string;
  /** Google's name, kept for this business when the customer types none. */
  googleName?: string | null;
  /** The name the customer typed with it, given to this business once the number is verified. */
  displayName?: string;
  /** The optional details this business asked for, given to it with the name. */
  profile?: CustomerProfileInput;
}

/** A name the customer typed: trimmed, inner spaces collapsed, 1 to 80 characters, no control characters. */
function customerName(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  const name = typeof value === 'string' ? value.trim().replace(/\s+/g, ' ') : '';
  // eslint-disable-next-line no-control-regex
  if (!name || name.length > 80 || /[\u0000-\u001f\u007f]/.test(name))
    throw new BadRequestException('Enter your name, up to 80 characters.');
  return name;
}

/** What the hosted sign-in page shows and carries. */
export interface SignInPageView {
  requestId: string;
  organizationName: string;
  organizationLogoUrl: string | null;
  googleClientId: string;
  nonce: string;
  origin: string;
  /** What the new-customer step asks for besides name and phone, as the organization chose. */
  profileFields: SignInProfileField[];
}

const hash = (value: string) => createHash('sha256').update(value).digest('hex');

/**
 * Customer identity (OCT-394). A customer signs in on Core's own page, never on the merchant's: Google
 * issues the id_token to Core's origin, Core resolves and enrolls the customer and builds their
 * zkLogin proof, and the merchant's page receives only the proof (for its own ephemeral key) and a
 * customer token Core signed for that one organization. The merchant's backend checks that token
 * with `verifyCustomer`, which refuses a token issued for another organization.
 *
 * There is still no password and no session: a sensitive action (claim, voucher use) is authorized
 * by the customer's own zkLogin signature on that transaction, which only the merchant page that
 * holds the ephemeral key can make.
 */
@Injectable()
export class IdentityService {
  constructor(
    private readonly repo: IdentityRepository,
    private readonly enoki: EnokiClient,
    private readonly google: GoogleIdentityClient,
    private readonly codes: OneTimeCodesService,
    @Inject(REDIS_CLIENT) private readonly redis: Redis,
  ) {}

  /**
   * `GET /v1/identity/sign-in`, opened by `@octap/browser-sdk` in a popup. Refuses an origin the
   * organization did not allow, before anything else happens, so a result can only ever be posted
   * to a page the organization chose.
   */
  async startSignIn(params: { organizationId: string; origin: unknown; ephemeralPublicKey: unknown }) {
    const origin = canonicalOrigin(params.origin);
    if (!origin) throw new BadRequestException('origin must be the origin of the page signing in');
    if (typeof params.ephemeralPublicKey !== 'string' || !EPHEMERAL_PUBLIC_KEY.test(params.ephemeralPublicKey))
      throw new BadRequestException('ephemeralPublicKey must be a Sui public key in base64');
    const googleClientId = this.googleClientId();
    this.signingKey();

    const organization = await this.repo.findSignInOrganization(params.organizationId);
    if (!organization) throw new NotFoundException(`Organization ${params.organizationId} was not found`);
    if (organization.status !== 'ACTIVE') throw organizationNotActive();
    if (!organization.signInOrigins.includes(origin)) throw originNotAllowed();

    let nonce: Awaited<ReturnType<EnokiClient['createZkLoginNonce']>>;
    try {
      nonce = await shortLivedNonce((input) => this.enoki.createZkLoginNonce(input), params.ephemeralPublicKey);
    } catch (err: unknown) {
      // The only input is the key, which the pattern above cannot fully check.
      if (err instanceof Error && /public key/i.test(err.message))
        throw new BadRequestException('ephemeralPublicKey must be a Sui public key in base64');
      throw err;
    }
    const pending: PendingSignIn = {
      organizationId: params.organizationId,
      origin,
      ephemeralPublicKey: params.ephemeralPublicKey,
      nonce: nonce.nonce,
      randomness: nonce.randomness,
      maxEpoch: nonce.maxEpoch,
      estimatedExpiration: nonce.estimatedExpiration,
      expiresAt: Date.now() + SIGN_IN_REQUEST_TTL_SECONDS * 1000,
    };
    const requestId = randomBytes(32).toString('base64url');
    await this.redis.set(this.key(requestId), JSON.stringify(pending), 'EX', SIGN_IN_REQUEST_TTL_SECONDS);
    return {
      requestId,
      organizationName: organization.name,
      organizationLogoUrl: organization.logoUrl,
      googleClientId,
      nonce: nonce.nonce,
      origin,
      profileFields: (organization.signInProfileFields ?? []) as SignInProfileField[],
    } satisfies SignInPageView;
  }

  /**
   * `POST /v1/identity/sign-in/complete`: the page posts Google's credential. It must carry the nonce
   * of this request, which commits to the merchant page's ephemeral key, so a Google token minted for
   * anything else is refused. A request is used once.
   *
   * A customer new to this business gets `phoneRequired` instead (OCT-280), even when other businesses
   * know them: sign-in finishes on the same page with `sendSignInPhoneCode` and `verifySignInPhone`,
   * giving this business a name and a verified number. A member of this business is never asked.
   */
  async completeSignIn(
    requestId: unknown,
    credential: unknown,
  ): Promise<CustomerSignInResult | CustomerSignInPhoneRequired> {
    const raw = typeof requestId === 'string' && requestId ? await this.redis.getdel(this.key(requestId)) : null;
    if (!raw) throw signInExpired();
    const pending = JSON.parse(raw) as PendingSignIn;
    if (typeof credential !== 'string') throw new UnauthorizedException('A Google sign-in is required');
    this.signingKey();

    const google = await this.google.verifyCustomer(credential);
    if (google.nonce !== pending.nonce)
      throw new UnauthorizedException('This Google sign-in was not made for this request. Sign in again.');
    // Checked again: the list may have changed while the customer was choosing an account.
    await this.requireSignInOrganization(pending.organizationId, pending.origin);

    const { customer, suiAddress } = await this.findOrCreateCustomer(credential, google);
    const proofFor = () =>
      this.refusingBadTokens(() =>
        this.enoki.createZkLoginProof({
          jwt: credential,
          ephemeralPublicKey: pending.ephemeralPublicKey,
          randomness: pending.randomness,
          maxEpoch: pending.maxEpoch,
        }),
      );

    // What is left of the request's 10 minutes, which the merchant page's popup waits for.
    const left = () => {
      const seconds = pending.expiresAt
        ? Math.ceil((pending.expiresAt - Date.now()) / 1000)
        : SIGN_IN_REQUEST_TTL_SECONDS;
      if (seconds <= 0) throw signInExpired();
      return seconds;
    };

    // New to this business, whether or not others know them: they give it a name and a number, and
    // verify the number, before they join. Each business keeps its own.
    if (!(await this.repo.findEnrollment(pending.organizationId, customer.id))) {
      if (customer.status !== 'ACTIVE') throw customerNotActive();
      // Without codes a new member could never finish: say so now, in words for the store.
      if (oneTimeCodeDelivery() === 'off') throw signUpUnavailable();
      const ttl = left();
      const waiting: PendingPhone = {
        step: 'VERIFY',
        organizationId: pending.organizationId,
        origin: pending.origin,
        endUserId: customer.id,
        suiAddress,
        // Enoki types its arrays as iterables; in JSON they are the plain arrays the contract names.
        proof: (await proofFor()) as unknown as ZkLoginProofInputs,
        maxEpoch: pending.maxEpoch,
        estimatedExpiration: pending.estimatedExpiration,
        googleName: google.fullName ?? null,
      };
      await this.savePhoneStep(requestId as string, waiting, ttl);
      return { phoneRequired: true, displayName: google.fullName ?? null };
    }

    const memberId = await this.enroll(pending.organizationId, customer);
    const proof = (await proofFor()) as unknown as ZkLoginProofInputs;
    return this.signedIn({ ...pending, endUserId: customer.id, suiAddress, proof }, memberId);
  }

  /**
   * `POST /v1/identity/sign-in/phone` (OCT-280): sends a code to the number a customer new to this
   * business typed, once they agree to give it their details. Another number later replaces it. A
   * number another member of the business has gets a code too, and is refused only after the right
   * code: before that, saying so would tell anyone at the sign-in page whose number is a member's.
   */
  async sendSignInPhoneCode(
    requestId: unknown,
    body: {
      phoneNumber?: unknown;
      consent?: unknown;
      displayName?: unknown;
      dateOfBirth?: unknown;
      gender?: unknown;
      address?: unknown;
      occupation?: unknown;
      monthlyIncome?: unknown;
      marketingEmail?: unknown;
      marketingSms?: unknown;
      marketingZalo?: unknown;
      maritalStatus?: unknown;
    },
    locale: Locale,
    ip?: string,
  ): Promise<SentPhoneCode> {
    const { pending, ttl } = await this.phoneStep(requestId, 'VERIFY');
    const phoneNumber = customerPhoneNumber(body.phoneNumber);
    const displayName = customerName(body.displayName);
    // Only what this business's page asks for, each optional. Checked before a code is sent.
    const organization = await this.repo.findSignInOrganization(pending.organizationId);
    const profile = customerProfile(body, (organization?.signInProfileFields ?? []) as SignInProfileField[]);
    requireConsent(body.consent);
    const now = new Date();
    const issued = await this.codes.issue(
      phoneTarget(phoneNumber),
      { template: 'otp.phone_verify.sign_in', locale, organizationName: organization?.name ?? '' },
      { id: pending.endUserId, ip },
      now,
    );
    await this.savePhoneStep(
      requestId as string,
      { ...pending, phoneNumber, consentAt: now.toISOString(), displayName, profile },
      ttl,
    );
    return {
      phoneNumber,
      expiresAt: issued.expiresAt.toISOString(),
      resendAfter: issued.resendAfter.toISOString(),
    };
  }

  /**
   * `POST /v1/identity/sign-in/phone/verify`: the code sent to the number. Right: the customer joins
   * the business with the name, the verified number and the details they gave it, and sign-in
   * finishes as `completeSignIn` would have.
   */
  async verifySignInPhone(requestId: unknown, code: unknown): Promise<CustomerSignInResult> {
    const { pending } = await this.phoneStep(requestId, 'VERIFY');
    if (!pending.phoneNumber || !pending.consentAt)
      throw new BadRequestException('Ask for a code for your phone number first.');
    await this.requireSignInOrganization(pending.organizationId, pending.origin);
    if (!(await this.codes.verify(phoneTarget(pending.phoneNumber), code))) throw wrongCode();
    // The step stays: the customer can try another number.
    if (await this.repo.phoneTakenAt(pending.organizationId, pending.endUserId, pending.phoneNumber))
      throw phoneTaken();
    // Once only, even if two tabs got here.
    if (!(await this.redis.getdel(this.phoneKey(requestId as string)))) throw signInExpired();

    const customer = await this.repo.findCustomerById(pending.endUserId);
    if (!customer) throw signInExpired();
    // They agreed to give this business the number and the details, and to the offers they ticked,
    // when they asked for the code.
    const consentAt = new Date(pending.consentAt);
    const { marketing = [], ...profile } = pending.profile ?? {};
    const consentTo = (channel: MarketingChannel) => (marketing.includes(channel) ? consentAt : undefined);
    const memberId = await this.enroll(pending.organizationId, customer, {
      displayName: pending.displayName ?? pending.googleName ?? null,
      phoneNumber: pending.phoneNumber,
      phoneVerifiedAt: new Date(),
      infoConsentAt: consentAt,
      ...profile,
      emailMarketingConsentAt: consentTo('EMAIL'),
      smsMarketingConsentAt: consentTo('SMS'),
      zaloMarketingConsentAt: consentTo('ZALO'),
    });
    return this.signedIn(pending, memberId);
  }

  /**
   * The merchant backend's check of a token its frontend handed it, like Firebase Admin
   * `verifyIdToken`. Writes nothing. A token issued for another organization is refused: a customer
   * signed in at one merchant is never signed in at another. `active` matches what reward
   * operations will accept for this member right now.
   */
  async verifyCustomer(token: string, organizationId: string): Promise<VerifyCustomerResponse> {
    const claims = readCustomerToken(this.signingKey(), token);
    if (!claims) throw invalidToken();
    if (claims.aud !== organizationId)
      throw new UnauthorizedException('This sign-in token was issued for another organization');
    const customer = await this.repo.findCustomerById(claims.sub);
    const enrollment = customer ? await this.repo.findEnrollment(organizationId, customer.id) : undefined;
    return {
      endUserId: customer?.id ?? null,
      suiAddress: customer?.suiAddress ?? claims.adr,
      memberId: enrollment?.id ?? null,
      active: customer?.status === 'ACTIVE' && enrollment?.status === 'ACTIVE',
    };
  }

  /** The end of every sign-in: the customer token for this organization, and the proof. */
  private signedIn(
    session: Pick<
      PendingPhone,
      'organizationId' | 'endUserId' | 'suiAddress' | 'proof' | 'maxEpoch' | 'estimatedExpiration'
    >,
    memberId: string,
  ): CustomerSignInResult {
    const now = Math.floor(Date.now() / 1000);
    // Never outlives the signing session: past `maxEpoch` the customer must sign in again anyway.
    const exp = Math.min(now + CUSTOMER_TOKEN_TTL_SECONDS, Math.floor(session.estimatedExpiration / 1000));
    if (exp <= now) throw new ServiceUnavailableException('Sign-in could not be completed. Try again.');
    const customerToken = signCustomerToken(this.signingKey(), {
      aud: session.organizationId,
      sub: session.endUserId,
      mid: memberId,
      adr: session.suiAddress,
      iat: now,
      exp,
    });
    return {
      customerToken,
      user: { endUserId: session.endUserId, memberId, suiAddress: session.suiAddress },
      signer: { proof: session.proof, maxEpoch: session.maxEpoch, expiresAt: session.estimatedExpiration },
    };
  }

  private async requireSignInOrganization(organizationId: string, origin: string) {
    const organization = await this.repo.findSignInOrganization(organizationId);
    if (!organization) throw new NotFoundException(`Organization ${organizationId} was not found`);
    if (organization.status !== 'ACTIVE') throw organizationNotActive();
    if (!organization.signInOrigins.includes(origin)) throw originNotAllowed();
  }

  private async phoneStep(requestId: unknown, step: 'VERIFY'): Promise<{ pending: PendingPhone; ttl: number }> {
    if (typeof requestId !== 'string' || !requestId) throw signInExpired();
    const key = this.phoneKey(requestId);
    const [raw, ttl] = await Promise.all([this.redis.get(key), this.redis.ttl(key)]);
    if (!raw || ttl <= 0) throw signInExpired();
    const pending = JSON.parse(raw) as PendingPhone;
    // A share step left from before this release: that sign-in must start again.
    if ((pending.step ?? 'VERIFY') !== step) throw signInExpired();
    return { pending, ttl };
  }

  /** Within the 10 minutes the sign-in started with: a code asked for later doesn't extend them. */
  private async savePhoneStep(requestId: string, pending: PendingPhone, ttl: number) {
    await this.redis.set(this.phoneKey(requestId), JSON.stringify(pending), 'EX', ttl);
  }

  /**
   * Enrolls the customer in one organization's loyalty program. Idempotent, including for concurrent
   * requests; refuses an organization or customer that is not ACTIVE, checking again under row locks.
   * `details`: what they give the business as they join it; a member signing in again gives nothing.
   */
  private async enroll(
    organizationId: string,
    customer: { id: string; status: string },
    details?: MemberDetails,
  ): Promise<string> {
    if (customer.status !== 'ACTIVE') throw customerNotActive();
    const existing = await this.repo.findEnrollment(organizationId, customer.id);
    if (existing) {
      // Joined in another tab while this one waited for its code: this one's details still count.
      if (details) await this.setDetails(organizationId, customer.id, details);
      return existing.id;
    }
    let created: Awaited<ReturnType<IdentityRepository['enroll']>>;
    try {
      created = await this.repo.enroll({ organizationId, customerId: customer.id, details });
    } catch (err: unknown) {
      if (err instanceof EnrollmentRefusedError) {
        throw err.reason === 'ORGANIZATION_NOT_ACTIVE' ? organizationNotActive() : customerNotActive();
      }
      if (err instanceof PhoneTakenError) throw phoneTaken();
      throw err;
    }
    if (created) return created.id;
    if (details) await this.setDetails(organizationId, customer.id, details);
    const winner = await this.repo.findEnrollment(organizationId, customer.id);
    return winner!.id;
  }

  private async setDetails(organizationId: string, customerId: string, details: MemberDetails) {
    try {
      await this.repo.setMemberDetails(organizationId, customerId, details);
    } catch (err: unknown) {
      if (err instanceof PhoneTakenError) throw phoneTaken();
      throw err;
    }
  }

  /**
   * Enoki validates the token and derives the address; this binds it to a customer, and keeps Google's
   * email and picture on them when they changed (OCT-280). Names are per business: Google's name is
   * only offered at a business's sign-up.
   */
  private async findOrCreateCustomer(idToken: string, google: VerifiedGoogleCustomer) {
    const { address: suiAddress } = await this.refusingBadTokens(() => this.enoki.resolveZkLoginAddress(idToken));
    const customer =
      (await this.repo.findCustomerBySuiAddress(suiAddress)) ??
      (await this.repo.createCustomer({ suiAddress })) ??
      (await this.repo.findCustomerBySuiAddress(suiAddress))!;
    const emailChanged = google.email !== null && google.email !== customer.email;
    const otherChanged = google.avatarUrl !== customer.avatarUrl;
    if (!emailChanged && !otherChanged) return { customer, suiAddress };
    // An email another customer has is never stored, so it differs at every sign-in: then the
    // picture is written only when it changed.
    const updated = await this.repo.updateGoogleProfile(
      customer.id,
      { email: google.email ?? customer.email, avatarUrl: google.avatarUrl },
      { otherChanged },
    );
    return { customer: updated ?? customer, suiAddress };
  }

  private async refusingBadTokens<T>(call: () => Promise<T>): Promise<T> {
    try {
      return await call();
    } catch (err: unknown) {
      if (err instanceof EnokiTokenRejectedError) {
        throw new UnauthorizedException('The Google sign-in is invalid or has expired; sign in again');
      }
      throw err;
    }
  }

  private key(requestId: string) {
    return `customer-sign-in:${hash(requestId)}`;
  }

  private phoneKey(requestId: string) {
    return `customer-sign-in:phone:${hash(requestId)}`;
  }

  private googleClientId() {
    const clientId = process.env.CUSTOMER_GOOGLE_CLIENT_ID?.trim();
    if (!clientId) throw new ServiceUnavailableException('Customer sign-in is not configured');
    return clientId;
  }

  private signingKey() {
    const key = process.env.CUSTOMER_TOKEN_SIGNING_KEY?.trim();
    if (!key) throw new ServiceUnavailableException('Customer sign-in is not configured');
    return Buffer.from(key, 'base64');
  }
}
