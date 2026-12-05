import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

export const WEBHOOK_SECRET_PREFIX = 'whsec_';

export function generateWebhookSecret(): string {
  return `${WEBHOOK_SECRET_PREFIX}${randomBytes(24).toString('hex')}`;
}

/** HMAC-SHA256 of the exact bytes that will be sent as the request body. */
export function signWebhookPayload(rawBody: string, secret: string): string {
  return createHmac('sha256', secret).update(rawBody).digest('hex');
}

/**
 * The `x-octap-webhook-signature` value (OCT-429): `t=<timestamp>,v1=<hex>` with one `v1` per secret,
 * each an HMAC-SHA256 of `<timestamp>.<body>`. Signing the time lets a receiver refuse an old request
 * replayed at it; several secrets let a rotation overlap.
 */
export function timestampedSignatureHeader(rawBody: string, timestamp: number, secrets: string[]): string {
  const signatures = secrets.map((secret) => `v1=${signWebhookPayload(`${timestamp}.${rawBody}`, secret)}`);
  return [`t=${timestamp}`, ...signatures].join(',');
}

/** Constant-time compare so verification can't leak the secret via response-time. */
export function verifyWebhookSignature(rawBody: string, signature: string, secret: string): boolean {
  const expected = signWebhookPayload(rawBody, secret);
  const expectedBuf = Buffer.from(expected, 'hex');
  const actualBuf = Buffer.from(signature, 'hex');
  return expectedBuf.length === actualBuf.length && timingSafeEqual(expectedBuf, actualBuf);
}
