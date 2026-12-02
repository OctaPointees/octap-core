import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { UnauthorizedException } from '@nestjs/common';
import { and, eq, inArray } from 'drizzle-orm';
import { createTestApp } from '../support/app.js';
import { resetDb, schema, seedOrganization } from '../support/db.js';

const ACTORS = ['admin', 'owner', 'developer', 'outsider'] as const;
type Actor = (typeof ACTORS)[number];

/** OCT-396: a System Admin posts an announcement, and every member of the target organizations sees it. */
describe('platform announcements', () => {
  let ctx: Awaited<ReturnType<typeof createTestApp>>;
  let ids: Record<Actor, string>;
  let alpha: string;
  let beta: string;
  let suspended: string;
  const google = {
    verify: async (token: string) => {
      if (!(ACTORS as readonly string[]).includes(token)) throw new UnauthorizedException();
      return {
        subject: token,
        email: `${token}@example.com`,
        fullName: `${token} name`,
        avatarUrl: null,
        expiresAt: Math.floor(Date.now() / 1000) + 3600,
      };
    },
  };
  const as = (actor: Actor) => ({ Authorization: `Bearer ${actor}` });
  const send = (actor: Actor, body: object) => ctx.http().post('/v1/platform/announcements').set(as(actor)).send(body);
  const list = (actor: Actor, query: Record<string, string> = {}) =>
    ctx.http().get('/v1/platform/announcements').query(query).set(as(actor));
  const feed = (actor: Actor, organizationId = alpha) =>
    ctx.http().get(`/v1/console/organizations/${organizationId}/notifications`).set(as(actor));
  const eventsOf = (organizationIds: string[]) =>
    ctx.db
      .select()
      .from(schema.organizationEvents)
      .where(
        and(
          inArray(schema.organizationEvents.organizationId, organizationIds),
          eq(schema.organizationEvents.type, 'platform.announcement'),
        ),
      );

  beforeAll(async () => {
    ctx = await createTestApp(undefined, google);
  });
  afterAll(async () => {
    await ctx?.close();
  });
  beforeEach(async () => {
    await resetDb(ctx.db);
    ids = {} as Record<Actor, string>;
    for (const actor of ACTORS)
      ids[actor] = (await ctx.http().post('/v1/console/auth/google').send({ idToken: actor }).expect(201)).body.user.id;
    await ctx.db
      .update(schema.systemUsers)
      .set({ systemRole: 'SYSTEM_ADMIN' })
      .where(eq(schema.systemUsers.id, ids.admin));
    alpha = (await seedOrganization(ctx.db, { name: 'Alpha Cafe' })).id;
    beta = (await seedOrganization(ctx.db, { name: 'Beta Books' })).id;
    suspended = (await seedOrganization(ctx.db, { name: 'Gone Grocer', status: 'SUSPENDED' })).id;
    await ctx.db.insert(schema.organizationMemberships).values([
      { organizationId: alpha, systemUserId: ids.owner, role: 'OWNER' },
      { organizationId: alpha, systemUserId: ids.developer, role: 'BUSINESS_DEVELOPER' },
    ]);
    // Both members open their feed once first, so what follows is unread and in the main view.
    for (const actor of ['owner', 'developer'] as const) await feed(actor).expect(200);
  });

  it('lets only a System Admin send or list announcements', async () => {
    for (const actor of ['owner', 'developer', 'outsider'] as const) {
      await send(actor, { title: 'Hi', allOrganizations: true }).expect(403);
      await list(actor).expect(403);
    }
    await ctx.http().post('/v1/platform/announcements').send({ title: 'Hi', allOrganizations: true }).expect(401);
    expect(await eventsOf([alpha, beta])).toHaveLength(0);
  });

  it('sends to named organizations, and every member of each sees it, Business Developers too', async () => {
    const sent = await send('admin', {
      title: '  Maintenance tonight at 22:00  ',
      body: 'The console is read-only for 30 minutes.',
      link: 'https://status.octap.biz',
      severity: 'WARNING',
      organizationIds: [alpha, alpha.toUpperCase()],
    }).expect(201);
    expect(sent.body).toMatchObject({
      title: 'Maintenance tonight at 22:00',
      body: 'The console is read-only for 30 minutes.',
      link: 'https://status.octap.biz',
      severity: 'WARNING',
      allOrganizations: false,
      targetCount: 1,
      sentBy: { id: ids.admin, name: 'admin name' },
    });

    const events = await eventsOf([alpha, beta]);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      organizationId: alpha,
      payload: {
        announcementId: sent.body.id,
        title: 'Maintenance tonight at 22:00',
        body: 'The console is read-only for 30 minutes.',
        link: 'https://status.octap.biz',
        severity: 'WARNING',
      },
    });

    for (const actor of ['owner', 'developer'] as const) {
      const items = (await feed(actor).expect(200)).body.items;
      expect(items).toEqual([
        expect.objectContaining({ id: events[0].id, type: 'platform.announcement', severity: 'WARNING', unread: true }),
      ]);
      const summary = await ctx.http().get(`/v1/console/organizations/${alpha}/notifications/summary`).set(as(actor));
      expect(summary.body.unread).toBe(1);
    }
  });

  it('sends to every active organization, and never as a webhook', async () => {
    await ctx.db
      .insert(schema.webhookEndpoints)
      .values({ organizationId: alpha, url: 'https://example.com/hook', secret: 'whsec_test' });
    const sent = await send('admin', { title: 'New plan prices from 1 January', allOrganizations: true }).expect(201);
    expect(sent.body).toMatchObject({
      severity: 'INFO',
      allOrganizations: true,
      targetCount: 2,
      body: null,
      link: null,
    });

    const events = await eventsOf([alpha, beta, suspended]);
    expect(events.map((e) => e.organizationId).sort()).toEqual([alpha, beta].sort());
    expect(await ctx.db.select().from(schema.webhookDeliveries)).toHaveLength(0);
  });

  it('audits the send in each target organization', async () => {
    const sent = await send('admin', { title: 'Hello', organizationIds: [alpha, beta] }).expect(201);
    const rows = await ctx.db
      .select()
      .from(schema.auditLog)
      .where(eq(schema.auditLog.action, 'platform_announcement.sent'));
    expect(rows.map((r) => r.organizationId).sort()).toEqual([alpha, beta].sort());
    for (const row of rows)
      expect(row).toMatchObject({
        actorType: 'USER',
        actorId: ids.admin,
        targetType: 'platform_announcement',
        targetId: sent.body.id,
        changes: { title: 'Hello', severity: 'INFO', allOrganizations: false, targetCount: 2 },
      });
  });

  it('refuses unknown or inactive organizations and sends nothing', async () => {
    const unknown = '00000000-0000-4000-8000-000000000000';
    await send('admin', { title: 'Hi', organizationIds: [alpha, unknown] }).expect(404);
    await send('admin', { title: 'Hi', organizationIds: [alpha, suspended] }).expect(409);
    expect(await eventsOf([alpha, beta, suspended])).toHaveLength(0);
    expect((await list('admin').expect(200)).body.items).toHaveLength(0);
  });

  it('checks what it sends', async () => {
    const bad = [
      {},
      { title: '   ', allOrganizations: true },
      { title: 'x'.repeat(121), allOrganizations: true },
      { title: 'Hi', body: 'x'.repeat(1001), allOrganizations: true },
      { title: 'Hi', link: 'http://example.com', allOrganizations: true },
      { title: 'Hi', link: 'not a url', allOrganizations: true },
      { title: 'Hi', severity: 'ACTION', allOrganizations: true },
      { title: 'Hi' },
      { title: 'Hi', organizationIds: [] },
      { title: 'Hi', organizationIds: ['nope'] },
      { title: 'Hi', organizationIds: [alpha], allOrganizations: true },
      { title: 'Hi', allOrganizations: true, extra: 1 },
    ];
    for (const body of bad) await send('admin', body).expect(400);
  });

  it('lists what was sent, newest first, a page at a time', async () => {
    for (const title of ['First', 'Second', 'Third'])
      await send('admin', { title, organizationIds: [alpha] }).expect(201);
    const first = (await list('admin', { limit: '2' }).expect(200)).body;
    expect(first.items.map((a: { title: string }) => a.title)).toEqual(['Third', 'Second']);
    expect(first.items[0]).toMatchObject({ targetCount: 1, sentBy: { id: ids.admin, name: 'admin name' } });
    expect(first.nextCursor).toEqual(expect.any(String));
    const second = (await list('admin', { limit: '2', cursor: first.nextCursor }).expect(200)).body;
    expect(second.items.map((a: { title: string }) => a.title)).toEqual(['First']);
    expect(second.nextCursor).toBeNull();
    await list('admin', { cursor: 'garbage' }).expect(400);
    await list('admin', { limit: '0' }).expect(400);
  });
});
