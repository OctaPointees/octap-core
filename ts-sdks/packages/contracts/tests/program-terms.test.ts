import { describe, expect, it } from 'vitest';
import {
  checkProgramTerms,
  describeExpiryMs,
  effectiveAtFor,
  expiryAtLeast,
  expiryMsFor,
  expiryPhrase,
  flagReasonsProblem,
  formatPoints,
  formatVnd,
  MONTH_MS,
  NEVER_EXPIRES_MS,
  NOTICE_DAYS,
  pointsForPurchaseAmount,
  programSummaryLines,
  purchaseUnits,
} from '../src/program-terms.js';

const codes = (draft: Parameters<typeof checkProgramTerms>[0]) => {
  const check = checkProgramTerms(draft);
  return { blocks: check.blocks.map((b) => b.code), warnings: check.warnings.map((w) => w.code) };
};

describe('pointsForPurchaseAmount', () => {
  it('is plain points per 10,000 ₫ when a point is worth 1 ₫', () => {
    expect(pointsForPurchaseAmount(250_000, 300)).toBe(7500);
    expect(pointsForPurchaseAmount(199, 100)).toBe(1);
  });
  it('reaches 0.1% back at 1 point = 1,000 ₫', () => {
    // 1,000,000 ₫ at 0.1% is 1,000 ₫ back: 1 point.
    expect(pointsForPurchaseAmount(1_000_000, 10, 1000)).toBe(1);
    expect(pointsForPurchaseAmount(2_500_999, 10, 1000)).toBe(2);
    expect(purchaseUnits(2_500_999, 1000)).toBe(2500);
  });
  it('applies the boost before the one floor', () => {
    expect(pointsForPurchaseAmount(150, 100, 1, 25_000)).toBe(3);
  });
  it('gives 0 for a purchase too small for a whole point', () => {
    expect(pointsForPurchaseAmount(99_999, 100, 1000)).toBe(0);
  });
});

describe('checkProgramTerms', () => {
  it('passes the recommended set-up with no flag', () => {
    expect(
      codes({
        earnBps: 300,
        pointValueVnd: 1,
        expiryMonths: 12,
        totalBudget: 9_000_000,
        budgetCap: 108_000_000,
        expectedMonthlySales: 300_000_000,
      }),
    ).toEqual({ blocks: [], warnings: [] });
  });
  it.each([0, 5001, 1.5, -1])('blocks a %s bps earn rate', (earnBps) => {
    expect(codes({ earnBps }).blocks).toEqual(['EARN_RATE_OUT_OF_RANGE']);
  });
  it('warns above 10% and only notes 5–10%', () => {
    expect(codes({ earnBps: 1001 }).warnings).toEqual(['EARN_RATE_HIGH']);
    expect(checkProgramTerms({ earnBps: 800 })).toEqual({ blocks: [], warnings: [], higherThanUsual: true });
    expect(codes({ earnBps: 5000 }).blocks).toEqual([]);
  });
  it('warns when the top membership level takes the % back above 50%', () => {
    expect(codes({ earnBps: 600, topLevelMultiplierBps: 100_000 }).warnings).toEqual(['TOP_LEVEL_EARN_RATE_HIGH']);
    expect(codes({ earnBps: 500, topLevelMultiplierBps: 100_000 }).warnings).toEqual([]);
  });
  it.each([5, 37, 12.5])('blocks %s months of expiry, allows never and 6–36', (months) => {
    expect(codes({ expiryMonths: months }).blocks).toEqual(['POINT_EXPIRY_OUT_OF_RANGE']);
    expect(codes({ expiryMonths: null })).toEqual({ blocks: [], warnings: [] });
    expect(codes({ expiryMonths: 36 })).toEqual({ blocks: [], warnings: [] });
  });
  it('warns for 6–11 months, under the usual 12', () => {
    expect(codes({ expiryMonths: 6 })).toEqual({ blocks: [], warnings: ['POINT_EXPIRY_SHORT'] });
    expect(codes({ expiryMonths: 11 }).warnings).toEqual(['POINT_EXPIRY_SHORT']);
    expect(codes({ expiryMonths: 12 }).warnings).toEqual([]);
  });
  it.each([0, 1_000_001, 2.5])('blocks a point worth %s ₫', (pointValueVnd) => {
    expect(codes({ pointValueVnd }).blocks).toEqual(['POINT_VALUE_OUT_OF_RANGE']);
  });
  it('blocks a cap below the budget', () => {
    expect(codes({ totalBudget: 100, budgetCap: 99 }).blocks).toEqual(['BUDGET_CAP_BELOW_BUDGET']);
  });
  it('flags the budget and cap against the Owner estimate, in point-values', () => {
    // 100,000,000 ₫ a month at 1% and 1 point = 100 ₫: 10,000 points a month.
    const base = { earnBps: 100, pointValueVnd: 100, expectedMonthlySales: 100_000_000 };
    expect(codes({ ...base, totalBudget: 2000, budgetCap: 2000 }).warnings).toEqual(['BUDGET_UNDER_A_WEEK']);
    expect(codes({ ...base, totalBudget: 40_000, budgetCap: 40_000 }).warnings).toEqual(['BUDGET_OVER_3_MONTHS']);
    expect(codes({ ...base, totalBudget: 10_000, budgetCap: 250_000 }).warnings).toEqual(['BUDGET_CAP_OVER_24_MONTHS']);
    expect(codes({ ...base, totalBudget: 10_000, budgetCap: 120_000 }).warnings).toEqual([]);
  });
  it('skips the budget bands without an estimate', () => {
    expect(codes({ earnBps: 100, totalBudget: 1, budgetCap: 10 ** 12 }).warnings).toEqual([]);
  });
});

