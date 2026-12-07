import { ForbiddenException } from '@nestjs/common';

/** The console session's cookie (OCT-432). `HttpOnly`: page scripts can never read it. */
export const CONSOLE_SESSION_COOKIE = 'octap_console_session';
/**
 * Every request authenticated by the cookie must carry this header (any value). A cross-site form
 * or link can't add a header, and a script on another origin can't send one without a CORS preflight
 * that only the console origins pass (`CONSOLE_ORIGINS`), so a request the user didn't make from the
 * console never acts with their session.
 */
export const CONSOLE_REQUEST_HEADER = 'x-octap-console';
/**
 * Every console route: `/v1/console/**`, and the System Admin's `/v1/platform/**`, `/v1/identity/**`
 * and the others the consoles call with the same guard. Routes with other guards ignore the cookie.
 */
const COOKIE_PATH = '/v1';
/** Where the cookie was first set. A browser still holding one there would send it first: expire it. */
const LEGACY_COOKIE_PATH = '/v1/console';

interface CookieOptions {
  httpOnly: boolean;
  secure: boolean;
  sameSite: 'lax';
  path: string;
  maxAge?: number;
}

/** The part of Express's response these helpers use. */
export interface CookieResponse {
  cookie(name: string, value: string, options: CookieOptions): unknown;
  clearCookie(name: string, options: CookieOptions): unknown;
}

/** The part of Express's request these helpers use. */
export interface CookieRequest {
  headers: { cookie?: string; [name: string]: string | string[] | undefined };
  secure?: boolean;
}

/** The session id the request's cookie carries, or undefined. */
export function sessionIdOf(request: CookieRequest): string | undefined {
  for (const pair of (request.headers.cookie ?? '').split(';')) {
    const at = pair.indexOf('=');
    if (at > 0 && pair.slice(0, at).trim() === CONSOLE_SESSION_COOKIE) {
      const value = pair.slice(at + 1).trim();
      return value || undefined;
    }
  }
  return undefined;
}

/** Refuses a cookie-authenticated request that lacks the console header (403). */
export function requireConsoleHeader(request: CookieRequest) {
  if (request.headers[CONSOLE_REQUEST_HEADER] === undefined)
    throw new ForbiddenException(`A console session request must send the ${CONSOLE_REQUEST_HEADER} header`);
}

/**
 * `Secure` over HTTPS (staging: the load balancer's `X-Forwarded-Proto`, with `trust proxy`). Plain
 * HTTP happens only in local development, where a `Secure` cookie on `http://` isn't kept by every
 * browser. `SameSite=Lax`: the consoles are on the API's site (`*.octap.biz`), so their requests
 * carry it; another site's never do.
 */
const options = (request: CookieRequest, maxAgeMs?: number, path = COOKIE_PATH): CookieOptions => ({
  httpOnly: true,
  secure: request.secure === true,
  sameSite: 'lax',
  path,
  ...(maxAgeMs !== undefined ? { maxAge: maxAgeMs } : {}),
});

export function setSessionCookie(response: CookieResponse, request: CookieRequest, id: string, maxAgeMs: number) {
  response.clearCookie(CONSOLE_SESSION_COOKIE, options(request, undefined, LEGACY_COOKIE_PATH));
  response.cookie(CONSOLE_SESSION_COOKIE, id, options(request, maxAgeMs));
}

export function clearSessionCookie(response: CookieResponse, request: CookieRequest) {
  response.clearCookie(CONSOLE_SESSION_COOKIE, options(request, undefined, LEGACY_COOKIE_PATH));
  response.clearCookie(CONSOLE_SESSION_COOKIE, options(request));
}
