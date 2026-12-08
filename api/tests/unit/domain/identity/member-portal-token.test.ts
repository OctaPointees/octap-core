import { describe, expect, it } from 'vitest';
import { readCustomerToken, signCustomerToken } from '#domain/identity/customer-token.js';
import {
  MEMBER_PORTAL_AUDIENCE,
  MEMBER_PORTAL_TOKEN_TTL_SECONDS,
  readMemberPortalToken,
  signMemberPortalToken,
} from '#domain/identity/member-portal-token.js';

const KEY = Buffer.alloc(32, 1);
const OTHER_KEY = Buffer.alloc(32, 2);
const NOW = Date.parse('2026-12-09T00:00:00Z');

describe('member portal token', () => {
  it('names the portal as its audience and the end user as its subject, for at most an hour', () => {
    const token = signMemberPortalToken(KEY, 'end-user-1', NOW);
    const claims = readMemberPortalToken(KEY, token, NOW);
    expect(claims).toMatchObject({ aud: MEMBER_PORTAL_AUDIENCE, sub: 'end-user-1' });
    expect(MEMBER_PORTAL_AUDIENCE).toBe('octap:member-portal');
    expect(claims!.exp - claims!.iat).toBe(MEMBER_PORTAL_TOKEN_TTL_SECONDS);
    expect(MEMBER_PORTAL_TOKEN_TTL_SECONDS).toBeLessThanOrEqual(3600);
  });

  it('is refused once expired (30 seconds of clock drift allowed), with another key, or tampered with', () => {
    const token = signMemberPortalToken(KEY, 'end-user-1', NOW);
    const expiry = NOW + MEMBER_PORTAL_TOKEN_TTL_SECONDS * 1000;
    expect(readMemberPortalToken(KEY, token, expiry + 29_000)).toBeDefined();
    expect(readMemberPortalToken(KEY, token, expiry + 30_000)).toBeUndefined();
    expect(readMemberPortalToken(OTHER_KEY, token, NOW)).toBeUndefined();
    const [header, payload, signature] = token.split('.');
    const forged = Buffer.from(
      JSON.stringify({ ...JSON.parse(Buffer.from(payload, 'base64url').toString()), sub: 'b' }),
    );
    expect(readMemberPortalToken(KEY, `${header}.${forged.toString('base64url')}.${signature}`, NOW)).toBeUndefined();
    expect(readMemberPortalToken(KEY, `${token}.x`, NOW)).toBeUndefined();
    expect(readMemberPortalToken(KEY, 42, NOW)).toBeUndefined();
  });

  it('never passes as a customer token, and a customer token never passes as a portal token, even with one key', () => {
    const portal = signMemberPortalToken(KEY, 'end-user-1', NOW);
    expect(readCustomerToken(KEY, portal, NOW)).toBeUndefined();
    const customer = signCustomerToken(KEY, {
      aud: 'org-1',
      sub: 'end-user-1',
      mid: 'member-1',
      adr: '0x1',
      iat: NOW / 1000,
      exp: NOW / 1000 + 600,
    });
    expect(readMemberPortalToken(KEY, customer, NOW)).toBeUndefined();
  });
});
