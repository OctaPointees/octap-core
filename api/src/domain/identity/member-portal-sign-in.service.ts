import {
  BadRequestException,
  ForbiddenException,
  Inject,
  Injectable,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { createHash, randomBytes } from 'node:crypto';
import type { Redis } from 'ioredis';
import type { MemberPortalSignInResult } from '@octap/contracts';
import { REDIS_CLIENT } from '#infra/cache/redis.provider.js';
import { EnokiClient, EnokiTokenRejectedError } from '#infra/clients/enoki/enoki.client.js';
import { GoogleIdentityClient } from '#infra/clients/google/google-identity.client.js';
import { IdentityRepository } from '#infra/db/repositories/identity.repository.js';
import { MEMBER_PORTAL_TOKEN_TTL_SECONDS, signMemberPortalToken } from './member-portal-token.js';
import { canonicalOrigin } from './sign-in-origins.js';

/** As long as a store's sign-in request: the popup waits while the customer picks an account. */
const REQUEST_TTL_SECONDS = 600;

const notConfigured = () => new ServiceUnavailableException('The member portal is not available right now');
const expired = () => new UnauthorizedException('This sign-in has expired. Close this window and sign in again.');

/**
 * Sign-in to the member portal. Core hosts the Google popup for the portal's own origins only
 * (`MEMBER_PORTAL_ORIGINS`), never a store's. The customer is found by the zkLogin address their
 * Google account derives, the same at every store; nobody is created or enrolled here. Someone who
 * is a customer nowhere gets no session, and sees the empty portal.
 */
@Injectable()
export class MemberPortalSignInService {
  constructor(
    private readonly repo: IdentityRepository,
    private readonly enoki: EnokiClient,
    private readonly google: GoogleIdentityClient,
    @Inject(REDIS_CLIENT) private readonly redis: Redis,
  ) {}

  /** `GET /v1/identity/portal/sign-in`: refuses any origin but the portal's own, before anything else. */
  async start(originParam: unknown) {
    const origin = canonicalOrigin(originParam);
    if (!origin || originParam !== origin) throw new BadRequestException('origin must be the portal page signing in');
    if (!portalOrigins().has(origin)) throw new ForbiddenException('This page may not open a member portal session');
    const googleClientId = this.googleClientId();
    signingKey();
    const requestId = randomBytes(32).toString('base64url');
    const nonce = randomBytes(24).toString('base64url');
    await this.redis.set(this.key(requestId), JSON.stringify({ nonce, origin }), 'EX', REQUEST_TTL_SECONDS);
    return { requestId, googleClientId, nonce, origin };
  }

  /** `POST /v1/identity/portal/sign-in/complete`: a request is used once, with a Google sign-in made for it. */
  async complete(requestId: unknown, credential: unknown): Promise<MemberPortalSignInResult> {
    const raw = typeof requestId === 'string' && requestId ? await this.redis.getdel(this.key(requestId)) : null;
    if (!raw) throw expired();
    const pending = JSON.parse(raw) as { nonce: string; origin: string };
    if (typeof credential !== 'string' || !credential) throw new UnauthorizedException('A Google sign-in is required');
    const key = signingKey();
    // The list may have changed while the customer was choosing an account.
    if (!portalOrigins().has(pending.origin))
      throw new ForbiddenException('This page may not open a member portal session');

    const google = await this.google.verifyCustomer(credential);
    if (google.nonce !== pending.nonce)
      throw new UnauthorizedException('This Google sign-in was not made for this request. Sign in again.');
    let address: string;
    try {
      ({ address } = await this.enoki.resolveZkLoginAddress(credential));
    } catch (err: unknown) {
      if (err instanceof EnokiTokenRejectedError)
        throw new UnauthorizedException('The Google sign-in is invalid or has expired; sign in again');
      throw err;
    }
    const customer = await this.repo.findCustomerBySuiAddress(address);
    if (!customer || customer.status !== 'ACTIVE') return { token: null, expiresAt: null };
    const now = Date.now();
    return {
      token: signMemberPortalToken(key, customer.id, now),
      expiresAt: Math.floor(now / 1000) + MEMBER_PORTAL_TOKEN_TTL_SECONDS,
    };
  }

  private key(requestId: string) {
    return `member-portal-sign-in:${createHash('sha256').update(requestId).digest('base64url')}`;
  }

  private googleClientId() {
    const clientId = process.env.CUSTOMER_GOOGLE_CLIENT_ID?.trim();
    if (!clientId) throw notConfigured();
    return clientId;
  }
}

/** The portal's own page origins. Empty means the portal is off. */
export function portalOrigins(): Set<string> {
  const origins = (process.env.MEMBER_PORTAL_ORIGINS ?? '')
    .split(',')
    .map((entry) => canonicalOrigin(entry.trim()))
    .filter((origin): origin is string => !!origin);
  return new Set(origins);
}

/** The key portal sessions are signed with. Unset: the portal is off. */
export function signingKey(): Buffer {
  const key = process.env.MEMBER_PORTAL_TOKEN_SIGNING_KEY?.trim();
  if (!key) throw notConfigured();
  return Buffer.from(key, 'base64');
}
