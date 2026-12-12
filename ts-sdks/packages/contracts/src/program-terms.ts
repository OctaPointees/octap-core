/**
 * The numbers a loyalty program runs on, and the bands OctaP checks them against. Core refuses a
 * `BLOCK`; the console and the admin review flag a `WARN`, and the Owner gives a reason for each one
 * (`flagReasons`). One source, so Core, the console and the admin review never disagree.
 *
 * Earning: the Owner chooses a % back (`earnBps`, in basis points of the purchase value: 300 = 3%)
 * and what one point is worth (`pointValueVnd`, whole ₫ off per point). A purchase is counted in
 * whole point-values, then the % back is applied and the result rounded down to whole points:
 * `floor(floor(purchase / pointValueVnd) × earnBps × multiplierBps / 10^8)`. With 1 point = 1 ₫ this
 * is plain "earnBps points per 10,000 ₫". Small purchases can earn 0 points, which is refused.
 */

/** A month as OctaP counts point expiry: 365.25 / 12 days, so 12 months is a year to the hour. */
export const MONTH_MS = 2_629_800_000;
const DAY_MS = 86_400_000;
/** What a program whose points never expire publishes on-chain: 100 years. */
export const NEVER_EXPIRES_MS = 1200 * MONTH_MS;
/** Point expiry a new program may choose: `null` (never) or a whole number of months in this range. */
export const POINT_EXPIRY_MONTHS = { min: 6, max: 36, default: 12 } as const;
/** Expiry with no flag: 12 months or more, or never. 6–11 months needs the Owner's reason. */
export const POINT_EXPIRY_USUAL_MIN_MONTHS = 12;
/** The quick picks the set-up offers for expiry. */
export const POINT_EXPIRY_MONTH_CHOICES = [6, 12, 24] as const;
/** % back a program may run at, in basis points: more than 0%, at most 50%. */
export const EARN_BPS_RANGE = { min: 1, max: 5000 } as const;
/** % back with no flag at all; between `usual.max` and `warnAbove` the summary says it is higher than usual. */
export const EARN_BPS_BANDS = { usual: { min: 100, max: 500 }, warnAbove: 1000 } as const;
/** The quick picks the set-up offers for % back, in basis points. */
export const EARN_BPS_CHOICES = [100, 200, 300, 500] as const;
/** What one point may be worth, in whole ₫. */
export const POINT_VALUE_VND_RANGE = { min: 1, max: 1_000_000 } as const;
/** The quick picks the set-up offers for the point value. */
export const POINT_VALUE_VND_CHOICES = [1, 10, 100, 1000] as const;
/** Budget and cap bands, in days of points at the Owner's expected scale. */
export const BUDGET_DAY_BANDS = {
  budgetMin: 7,
  budgetSuggested: 30,
  budgetMax: 90,
  capSuggested: 365,
  capMax: 730,
} as const;

/**
 * The program's notice period N, in days, chosen at set-up: every change that gives members less (a
 * lower % back or point value, a shorter expiry, a shorter notice period) takes effect N×24 h
 * after the Owner makes it. A favourable change applies at once. Points already earned keep the expiry
 * they were earned under.
 */
export const NOTICE_DAYS = { min: 30, max: 90, default: 30 } as const;

/** Which number a flag is about. */
export type ProgramTerm =
  | 'earnRate'
  | 'topLevelEarnRate'
  | 'pointValue'
  | 'pointExpiry'
  | 'noticeDays'
  | 'budget'
  | 'budgetCap'
  | 'expectedMonthlySales';

/** Why a number is refused. */
export type ProgramTermBlockCode =
  | 'EARN_RATE_OUT_OF_RANGE'
  | 'POINT_VALUE_OUT_OF_RANGE'
  | 'POINT_EXPIRY_OUT_OF_RANGE'
  | 'NOTICE_DAYS_OUT_OF_RANGE'
  | 'BUDGET_OUT_OF_RANGE'
  | 'BUDGET_CAP_OUT_OF_RANGE'
  | 'BUDGET_CAP_BELOW_BUDGET'
  | 'EXPECTED_SALES_OUT_OF_RANGE';

/** Why a number needs the Owner's reason. */
export type ProgramTermWarningCode =
  | 'EARN_RATE_HIGH'
  | 'TOP_LEVEL_EARN_RATE_HIGH'
  | 'POINT_EXPIRY_SHORT'
  | 'BUDGET_UNDER_A_WEEK'
  | 'BUDGET_OVER_3_MONTHS'
  | 'BUDGET_CAP_OVER_24_MONTHS';

