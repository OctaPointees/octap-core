import { describe, expect, it } from 'vitest';
import {
  assertCampaignId,
  assertVoucherDatesAhead,
  PAST_DATE_GRACE_MS,
  validateVoucher,
} from '#domain/rewards/voucher-validation.js';
import type { CreateVoucherRequest } from '@octap/contracts';

const valid: CreateVoucherRequest = { code: 'COFFEE', title: 'Coffee', discountType: 'FREE_ITEM', pointsCost: 25 };
describe('voucher input validation', () => {
  it.each([
    { ...valid },
    { ...valid, discountType: 'PERCENTAGE', discountValue: '10.50' },
    { ...valid, discountType: 'FIXED_AMOUNT', discountValue: '1000', totalSupply: null },
    { ...valid, perMemberLimit: 1 },
    { ...valid, perMemberLimit: null },
    { ...valid, validForDays: 1 },
    { ...valid, validForDays: 3650, expiresAt: '2030-01-01T00:00:00Z' },
    { ...valid, validForDays: null },
    { code: 'FREEFORM', title: 'Free-form', terms: { benefit: 'Two nights for one' } },
    { ...valid, startsAt: '2030-01-01T00:00:00Z', expiresAt: '2030-02-01T00:00:00+07:00', metadata: {} },
    { ...valid, startsAt: '2028-02-29T23:59:59.999-07:00' },
  ])('accepts a valid reward: %j', (input) =>
    expect(() => validateVoucher(input as CreateVoucherRequest)).not.toThrow(),
  );

  it.each([
    null,
    [],
    { ...valid, code: '' },
    { ...valid, code: 'bad code' },
    { ...valid, title: ' ' },
    { ...valid, description: 1 },
    { ...valid, pointsCost: -1 },
    { ...valid, pointsCost: 1.5 },
    { ...valid, pointsCost: Number.MAX_SAFE_INTEGER + 1 },
    { ...valid, totalSupply: 0 },
    { ...valid, totalSupply: 1.1 },
    { ...valid, totalSupply: 2147483648 },
    { ...valid, perMemberLimit: 0 },
    { ...valid, perMemberLimit: 2.5 },
    { ...valid, perMemberLimit: '3' },
    { ...valid, validForDays: 0 },
    { ...valid, validForDays: 3651 },
    { ...valid, validForDays: 1.5 },
    { ...valid, discountType: 'UNKNOWN' },
    { code: 'NEITHER', title: 'Neither' },
    { ...valid, terms: ['not', 'an', 'object'] },
    { ...valid, terms: null },
    { ...valid, terms: { text: 'x'.repeat(9000) } },
    { ...valid, discountType: 'PERCENTAGE' },
    { ...valid, discountValue: 'NaN' },
    { ...valid, discountValue: '0' },
    { ...valid, discountValue: '1.001' },
    { ...valid, discountType: 'PERCENTAGE', discountValue: '101' },
    { ...valid, startsAt: 'tomorrow' },
    { ...valid, expiresAt: '2030-01-01' },
    { ...valid, startsAt: '2030-02-30T00:00:00Z' },
    { ...valid, startsAt: '2026-02-29T00:00:00Z' },
    { ...valid, startsAt: '2030-04-31T00:00:00Z' },
    { ...valid, startsAt: '2030-01-01T24:00:00Z' },
    { ...valid, startsAt: '2030-01-01T00:60:00Z' },
    { ...valid, startsAt: '2030-01-01T00:00:60Z' },
    { ...valid, startsAt: '2030-01-01T00:00:00+24:00' },
    { ...valid, startsAt: '2030-01-01T00:00:00+07:60' },
    { ...valid, startsAt: '0000-01-01T00:00:00Z' },
    { ...valid, startsAt: '2030-02-01T00:00:00Z', expiresAt: '2030-01-01T00:00:00Z' },
    { ...valid, metadata: [] },
    { ...valid, metadata: null },
    { ...valid, status: 'DEPLETED' },
    { ...valid, claimedCount: 100 },
  ])('rejects malformed reward: %j', (input) => expect(() => validateVoucher(input as CreateVoucherRequest)).toThrow());

  it('allows partial edits without silently applying defaults', () => {
    expect(() => validateVoucher({ title: 'New title' }, true)).not.toThrow();
    expect(() => validateVoucher({ startsAt: null, expiresAt: null }, true)).not.toThrow();
  });
});

describe('assertCampaignId', () => {
  it('takes no campaign or a campaign id, and refuses anything else', () => {
    expect(() => assertCampaignId(undefined)).not.toThrow();
    expect(() => assertCampaignId('00000000-0000-4000-8000-000000000001')).not.toThrow();
    for (const value of [null, 42, 'campaign-1', ''])
      expect(() => assertCampaignId(value)).toThrow('campaignId must be a campaign id');
  });
});

describe('assertVoucherDatesAhead', () => {
  const now = Date.parse('2026-12-13T10:00:00Z');
  const ago = (ms: number) => new Date(now - ms).toISOString();
  const ahead = (ms: number) => new Date(now + ms).toISOString();

  it('takes no dates, a start from now on and an expiry after now', () => {
    expect(() => assertVoucherDatesAhead({}, undefined, now)).not.toThrow();
    expect(() => assertVoucherDatesAhead({ startsAt: null, expiresAt: null }, undefined, now)).not.toThrow();
    expect(() => assertVoucherDatesAhead({ startsAt: ahead(0), expiresAt: ahead(1) }, undefined, now)).not.toThrow();
    // "Starts now" sent from a browser whose clock is a little behind.
    expect(() => assertVoucherDatesAhead({ startsAt: ago(PAST_DATE_GRACE_MS) }, undefined, now)).not.toThrow();
  });

  it('refuses a start in the past and an expiry that is not after now', () => {
    expect(() => assertVoucherDatesAhead({ startsAt: ago(PAST_DATE_GRACE_MS + 1) }, undefined, now)).toThrow(
      'startsAt cannot be in the past',
    );
    expect(() => assertVoucherDatesAhead({ expiresAt: ago(1) }, undefined, now)).toThrow(
      'expiresAt must be in the future',
    );
    expect(() => assertVoucherDatesAhead({ expiresAt: ahead(0) }, undefined, now)).toThrow(
      'expiresAt must be in the future',
    );
  });

  it('keeps a saved date that is sent back unchanged, and checks one that changed', () => {
    const saved = { startsAt: new Date(now - 86_400_000), expiresAt: new Date(now - 3_600_000) };
    expect(() => assertVoucherDatesAhead({ ...saved }, saved, now)).not.toThrow();
    expect(() =>
      assertVoucherDatesAhead({ startsAt: ago(86_400_000), expiresAt: ago(3_600_000) }, saved, now),
    ).not.toThrow();
    expect(() => assertVoucherDatesAhead({ ...saved, startsAt: new Date(now - 7_200_000) }, saved, now)).toThrow(
      'startsAt cannot be in the past',
    );
    expect(() => assertVoucherDatesAhead({ ...saved, expiresAt: new Date(now - 60_000) }, saved, now)).toThrow(
      'expiresAt must be in the future',
    );
    // Setting a date where there was none is a change.
    expect(() => assertVoucherDatesAhead({ expiresAt: ago(1) }, { expiresAt: null }, now)).toThrow();
  });
});
