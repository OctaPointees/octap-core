import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LevelCheckSignal } from '#domain/membership/level-check.signal.js';
import { LEVEL_CHECK_SOON_MS, MembershipLevelWorker } from '#domain/membership/membership-level.worker.js';
import type { MembershipRepository } from '#infra/db/repositories/membership.repository.js';

/** The level worker's own scheduling: a request runs a poll soon, once, and never during another. */
describe('MembershipLevelWorker on request', () => {
  let due: ReturnType<typeof vi.fn>;
  let worker: MembershipLevelWorker;
  let signal: LevelCheckSignal;

  beforeEach(() => {
    vi.useFakeTimers();
    due = vi.fn(async () => []);
    signal = new LevelCheckSignal();
    worker = new MembershipLevelWorker({ due, checkCustomer: vi.fn() } as unknown as MembershipRepository, signal);
  });
  afterEach(() => {
    worker.onModuleDestroy();
    vi.useRealTimers();
  });

  const settle = () => vi.advanceTimersByTimeAsync(0);

  it('polls shortly after a request, without waiting for the interval', async () => {
    worker.onModuleInit();
    await settle();
    due.mockClear();
    signal.request();
    await vi.advanceTimersByTimeAsync(LEVEL_CHECK_SOON_MS);
    expect(due).toHaveBeenCalledTimes(1);
  });

  it('runs one poll for a burst of requests', async () => {
    worker.onModuleInit();
    await settle();
    due.mockClear();
    signal.request();
    signal.request();
    signal.request();
    await vi.advanceTimersByTimeAsync(LEVEL_CHECK_SOON_MS);
    expect(due).toHaveBeenCalledTimes(1);
  });

  it('polls again after a poll that was running when a request came, since it may have read too early', async () => {
    let release!: () => void;
    due.mockImplementationOnce(() => new Promise((resolve) => (release = () => resolve([]))));
    const running = worker.pollOnce();
    worker.soon();
    expect(due).toHaveBeenCalledTimes(1);
    release();
    await running;
    await vi.advanceTimersByTimeAsync(LEVEL_CHECK_SOON_MS);
    expect(due).toHaveBeenCalledTimes(2);
  });

  it('stops listening when the module stops', async () => {
    worker.onModuleInit();
    await settle();
    worker.onModuleDestroy();
    due.mockClear();
    signal.request();
    await vi.advanceTimersByTimeAsync(LEVEL_CHECK_SOON_MS * 4);
    expect(due).not.toHaveBeenCalled();
  });

  it('schedules nothing after it stops, even when a poll that was running had a request', async () => {
    let release!: () => void;
    due.mockImplementationOnce(() => new Promise((resolve) => (release = () => resolve([]))));
    const running = worker.pollOnce();
    worker.soon();
    worker.onModuleDestroy();
    release();
    await running;
    await vi.advanceTimersByTimeAsync(LEVEL_CHECK_SOON_MS * 4);
    expect(due).toHaveBeenCalledTimes(1);
  });

  it('works without a signal: the interval alone', async () => {
    const alone = new MembershipLevelWorker({ due, checkCustomer: vi.fn() } as unknown as MembershipRepository);
    alone.onModuleInit();
    await settle();
    expect(due).toHaveBeenCalledTimes(1);
    alone.onModuleDestroy();
  });
});