/** The Owner's reason for each warning `checkProgramTerms` raises, keyed by its code. */
export type ProgramFlagReasons = { [Code in ProgramTermWarningCode]?: string };

export interface ProgramTermBlock {
  term: ProgramTerm;
  code: ProgramTermBlockCode;
  message: string;
}
export interface ProgramTermWarning {
  term: ProgramTerm;
  code: ProgramTermWarningCode;
  message: string;
}

/** The terms the bands read. Leave out what does not apply (`expectedMonthlySales` for a change). */
export interface ProgramTermsDraft {
  earnBps?: number;
  pointValueVnd?: number;
  /** `null` = never expires. Leave out to skip the expiry check. */
  expiryMonths?: number | null;
  /** The notice period in days (`NOTICE_DAYS`). */
  noticeDays?: number;
  totalBudget?: number;
  budgetCap?: number;
  /** The Owner's estimate of members' sales a month, in ₫. Without it the budget bands are skipped. */
  expectedMonthlySales?: number;
  /** The highest membership level's boost (10000 = 1x), when the program has levels. */
  topLevelMultiplierBps?: number;
}

export interface ProgramTermsCheck {
  blocks: ProgramTermBlock[];
  warnings: ProgramTermWarning[];
  /** True when the % back is above the usual range but below the warning line. */
  higherThanUsual: boolean;
}

const isWhole = (value: unknown, min: number, max: number): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max;

/** `basis points` as a percentage, e.g. 250 → "2.5%". */
export function formatPercent(bps: number): string {
  return `${Number((bps / 100).toFixed(2))}%`;
}

/** Thousands grouped with dots, the way OctaP writes every amount: 2100000 → "2.100.000". */
function groupThousands(value: number): string {
  if (!Number.isFinite(value)) return '—';
  const whole = Math.round(value);
  const digits = String(Math.abs(whole)).replace(/\B(?=(\d{3})+(?!\d))/g, '.');
  return whole < 0 ? `-${digits}` : digits;
}

/** Whole ₫ with dots between thousands, e.g. 100000 → "100.000 ₫". */
export function formatVnd(amount: number): string {
  return `${groupThousands(amount)} ₫`;
}

/** Whole points with dots between thousands, e.g. 2100000 → "2.100.000". */
export function formatPoints(points: number): string {
  return groupThousands(points);
}

/**
 * Points one purchase earns: the purchase counted in whole point-values, times the % back and the
 * boost, rounded down. 0 means the purchase is too small to earn anything.
 */
export function pointsForPurchaseAmount(
  purchaseAmount: number,
  earnBps: number,
  pointValueVnd = 1,
  multiplierBps = 10_000,
): number {
  const units = BigInt(Math.floor(purchaseAmount / pointValueVnd));
  return Number((units * BigInt(earnBps) * BigInt(multiplierBps)) / 100_000_000n);
}

/** What the chain is sent as the purchase amount: the purchase counted in whole point-values. */
export function purchaseUnits(purchaseAmount: number, pointValueVnd = 1): number {
  return Math.floor(purchaseAmount / pointValueVnd);
}

/** Points a month of members' sales earns at the base rate (no boosts). */
export function monthlyPointsFor(expectedMonthlySales: number, earnBps: number, pointValueVnd = 1): number {
  return pointsForPurchaseAmount(expectedMonthlySales, earnBps, pointValueVnd);
}

/** How many days `points` last at `monthlyPoints` a month; null when nothing is issued. */
export function daysCovered(points: number, monthlyPoints: number): number | null {
  if (!(monthlyPoints > 0)) return null;
  return Math.floor((points * 30) / monthlyPoints);
}

/** The on-chain `expiry_ms` for a choice of months, or for never (`null`). */
export function expiryMsFor(expiryMonths: number | null): number {
  return expiryMonths === null ? NEVER_EXPIRES_MS : expiryMonths * MONTH_MS;
}

/**
 * Reads an `expiry_ms` back: `never`, a whole number of months, or (for a program set up in days
 * before months existed) days.
 */
export function describeExpiryMs(expiryMs: number): { expiryMonths: number | null; expiryDays: number | null } {
  if (expiryMs >= NEVER_EXPIRES_MS) return { expiryMonths: null, expiryDays: null };
  if (expiryMs % MONTH_MS === 0) return { expiryMonths: expiryMs / MONTH_MS, expiryDays: null };
  return { expiryMonths: null, expiryDays: Math.round(expiryMs / DAY_MS) };
}

