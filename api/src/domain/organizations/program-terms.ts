/**
 * The terms a merchant chooses for its loyalty program, proposed by the Owner in a
 * `PROVISION_PROGRAM` change request and executed by the worker once a System Admin approves it.
 */
export interface ProgramTermsInput {
  /** Points per 10,000 units of purchase. */
  earnBps: number;
  /** How long earned points last. Never changes after provisioning. */
  expiryDays: number;
  /** Points the program may issue before a top-up. */
  totalBudget: number;
  /**
   * The most the program may ever be funded with, top-ups included; at least `totalBudget`, which it
   * defaults to. Top-ups up to it apply without review.
   */
  budgetCap?: number;
}

const BOUNDS: Record<Exclude<keyof ProgramTermsInput, 'budgetCap'>, [number, number, string]> = {
  earnBps: [0, 10000, 'An earn rate must be a whole number of basis points from 0 to 10000'],
  expiryDays: [1, 3650, 'Point expiry must be a whole number of days from 1 to 3650'],
  totalBudget: [1, Number.MAX_SAFE_INTEGER, 'A budget must be a positive whole number of points'],
};

export const BUDGET_CAP_MESSAGE = 'A budget cap must be a positive whole number of points';

/** Whether `value` can be a budget cap at all; how it compares with the budget is checked apart. */
export function isBudgetCap(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1;
}

/** The first problem with `input` as program terms, or null when every term is in range. */
export function programTermsProblem(input: Record<string, unknown>): string | null {
  for (const [key, [min, max, message]] of Object.entries(BOUNDS)) {
    const value = input[key];
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) return message;
  }
  if (input.budgetCap !== undefined) {
    if (!isBudgetCap(input.budgetCap)) return BUDGET_CAP_MESSAGE;
    if (input.budgetCap < (input.totalBudget as number)) return 'A budget cap cannot be below the initial budget';
  }
  return null;
}

/** The cap a set-up request asked for, or its initial budget when it asked for none. */
export function budgetCapOf(terms: Pick<ProgramTermsInput, 'totalBudget' | 'budgetCap'>): number {
  return terms.budgetCap ?? terms.totalBudget;
}

/**
 * How many operation/budget shard pairs a new program gets. Not a merchant term: Core sets it for
 * throughput, from `PROGRAM_SHARD_COUNT` (1–16) on the worker, default 1.
 */
export function programShardCount(env: NodeJS.ProcessEnv = process.env): number {
  const value = Number(env.PROGRAM_SHARD_COUNT ?? 1);
  return Number.isSafeInteger(value) && value >= 1 && value <= 16 ? value : 1;
}
