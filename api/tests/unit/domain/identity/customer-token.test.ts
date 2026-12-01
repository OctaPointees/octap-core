import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { readCustomerToken, signCustomerToken } from '#domain/identity/customer-token.js';

const KEY = Buffer.alloc(32, 9);
const now = Math.floor(Date.now() / 1000);
const claims = { aud: 'org-1', sub: 'eu-1', mid: 'm-1', adr: '0xabc', iat: now, exp: now + 60 };

describe('customer tokens', () => {
  it('round-trips its claims, and a merchant can read exp without the key', () => {
    const token = signCustomerToken(KEY, claims);
    expect(readCustomerToken(KEY, token)).toEqual(claims);
    const payload = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString()) as Record<string, unknown>;
    expect(payload).toMatchObject({ iss: 'octap', typ: 'octap-customer', exp: claims.exp });
  });

  it('refuses a token whose payload was changed', () => {
    const [header, , signature] = signCustomerToken(KEY, claims).split('.');
    const forged = Buffer.from(
      JSON.stringify({ iss: 'octap', typ: 'octap-customer', ...claims, aud: 'org-2' }),
    ).toString('base64url');
    expect(readCustomerToken(KEY, `${header}.${forged}.${signature}`)).toBeUndefined();
  });

  it.each([
    ['not JSON', 'not json'],
    ['from another issuer', { iss: 'someone', typ: 'octap-customer', ...claims }],
    ['missing its member', { iss: 'octap', typ: 'octap-customer', ...claims, mid: undefined }],
    ['missing its expiry', { iss: 'octap', typ: 'octap-customer', ...claims, exp: undefined }],
  ])('refuses a correctly signed payload that is %s', (_name, payload) => {
    const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
    const body = Buffer.from(typeof payload === 'string' ? payload : JSON.stringify(payload)).toString('base64url');
    const signature = createHmac('sha256', KEY).update(`${header}.${body}`).digest('base64url');
    expect(readCustomerToken(KEY, `${header}.${body}.${signature}`)).toBeUndefined();
  });

  it.each([
    ['expired', signCustomerToken(KEY, { ...claims, exp: now - 1 })],
    ['signed with another key', signCustomerToken(Buffer.alloc(32, 1), claims)],
    ['not a token', 'nope'],
    ['too long', 'a'.repeat(5000)],
    ['not a string', 42],
  ])('refuses a token that is %s', (_name, token) => {
    expect(readCustomerToken(KEY, token)).toBeUndefined();
  });
});
