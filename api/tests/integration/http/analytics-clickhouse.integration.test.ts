import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { UnauthorizedException } from '@nestjs/common';
import { eq } from 'drizzle-orm';
import { createTestApp } from '../support/app.js';
import { insertLoyaltyTransaction, resetDb, schema, seedMember, seedOrganization } from '../support/db.js';
import { AnalyticsExportWorker, LATE_COMMIT_WINDOW_MS } from '#domain/analytics/analytics-export.worker.js';
import { AnalyticsStore } from '#infra/clients/clickhouse/analytics-store.js';
import { ClickHouseClient } from '#infra/clients/clickhouse/clickhouse.client.js';
import { AnalyticsExportRepository } from '#infra/db/repositories/analytics-export.repository.js';
import { OrganizationEventsRepository } from '#infra/db/repositories/events.repository.js';

const DATABASE = 'octap_analytics_test';
const DAY_MS = 24 * 60 * 60 * 1000;
const FROM = new Date('2026-11-01T00:00:00Z');
const day = (n: number, hour: number) => new Date(FROM.getTime() + n * DAY_MS + hour * 60 * 60 * 1000);
const WINDOW = { from: FROM.toISOString(), to: day(5, 0).toISOString() };

describe('program analytics from the ClickHouse copy (OCT-76)', () => {
  /** ClickHouse off: the summary as Postgres answers it, the reference. */
  let postgresApp: Awaited<ReturnType<typeof createTestApp>>;
  /** ClickHouse on: the same route, answered from the copy. */
  let clickhouseApp: Awaited<ReturnType<typeof createTestApp>>;
  let orgId: string;
  let alice: string;
  let bob: string;
  const saved = { url: process.env.CLICKHOUSE_URL, database: process.env.CLICKHOUSE_DATABASE };
  const google = {
    verify: async (token: string) => {
      if (token !== 'owner') throw new UnauthorizedException();
      return {
        subject: token,
        email: 'owner@example.com',
        fullName: token,
        avatarUrl: null,
        expiresAt: Math.floor(Date.now() / 1000) + 3600,
      };
    },
  };
  const summary = (app: typeof postgresApp) =>
    app
      .http()
      .get(`/v1/console/organizations/${orgId}/analytics/summary`)
      .query(WINDOW)
      .set('Authorization', 'Bearer owner')
      .expect(200)
      .then((response) => response.body);
  const worker = () =>
    new AnalyticsExportWorker(
      clickhouseApp.app.get(AnalyticsStore),
      clickhouseApp.app.get(AnalyticsExportRepository),
      clickhouseApp.app.get(OrganizationEventsRepository),
    );
  const event = (payload: Record<string, unknown>, type = 'credits.earned') =>
    postgresApp.db.insert(schema.organizationEvents).values({ organizationId: orgId, type, payload }).returning();

  async function claimVoucher(memberId: string, overrides: Partial<typeof schema.voucherOwnerships.$inferInsert>) {
    const [voucher] = await postgresApp.db
      .insert(schema.vouchers)
      .values({ organizationId: orgId, code: `V-${randomUUID()}`, title: 'Test voucher' })
      .returning();
    const [ownership] = await postgresApp.db
      .insert(schema.voucherOwnerships)
      .values({ voucherId: voucher.id, organizationEndUserId: memberId, serialCode: `S-${randomUUID()}`, ...overrides })
      .returning();
    return ownership;
  }

  beforeAll(async () => {
    delete process.env.CLICKHOUSE_URL;
    postgresApp = await createTestApp(undefined, google);
    process.env.CLICKHOUSE_URL = process.env.TEST_CLICKHOUSE_URL;
    process.env.CLICKHOUSE_DATABASE = DATABASE;
    clickhouseApp = await createTestApp(undefined, google);
  });
  afterAll(async () => {
    await clickhouseApp?.close();
    await postgresApp?.close();
    for (const [name, value] of [
      ['CLICKHOUSE_URL', saved.url],
      ['CLICKHOUSE_DATABASE', saved.database],
    ] as const)
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
  });
  beforeEach(async () => {
    const clickhouse = new ClickHouseClient({ url: process.env.TEST_CLICKHOUSE_URL!, database: DATABASE });
    await clickhouse.command(`DROP DATABASE IF EXISTS ${DATABASE}`, {}, true);
    await resetDb(postgresApp.db);
    orgId = (await seedOrganization(postgresApp.db)).id;
    alice = (await seedMember(postgresApp.db, orgId)).memberId;
    bob = (await seedMember(postgresApp.db, orgId)).memberId;
    await seedMember(postgresApp.db, orgId); // enrolled, never transacts
    const owner = (await postgresApp.http().post('/v1/console/auth/google').send({ idToken: 'owner' }).expect(201)).body
      .user.id;
    await postgresApp.db
      .insert(schema.organizationMemberships)
      .values({ organizationId: orgId, systemUserId: owner, role: 'OWNER' });
  });

  async function seedActivity() {
    const earn = await insertLoyaltyTransaction(postgresApp.db, {
      organizationId: orgId,
      organizationEndUserId: alice,
      transactionType: 'EARN',
      pointsAmount: 100,
      idempotencyKey: 'earn-alice',
      status: 'CONFIRMED',
      createdAt: day(0, 1),
    });
    const redeem = await insertLoyaltyTransaction(postgresApp.db, {
      organizationId: orgId,
      organizationEndUserId: alice,
      transactionType: 'REDEEM',
      pointsAmount: 30,
      idempotencyKey: 'redeem-alice',
      status: 'CONFIRMED',
      createdAt: day(1, 2),
    });
    for (const [original, points, key] of [
      [earn, 10, 'reverse-earn'],
      [redeem, 30, 'reverse-redeem'],
    ] as const)
      await insertLoyaltyTransaction(postgresApp.db, {
        organizationId: orgId,
        organizationEndUserId: alice,
        transactionType: 'REVERSAL',
        pointsAmount: points,
        idempotencyKey: key,
        status: 'CONFIRMED',
        reversesTransactionId: original.id,
        createdAt: day(2, 1),
      });
    // Not counted: still PENDING, and before the window.
    const pending = await insertLoyaltyTransaction(postgresApp.db, {
      organizationId: orgId,
      organizationEndUserId: bob,
      transactionType: 'EARN',
      pointsAmount: 999,
      idempotencyKey: 'earn-bob-pending',
      status: 'PENDING',
      createdAt: day(3, 1),
    });
    await insertLoyaltyTransaction(postgresApp.db, {
      organizationId: orgId,
      organizationEndUserId: alice,
      transactionType: 'EARN',
      pointsAmount: 500,
      idempotencyKey: 'earn-before',
      status: 'CONFIRMED',
      createdAt: new Date(FROM.getTime() - DAY_MS),
    });
    await claimVoucher(alice, { claimedAt: day(0, 3) });
    const redeemed = await claimVoucher(bob, { claimedAt: day(1, 3), status: 'REDEEMED', redeemedAt: day(2, 3) });
    await claimVoucher(alice, { claimedAt: day(0, 4), expiresAt: day(1, 4) }); // expired unused
    return { pending, redeemed };
  }

  it('copies every row on its first run, and then answers exactly what Postgres answers', async () => {
    await seedActivity();
    const expected = await summary(postgresApp);
    expect(expected.circulation).toEqual({ earned: 100, redeemed: 30, reversed: 40, net: 90 });

    await worker().tick();
    expect(await summary(clickhouseApp)).toEqual(expected);
  });

  it('follows the outbox: a confirmed earn and a new redemption show up on the next pass', async () => {
    const { pending, redeemed } = await seedActivity();
    const exporter = worker();
    await exporter.tick();

    // The chain confirms Bob's earn, and he redeems; each change records its event, as Core does.
    await postgresApp.db
      .update(schema.loyaltyTransactions)
      .set({ status: 'CONFIRMED', updatedAt: new Date() })
      .where(eq(schema.loyaltyTransactions.id, pending.id));
    await event({ transactionId: pending.id, organizationEndUserId: bob }, 'credits.earn.confirmed');
    const spend = await insertLoyaltyTransaction(postgresApp.db, {
      organizationId: orgId,
      organizationEndUserId: bob,
      transactionType: 'REDEEM',
      pointsAmount: 200,
      idempotencyKey: 'redeem-bob',
      status: 'CONFIRMED',
      createdAt: day(4, 1),
    });
    await event(
      { transactionId: spend.id, organizationEndUserId: bob, voucher: { voucherOwnershipId: redeemed.id } },
      'credits.redemption.confirmed',
    );

    await exporter.tick();
    const expected = await summary(postgresApp);
    expect(expected.circulation.earned).toBe(1099);
    expect(await summary(clickhouseApp)).toEqual(expected);
  });

  it('saves its cursor only past the late-commit window, and resumes from it instead of copying again', async () => {
    await seedActivity();
    const now = Date.now();
    const first = worker();
    await first.tick(now);
    const store = clickhouseApp.app.get(AnalyticsStore);
    expect(await store.outboxCursor()).toBeNull();

    const [{ sequence }] = await event({ organizationEndUserId: bob });
    await first.tick(now + 1000);
    expect(await store.outboxCursor()).toBeNull();
    await first.tick(now + 1000 + LATE_COMMIT_WINDOW_MS);
    expect(await store.outboxCursor()).toBe(sequence);

    const restarted = worker();
    const copyAll = vi.spyOn(restarted, 'copyAll');
    await restarted.tick();
    expect(copyAll).not.toHaveBeenCalled();
  });

  it('re-copies recent rows that recorded no event, on its hourly pass', async () => {
    const exporter = worker();
    await exporter.tick();
    // Enrolled without a transaction: no event names her.
    await seedMember(postgresApp.db, orgId);
    await exporter.exportOnce();
    expect((await summary(clickhouseApp)).engagement.enrolledMembers).toBe(3);

    expect(await exporter.reconcile()).toBeGreaterThan(0);
    expect((await summary(clickhouseApp)).engagement).toEqual((await summary(postgresApp)).engagement);
    expect((await summary(clickhouseApp)).engagement.enrolledMembers).toBe(4);
  });

  it("answers 503 while ClickHouse can't be read, and still checks access first", async () => {
    const down = new AnalyticsExportWorker(
      clickhouseApp.app.get(AnalyticsStore),
      clickhouseApp.app.get(AnalyticsExportRepository),
      clickhouseApp.app.get(OrganizationEventsRepository),
    );
    await down.tick();
    const clickhouse = new ClickHouseClient({ url: process.env.TEST_CLICKHOUSE_URL!, database: DATABASE });
    await clickhouse.command(`DROP DATABASE IF EXISTS ${DATABASE}`, {}, true);
    await clickhouseApp
      .http()
      .get(`/v1/console/organizations/${orgId}/analytics/summary`)
      .set('Authorization', 'Bearer owner')
      .expect(503);
    await clickhouseApp
      .http()
      .get(`/v1/console/organizations/${randomUUID()}/analytics/summary`)
      .set('Authorization', 'Bearer owner')
      .expect(403);
  });
});