describe('flagReasonsProblem', () => {
  const { warnings } = checkProgramTerms({ earnBps: 2000 });
  it('wants a reason for each warning', () => {
    expect(flagReasonsProblem(warnings, undefined)).toMatch(/flagReasons.EARN_RATE_HIGH/);
    expect(flagReasonsProblem(warnings, { EARN_RATE_HIGH: ' ' })).toMatch(/1–500/);
    expect(flagReasonsProblem(warnings, { EARN_RATE_HIGH: 'Launch month promotion' })).toBeNull();
  });
  it('refuses a reason for a flag the numbers do not raise', () => {
    expect(flagReasonsProblem([], { BUDGET_UNDER_A_WEEK: 'x' })).toMatch(/not a flag/);
    expect(flagReasonsProblem([], undefined)).toBeNull();
  });
});

describe('expiry', () => {
  it('round-trips months and never, and reads an older program in days', () => {
    expect(describeExpiryMs(expiryMsFor(12))).toEqual({ expiryMonths: 12, expiryDays: null });
    expect(describeExpiryMs(expiryMsFor(null))).toEqual({ expiryMonths: null, expiryDays: null });
    expect(describeExpiryMs(365 * 86_400_000)).toEqual({ expiryMonths: null, expiryDays: 365 });
    expect(12 * MONTH_MS).toBe(365.25 * 86_400_000);
    expect(NEVER_EXPIRES_MS + Date.now()).toBeLessThan(Number.MAX_SAFE_INTEGER);
  });
});

describe('programSummaryLines', () => {
  it('says what a member gets in money, and the budget at the expected monthly sales', () => {
    expect(
      programSummaryLines({
        earnBps: 300,
        pointValueVnd: 1,
        expiryMonths: 12,
        totalBudget: 9_000_000,
        budgetCap: 108_000_000,
        expectedMonthlySales: 300_000_000,
      }),
    ).toEqual([
      'A member who spends 100.000 ₫ earns 3.000 points, worth 3.000 ₫ off a later purchase (3% back; 1 point = 1 ₫).',
      'Points expire 12 months after they are earned.',
      'A change that gives members less takes effect 30 days after it is announced.',
      'Starting budget 9.000.000 points ≈ 30 days at the expected monthly sales; cap 108.000.000 points ≈ 360 days at the expected monthly sales.',
      'Expected monthly sales: members spend 300.000.000 ₫ a month, so at most ≈ 9.000.000 ₫ a month in points if every point is used.',
    ]);
  });
});

describe('formatVnd and formatPoints', () => {
  it('group thousands with dots, the way OctaP writes every amount', () => {
    expect(formatVnd(100_000)).toBe('100.000 ₫');
    expect(formatVnd(140_000_000)).toBe('140.000.000 ₫');
    expect(formatVnd(999)).toBe('999 ₫');
    expect(formatPoints(2_100_000)).toBe('2.100.000');
    expect(formatPoints(1_500.4)).toBe('1.500');
    expect(formatPoints(-12_345)).toBe('-12.345');
    expect(formatPoints(0)).toBe('0');
  });

  it('rounds before grouping, never writes "-0", and shows a dash for no number', () => {
    expect(formatVnd(999.5)).toBe('1.000 ₫');
    expect(formatPoints(-0.4)).toBe('0');
    expect(formatPoints(Number.POSITIVE_INFINITY)).toBe('—');
  });
});

