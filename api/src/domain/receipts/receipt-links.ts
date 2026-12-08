import { ServiceUnavailableException } from '@nestjs/common';
import { createHmac, timingSafeEqual } from 'node:crypto';

/** 128 bits of HMAC-SHA256, base64url: what makes a transaction's receipt link unguessable. */
const SIGNATURE_LENGTH = 22;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Receipt links for a points change: `<transactionId>.<signature>`. A transaction id alone is no
 * secret (a redemption's on-chain reference carries it), so the link carries a signature only OctaP
 * can make; without the key, nobody can turn ids read off the chain into receipts.
 */
export function signReceiptToken(transactionId: string, key: Buffer = receiptLinkKey()): string {
  return `${transactionId.toLowerCase()}.${signatureOf(transactionId.toLowerCase(), key)}`;
}

/** The transaction id a token was signed for, or null for a malformed or forged token. */
export function transactionIdOfReceiptToken(token: string, key: Buffer = receiptLinkKey()): string | null {
  const [id, signature, ...rest] = token.split('.');
  if (rest.length || !id || !signature || !UUID.test(id) || signature.length !== SIGNATURE_LENGTH) return null;
  const transactionId = id.toLowerCase();
  const expected = Buffer.from(signatureOf(transactionId, key));
  const given = Buffer.from(signature);
  return given.length === expected.length && timingSafeEqual(given, expected) ? transactionId : null;
}

function signatureOf(transactionId: string, key: Buffer): string {
  return createHmac('sha256', key)
    .update(`octap-receipt:v1:transaction:${transactionId}`)
    .digest('base64url')
    .slice(0, SIGNATURE_LENGTH);
}

function receiptLinkKey(): Buffer {
  const value = process.env.RECEIPT_LINK_KEY;
  if (!value) throw new ServiceUnavailableException('Receipts are not available right now');
  return Buffer.from(value, 'base64');
}
