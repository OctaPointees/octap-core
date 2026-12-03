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
}

const BOUNDS: Record<keyof ProgramTermsInput, [number, number, string]> = {
  earnBps: [0, 10000, 'An earn rate must be a whole number of basis points from 0 to 10000'],
  expiryDays: [1, 3650, 'Point expiry must be a whole number of days from 1 to 3650'],
  totalBudget: [1, Number.MAX_SAFE_INTEGER, 'A budget must be a positive whole number of points'],
};

/** The first problem with `input` as program terms, or null when every term is in range. */
export function programTermsProblem(input: Record<string, unknown>): string | null {
  for (const [key, [min, max, message]] of Object.entries(BOUNDS)) {
    const value = input[key];
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) return message;
  }
  return null;
}

/**
 * How many operation/budget shard pairs a new program gets. Not a merchant term: Core sets it for
 * throughput, from `PROGRAM_SHARD_COUNT` (1–16) on the worker, default 1.
 */
export function programShardCount(env: NodeJS.ProcessEnv = process.env): number {
  const value = Number(env.PROGRAM_SHARD_COUNT ?? 1);
  return Number.isSafeInteger(value) && value >= 1 && value <= 16 ? value : 1;
}