/** "never expire", "expire 12 months after they are earned", or "… 365 days …". */
export function expiryPhrase(expiry: { expiryMonths: number | null; expiryDays: number | null }): string {
  if (expiry.expiryMonths !== null)
    return `expire ${expiry.expiryMonths} month${expiry.expiryMonths === 1 ? '' : 's'} after they are earned`;
  if (expiry.expiryDays !== null)
    return `expire ${expiry.expiryDays} day${expiry.expiryDays === 1 ? '' : 's'} after they are earned`;
  return 'never expire';
}

/** Checks `draft` against the bands: what Core refuses, and what needs the Owner's reason. */
export function checkProgramTerms(draft: ProgramTermsDraft): ProgramTermsCheck {
  const blocks: ProgramTermBlock[] = [];
  const warnings: ProgramTermWarning[] = [];
  let higherThanUsual = false;
  const { earnBps, pointValueVnd, expiryMonths, totalBudget, budgetCap, expectedMonthlySales } = draft;

  if (draft.noticeDays !== undefined && !isWhole(draft.noticeDays, NOTICE_DAYS.min, NOTICE_DAYS.max))
    blocks.push({
      term: 'noticeDays',
      code: 'NOTICE_DAYS_OUT_OF_RANGE',
      message: `The notice period must be a whole number of days from ${NOTICE_DAYS.min} to ${NOTICE_DAYS.max}`,
    });

  if (earnBps !== undefined) {
    if (!isWhole(earnBps, EARN_BPS_RANGE.min, EARN_BPS_RANGE.max))
      blocks.push({
        term: 'earnRate',
        code: 'EARN_RATE_OUT_OF_RANGE',
        message: 'The % back must be more than 0% and at most 50%, in steps of 0.01%',
      });
    else if (earnBps > EARN_BPS_BANDS.warnAbove)
      warnings.push({
        term: 'earnRate',
        code: 'EARN_RATE_HIGH',
        message: `${formatPercent(earnBps)} back is above 10%, well beyond what loyalty programs usually give`,
      });
    else if (earnBps > EARN_BPS_BANDS.usual.max) higherThanUsual = true;

    const top = draft.topLevelMultiplierBps;
    if (isWhole(earnBps, EARN_BPS_RANGE.min, EARN_BPS_RANGE.max) && top !== undefined && top > 10_000) {
      const topBps = Math.floor((earnBps * top) / 10_000);
      if (topBps > EARN_BPS_RANGE.max)
        warnings.push({
          term: 'topLevelEarnRate',
          code: 'TOP_LEVEL_EARN_RATE_HIGH',
          message: `With the top membership level's boost, members get up to ${formatPercent(topBps)} back, above 50%`,
        });
    }
  }

  if (pointValueVnd !== undefined && !isWhole(pointValueVnd, POINT_VALUE_VND_RANGE.min, POINT_VALUE_VND_RANGE.max))
    blocks.push({
      term: 'pointValue',
      code: 'POINT_VALUE_OUT_OF_RANGE',
      message: 'A point must be worth a whole number of ₫ from 1 to 1,000,000',
    });

  if (expiryMonths !== undefined && expiryMonths !== null) {
    if (!isWhole(expiryMonths, POINT_EXPIRY_MONTHS.min, POINT_EXPIRY_MONTHS.max))
      blocks.push({
        term: 'pointExpiry',
        code: 'POINT_EXPIRY_OUT_OF_RANGE',
        message: 'Points must never expire, or expire 6 to 36 whole months after they are earned',
      });
    else if (expiryMonths < POINT_EXPIRY_USUAL_MIN_MONTHS)
      warnings.push({
        term: 'pointExpiry',
        code: 'POINT_EXPIRY_SHORT',
        message: `Points that expire after ${expiryMonths} months give members less time than most programs (12 months or more)`,
      });
  }

  const budgetOk = totalBudget === undefined || isWhole(totalBudget, 1, Number.MAX_SAFE_INTEGER);
  if (!budgetOk)
    blocks.push({
      term: 'budget',
      code: 'BUDGET_OUT_OF_RANGE',
      message: 'A budget must be a positive whole number of points',
    });
  if (budgetCap !== undefined) {
    if (!isWhole(budgetCap, 1, Number.MAX_SAFE_INTEGER))
      blocks.push({
        term: 'budgetCap',
        code: 'BUDGET_CAP_OUT_OF_RANGE',
        message: 'A budget cap must be a positive whole number of points',
      });
    else if (totalBudget !== undefined && budgetOk && budgetCap < totalBudget)
      blocks.push({
        term: 'budgetCap',
        code: 'BUDGET_CAP_BELOW_BUDGET',
        message: 'A budget cap cannot be below the budget',
      });
  }

  if (expectedMonthlySales !== undefined && !isWhole(expectedMonthlySales, 1, Number.MAX_SAFE_INTEGER))
    blocks.push({
      term: 'expectedMonthlySales',
      code: 'EXPECTED_SALES_OUT_OF_RANGE',
      message: "Members' expected sales a month must be a positive whole number of ₫",
    });
  else if (
    expectedMonthlySales !== undefined &&
    blocks.length === 0 &&
    earnBps !== undefined &&
    totalBudget !== undefined
  ) {
    const monthly = monthlyPointsFor(expectedMonthlySales, earnBps, pointValueVnd ?? 1);
    const budgetDays = daysCovered(totalBudget, monthly);
    if (budgetDays !== null && budgetDays < BUDGET_DAY_BANDS.budgetMin)
      warnings.push({
        term: 'budget',
        code: 'BUDGET_UNDER_A_WEEK',
        message: `The budget lasts about ${budgetDays} days at your estimated sales; when it runs out, members stop earning until you top up`,
      });
    if (budgetDays !== null && budgetDays > BUDGET_DAY_BANDS.budgetMax)
      warnings.push({
        term: 'budget',
        code: 'BUDGET_OVER_3_MONTHS',
        message: `The budget lasts about ${budgetDays} days at your estimated sales, more than 3 months: a mistake could issue many points before anyone notices`,
      });
    const capDays = budgetCap === undefined ? null : daysCovered(budgetCap, monthly);
    if (capDays !== null && capDays > BUDGET_DAY_BANDS.capMax)
      warnings.push({
        term: 'budgetCap',
        code: 'BUDGET_CAP_OVER_24_MONTHS',
        message: `The cap lasts about ${Math.round(capDays / 30)} months at your estimated sales, more than 24: OctaP would not review your numbers again for that long`,
      });
  }
  return { blocks, warnings, higherThanUsual };
}

