import { VERIFICATION_ATTEMPTS, VERIFICATION_ROUNDS_PER_DAY, VERIFICATION_WAIT_MINUTES } from '@octap/contracts';

const MINUTE_MS = 60_000;
export const TRIES_WINDOW_MS = 24 * 60 * MINUTE_MS;

/**
 * When the next eKYC try may start, from the failed tries of the last 24 hours (`failedAt`, any order),
 * or null when one may start now (decided 2026-12-21):
 * - after every `VERIFICATION_ATTEMPTS`th failed try, `VERIFICATION_WAIT_MINUTES` from it;
 * - after `VERIFICATION_ROUNDS_PER_DAY` rounds, 24 hours from the first of those tries, so no more
 *   than that many tries fit in any 24 hours.
 */
export function nextTryAt(failedAt: Date[], now: Date): Date | null {
  const recent = failedAt
    .filter((at) => now.getTime() - at.getTime() < TRIES_WINDOW_MS)
    .sort((a, b) => a.getTime() - b.getTime());
  const cap = VERIFICATION_ATTEMPTS * VERIFICATION_ROUNDS_PER_DAY;
  if (recent.length >= cap) {
    const until = new Date(recent[recent.length - cap].getTime() + TRIES_WINDOW_MS);
    if (until > now) return until;
  }
  if (recent.length > 0 && recent.length % VERIFICATION_ATTEMPTS === 0) {
    const until = new Date(recent[recent.length - 1].getTime() + VERIFICATION_WAIT_MINUTES * MINUTE_MS);
    if (until > now) return until;
  }
  return null;
}

/** The refusal of a try started before `retryAt`, in the person's words. */
export function waitMessage(retryAt: Date, now: Date): string {
  const minutes = Math.max(1, Math.ceil((retryAt.getTime() - now.getTime()) / MINUTE_MS));
  const wait = minutes >= 60 ? `${Math.ceil(minutes / 60)} hour(s)` : `${minutes} minute(s)`;
  return `Too many tries that did not pass: try again in ${wait}, at ${retryAt.toISOString()}`;
}
