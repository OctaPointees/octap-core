import { describe, expect, it } from 'vitest';
import { parseExpiryRange } from '#domain/analytics/points-expiry.service.js';
import { signalsOf } from '#domain/analytics/program-insights.service.js';

const NOW = new Date('2026-12-18T05:00:00Z');
const DAY = 24 * 60 * 60 * 1000;
const circulation = { earned: 100, redeemed: 0, reversed: 0, net: 100 };
const calm = { active: 5, lapsing: 1 };
const expiry = (expiringIn30Days: number, expires = true) => ({
  expires,
  held: 1000,
  expiredUnused: 0,
  expiringIn30Days,
  expiringIn7Days: 0,
  unusedAtExpiryPercent: null,
});

describe('parseExpiryRange', () => {
  it('defaults to 30 days either side of now', () => {
    expect(parseExpiryRange({}, NOW)).toEqual({
      from: new Date(NOW.getTime() - 30 * DAY),
      to: new Date(NOW.getTime() + 30 * DAY),
    });
  });

  it('takes ISO date-times with an offset, the future included', () => {
    expect(parseExpiryRange({ from: '2026-12-01T00:00:00+07:00', to: '2027-03-01T00:00:00Z' }, NOW)).toEqual({
      from: new Date('2026-11-30T17:00:00Z'),
      to: new Date('2027-03-01T00:00:00Z'),
    });
  });

  it('refuses a bad date, an empty window and one over 366 days', () => {
    expect(() => parseExpiryRange({ from: '2026-12-01' }, NOW)).toThrow(/ISO 8601/);
    expect(() => parseExpiryRange({ from: '2026-12-02T00:00:00Z', to: '2026-12-01T00:00:00Z' }, NOW)).toThrow(/before/);
    expect(() => parseExpiryRange({ from: '2026-01-01T00:00:00Z', to: '2027-01-03T00:00:00Z' }, NOW)).toThrow(/366/);
  });
});

describe('POINTS_EXPIRING and the Owner’s days for BUDGET_LOW', () => {
  it('flags points expiring within 30 days, never for a program whose points never expire', () => {
    expect(signalsOf(circulation, circulation, null, 0, calm, { pointsExpiry: expiry(250) })).toEqual([
      { code: 'POINTS_EXPIRING', value: 250 },
    ]);
    expect(signalsOf(circulation, circulation, null, 0, calm, { pointsExpiry: expiry(0) })).toEqual([]);
    expect(signalsOf(circulation, circulation, null, 0, calm, { pointsExpiry: expiry(250, false) })).toEqual([]);
  });

  it('judges a low budget on the Owner’s days left, 14 by default', () => {
    expect(signalsOf(circulation, circulation, 20, 0, calm)).toEqual([]);
    expect(signalsOf(circulation, circulation, 20, 0, calm, { budgetLowDays: 30 })).toEqual([
      { code: 'BUDGET_LOW', value: 20 },
    ]);
    expect(signalsOf(circulation, circulation, 14, 0, calm)).toEqual([{ code: 'BUDGET_LOW', value: 14 }]);
  });
});
