import { describe, expect, it, vi } from 'vitest';
import { AnalyticsExportWorker, rowsNamedBy } from '#domain/analytics/analytics-export.worker.js';

const T = '6f1c2a5e-8f3b-4d2a-9c1e-2b7d4e5f6a7b';
const O = '0b1c2a5e-8f3b-4d2a-9c1e-2b7d4e5f6a7c';
const M = '1a1c2a5e-8f3b-4d2a-9c1e-2b7d4e5f6a7d';

describe('rowsNamedBy', () => {
  it('finds transactions, voucher ownerships and members by field name, nested too', () => {
    const ids = rowsNamedBy({
      reversalTransactionId: T,
      organizationEndUserId: M,
      voucher: { voucherOwnershipId: O },
      voucherId: '7f1c2a5e-8f3b-4d2a-9c1e-2b7d4e5f6a7b',
      transactionId: 'not-a-uuid',
      newBalance: 3,
      campaign: null,
    });
    expect([...ids.transactions]).toEqual([T]);
    expect([...ids.ownerships]).toEqual([O]);
    expect([...ids.members]).toEqual([M]);
    expect(rowsNamedBy(null).transactions.size).toBe(0);
    expect(rowsNamedBy('text').members.size).toBe(0);
  });
});

describe('AnalyticsExportWorker', () => {
  function setup(enabled: boolean) {
    const store = {
      enabled,
      applySchema: vi.fn(async (): Promise<void> => {
        throw new Error('ClickHouse down');
      }),
    };
    const worker = new AnalyticsExportWorker(store as never, {} as never, {} as never);
    return { store, worker };
  }

  it('stays off without ClickHouse', () => {
    const { store, worker } = setup(false);
    worker.onModuleInit();
    worker.onModuleDestroy();
    expect(store.applySchema).not.toHaveBeenCalled();
  });

  it('logs a failed round and tries again on the next one', async () => {
    const { store, worker } = setup(true);
    await worker.tick();
    store.applySchema.mockRejectedValueOnce('down');
    await worker.tick();
    expect(store.applySchema).toHaveBeenCalledTimes(2);
    await expect(worker.exportOnce()).rejects.toThrow(/before the cursor/);
  });

  it('starts on its own, and runs one round at a time', async () => {
    const { store, worker } = setup(true);
    let fail!: () => void;
    store.applySchema.mockImplementationOnce(
      () => new Promise<void>((_, reject) => (fail = () => reject(new Error('x')))),
    );
    worker.onModuleInit();
    await worker.tick();
    expect(store.applySchema).toHaveBeenCalledTimes(1);
    fail();
    worker.onModuleDestroy();
  });
});
