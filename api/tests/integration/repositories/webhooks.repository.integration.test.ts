import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { recordEvent } from '#infra/db/repositories/events.repository.js';
import { withTenant } from '#infra/db/rls.js';
import { DELIVERY_CLAIM_LEASE_MS, WebhooksRepository } from '#infra/db/repositories/webhooks.repository.js';
import { connectTestDb, deliveriesWithEvents, resetDb, schema, seedDelivery, seedOrganization } from '../support/db.js';

const { db, client } = connectTestDb();
const repo = new WebhooksRepository(db);

let orgId: string;
let endpointId: string;

beforeEach(async () => {
  await resetDb(client);
  orgId = (await seedOrganization(db)).id;
  endpointId = (
    await repo.createEndpoint({
      organizationId: orgId,
      url: 'https://merchant.example/hooks',
      secret: 'whsec_1',
      description: 'pos',
    })
  ).id;
});

afterAll(async () => {
  await client.end();
});

const deliveryRow = async (id: string) =>
  (await deliveriesWithEvents(db).where(eq(schema.webhookDeliveries.id, id)))[0];
const enqueue = (type = 'credits.earned') =>
  seedDelivery(db, { organizationId: orgId, endpointId, type, payload: { a: 1 } });

const LOW = {
  trigger: 'USED_PERCENT' as const,
  threshold: 80,
  remaining: 20,
  capacity: 100,
  daysLeft: null,
  daysLeftThreshold: 14,
  awaitingEarns: 0,
  awaitingPoints: 0,
};

describe('endpoints', () => {
  it('lists, finds (tenant-scoped), toggles, and rotates', async () => {
    const other = await seedOrganization(db);

    expect((await repo.listEndpoints(orgId)).map((e) => e.id)).toEqual([endpointId]);
    expect(await repo.listEndpoints(other.id)).toEqual([]);
    expect((await repo.findEndpointForOrganization(orgId, endpointId))?.description).toBe('pos');
    expect(await repo.findEndpointForOrganization(other.id, endpointId)).toBeUndefined();
    expect((await repo.findEndpointById(endpointId))?.secret).toBe('whsec_1');

    expect((await repo.setEndpointStatus(orgId, endpointId, 'DISABLED')).status).toBe('DISABLED');
    expect((await repo.setEndpointStatus(orgId, endpointId, 'ACTIVE')).status).toBe('ACTIVE');

    expect((await repo.rotateEndpointSecret(orgId, endpointId, 'whsec_2')).secret).toBe('whsec_2');
  });

  it('changes the URL for its organization only, keeps the secret, starts failures afresh and audits the origins', async () => {
    const other = await seedOrganization(db);
    await db
      .update(schema.webhookEndpoints)
      .set({ failingSince: new Date(), lastFailureAt: new Date() })
      .where(eq(schema.webhookEndpoints.id, endpointId));

    expect(await repo.changeEndpointUrl(other.id, endpointId, 'https://evil.example/x')).toBeUndefined();
    const changed = await repo.changeEndpointUrl(orgId, endpointId, 'https://new.example/hooks?token=abc');
    expect(changed).toMatchObject({
      url: 'https://new.example/hooks?token=abc',
      secret: 'whsec_1',
      failingSince: null,
      lastFailureAt: null,
    });
    const audits = await db
      .select()
      .from(schema.auditLog)
      .where(eq(schema.auditLog.action, 'webhook_endpoint.url_changed'));
    expect(audits).toHaveLength(1);
    expect(audits[0].changes).toEqual({
      origin: { from: 'https://merchant.example', to: 'https://new.example' },
    });

    // The same URL again changes nothing and records nothing.
    await repo.changeEndpointUrl(orgId, endpointId, 'https://new.example/hooks?token=abc');
    expect(
      await db.select().from(schema.auditLog).where(eq(schema.auditLog.action, 'webhook_endpoint.url_changed')),
    ).toHaveLength(1);
  });

  it('deletes an endpoint with its deliveries, keeps the event, and only for its organization', async () => {
    const other = await seedOrganization(db);
    const delivery = await enqueue();

    expect(await repo.deleteEndpoint(other.id, endpointId)).toBe(false);
    expect(await repo.findEndpointForOrganization(orgId, endpointId)).toBeDefined();

    expect(await repo.deleteEndpoint(orgId, endpointId)).toBe(true);
    expect(await repo.findEndpointForOrganization(orgId, endpointId)).toBeUndefined();
    expect(await deliveryRow(delivery.id)).toBeUndefined();
    const events = await db
      .select()
      .from(schema.organizationEvents)
      .where(eq(schema.organizationEvents.organizationId, orgId));
    expect(events.length).toBeGreaterThan(0);
    const audits = await db
      .select()
      .from(schema.auditLog)
      .where(eq(schema.auditLog.action, 'webhook_endpoint.deleted'));
    expect(audits.map((row) => row.changes)).toEqual([{ origin: 'https://merchant.example' }]);
    expect(await repo.deleteEndpoint(orgId, endpointId)).toBe(false);
  });
});