describe('notice period', () => {
  it('is a whole number of days from 30 to 90, 30 by default', () => {
    expect(NOTICE_DAYS).toEqual({ min: 30, max: 90, default: 30 });
    for (const noticeDays of [30, 45, 90]) expect(codes({ noticeDays }).blocks).toEqual([]);
    for (const noticeDays of [29, 91, 30.5, 0, -30])
      expect(codes({ noticeDays }).blocks).toEqual(['NOTICE_DAYS_OUT_OF_RANGE']);
  });

  it('puts an unfavourable change exactly N×24 h after it is announced, a favourable one at once', () => {
    const announcedAt = new Date('2026-12-10T02:00:00.000Z');
    expect(effectiveAtFor(false, 45, announcedAt).toISOString()).toBe('2027-01-24T02:00:00.000Z');
    expect(effectiveAtFor(false, 30, announcedAt).toISOString()).toBe('2027-01-09T02:00:00.000Z');
    expect(effectiveAtFor(true, 90, announcedAt)).toEqual(announcedAt);
  });

  it('is in the summary the Owner and the reviewer read', () => {
    const lines = programSummaryLines({ earnBps: 300, pointValueVnd: 10, expiryMonths: 12, noticeDays: 60 });
    expect(lines).toContain('A change that gives members less takes effect 60 days after it is announced.');
    expect(programSummaryLines({ earnBps: 300, pointValueVnd: 10, expiryMonths: 12 })).toContain(
      'A change that gives members less takes effect 30 days after it is announced.',
    );
  });
});

describe('expiry phrases and comparisons', () => {
  it('says months, days or never, in the singular for one', () => {
    expect(expiryPhrase({ expiryMonths: 12, expiryDays: null })).toBe('expire 12 months after they are earned');
    expect(expiryPhrase({ expiryMonths: 1, expiryDays: null })).toBe('expire 1 month after they are earned');
    expect(expiryPhrase({ expiryMonths: null, expiryDays: 365 })).toBe('expire 365 days after they are earned');
    expect(expiryPhrase({ expiryMonths: null, expiryDays: 1 })).toBe('expire 1 day after they are earned');
    expect(expiryPhrase({ expiryMonths: null, expiryDays: null })).toBe('never expire');
  });

  it('tells whether a new expiry lasts at least as long as the current one', () => {
    expect(expiryAtLeast(24, { expiryMonths: 12, expiryDays: null })).toBe(true);
    expect(expiryAtLeast(12, { expiryMonths: 12, expiryDays: null })).toBe(true);
    expect(expiryAtLeast(6, { expiryMonths: 12, expiryDays: null })).toBe(false);
    // An older program in days: 12 months (365.25 days) is longer than 365 days, 11 months is not.
    expect(expiryAtLeast(12, { expiryMonths: null, expiryDays: 365 })).toBe(true);
    expect(expiryAtLeast(11, { expiryMonths: null, expiryDays: 365 })).toBe(false);
    // Never is longer than anything, and nothing but never is as long as never.
    expect(expiryAtLeast(null, { expiryMonths: 36, expiryDays: null })).toBe(true);
    expect(expiryAtLeast(null, { expiryMonths: null, expiryDays: null })).toBe(true);
    expect(expiryAtLeast(36, { expiryMonths: null, expiryDays: null })).toBe(false);
  });
});

describe('programSummaryLines, more cases', () => {
  it('flags a % back above usual and the top membership level, and leaves out what it was not given', () => {
    const lines = programSummaryLines({
      earnBps: 800,
      pointValueVnd: 1,
      expiryMonths: null,
      topLevelMultiplierBps: 15_000,
    });
    expect(lines).toContain('8% back is higher than most loyalty programs give (1%–5%).');
    expect(lines).toContain('Up to 12% back at the top membership level.');
    expect(lines).toContain('Points never expire.');
    expect(lines.some((line) => line.startsWith('Starting budget'))).toBe(false);
  });

  it('gives the budget without days when there is no estimate, with or without a cap', () => {
    expect(programSummaryLines({ earnBps: 300, pointValueVnd: 1, expiryMonths: 12, totalBudget: 1000 })).toContain(
      'Starting budget 1.000 points.',
    );
    expect(
      programSummaryLines({ earnBps: 300, pointValueVnd: 1, expiryMonths: 12, totalBudget: 1000, budgetCap: 5000 }),
    ).toContain('Starting budget 1.000 points; cap 5.000 points.');
  });

  it('reads an older program set up in days', () => {
    expect(programSummaryLines({ earnBps: 300, pointValueVnd: 1, expiryMonths: null, expiryDays: 365 })).toContain(
      'Points expire 365 days after they are earned.',
    );
  });
});

describe('flagReasonsProblem, shapes', () => {
  it('needs an object of reasons', () => {
    expect(flagReasonsProblem([], ['a'])).toBe('flagReasons must be an object of reasons by flag');
    expect(flagReasonsProblem([], 'a')).toBe('flagReasons must be an object of reasons by flag');
    expect(flagReasonsProblem([], undefined)).toBeNull();
  });
});
