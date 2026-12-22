import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { UnauthorizedException } from '@nestjs/common';
import { and, eq } from 'drizzle-orm';
import { createTestApp } from '../support/app.js';
import {
  insertLoyaltyTransaction,
  resetDb,
  schema,
  seedCredential,
  seedMember,
  seedOrganization,
  seedLicensePlans,
  testNationalId,
} from '../support/db.js';

const ACTORS = ['admin', 'owner', 'developer'] as const;
type Actor = (typeof ACTORS)[number];
const WINDOW = { from: '2026-11-01T00:00:00Z', to: '2026-11-04T00:00:00Z' };
const IN_WINDOW = new Date('2026-11-02T10:00:00Z');

/** OCT-352: what a System Admin reads about the platform, and that a read of one merchant is recorded. */
describe('platform observability: analytics, audit log and request logs for a System Admin', () => {
  let ctx: Awaited<ReturnType<typeof createTestApp>>;
  let ids: Record<Actor, string>;
  let orgA: string;
  let orgB: string;
  let dormant: string;
  const google = {
    verify: async (token: string) => {
      if (!(ACTORS as readonly string[]).includes(token)) throw new UnauthorizedException();
      return {
        subject: token,
        email: `${token}@example.com`,
        fullName: token,
        avatarUrl: null,
        expiresAt: Math.floor(Date.now() / 1000) + 3600,
      };
    },
  };
  const as = (actor: Actor) => ({ Authorization: `Bearer ${actor}` });
  const get = (path: string, actor: Actor = 'admin', query: Record<string, string> = {}) =>
    ctx.http().get(path).query(query).set(as(actor));
  const auditRows = (organizationId: string, action: string) =>
    ctx.db
      .select()
      .from(schema.auditLog)
      .where(and(eq(schema.auditLog.organizationId, organizationId), eq(schema.auditLog.action, action)));
  const earn = async (organizationId: string, memberId: string, points: number, key: string) =>
    insertLoyaltyTransaction(ctx.db, {
      organizationId,
      organizationCustomerId: memberId,
      transactionType: 'EARN',
      pointsAmount: points,
      idempotencyKey: key,
      status: 'CONFIRMED',
      createdAt: IN_WINDOW,
    });

  beforeAll(async () => {
    ctx = await createTestApp(undefined, google);
  });
  afterAll(async () => {
    await ctx?.close();
  });
  beforeEach(async () => {
    await resetDb(ctx.db);
    // Approving an organization grants the trial, so the catalogue needs one (OCT-329).
    await seedLicensePlans(ctx.db);
    ids = {} as Record<Actor, string>;
    for (const actor of ACTORS)
      ids[actor] = (await ctx.http().post('/v1/console/auth/google').send({ idToken: actor }).expect(201)).body.user.id;
    await ctx.db
      .update(schema.systemUsers)
      .set({ systemRole: 'SYSTEM_ADMIN' })
      .where(eq(schema.systemUsers.id, ids.admin));
    orgA = (await seedOrganization(ctx.db, { name: 'Alpha Cafe', slug: 'alpha-cafe' })).id;
    orgB = (await seedOrganization(ctx.db, { name: 'Beta Books', slug: 'beta-books' })).id;
    dormant = (await seedOrganization(ctx.db, { name: 'Zeta Idle', slug: 'zeta-idle' })).id;
    await ctx.db.insert(schema.organizationMemberships).values([
      { organizationId: orgA, systemUserId: ids.owner, role: 'OWNER' },
      { organizationId: orgA, systemUserId: ids.developer, role: 'BUSINESS_DEVELOPER' },
    ]);
  });

  it('refuses every platform read to anyone who is not a System Admin', async () => {
    for (const path of [
      '/v1/platform/analytics/summary',
      '/v1/platform/analytics/organizations',
      `/v1/platform/organizations/${orgA}/analytics/summary`,
      `/v1/platform/organizations/${orgA}/audit-log`,
      `/v1/platform/organizations/${orgA}/members`,
      `/v1/platform/organizations/${orgA}/members/${randomUUID()}`,
      `/v1/platform/organizations/${orgA}/members/${randomUUID()}/transactions`,
      '/v1/platform/people?q=someone%40example.com',
      '/v1/platform/request-logs',
      '/v1/platform/request-logs/summary',
      '/v1/platform/request-logs/timeseries',
      '/v1/platform/request-logs/errors',
      `/v1/platform/request-logs/${randomUUID()}`,
    ])
      for (const actor of ['owner', 'developer'] as const) await get(path, actor).expect(403);
    expect(await auditRows(orgA, 'platform.audit_log.read')).toEqual([]);
    expect(await auditRows(orgA, 'platform.members.read')).toEqual([]);
  });

  describe('analytics', () => {
    beforeEach(async () => {
      const alice = (await seedMember(ctx.db, orgA)).memberId;
      const bob = (await seedMember(ctx.db, orgA)).memberId;
      const carol = (await seedMember(ctx.db, orgB)).memberId;
      await seedMember(ctx.db, dormant);
      await earn(orgA, alice, 100, 'a1');
      await earn(orgA, bob, 50, 'a2');
      await earn(orgB, carol, 400, 'b1');
      await insertLoyaltyTransaction(ctx.db, {
        organizationId: orgB,
        organizationCustomerId: carol,
        transactionType: 'REDEEM',
        pointsAmount: 30,
        idempotencyKey: 'b2',
        status: 'CONFIRMED',
        createdAt: IN_WINDOW,
      });
    });

    it('shows one organization exactly what its own console shows, for any organization', async () => {
      const own = await get(`/v1/console/organizations/${orgA}/analytics/summary`, 'owner', WINDOW).expect(200);
      const platform = await get(`/v1/platform/organizations/${orgA}/analytics/summary`, 'admin', WINDOW).expect(200);
      expect(platform.body).toEqual(own.body);
      expect(platform.body.circulation).toMatchObject({ earned: 150, redeemed: 0 });
      await get(`/v1/platform/organizations/${randomUUID()}/analytics/summary`).expect(404);
      await get(`/v1/platform/organizations/${orgA}/analytics/summary`, 'admin', { page: '1' }).expect(400);
    });

    it('sums every organization, and lists each one, dormant included, sorted and paged', async () => {
      const total = await get('/v1/platform/analytics/summary', 'admin', WINDOW).expect(200);
      expect(total.body).toMatchObject({
        circulation: { earned: 550, redeemed: 30, reversed: 0, net: 520 },
        engagement: { activeMembers: 3, enrolledMembers: 4 },
        activeOrganizations: 3,
      });
      expect(total.body.dailyTrend.find((d: { start: string }) => d.start === '2026-11-02T00:00:00.000Z')).toEqual({
        start: '2026-11-02T00:00:00.000Z',
        earned: 550,
        redeemed: 30,
      });

      const ranked = await get('/v1/platform/analytics/organizations', 'admin', WINDOW).expect(200);
      expect(ranked.body).toMatchObject({ page: 1, limit: 25, total: 3 });
      expect(ranked.body.items).toEqual([
        {
          organizationId: orgB,
          name: 'Beta Books',
          slug: 'beta-books',
          status: 'ACTIVE',
          earned: 400,
          redeemed: 30,
          activeMembers: 1,
          enrolledMembers: 1,
        },
        expect.objectContaining({ organizationId: orgA, earned: 150, activeMembers: 2, enrolledMembers: 2 }),
        expect.objectContaining({
          organizationId: dormant,
          earned: 0,
          redeemed: 0,
          activeMembers: 0,
          enrolledMembers: 1,
        }),
      ]);
      const byName = await get('/v1/platform/analytics/organizations', 'admin', {
        ...WINDOW,
        sort: 'name',
        limit: '1',
        page: '2',
      }).expect(200);
      expect(byName.body).toMatchObject({ page: 2, limit: 1, total: 3, items: [{ organizationId: orgB }] });

      // A rejected application never became an organization either.
      const rejected = await ctx
        .http()
        .post('/v1/console/organization-requests')
        .set(as('developer'))
        .send({
          name: 'Never Was',
          slug: 'never-was',
          organizationType: 'INDIVIDUAL_HOUSEHOLD',
          nationalId: testNationalId(),
          website: 'https://shop.example/',
          termsUrl: 'https://shop.example/terms',
          description: 'A shop that sells things',
          representativeName: 'Dev',
        })
        .expect(201);
      await ctx
        .http()
        .post(`/v1/platform/change-requests/${rejected.body.id}/reject`)
        .set(as('admin'))
        .send({ reason: 'Not a real business' })
        .expect(201);
      expect((await get('/v1/platform/analytics/organizations', 'admin', WINDOW)).body.total).toBe(3);

      // An application still waiting for approval is not an organization yet.
      await seedOrganization(ctx.db, { name: 'Pending', slug: 'pending-one', status: 'PENDING_APPROVAL' });
      expect((await get('/v1/platform/analytics/organizations', 'admin', WINDOW)).body.total).toBe(3);

      for (const query of [{ sort: 'revenue' }, { limit: '0' }, { page: '0' }, { from: 'yesterday' }] as Record<
        string,
        string
      >[])
        await get('/v1/platform/analytics/organizations', 'admin', query).expect(400);
    });
  });

  describe('members', () => {
    it("reads any organization's members as its console does, even suspended, and records each read", async () => {
      const { memberId } = await seedMember(ctx.db, orgA);
      await earn(orgA, memberId, 120, 'earn-members-1');
      const own = (path: string, query: Record<string, string> = {}) =>
        get(`/v1/console/organizations/${orgA}/members${path}`, 'owner', query).expect(200);
      const platform = (path: string, query: Record<string, string> = {}) =>
        get(`/v1/platform/organizations/${orgA}/members${path}`, 'admin', query).expect(200);

      expect((await platform('', { status: 'ACTIVE' })).body).toEqual((await own('', { status: 'ACTIVE' })).body);
      // The detail says when it was read (`observedAt`), which differs between the two reads.
      const withoutTime = (body: unknown) =>
        JSON.parse(JSON.stringify(body, (key, value) => (key === 'observedAt' ? undefined : value)));
      expect(withoutTime((await platform(`/${memberId}`)).body)).toEqual(withoutTime((await own(`/${memberId}`)).body));
      expect((await platform(`/${memberId}/transactions`, { limit: '5' })).body).toEqual(
        (await own(`/${memberId}/transactions`, { limit: '5' })).body,
      );
      expect(
        (await auditRows(orgA, 'platform.members.read')).map((row) => ({ actorId: row.actorId, changes: row.changes })),
      ).toEqual(
        expect.arrayContaining([
          { actorId: ids.admin, changes: { view: 'list', filters: expect.objectContaining({ status: 'ACTIVE' }) } },
          { actorId: ids.admin, changes: { view: 'detail', memberId } },
          { actorId: ids.admin, changes: { view: 'transactions', memberId, filters: { limit: '5' } } },
        ]),
      );
      // A search is recorded as one, never by what was searched for.
      await platform('', { q: 'alice@example.com' });
      const searched = JSON.stringify(await auditRows(orgA, 'platform.members.read'));
      expect(searched).not.toContain('alice@example.com');
      expect(searched).toContain('"search":true');
      expect(await auditRows(orgA, 'platform.members.read')).toHaveLength(4);

      // A suspended organization's members still read for a System Admin; its console does not.
      await ctx.db.update(schema.organizations).set({ status: 'SUSPENDED' }).where(eq(schema.organizations.id, orgA));
      await get(`/v1/console/organizations/${orgA}/members`, 'owner').expect(403);
      expect((await platform('')).body.items).toHaveLength(1);
      expect(await auditRows(orgA, 'platform.members.read')).toHaveLength(5);
    });

    it('answers an unknown organization or member with 404 and a bad query with 400, recording nothing', async () => {
      const { memberId } = await seedMember(ctx.db, orgA);
      const { memberId: theirs } = await seedMember(ctx.db, orgB);
      await get(`/v1/platform/organizations/${randomUUID()}/members`).expect(404);
      await get(`/v1/platform/organizations/${orgA}/members/${theirs}`).expect(404);
      await get(`/v1/platform/organizations/${orgA}/members/${theirs}/transactions`).expect(404);
      await get(`/v1/platform/organizations/${orgA}/members`, 'admin', { limit: '0' }).expect(400);
      await get(`/v1/platform/organizations/${orgA}/members/${memberId}/transactions`, 'admin', {
        sort: 'asc',
      }).expect(400);
      await get(`/v1/platform/organizations/${orgA}/members/${memberId}/transactions`, 'admin', {
        cursor: 'nope',
      }).expect(400);
      expect(await auditRows(orgA, 'platform.members.read')).toEqual([]);
    });

    it('finds one person across organizations by exact email or phone, and each organization records it', async () => {
      // One OctaP account, a member of two organizations, with a number given to one of them.
      const { endUser, memberId: inA } = await seedMember(ctx.db, orgA);
      await ctx.db
        .update(schema.customers)
        .set({ email: 'Lan@Example.com' })
        .where(eq(schema.customers.id, endUser.id));
      const [inB] = await ctx.db
        .insert(schema.organizationCustomers)
        .values({ organizationId: orgB, customerId: endUser.id, displayName: 'Lan B', phoneNumber: '+84912345678' })
        .returning();
      await seedMember(ctx.db, dormant);

      const byEmail = (await get('/v1/platform/people', 'admin', { q: ' lan@example.com ' }).expect(200)).body;
      expect(byEmail.people).toHaveLength(1);
      expect(byEmail.people[0]).toMatchObject({ customerId: endUser.id, email: 'Lan@Example.com' });
      expect(byEmail.people[0].memberships.map((m: { memberId: string }) => m.memberId).sort()).toEqual(
        [inA, inB.id].sort(),
      );
      expect(byEmail.people[0].memberships).toContainEqual(
        expect.objectContaining({ organizationId: orgB, organizationName: 'Beta Books', displayName: 'Lan B' }),
      );
      // The number as a person types it finds the same account, with both organizations.
      const byPhone = (await get('/v1/platform/people', 'admin', { q: '0912 345 678' }).expect(200)).body;
      expect(byPhone.people.map((p: { customerId: string }) => p.customerId)).toEqual([endUser.id]);
      expect(byPhone.people[0].memberships).toHaveLength(2);

      // Each organization learns OctaP looked at its member, never what was searched; the other one nothing.
      const recorded = await auditRows(orgB, 'platform.members.read');
      expect(recorded.map((row) => row.changes)).toEqual([
        { view: 'lookup', memberIds: [inB.id] },
        { view: 'lookup', memberIds: [inB.id] },
      ]);
      expect(JSON.stringify(recorded)).not.toMatch(/lan@|912/i);
      expect(await auditRows(dormant, 'platform.members.read')).toEqual([]);
    });

    it('never searches by part of an email or number, and refuses an empty or bad one', async () => {
      const { endUser } = await seedMember(ctx.db, orgA);
      await ctx.db
        .update(schema.customers)
        .set({ email: 'lan@example.com' })
        .where(eq(schema.customers.id, endUser.id));
      expect((await get('/v1/platform/people', 'admin', { q: 'lan@example' }).expect(200)).body).toEqual({
        people: [],
      });
      await get('/v1/platform/people', 'admin', { q: 'lan' }).expect(400);
      await get('/v1/platform/people', 'admin', { q: '' }).expect(400);
      await get('/v1/platform/people').expect(400);
      expect(await auditRows(orgA, 'platform.members.read')).toEqual([]);
    });
  });

  describe('audit log', () => {
    it("reads any organization's audit log, and records that read in it", async () => {
      await ctx
        .http()
        .patch(`/v1/console/organizations/${orgA}/profile`)
        .set(as('owner'))
        .send({ name: 'Alpha Cafe 2' })
        .expect(200);
      const own = await get(`/v1/console/organizations/${orgA}/audit-log`, 'owner').expect(200);
      const platform = await get(`/v1/platform/organizations/${orgA}/audit-log`, 'admin', {
        action: 'organization.',
      }).expect(200);
      expect(platform.body.items).toEqual(own.body.items);

      expect(await auditRows(orgA, 'platform.audit_log.read')).toMatchObject([
        {
          actorType: 'USER',
          actorId: ids.admin,
          targetType: 'organization',
          targetId: orgA,
          changes: { filters: { action: 'organization.' } },
        },
      ]);
      // The Owner sees that OctaP looked, with the admin's name.
      const after = await get(`/v1/console/organizations/${orgA}/audit-log`, 'owner', { action: 'platform.' }).expect(
        200,
      );
      expect(after.body.items).toMatchObject([
        { action: 'platform.audit_log.read', actor: { type: 'USER', id: ids.admin, label: 'admin' } },
      ]);

      await get(`/v1/platform/organizations/${randomUUID()}/audit-log`).expect(404);
      await get(`/v1/platform/organizations/${orgA}/audit-log`, 'admin', { limit: '0' }).expect(400);
      expect(await auditRows(orgA, 'platform.audit_log.read')).toHaveLength(1);
    });

    it('records an organization application from the moment it is made', async () => {
      const application = await ctx
        .http()
        .post('/v1/console/organization-requests')
        .set(as('developer'))
        .send({
          name: 'New Shop',
          slug: 'new-shop',
          organizationType: 'INDIVIDUAL_HOUSEHOLD',
          nationalId: testNationalId(),
          website: 'https://shop.example/',
          termsUrl: 'https://shop.example/terms',
          description: 'A shop that sells things',
          representativeName: 'Dev',
        })
        .expect(201);
      await ctx
        .http()
        .post(`/v1/platform/change-requests/${application.body.id}/approve`)
        .set(as('admin'))
        .send({ reason: 'Verified' })
        .expect(201);
      const [request] = await ctx.db
        .select()
        .from(schema.organizationChangeRequests)
        .where(eq(schema.organizationChangeRequests.id, application.body.id));
      const trail = await ctx.db
        .select()
        .from(schema.auditLog)
        .where(eq(schema.auditLog.organizationId, request.organizationId!))
        .orderBy(schema.auditLog.sequence);
      expect(trail.map((row) => [row.action, row.actorId])).toEqual([
        ['change_request.proposed', ids.developer],
        ['change_request.approved', ids.admin],
      ]);
    });

    it("records the platform's decisions on a change request in the organization's audit log", async () => {
      const request = await ctx
        .http()
        .post(`/v1/console/organizations/${orgA}/change-requests`)
        .set(as('owner'))
        .send({ requestType: 'SUSPEND', payload: {}, reason: 'Closing for renovation' })
        .expect(201);
      await ctx
        .http()
        .post(`/v1/platform/change-requests/${request.body.id}/reject`)
        .set(as('admin'))
        .send({ reason: 'Use a temporary pause instead' })
        .expect(201);
      const trail = await get(`/v1/platform/organizations/${orgA}/audit-log`, 'admin', {
        action: 'change_request.',
      }).expect(200);
      expect(trail.body.items).toMatchObject([
        {
          action: 'change_request.rejected',
          actor: { type: 'USER', id: ids.admin },
          target: { type: 'change_request', id: request.body.id },
          changes: { requestType: 'SUSPEND', reason: 'Use a temporary pause instead' },
        },
        {
          action: 'change_request.proposed',
          actor: { type: 'USER', id: ids.owner },
          target: { type: 'change_request', id: request.body.id },
          changes: { requestType: 'SUSPEND', reason: 'Closing for renovation' },
        },
      ]);
    });
  });

  describe('request logs', () => {
    const withKey = (rawKey: string) => ({ authorization: `Bearer ${rawKey}`, 'user-agent': 'integration-test/1.0' });
    const logged = () => ctx.db.select().from(schema.apiRequestLogs);
    let calls: { a200: string; a404: string; b200: string };

    beforeEach(async () => {
      const keyA = await seedCredential(ctx.db, orgA, { scopes: ['read'] });
      const keyB = await seedCredential(ctx.db, orgB, { scopes: ['read'] });
      const a200 = await ctx.http().get('/v1/rewards/vouchers').set(withKey(keyA.rawKey)).expect(200);
      const a404 = await ctx.http().get(`/v1/credits/members/${randomUUID()}/balance`).set(withKey(keyA.rawKey));
      const b200 = await ctx.http().get('/v1/rewards/vouchers').set(withKey(keyB.rawKey)).expect(200);
      await vi.waitFor(async () => expect(await logged()).toHaveLength(3), { timeout: 5000, interval: 50 });
      calls = {
        a200: a200.headers['x-request-id'] as string,
        a404: a404.headers['x-request-id'] as string,
        b200: b200.headers['x-request-id'] as string,
      };
    });

    it('lists calls across organizations with their organization, and narrows to one', async () => {
      const all = await get('/v1/platform/request-logs').expect(200);
      expect(all.body.total).toBe(3);
      expect(all.body.items.map((item: { requestId: string }) => item.requestId).sort()).toEqual(
        Object.values(calls).sort(),
      );
      expect(all.body.items.find((item: { requestId: string }) => item.requestId === calls.b200)).toMatchObject({
        organizationId: orgB,
        organizationName: 'Beta Books',
        credential: { keyPrefix: expect.any(String), name: expect.any(String) },
      });
      expect(JSON.stringify(all.body)).not.toMatch(/keyHash|rawKey/);
      // Across organizations is not a read of any one of them.
      expect(await auditRows(orgA, 'platform.request_log.read')).toEqual([]);

      const one = await get('/v1/platform/request-logs', 'admin', { organizationId: orgA, status: '4xx' }).expect(200);
      expect(one.body).toMatchObject({ total: 1, items: [{ requestId: calls.a404, organizationId: orgA }] });
      expect(await auditRows(orgA, 'platform.request_log.read')).toMatchObject([
        { actorId: ids.admin, changes: { view: 'list', filters: { status: '4xx' } } },
      ]);
      expect(await auditRows(orgB, 'platform.request_log.read')).toEqual([]);
      // A key belongs to one organization: filtering by it is a read of that organization.
      const [keyB] = await ctx.db
        .select()
        .from(schema.apiCredentials)
        .where(eq(schema.apiCredentials.organizationId, orgB));
      const byKey = await get('/v1/platform/request-logs', 'admin', { credentialId: keyB.id }).expect(200);
      expect(byKey.body).toMatchObject({ total: 1, items: [{ requestId: calls.b200 }] });
      expect(await auditRows(orgB, 'platform.request_log.read')).toMatchObject([
        { changes: { view: 'list', filters: { credentialId: keyB.id } } },
      ]);
      await get('/v1/platform/request-logs', 'admin', { organizationId: randomUUID() }).expect(404);
      await get('/v1/platform/request-logs', 'admin', { organizationId: 'nope' }).expect(400);
      await get('/v1/platform/request-logs', 'admin', { tail: 'x' }).expect(400);
    });

    it('summarizes, charts and groups errors across organizations', async () => {
      const summary = await get('/v1/platform/request-logs/summary').expect(200);
      expect(summary.body.totals).toMatchObject({ requests: 3, clientErrors: 1 });
      expect(summary.body.byOrganization).toEqual([
        expect.objectContaining({ organizationId: orgA, organizationName: 'Alpha Cafe', requests: 2, clientErrors: 1 }),
        expect.objectContaining({ organizationId: orgB, organizationName: 'Beta Books', requests: 1, clientErrors: 0 }),
      ]);
      expect(summary.body.byCredential).toHaveLength(2);
      expect(summary.body.byCredential[0]).toMatchObject({
        organizationId: orgA,
        organizationName: 'Alpha Cafe',
        requests: 2,
      });
      const narrowed = await get('/v1/platform/request-logs/summary', 'admin', { organizationId: orgB }).expect(200);
      expect(narrowed.body).toMatchObject({ totals: { requests: 1 }, byOrganization: [] });

      const series = await get('/v1/platform/request-logs/timeseries', 'admin', { interval: '1h' }).expect(200);
      expect(series.body.buckets.reduce((n: number, b: { requests: number }) => n + b.requests, 0)).toBe(3);

      const errors = await get('/v1/platform/request-logs/errors').expect(200);
      expect(errors.body).toMatchObject([
        { organizationId: orgA, organizationName: 'Alpha Cafe', count: 1, lastRequestId: calls.a404 },
      ]);
      // The console's groups stay as they were: no organization field.
      expect(
        (await get(`/v1/console/organizations/${orgA}/request-logs/errors`, 'owner').expect(200)).body[0],
      ).not.toHaveProperty('organizationId');
      expect(await auditRows(orgB, 'platform.request_log.read')).toMatchObject([{ changes: { view: 'summary' } }]);
    });

    it('tails new calls across organizations, and records a narrowed tail once, when it opens', async () => {
      const keyA = await seedCredential(ctx.db, orgA, { scopes: ['read'] });
      const keyB = await seedCredential(ctx.db, orgB, { scopes: ['read'] });
      const opened = await get('/v1/platform/request-logs/tail').expect(200);
      expect(opened.body.items).toEqual([]);
      const narrow = await get('/v1/platform/request-logs/tail', 'admin', { organizationId: orgB }).expect(200);
      expect(await auditRows(orgB, 'platform.request_log.read')).toMatchObject([
        { changes: { view: 'tail', filters: {} } },
      ]);

      const newA = await ctx.http().get('/v1/rewards/vouchers').set(withKey(keyA.rawKey)).expect(200);
      const newB = await ctx.http().get('/v1/rewards/vouchers').set(withKey(keyB.rawKey)).expect(200);
      await vi.waitFor(async () => expect(await logged()).toHaveLength(5), { timeout: 5000, interval: 50 });

      const all = await vi.waitFor(
        async () => {
          const res = await get('/v1/platform/request-logs/tail', 'admin', { cursor: opened.body.cursor }).expect(200);
          expect(res.body.items).toHaveLength(2);
          return res;
        },
        { timeout: 5000, interval: 100 },
      );
      // Only what arrived after the tail opened, each with its organization.
      expect(
        all.body.items.map((item: { requestId: string; organizationName: string }) => [
          item.requestId,
          item.organizationName,
        ]),
      ).toEqual([
        [newA.headers['x-request-id'], 'Alpha Cafe'],
        [newB.headers['x-request-id'], 'Beta Books'],
      ]);
      const onlyB = await get('/v1/platform/request-logs/tail', 'admin', {
        cursor: narrow.body.cursor,
        organizationId: orgB,
      }).expect(200);
      expect(onlyB.body.items).toMatchObject([{ requestId: newB.headers['x-request-id'], organizationId: orgB }]);
      // Polls are not recorded: still only the opening.
      expect(await auditRows(orgB, 'platform.request_log.read')).toHaveLength(1);
      const again = await get('/v1/platform/request-logs/tail', 'admin', { cursor: all.body.cursor }).expect(200);
      expect(again.body.items).toEqual([]);
      await get('/v1/platform/request-logs/tail', 'admin', { cursor: 'bogus' }).expect(400);
      await get('/v1/platform/request-logs/tail', 'owner').expect(403);
    });

    it('opens one call in whichever organization made it, and records the read there', async () => {
      const detail = await get(`/v1/platform/request-logs/${calls.b200}`).expect(200);
      expect(detail.body).toMatchObject({
        requestId: calls.b200,
        organizationId: orgB,
        organizationName: 'Beta Books',
        statusCode: 200,
      });
      expect(await auditRows(orgB, 'platform.request_log.read')).toMatchObject([
        { actorId: ids.admin, changes: { view: 'detail', requestId: calls.b200 } },
      ]);
      expect(await auditRows(orgA, 'platform.request_log.read')).toEqual([]);
      await get(`/v1/platform/request-logs/${randomUUID()}`).expect(404);
    });
  });
});
