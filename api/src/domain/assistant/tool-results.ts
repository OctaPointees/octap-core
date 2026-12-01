import { createHash } from 'node:crypto';
import type { Redis } from 'ioredis';
import type { OrganizationPersona } from '@octap/contracts';

/**
 * What the assistant's tools returned earlier in a chat (OCT-382), so a follow-up can use it instead of
 * reading it again. Core keeps it, not the browser, so it can't be forged.
 *
 * It holds member data, so it is short-lived: `RESULTS_TTL_SECONDS` after the chat's last answer, in
 * Redis, and never logged. The key names the user, the organization, their persona there and this
 * sign-in, so another account, a changed role or a new sign-in never reaches it: after signing out
 * it can't be read again, and expires.
 */
export const RESULTS_TTL_SECONDS = 15 * 60;
/** What one turn may carry. A larger answer is left out whole, as half a JSON would mislead. */
export const MAX_RESULT_CHARS = 8_000;
export const MAX_RESULTS_CHARS = 24_000;

export interface ToolResult {
  tool: string;
  /** The inputs, as the JSON the model sent. */
  input: string;
  output: string;
  /** When it was read (epoch ms). */
  at: number;
}

export interface ResultsScope {
  userId: string;
  organizationId: string;
  persona: OrganizationPersona;
  /** Differs for every sign-in: when the console identity expires. */
  session: string;
  chatId: string;
}

export function resultsKey({ userId, organizationId, persona, session, chatId }: ResultsScope): string {
  const signIn = createHash('sha256').update(session).digest('hex').slice(0, 16);
  return `assistant:results:${userId}:${organizationId}:${persona}:${signIn}:${chatId}`;
}

/** The results kept for a chat, oldest first. None when there are none, or Redis can't be read. */
export async function loadResults(redis: Redis, scope: ResultsScope): Promise<ToolResult[]> {
  try {
    const stored: unknown = JSON.parse((await redis.get(resultsKey(scope))) ?? '[]');
    return Array.isArray(stored) ? (stored as ToolResult[]) : [];
  } catch {
    return [];
  }
}

/** Adds a turn's results to the ones kept. Failing to only means the next turn reads again. */
export async function saveResults(
  redis: Redis,
  scope: ResultsScope,
  earlier: readonly ToolResult[],
  fresh: readonly ToolResult[],
): Promise<void> {
  if (fresh.length === 0) return;
  const kept = mergeResults(earlier, fresh);
  try {
    await redis.set(resultsKey(scope), JSON.stringify(kept), 'EX', RESULTS_TTL_SECONDS);
  } catch {
    /* Not kept. */
  }
}

/** The newest results that fit, oldest first; a repeated read replaces the earlier one. */
export function mergeResults(earlier: readonly ToolResult[], fresh: readonly ToolResult[]): ToolResult[] {
  const seen = new Set<string>();
  const kept: ToolResult[] = [];
  let size = 0;
  for (const result of [...earlier, ...fresh].reverse()) {
    const read = `${result.tool} ${result.input}`;
    const length = result.input.length + result.output.length;
    if (seen.has(read)) continue;
    seen.add(read);
    if (length > MAX_RESULT_CHARS || size + length > MAX_RESULTS_CHARS) continue;
    size += length;
    kept.unshift(result);
  }
  return kept;
}

/** The results as the model reads them: their age rather than a time, as it knows only the date. */
export function describeResults(results: readonly ToolResult[], now = Date.now()): string {
  return JSON.stringify(
    results
      .filter(({ at }) => now - at < RESULTS_TTL_SECONDS * 1000)
      .map(({ tool, input, output, at }) => ({
        tool,
        input,
        readMinutesAgo: Math.max(0, Math.round((now - at) / 60_000)),
        output,
      })),
  );
}
