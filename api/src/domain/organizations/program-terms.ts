import { checkProgramTerms, expiryMsFor, flagReasonsProblem, MONTH_MS, type ProgramTermsDraft } from '@octap/contracts';

/**
 * The terms a merchant chooses for its loyalty program, proposed by the Owner in a
 * `PROVISION_PROGRAM` change request and executed by the worker once a System Admin approves it.
 * The bands are `@octap/contracts`' `checkProgramTerms`, shared with the console and the admin review.
 */
export interface ProgramTermsInput {
  /** % back in basis points of the purchase value. */
  earnBps: number;
  /** Whole ₫ one point is worth; 1 when left out. */
  pointValueVnd?: number;
  /** Months until earned points expire, or `null` when they never do. */
  expiryMonths?: number | null;
  /**
   * Older consoles: days until earned points expire, used only when `expiryMonths` is absent. They count
   * as the nearest whole number of months (`legacyExpiryMonths`) and go through the same bands, so the
   * program is set up in months.
   */
  expiryDays?: number;
  /** The notice period for changes that give members less, 30–90 days; 30 when left out. */
  noticeDays?: number;
  /** Points the program may issue before a top-up. */
  totalBudget: number;
  /**
   * The most the program may ever be funded with, top-ups included; at least `totalBudget`, which it
   * defaults to. Top-ups up to it apply without review.
   */
  budgetCap?: number;
  /** The Owner's estimate of members' sales a month, in ₫: kept on the request, never on the program. */
  expectedMonthlySales?: number;
  /** The Owner's reason for each warning the terms raise, keyed by its code. */
  flagReasons?: Record<string, string>;
}

/** The fields a `PROVISION_PROGRAM` payload may carry. */
export const PROVISION_PROGRAM_FIELDS = [
  'earnBps',
  'pointValueVnd',
  'expiryMonths',
  'expiryDays',
  'noticeDays',
  'totalBudget',
  'budgetCap',
  'expectedMonthlySales',
  'flagReasons',
];

const DAY_MS = 86_400_000;

/** An older console's `expiryDays` as the nearest whole number of months: 365 days are 12 months. */
export function legacyExpiryMonths(expiryDays: number): number {
  return Math.round((expiryDays * DAY_MS) / MONTH_MS);
}

/** The months a payload asks for: `expiryMonths`, else its `expiryDays` counted in months. */
function expiryMonthsOf(input: Record<string, unknown>): number | null | undefined {
  if (input.expiryMonths !== undefined) return input.expiryMonths as number | null;
  return typeof input.expiryDays === 'number' ? legacyExpiryMonths(input.expiryDays) : undefined;
}

export const BUDGET_CAP_MESSAGE = 'A budget cap must be a positive whole number of points';

/** Whether `value` can be a budget cap at all; how it compares with the budget is checked apart. */
export function isBudgetCap(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1;
}

/** The draft the shared bands read, from a request payload whose types are not checked yet. */
function draftOf(input: Record<string, unknown>): ProgramTermsDraft {
  const optional = (key: string) => (input[key] === undefined ? undefined : (input[key] as number));
  return {
    earnBps: input.earnBps as number,
    pointValueVnd: optional('pointValueVnd'),
    expiryMonths: expiryMonthsOf(input),
    noticeDays: optional('noticeDays'),
    totalBudget: input.totalBudget as number,
    budgetCap: optional('budgetCap'),
    expectedMonthlySales: optional('expectedMonthlySales'),
  };
}

/**
 * The first problem with `input` as set-up terms, or null when they can be proposed: every number
 * inside the bands, and a reason for every warning. `requireReasons` is off for a request already
 * approved: the worker re-checks only the bands.
 */
export function programTermsProblem(input: Record<string, unknown>, requireReasons = true): string | null {
  if (input.earnBps === undefined) return 'earnBps is required';
  if (input.totalBudget === undefined) return 'totalBudget is required';
  if (input.expiryMonths === undefined) {
    const days = input.expiryDays;
    if (typeof days !== 'number' || !Number.isSafeInteger(days) || days < 1)
      return 'Choose when points expire: expiryMonths 6–36, or null for never';
  } else if (input.expiryDays !== undefined) return 'Send expiryMonths or expiryDays, not both';
  const check = checkProgramTerms(draftOf(input));
  if (check.blocks.length) return check.blocks[0].message;
  return requireReasons ? flagReasonsProblem(check.warnings, input.flagReasons) : null;
}

/** The on-chain `expiry_ms` of set-up terms that passed `programTermsProblem`: always whole months, or never. */
export function expiryMsOf(terms: Pick<ProgramTermsInput, 'expiryMonths' | 'expiryDays'>): number {
  return expiryMsFor(expiryMonthsOf(terms as Record<string, unknown>)!);
}

/** The cap a set-up request asked for, or its initial budget when it asked for none. */
export function budgetCapOf(terms: Pick<ProgramTermsInput, 'totalBudget' | 'budgetCap'>): number {
  return terms.budgetCap ?? terms.totalBudget;
}

/**
 * The first problem with an `UPDATE_EARN_RATE` payload: the same band as at set-up, and a reason for
 * any warning, the top membership level's boost included.
 */
export function earnRateChangeProblem(input: Record<string, unknown>, topLevelMultiplierBps?: number): string | null {
  const check = checkProgramTerms({ earnBps: input.earnBps as number, topLevelMultiplierBps });
  if (check.blocks.length) return check.blocks[0].message;
  return flagReasonsProblem(check.warnings, input.flagReasons);
}

/**
 * How many operation/budget shard pairs a new program gets. Not a merchant term: Core sets it for
 * throughput, from `PROGRAM_SHARD_COUNT` (1–16) on the worker, default 1.
 */
export function programShardCount(env: NodeJS.ProcessEnv = process.env): number {
  const value = Number(env.PROGRAM_SHARD_COUNT ?? 1);
  return Number.isSafeInteger(value) && value >= 1 && value <= 16 ? value : 1;
}
