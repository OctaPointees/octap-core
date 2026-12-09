import { describe, expect, it } from 'vitest';
import { MONTH_MS, NEVER_EXPIRES_MS } from '@octap/contracts';
import {
  budgetCapOf,
  earnRateChangeProblem,
  expiryMsOf,
  isBudgetCap,
  legacyExpiryMonths,
  programShardCount,
  programTermsProblem,
} from '#domain/organizations/program-terms.js';

const terms = { earnBps: 300, expiryMonths: 12, totalBudget: 10_000 };

describe("an older console's expiryDays", () => {
  it('counts as the nearest whole number of months', () => {
    expect(legacyExpiryMonths(365)).toBe(12);
    expect(legacyExpiryMonths(30)).toBe(1);
    expect(legacyExpiryMonths(180)).toBe(6);
    expect(legacyExpiryMonths(1096)).toBe(36);
    expect(legacyExpiryMonths(1200)).toBe(39);
  });

  it('meets the same bands as expiryMonths', () => {
    const legacy = { earnBps: 300, totalBudget: 10_000 };
    expect(programTermsProblem({ ...legacy, expiryDays: 365 })).toBeNull();
    // 1 month and 39 months are outside 6–36.
    expect(programTermsProblem({ ...legacy, expiryDays: 30 })).not.toBeNull();
    expect(programTermsProblem({ ...legacy, expiryDays: 1200 })).not.toBeNull();
    // 6 months needs the Owner's reason; an approved request is re-checked on the bands only.
    expect(programTermsProblem({ ...legacy, expiryDays: 180 })).not.toBeNull();
    expect(
      programTermsProblem({ ...legacy, expiryDays: 180, flagReasons: { POINT_EXPIRY_SHORT: 'Seasonal' } }),
    ).toBeNull();
    expect(programTermsProblem({ ...legacy, expiryDays: 180 }, false)).toBeNull();
  });

  it('must be a whole number of days, and never beside expiryMonths', () => {
    for (const expiryDays of [0, -30, 365.5, '365', undefined])
      expect(programTermsProblem({ earnBps: 300, totalBudget: 10_000, expiryDays })).toBe(
        'Choose when points expire: expiryMonths 6–36, or null for never',
      );
    expect(programTermsProblem({ ...terms, expiryDays: 365 })).toBe('Send expiryMonths or expiryDays, not both');
  });

  it('sets the program up in whole months, or never', () => {
    expect(expiryMsOf({ expiryDays: 365 })).toBe(12 * MONTH_MS);
    expect(expiryMsOf({ expiryMonths: 24 })).toBe(24 * MONTH_MS);
    expect(expiryMsOf({ expiryMonths: null })).toBe(NEVER_EXPIRES_MS);
  });
});

describe('programTermsProblem', () => {
  it('needs the % back and the budget', () => {
    expect(programTermsProblem({ expiryMonths: 12, totalBudget: 10_000 })).toBe('earnBps is required');
    expect(programTermsProblem({ earnBps: 300, expiryMonths: 12 })).toBe('totalBudget is required');
    expect(programTermsProblem(terms)).toBeNull();
  });

  it('refuses a notice period outside 30–90 days', () => {
    for (const noticeDays of [30, 60, 90]) expect(programTermsProblem({ ...terms, noticeDays })).toBeNull();
    for (const noticeDays of [29, 91, 45.5]) expect(programTermsProblem({ ...terms, noticeDays })).not.toBeNull();
  });
});

describe('earnRateChangeProblem', () => {
  it('uses the set-up band, the top membership level included', () => {
    expect(earnRateChangeProblem({ earnBps: 300 })).toBeNull();
    expect(earnRateChangeProblem({ earnBps: 0 })).not.toBeNull();
    expect(earnRateChangeProblem({ earnBps: 2000 })).not.toBeNull();
    expect(earnRateChangeProblem({ earnBps: 2000, flagReasons: { EARN_RATE_HIGH: 'Launch' } })).toBeNull();
    // 30% at a ×2 top level is 60% there: a warning that needs its reason.
    expect(earnRateChangeProblem({ earnBps: 3000, flagReasons: { EARN_RATE_HIGH: 'Launch' } }, 20_000)).not.toBeNull();
  });
});

describe('budget and shards', () => {
  it('takes the cap asked for, or the initial budget', () => {
    expect(budgetCapOf({ totalBudget: 100, budgetCap: 500 })).toBe(500);
    expect(budgetCapOf({ totalBudget: 100 })).toBe(100);
    expect(isBudgetCap(1)).toBe(true);
    for (const value of [0, 1.5, '10', -1]) expect(isBudgetCap(value)).toBe(false);
  });

  it('gives a program 1–16 shards from PROGRAM_SHARD_COUNT, 1 otherwise', () => {
    expect(programShardCount({})).toBe(1);
    expect(programShardCount({ PROGRAM_SHARD_COUNT: '4' })).toBe(4);
    for (const value of ['0', '17', 'x', '2.5']) expect(programShardCount({ PROGRAM_SHARD_COUNT: value })).toBe(1);
  });
});
