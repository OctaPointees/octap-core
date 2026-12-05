import { createHmac, timingSafeEqual } from 'node:crypto';
import { WEBHOOK_SIGNATURE_TOLERANCE_SECONDS, type WebhookEvent } from '@octap/contracts';
import { OctaSdkError } from './errors/index.js';

export interface VerifyWebhookOptions {
  /**
   * How old a signed timestamp may be, in seconds, either way: an older request is refused as a
   * possible replay. Default 300. Only the `x-octap-webhook-signature` format carries a timestamp.
   */
  toleranceSeconds?: number;
  /** The time to check against; the clock by default. For tests. */
  now?: Date;
}

function hmac(payload: string, secret: string): Buffer {
  return createHmac('sha256', secret).update(payload).digest();
}

function sameHex(expected: Buffer, hex: string): boolean {
  if (!/^[0-9a-f]+$/i.test(hex)) return false;
  const actual = Buffer.from(hex, 'hex');
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

/**
 * Verifies an OctaP webhook signature against the exact raw request body bytes (parse the body only
 * after this returns true: a re-serialized JSON object will not match if key order or whitespace
 * differs from what was actually sent).
 *
 * Pass the `x-octap-webhook-signature` header: `t=<unix seconds>,v1=<hex>[,v1=<hex>]`, an HMAC-SHA256
 * of `<t>.<body>`. It is refused when `t` is further than `toleranceSeconds` from now, so a captured
 * request can't be replayed later, and accepted when any `v1` matches: after a secret rotation OctaP
 * signs with the old secret too, for 24 hours.
 *
 * The older `x-octap-signature` header (an HMAC of the body alone, hex) is still accepted, but carries
 * no timestamp, so it can't refuse a replay. It will be removed in a coming release.
 */
export function verifyWebhookSignature(
  rawBody: string,
  signature: string,
  secret: string,
  options: VerifyWebhookOptions = {},
): boolean {
  if (typeof signature !== 'string' || signature.length === 0) return false;
  if (!signature.startsWith('t=')) return sameHex(hmac(rawBody, secret), signature);

  let timestamp: number | undefined;
  const signatures: string[] = [];
  for (const part of signature.split(',')) {
    const [key, value] = part.trim().split('=', 2);
    if (key === 't' && value && /^\d+$/.test(value)) timestamp = Number(value);
    else if (key === 'v1' && value) signatures.push(value);
  }
  if (timestamp === undefined || signatures.length === 0) return false;
  const tolerance = options.toleranceSeconds ?? WEBHOOK_SIGNATURE_TOLERANCE_SECONDS;
  const nowSeconds = Math.floor((options.now ?? new Date()).getTime() / 1000);
  if (Math.abs(nowSeconds - timestamp) > tolerance) return false;
  const expected = hmac(`${timestamp}.${rawBody}`, secret);
  return signatures.some((candidate) => sameHex(expected, candidate));
}

/**
 * Reference pattern for an idempotent receiver: OctaP retries a delivery (and a human can
 * replay a dead-lettered one) without ever changing its `x-octap-event-id`, so a receiver only
 * needs to remember ids it has already processed.
 *
 * ```ts
 * const seen = new Set<string>(); // swap for a real store (DB/Redis) in production
 * app.post('/webhooks/octap', (req, res) => {
 *   const eventId = req.headers['x-octap-event-id'] as string;
 *   if (!verifyWebhookSignature(req.rawBody, req.headers['x-octap-webhook-signature'] as string, secret)) {
 *     return res.status(401).end();
 *   }
 *   if (seen.has(eventId)) return res.status(200).end(); // already handled; ack without re-applying
 *   seen.add(eventId);
 *   // ...apply the event exactly once...
 *   res.status(200).end();
 * });
 * ```
 */

/**
 * Verifies the signature (see `verifyWebhookSignature`) and returns the typed event; throws
 * `OctaSdkError` if the signature is missing, wrong or too old. Switch on `event.type` to get the
 * matching `data` shape.
 *
 * ```ts
 * const event = constructWebhookEvent(req.rawBody, req.headers['x-octap-webhook-signature'], secret);
 * if (event.type === 'credits.earn.confirmed') {
 *   creditCustomer(event.data.organizationEndUserId, event.data.pointsAmount);
 * }
 * ```
 */
export function constructWebhookEvent(
  rawBody: string,
  signature: string | undefined,
  secret: string,
  options: VerifyWebhookOptions = {},
): WebhookEvent {
  if (!signature || !verifyWebhookSignature(rawBody, signature, secret, options)) {
    throw new OctaSdkError('Invalid OctaP webhook signature');
  }
  return JSON.parse(rawBody) as WebhookEvent;
}
