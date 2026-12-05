import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { OctaSdkError, constructWebhookEvent, verifyWebhookSignature } from '../src/index.js';

const sign = (body: string, secret: string) => createHmac('sha256', secret).update(body).digest('hex');

describe('verifyWebhookSignature', () => {
  it('accepts the HMAC-SHA256 of the exact raw body, and nothing else', () => {
    const body = '{"id":"evt-1","type":"credits.earned"}';
    const signature = sign(body, 'whsec_test');

    expect(verifyWebhookSignature(body, signature, 'whsec_test')).toBe(true);
    expect(verifyWebhookSignature('{"type":"credits.earned","id":"evt-1"}', signature, 'whsec_test')).toBe(false);
    expect(verifyWebhookSignature(body, signature, 'whsec_other')).toBe(false);
    expect(verifyWebhookSignature(body, signature.slice(0, 10), 'whsec_test')).toBe(false);
    expect(verifyWebhookSignature(body, '', 'whsec_test')).toBe(false);
  });
});

describe('verifyWebhookSignature with a timestamp (OCT-429)', () => {
  const body = '{"id":"evt-1","type":"credits.earned"}';
  const now = new Date('2026-12-06T10:00:00Z');
  const t = now.getTime() / 1000;
  const header = (timestamp: number, ...secrets: string[]) =>
    [`t=${timestamp}`, ...secrets.map((secret) => `v1=${sign(`${timestamp}.${body}`, secret)}`)].join(',');

  it('accepts a fresh timestamp signed with the secret, over the time and the exact body', () => {
    expect(verifyWebhookSignature(body, header(t, 'whsec_test'), 'whsec_test', { now })).toBe(true);
    expect(verifyWebhookSignature(`${body} `, header(t, 'whsec_test'), 'whsec_test', { now })).toBe(false);
    expect(verifyWebhookSignature(body, header(t, 'whsec_other'), 'whsec_test', { now })).toBe(false);
    // The time is signed too: changing it breaks the signature.
    const moved = header(t, 'whsec_test').replace(`t=${t}`, `t=${t - 1}`);
    expect(verifyWebhookSignature(body, moved, 'whsec_test', { now })).toBe(false);
  });

  it('refuses a request older (or further ahead) than the tolerance, as a possible replay', () => {
    expect(verifyWebhookSignature(body, header(t - 300, 'whsec_test'), 'whsec_test', { now })).toBe(true);
    expect(verifyWebhookSignature(body, header(t - 301, 'whsec_test'), 'whsec_test', { now })).toBe(false);
    expect(verifyWebhookSignature(body, header(t + 301, 'whsec_test'), 'whsec_test', { now })).toBe(false);
    expect(
      verifyWebhookSignature(body, header(t - 3600, 'whsec_test'), 'whsec_test', { now, toleranceSeconds: 7200 }),
    ).toBe(true);
  });

  it('accepts any of several signatures, as after a rotation', () => {
    const both = header(t, 'whsec_old', 'whsec_new');
    expect(verifyWebhookSignature(body, both, 'whsec_old', { now })).toBe(true);
    expect(verifyWebhookSignature(body, both, 'whsec_new', { now })).toBe(true);
    expect(verifyWebhookSignature(body, both, 'whsec_third', { now })).toBe(false);
  });

  it('refuses a malformed header', () => {
    for (const bad of [`t=${t}`, `v1=${sign(body, 'whsec_test')}`, `t=abc,v1=${sign(body, 'whsec_test')}`, 't=,v1='])
      expect(verifyWebhookSignature(body, bad, 'whsec_test', { now })).toBe(false);
  });
});

describe('constructWebhookEvent (OCT-209)', () => {
  const body = JSON.stringify({
    id: 'evt-confirm-1',
    type: 'credits.earn.confirmed',
    data: {
      transactionId: 'tx-1',
      organizationEndUserId: 'user-1',
      pointsAmount: 100,
      newBalance: 200,
      blockchainDigest: 'DIGEST1',
    },
  });

  it('verifies the signature and returns the typed event', () => {
    const event = constructWebhookEvent(body, sign(body, 'whsec_test'), 'whsec_test');

    expect(event.type).toBe('credits.earn.confirmed');
    if (event.type === 'credits.earn.confirmed') {
      expect(event.data.blockchainDigest).toBe('DIGEST1');
      expect(event.data.newBalance).toBe(200);
    }
  });

  it('throws OctaSdkError for a missing, wrong, or stale signature instead of returning an event', () => {
    expect(() => constructWebhookEvent(body, undefined, 'whsec_test')).toThrow(OctaSdkError);
    expect(() => constructWebhookEvent(body, sign(body, 'whsec_other'), 'whsec_test')).toThrow(
      /Invalid OctaP webhook signature/,
    );
    expect(() => constructWebhookEvent(`${body} `, sign(body, 'whsec_test'), 'whsec_test')).toThrow(OctaSdkError);
  });
});
