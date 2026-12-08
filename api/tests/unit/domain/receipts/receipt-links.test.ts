import { describe, expect, it, vi } from 'vitest';
import { ServiceUnavailableException } from '@nestjs/common';
import { signReceiptToken, transactionIdOfReceiptToken } from '#domain/receipts/receipt-links.js';

const KEY = Buffer.alloc(32, 7);
const OTHER = Buffer.alloc(32, 8);
const ID = '0b5f3c1e-6d0a-4c3e-9a51-2f7d8e9a0b1c';

describe('receipt links', () => {
  it('opens a token it signed, for that transaction only', () => {
    const token = signReceiptToken(ID, KEY);
    expect(token).toMatch(/^[0-9a-f-]{36}\.[A-Za-z0-9_-]{22}$/);
    expect(transactionIdOfReceiptToken(token, KEY)).toBe(ID);
    // Upper-case ids sign the same as their lower-case form.
    expect(signReceiptToken(ID.toUpperCase(), KEY)).toBe(token);
  });

  it('refuses a bare id, a forged or truncated signature, another key and malformed tokens', () => {
    const token = signReceiptToken(ID, KEY);
    const [, signature] = token.split('.');
    expect(transactionIdOfReceiptToken(ID, KEY)).toBeNull();
    expect(transactionIdOfReceiptToken(`${ID}.${'A'.repeat(22)}`, KEY)).toBeNull();
    expect(transactionIdOfReceiptToken(`${ID}.${signature.slice(1)}`, KEY)).toBeNull();
    expect(transactionIdOfReceiptToken(token, OTHER)).toBeNull();
    const otherId = '1b5f3c1e-6d0a-4c3e-9a51-2f7d8e9a0b1c';
    expect(transactionIdOfReceiptToken(`${otherId}.${signature}`, KEY)).toBeNull();
    expect(transactionIdOfReceiptToken(`${token}.extra`, KEY)).toBeNull();
    expect(transactionIdOfReceiptToken(`not-a-uuid.${signature}`, KEY)).toBeNull();
    expect(transactionIdOfReceiptToken('', KEY)).toBeNull();
  });

  it('answers 503 while RECEIPT_LINK_KEY is unset', () => {
    vi.stubEnv('RECEIPT_LINK_KEY', '');
    try {
      expect(() => signReceiptToken(ID)).toThrow(ServiceUnavailableException);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
