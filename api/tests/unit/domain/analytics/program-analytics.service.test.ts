import { describe, expect, it, vi } from 'vitest';
import { ForbiddenException, ServiceUnavailableException } from '@nestjs/common';
import { ProgramAnalyticsService } from '#domain/analytics/program-analytics.service.js';
import { ClickHouseError } from '#infra/clients/clickhouse/clickhouse.client.js';
import { ConsoleAccessError } from '#infra/db/repositories/console-access.js';

const totals = { earned: 5, redeemed: 2, reversedEarned: 1, reversedRedeemed: 0, activeMembers: 1 };
const vouchers = { claimed: 1, redeemed: 0, expiredUnused: 0 };
const days = [{ start: new Date('2026-11-01T00:00:00Z'), earned: 5, redeemed: 2 }];
const query = { from: '2026-11-01T00:00:00Z', to: '2026-11-02T00:00:00Z' };

function figures() {
  return {
    totals: vi.fn(async () => totals),
    enrolledMembers: vi.fn(async () => 3),
    voucherTotals: vi.fn(async () => vouchers),
    dailyTrend: vi.fn(async () => days),
  };
}

function setup(enabled: boolean) {
  const organizations = {
    withAccess: vi.fn(async (_user: string, _org: string, _platform: boolean, work: (tx: unknown) => unknown) =>
      work({}),
    ),
  };
  const postgres = figures();
  const store = { enabled, ...figures() };
  const service = new ProgramAnalyticsService(organizations as never, postgres as never, store as never);
  return { service, postgres, store, organizations };
}

describe('ProgramAnalyticsService and the ClickHouse copy (OCT-76)', () => {
  it('reads Postgres while ClickHouse is not configured', async () => {
    const { service, postgres, store } = setup(false);
    const summary = await service.summaryAsMember('u', 'o', query);
    expect(summary.circulation).toEqual({ earned: 5, redeemed: 2, reversed: 1, net: 2 });
    expect(postgres.totals).toHaveBeenCalled();
    expect(store.totals).not.toHaveBeenCalled();
  });

  it("reads one organization's summary from ClickHouse once configured, after the access check", async () => {
    const { service, postgres, store, organizations } = setup(true);
    const summary = await service.summaryAsMember('u', 'o', query);
    expect(summary.engagement).toEqual({ activeMembers: 1, enrolledMembers: 3 });
    expect(summary.dailyTrend).toEqual([{ start: '2026-11-01T00:00:00.000Z', earned: 5, redeemed: 2 }]);
    expect(organizations.withAccess).toHaveBeenCalled();
    expect(store.totals).toHaveBeenCalledWith('o', { from: new Date(query.from), to: new Date(query.to) });
    expect(postgres.totals).not.toHaveBeenCalled();
  });

  it("answers 503 while ClickHouse can't be read, and passes any other failure on", async () => {
    const { service, store, organizations } = setup(true);
    store.totals.mockRejectedValueOnce(new ClickHouseError('down'));
    await expect(service.summaryAsMember('u', 'o', query)).rejects.toThrow(ServiceUnavailableException);
    store.totals.mockRejectedValueOnce(new Error('bug'));
    await expect(service.summaryAsMember('u', 'o', query)).rejects.toThrow('bug');
    organizations.withAccess.mockRejectedValueOnce(new ConsoleAccessError('no'));
    await expect(service.summaryAsMember('u', 'o', query)).rejects.toThrow(ForbiddenException);
  });
});
