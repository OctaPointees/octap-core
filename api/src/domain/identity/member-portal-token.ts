import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * The member portal's session: one customer reading their own points and vouchers at every shop.
 * A compact HS256 JWT like the customer token, but of its own type, audience and key, so neither
 * ever passes for the other, and no shop ever holds one.
 */
export const MEMBER_PORTAL_AUDIENCE = 'octap:member-portal';
/** An hour at most: the portal signs in again silently while the customer's Google session lives. */
export const MEMBER_PORTAL_TOKEN_TTL_SECONDS = 3600;
/** How far instances' clocks may drift before a fresh token is refused as expired. */
const CLOCK_SKEW_SECONDS = 30;

const ISSUER = 'octap';
const TYPE = 'octap-member-portal';
const HEADER = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');

export interface MemberPortalClaims {
  aud: typeof MEMBER_PORTAL_AUDIENCE;
  /** The end user. */
  sub: string;
  iat: number;
  exp: number;
}

const mac = (key: Buffer, data: string) => createHmac('sha256', key).update(data).digest();

export function signMemberPortalToken(key: Buffer, endUserId: string, nowMs = Date.now()): string {
  const iat = Math.floor(nowMs / 1000);
  const claims = {
    iss: ISSUER,
    typ: TYPE,
    aud: MEMBER_PORTAL_AUDIENCE,
    sub: endUserId,
    iat,
    exp: iat + MEMBER_PORTAL_TOKEN_TTL_SECONDS,
  };
  const payload = Buffer.from(JSON.stringify(claims)).toString('base64url');
  return `${HEADER}.${payload}.${mac(key, `${HEADER}.${payload}`).toString('base64url')}`;
}

/** Undefined for anything not signed by this key, of another type or audience, expired, or living over an hour. */
export function readMemberPortalToken(key: Buffer, token: unknown, nowMs = Date.now()): MemberPortalClaims | undefined {
  if (typeof token !== 'string' || token.length > 2048) return undefined;
  const [header, payload, signature, extra] = token.split('.');
  if (extra !== undefined || header !== HEADER || !payload || !signature) return undefined;
  const expected = mac(key, `${header}.${payload}`);
  const given = Buffer.from(signature, 'base64url');
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return undefined;
  let claims: Record<string, unknown>;
  try {
    claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as Record<string, unknown>;
  } catch {
    return undefined;
  }
  const { iss, typ, aud, sub, iat, exp } = claims;
  if (iss !== ISSUER || typ !== TYPE || aud !== MEMBER_PORTAL_AUDIENCE || typeof sub !== 'string') return undefined;
  if (typeof iat !== 'number' || typeof exp !== 'number' || exp - iat > MEMBER_PORTAL_TOKEN_TTL_SECONDS)
    return undefined;
  if ((exp + CLOCK_SKEW_SECONDS) * 1000 <= nowMs) return undefined;
  return { aud, sub, iat, exp };
}