describe('deliveries', () => {
  it('enqueues PENDING, due now, with no attempts yet; reads carry the event; listing is tenant-scoped', async () => {
    const delivery = await enqueue();
    expect(delivery).toMatchObject({ status: 'PENDING', attemptCount: 0 });

    const other = await seedOrganization(db);
    expect(await repo.listDeliveries(orgId)).toMatchObject([
      { id: delivery.id, eventId: delivery.eventId, eventType: 'credits.earned', payload: { a: 1 } },
    ]);
    expect(await repo.listDeliveries(other.id)).toEqual([]);
    expect((await repo.findDeliveryForOrganization(orgId, delivery.id))?.id).toBe(delivery.id);
    expect(await repo.findDeliveryForOrganization(other.id, delivery.id)).toBeUndefined();
  });

  it('claimDueDeliveries takes only due PENDING rows and bumps the attempt count', async () => {
    const due = await enqueue();
    const future = await enqueue();
    const delivered = await enqueue();
    await repo.scheduleRetry(future.id, new Date(Date.now() + 60_000), 503, 'HTTP 503');
    await repo.markDelivered(delivered.id, 200);

    const claimed = await repo.claimDueDeliveries(10);

    expect(claimed.map((d) => [d.id, d.attemptCount])).toEqual([[due.id, 1]]);
    expect(claimed[0]).toMatchObject({ eventId: due.eventId, eventType: 'credits.earned', payload: { a: 1 } });
  });

  it('a claimed delivery is leased: invisible to the next poll until the lease lapses', async () => {
    const d = await enqueue();

    const [claimed] = await repo.claimDueDeliveries(10);
    expect(claimed.nextAttemptAt.getTime()).toBeGreaterThan(Date.now() + DELIVERY_CLAIM_LEASE_MS - 5_000);
    expect(await repo.claimDueDeliveries(10)).toEqual([]);

    // The claiming worker died mid-attempt: once the lease lapses, the delivery is retried.
    await db
      .update(schema.webhookDeliveries)
      .set({ nextAttemptAt: new Date(Date.now() - 1) })
      .where(eq(schema.webhookDeliveries.id, d.id));
    expect((await repo.claimDueDeliveries(10)).map((r) => [r.id, r.attemptCount])).toEqual([[d.id, 2]]);
  });

  it('two workers racing never claim the same delivery', async () => {
    for (let i = 0; i < 5; i++) {
      await enqueue();
    }
    const [a, b] = await Promise.all([repo.claimDueDeliveries(5), repo.claimDueDeliveries(5)]);
    const ids = [...a, ...b].map((d) => d.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toHaveLength(5);
  });

  it('records delivered / retry / dead-letter outcomes and resets for replay with the same id', async () => {
    const d = await enqueue();

    await repo.scheduleRetry(d.id, new Date(Date.now() + 1000), null, 'ECONNREFUSED');
    expect(await deliveryRow(d.id)).toMatchObject({
      status: 'PENDING',
      lastResponseStatus: null,
      lastError: 'ECONNREFUSED',
    });

    await repo.markDeadLetter(d.id, 500, 'HTTP 500');
    expect(await deliveryRow(d.id)).toMatchObject({
      status: 'DEAD_LETTER',
      lastResponseStatus: 500,
      lastError: 'HTTP 500',
    });

    const replayed = await repo.resetForReplay(orgId, d.id);
    expect(replayed).toMatchObject({
      id: d.id,
      eventId: d.eventId,
      eventType: 'credits.earned',
      status: 'PENDING',
      attemptCount: 0,
      lastError: null,
    });

    await repo.markDelivered(d.id, 204);
    expect(await deliveryRow(d.id)).toMatchObject({ status: 'DELIVERED', lastResponseStatus: 204, lastError: null });
  });
});

describe('recordEvent (OCT-325 outbox)', () => {
  const record = (organizationId: string) =>
    withTenant(db, organizationId, (tx) =>
      recordEvent(tx, {
        organizationId,
        type: 'budget.low',
        payload: LOW,
      }),
    );

  it('records one event and queues it once per ACTIVE endpoint of the organization, under one event id', async () => {
    const second = await repo.createEndpoint({
      organizationId: orgId,
      url: 'https://merchant.example/b',
      secret: 'whsec_2',
    });
    const disabled = await repo.createEndpoint({
      organizationId: orgId,
      url: 'https://merchant.example/c',
      secret: 'whsec_3',
    });
    await repo.setEndpointStatus(orgId, disabled.id, 'DISABLED');
    const other = await seedOrganization(db);
    await repo.createEndpoint({ organizationId: other.id, url: 'https://other.example', secret: 'whsec_4' });

    const event = await record(orgId);

    expect(event).toMatchObject({ organizationId: orgId, type: 'budget.low', sequence: expect.any(Number) });
    const rows = await deliveriesWithEvents(db);
    expect(rows.map((r) => r.endpointId).sort()).toEqual([endpointId, second.id].sort());
    expect(rows.every((r) => r.eventId === event.id && r.status === 'PENDING' && r.eventType === 'budget.low')).toBe(
      true,
    );
  });

  it('records the event even without an endpoint, and orders events by sequence', async () => {
    const bare = await seedOrganization(db);
    const first = await record(bare.id);
    const second = await record(bare.id);

    expect(second.sequence).toBeGreaterThan(first.sequence);
    expect(await db.select().from(schema.organizationEvents)).toHaveLength(2);
    expect(await deliveriesWithEvents(db)).toEqual([]);
  });

  it('rolls back, event and deliveries, with the caller’s transaction', async () => {
    await expect(
      withTenant(db, orgId, async (tx) => {
        await recordEvent(tx, {
          organizationId: orgId,
          type: 'budget.low',
          payload: { ...LOW, threshold: 95, remaining: 5 },
        });
        throw new Error('rolled back');
      }),
    ).rejects.toThrow('rolled back');

    expect(await db.select().from(schema.organizationEvents)).toEqual([]);
    expect(await deliveriesWithEvents(db)).toEqual([]);
  });

  it('RLS refuses an event recorded for another organization', async () => {
    const other = await seedOrganization(db);
    await expect(
      withTenant(db, orgId, (tx) =>
        recordEvent(tx, {
          organizationId: other.id,
          type: 'budget.low',
          payload: LOW,
        }),
      ),
    ).rejects.toThrow();
  });
});

describe('delivery controls (OCT-429)', () => {
  const HOUR = 3600_000;
  const record = (type: 'budget.low' | 'budget.topped_up') =>
    withTenant(db, orgId, (tx) =>
      type === 'budget.low'
        ? recordEvent(tx, { organizationId: orgId, type, payload: LOW })
        : recordEvent(tx, { organizationId: orgId, type, payload: { changeRequestId: null, amount: 10 } }),
    );
  const endpointRow = async (id = endpointId) =>
    (await db.select().from(schema.webhookEndpoints).where(eq(schema.webhookEndpoints.id, id)))[0];

  it('queues an event only for endpoints subscribed to its type, or to every type', async () => {
    const lowOnly = await repo.createEndpoint({
      organizationId: orgId,
      url: 'https://merchant.example/low',
      secret: 'whsec_2',
      eventTypes: ['budget.low'],
    });
    await record('budget.low');
    await record('budget.topped_up');
    const rows = await deliveriesWithEvents(db);
    expect(rows.filter((r) => r.endpointId === lowOnly.id).map((r) => r.eventType)).toEqual(['budget.low']);
    expect(
      rows
        .filter((r) => r.endpointId === endpointId)
        .map((r) => r.eventType)
        .sort(),
    ).toEqual(['budget.low', 'budget.topped_up']);

    // Back to every type; the change is audited once, with what changed.
    await repo.updateEndpoint(orgId, lowOnly.id, { eventTypes: null });
    await repo.updateEndpoint(orgId, lowOnly.id, { eventTypes: null });
    await record('budget.topped_up');
    expect((await deliveriesWithEvents(db)).filter((r) => r.endpointId === lowOnly.id)).toHaveLength(2);
    const audits = await db
      .select()
      .from(schema.auditLog)
      .where(eq(schema.auditLog.action, 'webhook_endpoint.updated'));
    expect(audits).toHaveLength(1);
    expect(audits[0].changes).toEqual({ eventTypes: { from: ['budget.low'], to: null } });
    expect(
      await repo.updateEndpoint((await seedOrganization(db)).id, lowOnly.id, { eventTypes: null }),
    ).toBeUndefined();
  });

  it('keeps the secret before a rotation for 24 hours', async () => {
    const before = Date.now();
    const rotated = await repo.rotateEndpointSecret(orgId, endpointId, 'whsec_2');
    expect(rotated).toMatchObject({ secret: 'whsec_2', previousSecret: 'whsec_1' });
    const grace = rotated.previousSecretExpiresAt!.getTime() - before;
    expect(grace).toBeGreaterThanOrEqual(24 * HOUR - 1000);
    expect(grace).toBeLessThanOrEqual(24 * HOUR + 5000);
    // A second rotation keeps only the one just replaced.
    expect(await repo.rotateEndpointSecret(orgId, endpointId, 'whsec_3')).toMatchObject({ previousSecret: 'whsec_2' });
  });

  it('turns an endpoint off once its deliveries have failed for 72 hours with no success, and says so once', async () => {
    const start = new Date('2026-12-01T00:00:00Z');
    expect(await repo.recordEndpointFailure(endpointId, 'HTTP 500', start)).toBe(false);
    expect(await endpointRow()).toMatchObject({ status: 'ACTIVE', failingSince: start });
    // A success starts it afresh.
    const delivery = await enqueue();
    await repo.markDelivered(delivery.id, 200);
    expect((await endpointRow()).failingSince).toBeNull();

    const again = new Date(start.getTime() + HOUR);
    // Failing all along: retries come at most 24 hours apart.
    for (const hours of [0, 24, 48])
      await repo.recordEndpointFailure(endpointId, 'HTTP 500', new Date(again.getTime() + hours * HOUR));
    expect(await repo.recordEndpointFailure(endpointId, 'HTTP 502', new Date(again.getTime() + 71 * HOUR))).toBe(false);
    expect(await repo.recordEndpointFailure(endpointId, 'HTTP 503', new Date(again.getTime() + 72 * HOUR))).toBe(true);
    expect(await endpointRow()).toMatchObject({ status: 'DISABLED', disabledReason: 'FAILING', failingSince: again });
    expect(await repo.recordEndpointFailure(endpointId, 'HTTP 503', new Date(again.getTime() + 73 * HOUR))).toBe(false);

    const notices = await db
      .select()
      .from(schema.organizationEvents)
      .where(eq(schema.organizationEvents.type, 'webhook.endpoint.auto_disabled'));
    expect(notices.map((n) => n.payload)).toEqual([
      { endpointId, origin: 'https://merchant.example', failingSince: again.toISOString(), lastError: 'HTTP 503' },
    ]);
    // An internal event: never queued for an endpoint.
    expect((await deliveriesWithEvents(db)).some((r) => r.eventType === 'webhook.endpoint.auto_disabled')).toBe(false);
    const [audit] = await db
      .select()
      .from(schema.auditLog)
      .where(eq(schema.auditLog.action, 'webhook_endpoint.auto_disabled'));
    expect(audit).toMatchObject({ actorType: 'SYSTEM', targetId: endpointId });

    // A person turning it back on clears the reason and the failures.
    await repo.setEndpointStatus(orgId, endpointId, 'ACTIVE');
    expect(await endpointRow()).toMatchObject({ status: 'ACTIVE', disabledReason: null, failingSince: null });
  });

  it('starts the failing time over after 48 hours without a failure, so one old failure cannot turn it off', async () => {
    const start = new Date('2026-12-01T00:00:00Z');
    await repo.recordEndpointFailure(endpointId, 'HTTP 500', start);
    await repo.recordEndpointFailure(endpointId, 'HTTP 500', new Date(start.getTime() + 24 * HOUR));
    // Fixed, then nothing to send for days: the next failure is a new start, not 4 days of failing.
    const later = new Date(start.getTime() + 96 * HOUR);
    expect(await repo.recordEndpointFailure(endpointId, 'HTTP 502', later)).toBe(false);
    expect(await endpointRow()).toMatchObject({ status: 'ACTIVE', failingSince: later, lastFailureAt: later });
  });

  it('keeps every attempt of a delivery, newest first, for its organization only', async () => {
    const delivery = await enqueue();
    const at = (minutes: number) => new Date(Date.UTC(2026, 11, 6, 10, minutes));
    await repo.recordAttempt(delivery.id, {
      attemptNumber: 1,
      attemptedAt: at(0),
      responseStatus: null,
      durationMs: 10_000,
      responseBody: null,
      error: 'timeout',
    });
    await repo.recordAttempt(delivery.id, {
      attemptNumber: 2,
      attemptedAt: at(1),
      responseStatus: 500,
      durationMs: 12,
      responseBody: 'boom',
      error: 'HTTP 500',
    });
    expect((await repo.listAttempts(orgId, delivery.id))!.map((a) => [a.attemptNumber, a.error])).toEqual([
      [2, 'HTTP 500'],
      [1, 'timeout'],
    ]);
    expect(await repo.listAttempts((await seedOrganization(db)).id, delivery.id)).toBeUndefined();
  });

  it("replays an endpoint's dead letters since a time, oldest first, test pings left out, up to a limit", async () => {
    const old = await seedDelivery(db, {
      organizationId: orgId,
      endpointId,
      type: 'budget.low',
      status: 'DEAD_LETTER',
      attemptCount: 9,
      createdAt: new Date('2026-11-01T00:00:00Z'),
    });
    const recent = [];
    for (let i = 0; i < 3; i += 1)
      recent.push(
        await seedDelivery(db, {
          organizationId: orgId,
          endpointId,
          type: 'budget.low',
          status: 'DEAD_LETTER',
          attemptCount: 9,
          createdAt: new Date(Date.UTC(2026, 11, 5, i)),
        }),
      );
    const ping = await seedDelivery(db, {
      organizationId: orgId,
      endpointId,
      type: 'webhook.test',
      status: 'DEAD_LETTER',
      createdAt: new Date('2026-12-05T05:00:00Z'),
    });
    const delivered = await seedDelivery(db, {
      organizationId: orgId,
      endpointId,
      type: 'budget.low',
      status: 'DELIVERED',
      createdAt: new Date('2026-12-05T06:00:00Z'),
    });

    const since = new Date('2026-12-05T00:00:00Z');
    expect(await repo.replayDeadLetters(orgId, endpointId, since, 2)).toEqual({ replayed: 2, more: true });
    expect(await repo.replayDeadLetters(orgId, endpointId, since, 2)).toEqual({ replayed: 1, more: false });
    for (const row of recent) expect(await deliveryRow(row.id)).toMatchObject({ status: 'PENDING', attemptCount: 0 });
    expect((await deliveryRow(old.id)).status).toBe('DEAD_LETTER');
    expect((await deliveryRow(ping.id)).status).toBe('DEAD_LETTER');
    expect((await deliveryRow(delivered.id)).status).toBe('DELIVERED');
    expect(await repo.replayDeadLetters((await seedOrganization(db)).id, endpointId, since, 10)).toEqual({
      replayed: 0,
      more: false,
    });
  });
});
