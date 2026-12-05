import { Injectable, ServiceUnavailableException, UnauthorizedException } from '@nestjs/common';
import { OAuth2Client } from 'google-auth-library';

export interface VerifiedGoogleIdentity {
  subject: string;
  email: string;
  fullName: string;
  avatarUrl: string | null;
  expiresAt: number;
  /** The `nonce` claim, when the sign-in that minted the token set one. */
  nonce?: string;
}

/** A customer at Core's sign-in page: who Google says they are (OCT-280 keeps it on the customer). */
export interface VerifiedGoogleCustomer {
  subject: string;
  expiresAt: number;
  /** Only an address Google verified. */
  email: string | null;
  fullName: string | null;
  avatarUrl: string | null;
  nonce?: string;
}

/** Google library owns signature/JWKS caching, rotation, issuer, audience and expiry checks. */
@Injectable()
export class GoogleIdentityClient {
  private readonly client = new OAuth2Client();

  /**
   * A customer's token from Core's hosted sign-in page (OCT-394), for OctaP's customer client. Enoki
   * derives the address from the token itself; the profile is kept on the customer (OCT-280).
   */
  async verifyCustomer(idToken: string): Promise<VerifiedGoogleCustomer> {
    const audience = process.env.CUSTOMER_GOOGLE_CLIENT_ID?.trim();
    if (!audience) throw new ServiceUnavailableException('Customer sign-in is not configured');
    if (typeof idToken !== 'string' || !idToken || idToken.length > 16384) {
      throw new UnauthorizedException('A valid Google ID token is required');
    }
    try {
      const ticket = await this.client.verifyIdToken({ idToken, audience });
      const claims = ticket.getPayload();
      if (
        !claims?.sub ||
        !Number.isFinite(claims.exp) ||
        claims.exp * 1000 <= Date.now() ||
        (claims.azp !== undefined && claims.azp !== audience)
      ) {
        throw new Error('Missing or invalid identity claims');
      }
      return {
        subject: claims.sub,
        expiresAt: claims.exp,
        // Only an address Google verified; a name and picture only as Google gives them.
        email: claims.email && claims.email_verified === true ? claims.email.toLowerCase() : null,
        fullName: claims.name?.trim() || null,
        avatarUrl: claims.picture ?? null,
        ...(typeof claims.nonce === 'string' ? { nonce: claims.nonce } : {}),
      };
    } catch (error) {
      if (error instanceof Error && error.message.startsWith('Failed to retrieve verification certificates:'))
        throw new ServiceUnavailableException('Google sign-in is temporarily unavailable. Try again later.');
      throw new UnauthorizedException('Google identity could not be verified. Sign in again.');
    }
  }

  async verify(idToken: string): Promise<VerifiedGoogleIdentity> {
    const audience = process.env.CONSOLE_GOOGLE_CLIENT_ID?.trim();
    if (!audience) throw new ServiceUnavailableException('Console Google sign-in is not configured');
    if (typeof idToken !== 'string' || !idToken || idToken.length > 16384) {
      throw new UnauthorizedException('A valid Google ID token is required');
    }
    try {
      const ticket = await this.client.verifyIdToken({ idToken, audience });
      const claims = ticket.getPayload();
      if (
        !claims?.sub ||
        !claims.email ||
        claims.email_verified !== true ||
        !Number.isFinite(claims.exp) ||
        claims.exp * 1000 <= Date.now() ||
        (claims.azp !== undefined && claims.azp !== audience)
      ) {
        throw new Error('Missing or invalid identity claims');
      }
      return {
        subject: claims.sub,
        email: claims.email.toLowerCase(),
        fullName: claims.name || claims.email,
        avatarUrl: claims.picture ?? null,
        expiresAt: claims.exp,
        ...(typeof claims.nonce === 'string' ? { nonce: claims.nonce } : {}),
      };
    } catch (error) {
      // google-auth-library prefixes certificate transport failures before rethrowing.
      if (error instanceof Error && error.message.startsWith('Failed to retrieve verification certificates:'))
        throw new ServiceUnavailableException('Google sign-in is temporarily unavailable. Try again later.');
      throw new UnauthorizedException('Google identity could not be verified. Sign in again.');
    }
  }
}