/**
 * The Owner's reason for each warning, keyed by its code. Returns the first problem: a warning
 * without a reason, a reason for a warning the terms do not raise, or a reason outside 1–500 characters.
 */
export function flagReasonsProblem(warnings: ProgramTermWarning[], flagReasons: unknown): string | null {
  const reasons = flagReasons ?? {};
  if (typeof reasons !== 'object' || Array.isArray(reasons)) return 'flagReasons must be an object of reasons by flag';
  const codes = new Set(warnings.map((warning) => warning.code));
  for (const [code, reason] of Object.entries(reasons as Record<string, unknown>)) {
    if (!codes.has(code as ProgramTermWarningCode)) return `flagReasons.${code} is not a flag these numbers raise`;
    if (typeof reason !== 'string' || !reason.trim() || reason.length > 500)
      return `flagReasons.${code} must be a reason of 1–500 characters`;
  }
  const missing = warnings.find((warning) => !(warning.code in (reasons as Record<string, unknown>)));
  return missing ? `Give a reason for "${missing.message}" (flagReasons.${missing.code})` : null;
}

export interface ProgramSummaryInput {
  earnBps: number;
  pointValueVnd: number;
  expiryMonths: number | null;
  /** Only for a program set up in days. */
  expiryDays?: number | null;
  /** The notice period in days; `NOTICE_DAYS.default` when left out. */
  noticeDays?: number;
  totalBudget?: number;
  budgetCap?: number;
  expectedMonthlySales?: number;
  topLevelMultiplierBps?: number;
  /** The example purchase, default 100.000 ₫. */
  examplePurchase?: number;
}

/**
 * The plain-language summary the Owner reviews before sending and the admin reads when deciding:
 * what a member gets, how long points last, and, with the expected monthly sales, how long the budget and
 * cap last and the most the points can cost a month if every one is used.
 */
