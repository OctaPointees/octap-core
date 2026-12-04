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
 * The level index after a check. The worker and the preview both call this, so they cannot disagree.
 *
 * - Outside a down check a customer only moves up.
 * - A yearly down check lowers at most one level, however little the last 12 months earned.
 * - After a refund (`reversalTotal`), the customer gets at most the level their remaining purchases
 *   earn, at once and as far down as that is: a refund undoes a purchase, so it can't keep a level
 *   the purchase bought. `reversalTotal` counts the purchases that could have earned the current level.
 */
export function indexAfterCheck(params: {
  targets: (number | null)[];
  currentIndex: number;
  manual: boolean;
  total: number;
  downCheck: boolean;
  reversalTotal?: number;
}): number {
  if (params.manual) return params.currentIndex;
  const earned = earnedIndex(params.targets, params.total);
  const index = params.downCheck ? Math.max(earned, params.currentIndex - 1) : Math.max(params.currentIndex, earned);
  if (params.reversalTotal === undefined) return index;
  return Math.min(index, Math.max(earned, earnedIndex(params.targets, params.reversalTotal)));
}

/**
 * Since when purchases could have earned a level reached at `reachedAt`: with yearly moves down, the
 * 12 months before it; otherwise all of them.
 */
export const countedForLevelSince = (downgrade: MembershipDowngrade, reachedAt: Date | null): Date | null =>
  downgrade === 'YEARLY' && reachedAt ? addYears(reachedAt, -1) : null;
