import { describe, expect, it } from 'vitest';
import {
  addYears,
  countedForLevelSince,
  earnedIndex,
  indexAfterCheck,
} from '#infra/db/repositories/membership-rules.js';

// Silver 100, Gold 500, Platinum 1000: index 0, 1 and 2. -1 is no level.
const targets = [100, 500, 1000];
const check = (currentIndex: number, total: number, extra: Partial<Parameters<typeof indexAfterCheck>[0]> = {}) =>
  indexAfterCheck({ targets, currentIndex, manual: false, total, downCheck: false, ...extra });

describe('membership level rules (OCT-408)', () => {
  it('finds the highest level a total reaches', () => {
    expect(earnedIndex(targets, 0)).toBe(-1);
    expect(earnedIndex(targets, 100)).toBe(0);
    expect(earnedIndex(targets, 999)).toBe(1);
    expect(earnedIndex(targets, 5000)).toBe(2);
  });

  it('only moves a customer up outside a down check, and never one set by hand', () => {
    expect(check(-1, 600)).toBe(1);
    expect(check(2, 0)).toBe(2);
    expect(check(0, 5000, { manual: true })).toBe(0);
  });

  it('lowers at most one level at a yearly down check, and can still move up there', () => {
    expect(check(2, 0, { downCheck: true })).toBe(1);
    expect(check(1, 0, { downCheck: true })).toBe(0);
    expect(check(0, 0, { downCheck: true })).toBe(-1);
    expect(check(2, 600, { downCheck: true })).toBe(1);
    expect(check(2, 1000, { downCheck: true })).toBe(2);
    expect(check(0, 1000, { downCheck: true })).toBe(2);
  });

  it('lowers at once after a refund, as far as the remaining purchases fall', () => {
    // Platinum bought with one big purchase, then refunded: nothing left reaches Silver.
    expect(check(2, 50, { reversalTotal: 50 })).toBe(-1);
    // Some purchases are left: the level they reach.
    expect(check(2, 600, { reversalTotal: 600 })).toBe(1);
    // The refund didn't matter: the remaining purchases still reach the level.
    expect(check(1, 700, { reversalTotal: 700 })).toBe(1);
    // A refund never moves anyone up, but a new purchase in the same check still can.
    expect(check(0, 50, { reversalTotal: 50 })).toBe(-1);
    expect(check(0, 600, { reversalTotal: 600 })).toBe(1);
    // A level set by hand is left alone.
    expect(check(2, 0, { manual: true, reversalTotal: 0 })).toBe(2);
  });

  it('with yearly moves, counts the purchases that could have earned the level, not only the last 12 months', () => {
    // Gold reached 6 months ago. Purchases from the 12 months before that still count for it, even
    // the ones now older than 12 months, so a refund of something else doesn't lower it.
    expect(check(1, 200, { reversalTotal: 550 })).toBe(1);
    // A refund that leaves too little for Gold lowers to what remains.
    expect(check(1, 200, { reversalTotal: 300 })).toBe(0);
    // A down check due at the same time still lowers only one level, unless the refund goes lower.
    expect(check(2, 0, { downCheck: true, reversalTotal: 1200 })).toBe(1);
    expect(check(2, 0, { downCheck: true, reversalTotal: 0 })).toBe(-1);
  });

  it('counts from 12 months before the level was reached, with yearly moves only', () => {
    const reached = new Date('2026-06-01T00:00:00Z');
    expect(countedForLevelSince('YEARLY', reached)).toEqual(addYears(reached, -1));
    expect(countedForLevelSince('NEVER', reached)).toBeNull();
    expect(countedForLevelSince('YEARLY', null)).toBeNull();
  });
});