export function programSummaryLines(input: ProgramSummaryInput): string[] {
  const purchase = input.examplePurchase ?? 100_000;
  const points = pointsForPurchaseAmount(purchase, input.earnBps, input.pointValueVnd);
  const lines = [
    `A member who spends ${formatVnd(purchase)} earns ${formatPoints(points)} points, worth ${formatVnd(points * input.pointValueVnd)} off a later purchase (${formatPercent(input.earnBps)} back; 1 point = ${formatVnd(input.pointValueVnd)}).`,
  ];
  const { higherThanUsual } = checkProgramTerms({ earnBps: input.earnBps });
  if (higherThanUsual)
    lines.push(`${formatPercent(input.earnBps)} back is higher than most loyalty programs give (1%–5%).`);
  if (input.topLevelMultiplierBps !== undefined && input.topLevelMultiplierBps > 10_000)
    lines.push(
      `Up to ${formatPercent(Math.floor((input.earnBps * input.topLevelMultiplierBps) / 10_000))} back at the top membership level.`,
    );
  const phrase = expiryPhrase({ expiryMonths: input.expiryMonths, expiryDays: input.expiryDays ?? null });
  lines.push(`Points ${phrase}.`);
  lines.push(
    `A change that gives members less takes effect ${input.noticeDays ?? NOTICE_DAYS.default} days after it is announced.`,
  );
  if (input.totalBudget !== undefined) {
    const monthly =
      input.expectedMonthlySales !== undefined
        ? monthlyPointsFor(input.expectedMonthlySales, input.earnBps, input.pointValueVnd)
        : 0;
    const budgetDays = daysCovered(input.totalBudget, monthly);
    const capDays = input.budgetCap === undefined ? null : daysCovered(input.budgetCap, monthly);
    const lasts = (days: number | null) => (days === null ? '' : ` ≈ ${days} days at the expected monthly sales`);
    lines.push(
      `Starting budget ${formatPoints(input.totalBudget)} points${lasts(budgetDays)}` +
        (input.budgetCap !== undefined ? `; cap ${formatPoints(input.budgetCap)} points${lasts(capDays)}.` : '.'),
    );
    if (input.expectedMonthlySales !== undefined)
      lines.push(
        `Expected monthly sales: members spend ${formatVnd(input.expectedMonthlySales)} a month, so at most ≈ ${formatVnd(monthly * input.pointValueVnd)} a month in points if every point is used.`,
      );
  }
  return lines;
}

/** What a version of a program's rules changed. `SET_UP` is version 1. */
export type ProgramRuleChange = 'SET_UP' | 'EARN_RATE' | 'POINT_EXPIRY' | 'POINT_VALUE' | 'NOTICE_PERIOD';

/**
 * One version of a program's rules, as members may see it: the whole rules after the change, when
 * the Owner announced it and when it takes effect. Nothing in it names a person or a request.
 */
export interface ProgramRulesVersion {
  /** 1 at set-up, one more for every change. */
  version: number;
  change: ProgramRuleChange;
  /** % back in basis points of the purchase value. */
  earnBps: number;
  /** Whole ₫ off one point is worth. */
  pointValueVnd: number;
  /** Months until points earned under these rules expire; null when they never do (or set in days). */
  expiryMonths: number | null;
  /** Only for a program set up in days; otherwise null. Both null: points never expire. */
  expiryDays: number | null;
  /** The notice period: how many days after it is announced a change that gives members less applies. */
  noticeDays: number;
  announcedAt: string;
  /**
   * When it applies: at once for a change good for members; otherwise exactly the notice period in force
   * when it was announced after `announcedAt` (a shorter expiry counts for points earned from then on
   * only). A date once announced never moves.
   */
  effectiveAt: string;
  /** False when members get less: show "From <effectiveAt>, …" while it is upcoming. */
  favourable: boolean;
}

/**
 * `GET /v1/console/organizations/{organizationId}/program/rules` and `GET /v1/credits/program/rules`:
 * the rules in force, the changes announced but not in force yet, and every version so far.
 */
export interface ProgramRules {
  /** In force now. */
  current: ProgramRulesVersion;
  /** Announced changes that take effect later, soonest first, each with the whole rules it leads to. */
  upcoming: ProgramRulesVersion[];
  /** Versions in force so far, newest first, `current` included. */
  history: ProgramRulesVersion[];
}

/** When a change made at `announcedAt` takes effect: at once when `favourable`, else after `noticeDays` days. */
export function effectiveAtFor(favourable: boolean, noticeDays: number, announcedAt: Date): Date {
  if (favourable) return announcedAt;
  return new Date(announcedAt.getTime() + noticeDays * DAY_MS);
}

/** Whether points that last `next` last at least as long as `current`; `null` is never. */
export function expiryAtLeast(
  next: number | null,
  current: { expiryMonths: number | null; expiryDays: number | null },
) {
  const ms = (value: { expiryMonths: number | null; expiryDays: number | null }) =>
    value.expiryMonths !== null
      ? value.expiryMonths * MONTH_MS
      : value.expiryDays !== null
        ? value.expiryDays * DAY_MS
        : Number.POSITIVE_INFINITY;
  return ms({ expiryMonths: next, expiryDays: null }) >= ms(current);
}
