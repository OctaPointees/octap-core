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
import type { CustomerSignInResult, VerifyCustomerResponse, ZkLoginProofInputs } from '@octap/contracts';
import { REDIS_CLIENT } from '#infra/cache/redis.provider.js';
import { EnrollmentRefusedError, IdentityRepository } from '#infra/db/repositories/identity.repository.js';
import { EnokiClient, EnokiTokenRejectedError } from '#infra/clients/enoki/enoki.client.js';
import { GoogleIdentityClient } from '#infra/clients/google/google-identity.client.js';
import { readCustomerToken, signCustomerToken } from './customer-token.js';
import { canonicalOrigin } from './sign-in-origins.js';

const organizationNotActive = () => new ConflictException('This organization is not accepting members');
const customerNotActive = () => new ForbiddenException('This customer account is not active');
const originNotAllowed = () =>
  new ForbiddenException(
    'This website is not allowed to sign customers in to this organization. Its Owner or Developer adds it under sign-in origins in the console.',
  );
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
}

/** What the hosted sign-in page shows and carries. */
export interface SignInPageView {
  requestId: string;
  organizationName: string;
  organizationLogoUrl: string | null;
  googleClientId: string;
  nonce: string;
  origin: string;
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
      nonce = await this.enoki.createZkLoginNonce({ ephemeralPublicKey: params.ephemeralPublicKey });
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
    } satisfies SignInPageView;
  }

  /**
   * `POST /v1/identity/sign-in/complete`: the page posts Google's credential. It must carry the nonce
   * of this request, which commits to the merchant page's ephemeral key, so a Google token minted for
   * anything else is refused. A request is used once.
   */
  async completeSignIn(requestId: unknown, credential: unknown): Promise<CustomerSignInResult> {
    const raw = typeof requestId === 'string' && requestId ? await this.redis.getdel(this.key(requestId)) : null;
    if (!raw) throw new NotFoundException('This sign-in expired. Close this window and sign in again.');
    const pending = JSON.parse(raw) as PendingSignIn;
    if (typeof credential !== 'string') throw new UnauthorizedException('A Google sign-in is required');
    const key = this.signingKey();

    const google = await this.google.verifyCustomer(credential);
    if (google.nonce !== pending.nonce)
      throw new UnauthorizedException('This Google sign-in was not made for this request. Sign in again.');
    // Checked again: the list may have changed while the customer was choosing an account.
    const organization = await this.repo.findSignInOrganization(pending.organizationId);
    if (!organization) throw new NotFoundException(`Organization ${pending.organizationId} was not found`);
    if (organization.status !== 'ACTIVE') throw organizationNotActive();
    if (!organization.signInOrigins.includes(pending.origin)) throw originNotAllowed();

    const { endUser, suiAddress } = await this.findOrCreateEndUser(credential);
    const memberId = await this.enroll(pending.organizationId, endUser);
    const proof = await this.refusingBadTokens(() =>
      this.enoki.createZkLoginProof({
        jwt: credential,
        ephemeralPublicKey: pending.ephemeralPublicKey,
        randomness: pending.randomness,
        maxEpoch: pending.maxEpoch,
      }),
    );

    const now = Math.floor(Date.now() / 1000);
    // Never outlives the signing session: past `maxEpoch` the customer must sign in again anyway.
    const exp = Math.min(now + CUSTOMER_TOKEN_TTL_SECONDS, Math.floor(pending.estimatedExpiration / 1000));
    if (exp <= now) throw new ServiceUnavailableException('Sign-in could not be completed. Try again.');
    const customerToken = signCustomerToken(key, {
      aud: pending.organizationId,
      sub: endUser.id,
      mid: memberId,
      adr: suiAddress,
      iat: now,
      exp,
    });
    return {
      customerToken,
      user: { endUserId: endUser.id, memberId, suiAddress },
      // Enoki types its arrays as iterables; on the wire they are the plain JSON arrays the contract names.
      signer: {
        proof: proof as unknown as ZkLoginProofInputs,
        maxEpoch: pending.maxEpoch,
        expiresAt: pending.estimatedExpiration,
      },
    };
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
    const endUser = await this.repo.findEndUserById(claims.sub);
    const enrollment = endUser ? await this.repo.findEnrollment(organizationId, endUser.id) : undefined;
    return {
      endUserId: endUser?.id ?? null,
      suiAddress: endUser?.suiAddress ?? claims.adr,
      memberId: enrollment?.id ?? null,
      active: endUser?.status === 'ACTIVE' && enrollment?.status === 'ACTIVE',
    };
  }

  /**
   * Enrolls the end user in one organization's loyalty program. Idempotent, including for concurrent
   * requests; refuses an organization or customer that is not ACTIVE, checking again under row locks.
   */
  private async enroll(organizationId: string, endUser: { id: string; status: string }): Promise<string> {
    if (endUser.status !== 'ACTIVE') throw customerNotActive();
    const existing = await this.repo.findEnrollment(organizationId, endUser.id);
    if (existing) return existing.id;
    let created: Awaited<ReturnType<IdentityRepository['enroll']>>;
    try {
      created = await this.repo.enroll({ organizationId, endUserId: endUser.id });
    } catch (err: unknown) {
      if (err instanceof EnrollmentRefusedError) {
        throw err.reason === 'ORGANIZATION_NOT_ACTIVE' ? organizationNotActive() : customerNotActive();
      }
      throw err;
    }
    if (created) return created.id;
    const winner = await this.repo.findEnrollment(organizationId, endUser.id);
    return winner!.id;
  }

  /** Enoki validates the token and derives the address; this binds it to a global end user. */
  private async findOrCreateEndUser(idToken: string) {
    const { address: suiAddress } = await this.refusingBadTokens(() => this.enoki.resolveZkLoginAddress(idToken));
    const existing = await this.repo.findEndUserBySuiAddress(suiAddress);
    if (existing) return { endUser: existing, suiAddress };
    const created = await this.repo.createEndUser({ suiAddress });
    if (created) return { endUser: created, suiAddress };
    const winner = await this.repo.findEndUserBySuiAddress(suiAddress);
    return { endUser: winner!, suiAddress };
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
