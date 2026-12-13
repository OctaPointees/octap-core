import { afterEach, describe, expect, it, vi } from 'vitest';
import { OrganizationSuspensionWorker } from '#domain/administration/organization-suspension.worker.js';
import type { OrganizationSuspensionsRepository } from '#infra/db/repositories/organization-suspensions.repository.js';

const workerWith = (applyDue: OrganizationSuspensionsRepository['applyDue']) =>
  new OrganizationSuspensionWorker({ applyDue } as OrganizationSuspensionsRepository);

describe('OrganizationSuspensionWorker', () => {
  afterEach(() => vi.useRealTimers());

  it('applies what came due, and reports how many', async () => {
    const applyDue = vi.fn(async () => 2);
    const now = new Date('2026-12-20T00:00:00Z');
    await expect(workerWith(applyDue).pollOnce(now)).resolves.toBe(2);
    expect(applyDue).toHaveBeenCalledWith(now, null);
  });

  it('survives a failed pass, and never runs two at once', async () => {
    await expect(
      workerWith(async () => {
        throw new Error('database down');
      }).pollOnce(),
    ).resolves.toBe(0);
    let release: (value: number) => void = () => undefined;
    const worker = workerWith(() => new Promise<number>((resolve) => (release = resolve)));
    const first = worker.pollOnce();
    await expect(worker.pollOnce()).resolves.toBe(0);
    release(1);
    await expect(first).resolves.toBe(1);
  });

  it('polls at start and on an interval, and stops on shutdown', async () => {
    vi.useFakeTimers();
    const applyDue = vi.fn(async () => 0);
    const worker = workerWith(applyDue);
    worker.onModuleInit();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(applyDue).toHaveBeenCalledTimes(2);
    worker.onModuleDestroy();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(applyDue).toHaveBeenCalledTimes(2);
  });
});
