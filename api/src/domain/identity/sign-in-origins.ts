import { BadRequestException } from '@nestjs/common';

export const MAX_SIGN_IN_ORIGINS = 20;

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

/**
 * One web origin as a browser reports it in `location.origin`: scheme, host and port, nothing else.
 * https everywhere, and http only on the local machine for development. Undefined when it is not one.
 */
export function canonicalOrigin(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > 255) return undefined;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return undefined;
  }
  const secure = url.protocol === 'https:' || (url.protocol === 'http:' && LOCAL_HOSTS.has(url.hostname));
  // `new URL` accepts a path, credentials, a query or a fragment; an origin has none of them.
  if (!secure || url.origin === 'null' || url.origin !== value.replace(/\/$/, '')) return undefined;
  return url.origin;
}

/**
 * A developer's own machine (`http://localhost:3000` and the like). Exempt from "one website, one
 * organization" (decided 2026-12-09): every developer's machine has these addresses, and nobody can
 * put a page on a customer's own machine.
 */
export function isLocalOrigin(origin: string): boolean {
  try {
    return LOCAL_HOSTS.has(new URL(origin).hostname);
  } catch {
    return false;
  }
}

/** The full list an Owner or Business Developer sends: canonical, without duplicates. */
export function signInOrigins(value: unknown): string[] {
  if (!Array.isArray(value) || value.length > MAX_SIGN_IN_ORIGINS)
    throw new BadRequestException(`origins must be a list of up to ${MAX_SIGN_IN_ORIGINS} origins`);
  const origins = value.map((entry) => {
    const origin = canonicalOrigin(entry);
    if (!origin)
      throw new BadRequestException(
        `${JSON.stringify(entry)} is not an origin: use https://host[:port], or http://localhost[:port] for development`,
      );
    return origin;
  });
  return [...new Set(origins)];
}
