import { createHmac, timingSafeEqual } from 'node:crypto';

/** How far SePay's timestamp may be from ours, either way, before a request is refused as a replay. */
export const SEPAY_SIGNATURE_TOLERANCE_SECONDS = 300;

/** SePay's signature for `rawBody` sent at `timestamp`: `sha256=` and the hex HMAC of `{timestamp}.{body}`. */
export function signSepayWebhook(rawBody: Buffer | string, timestamp: string, secret: string): string {
  const hmac = createHmac('sha256', secret).update(`${timestamp}.`).update(rawBody);
  return `sha256=${hmac.digest('hex')}`;
}

/**
 * Whether a webhook really comes from SePay (OCT-330): the signature covers the raw bytes of the
 * body, so it is checked before anything parses it, compared in constant time, and only within
 * five minutes of the timestamp it signs, so a captured request can't be replayed later.
 */
export function verifySepayWebhook(params: {
  rawBody: Buffer | undefined;
  signature: string | undefined;
  timestamp: string | undefined;
  secret: string;
  nowSeconds?: number;
}): boolean {
  const { rawBody, signature, timestamp, secret } = params;
  if (!rawBody || !signature || !timestamp || !/^\d{1,12}$/.test(timestamp)) return false;
  const now = params.nowSeconds ?? Math.floor(Date.now() / 1000);
  if (Math.abs(now - Number(timestamp)) > SEPAY_SIGNATURE_TOLERANCE_SECONDS) return false;
  const expected = Buffer.from(signSepayWebhook(rawBody, timestamp, secret));
  const received = Buffer.from(signature);
  return expected.length === received.length && timingSafeEqual(expected, received);
}
