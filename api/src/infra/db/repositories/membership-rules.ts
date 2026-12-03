import type { MembershipDowngrade, MembershipRule } from '@octap/contracts';

export type CountingRule = Exclude<MembershipRule, 'MANUAL'>;
export const isCounting = (rule: MembershipRule | null): rule is CountingRule => rule !== null && rule !== 'MANUAL';

/** The same day `years` later or earlier, in UTC (29 February becomes 1 March). */
export function addYears(at: Date, years: number): Date {
  const result = new Date(at);
  result.setUTCFullYear(result.getUTCFullYear() + years);
  return result;
}

/** Since when purchases count: the last 12 months if customers can move down, otherwise all of them. */
export const countedSince = (downgrade: MembershipDowngrade, now: Date): Date | null =>
  downgrade === 'YEARLY' ? addYears(now, -1) : null;

/** The index of the highest level `total` reaches, -1 for none. `targets` go up, lowest level first. */
export function earnedIndex(targets: (number | null)[], total: number): number {
  for (let i = targets.length - 1; i >= 0; i--) {
    const target = targets[i];
    if (target !== null && total >= target) return i;
  }
  return -1;
}

/**
 * The level index after a check. Outside a down check a customer only ever moves up. The worker and the
 * preview both call this, so they cannot disagree.
 */
export function indexAfterCheck(params: {
  targets: (number | null)[];
  currentIndex: number;
  manual: boolean;
  total: number;
  downCheck: boolean;
}): number {
  if (params.manual) return params.currentIndex;
  const earned = earnedIndex(params.targets, params.total);
  return params.downCheck ? earned : Math.max(params.currentIndex, earned);
}
