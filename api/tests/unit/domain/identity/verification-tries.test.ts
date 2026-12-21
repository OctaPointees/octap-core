import { describe, expect, it } from 'vitest';
import { nextTryAt, waitMessage } from '#infra/db/repositories/verification-tries.js';

const now = new Date('2026-12-21T12:00:00.000Z');
const minutesAgo = (minutes: number) => new Date(now.getTime() - minutes * 60_000);
const fails = (...minutes: number[]) => minutes.map(minutesAgo);

describe('when the next eKYC try may start', () => {
  it('lets the person try at once before the 5th failed try', () => {
    expect(nextTryAt([], now)).toBeNull();
    expect(nextTryAt(fails(4, 3, 2, 1), now)).toBeNull();
  });

  it('waits 30 minutes from the 5th failed try', () => {
    expect(nextTryAt(fails(5, 4, 3, 2, 1), now)).toEqual(new Date(minutesAgo(1).getTime() + 30 * 60_000));
    // Past the wait, a new round of 5 starts.
    expect(nextTryAt(fails(40, 39, 38, 37, 31), now)).toBeNull();
    expect(nextTryAt(fails(40, 39, 38, 37, 31, 2), now)).toBeNull();
  });

  it('waits again after the 10th', () => {
    const tenth = fails(100, 99, 98, 97, 96, 50, 49, 48, 47, 10);
    expect(nextTryAt(tenth, now)).toEqual(new Date(minutesAgo(10).getTime() + 30 * 60_000));
  });

  it('after 3 rounds (15 tries) in 24 hours, waits until 24 hours after the first of them', () => {
    const fifteen = fails(300, 299, 298, 297, 296, 250, 249, 248, 247, 246, 200, 199, 198, 197, 120);
    expect(nextTryAt(fifteen, now)).toEqual(new Date(minutesAgo(300).getTime() + 24 * 3600_000));
  });

  it('forgets tries older than 24 hours, in any order', () => {
    const old = fails(24 * 60 + 5, 24 * 60 + 4, 24 * 60 + 3, 24 * 60 + 2, 24 * 60 + 1);
    expect(nextTryAt(old, now)).toBeNull();
    expect(nextTryAt(fails(1, 5, 3, 2, 4), now)).toEqual(new Date(minutesAgo(1).getTime() + 30 * 60_000));
  });

  it('says how long to wait', () => {
    expect(waitMessage(new Date(now.getTime() + 29 * 60_000 + 1), now)).toMatch(/try again in 30 minute\(s\)/);
    expect(waitMessage(new Date(now.getTime() + 5 * 3600_000), now)).toMatch(/try again in 5 hour\(s\)/);
  });
});
