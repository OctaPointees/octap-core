import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * The token a merchant's backend checks with `verifyCustomer` (OCT-394). Core signs it at the end of
 * the hosted sign-in, for one organization: a token handed to one merchant is refused with another
 * merchant's key. Google's id_token never leaves Core's sign-in page.
 *
 * A compact HS256 JWT, so a merchant can read `exp` without a library, but only Core can check it.
 */
export interface CustomerTokenClaims {
  /** The organization the customer signed in to. */
  aud: string;
  /** The end user. */
  sub: string;
  /** The `organizationEndUserId` in `aud`. */
  mid: string;
  /** The zkLogin Sui address. */
  adr: string;
  iat: number;
  exp: number;
}

const ISSUER = 'octap';
const TYPE = 'octap-customer';
const HEADER = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');

const mac = (key: Buffer, data: string) => createHmac('sha256', key).update(data).digest();

export function signCustomerToken(key: Buffer, claims: CustomerTokenClaims): string {
  const payload = Buffer.from(JSON.stringify({ iss: ISSUER, typ: TYPE, ...claims })).toString('base64url');
  return `${HEADER}.${payload}.${mac(key, `${HEADER}.${payload}`).toString('base64url')}`;
}

/** Undefined for anything not signed by this key, of another type, or expired. */
export function readCustomerToken(key: Buffer, token: unknown, nowMs = Date.now()): CustomerTokenClaims | undefined {
  if (typeof token !== 'string' || token.length > 4096) return undefined;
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
  const { iss, typ, aud, sub, mid, adr, iat, exp } = claims;
  if (iss !== ISSUER || typ !== TYPE) return undefined;
  if (typeof aud !== 'string' || typeof sub !== 'string' || typeof mid !== 'string' || typeof adr !== 'string')
    return undefined;
  if (typeof iat !== 'number' || typeof exp !== 'number' || exp * 1000 <= nowMs) return undefined;
  return { aud, sub, mid, adr, iat, exp };
}
