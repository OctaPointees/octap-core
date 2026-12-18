import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { UnauthorizedException } from '@nestjs/common';
import { and, eq, max } from 'drizzle-orm';
import { createTestApp } from '../support/app.js';
import { resetDb, schema, seedLicense, seedLicensePlans, seedOrganization } from '../support/db.js';

const ACTORS = ['admin', 'owner', 'developer', 'outsider'] as const;
type Actor = (typeof ACTORS)[number];
const DAY = 86_400_000;

/** OCT-30: the console's and the platform's notifications, read marks and open items. */
describe('notifications: feed, read mark and open items', () => {
  let ctx: Awaited<ReturnType<typeof createTestApp>>;
  let ids: Record<Actor, string>;
  let orgId: string;
  let otherOrgId: string;
  let plans: Awaited<ReturnType<typeof seedLicensePlans>>;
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
  const consolePath = (suffix = '') => `/v1/console/organizations/${orgId}/notifications${suffix}`;
  const get = (path: string, actor: Actor, query: Record<string, string> = {}) =>
    ctx.http().get(path).query(query).set(as(actor));
  const post = (path: string, actor: Actor, body: object) => ctx.http().post(path).set(as(actor)).send(body);
  const record = async (type: string, payload: object, createdAt?: Date, organizationId = orgId) => {
    const [event] = await ctx.db
      .insert(schema.organizationEvents)
      .values({ organizationId, type, payload, ...(createdAt ? { createdAt } : {}) })
      .returning();
    return event;
  };

  beforeAll(async () => {
    ctx = await createTestApp(undefined, google);
  });
  afterAll(async () => {
    await ctx?.close();
  });
  beforeEach(async () => {
    await resetDb(ctx.db);
    plans = await seedLicensePlans(ctx.db);
    ids = {} as Record<Actor, string>;
    for (const actor of ACTORS)
      ids[actor] = (await ctx.http().post('/v1/console/auth/google').send({ idToken: actor }).expect(201)).body.user.id;
    await ctx.db
      .update(schema.systemUsers)
      .set({ systemRole: 'SYSTEM_ADMIN' })
      .where(eq(schema.systemUsers.id, ids.admin));
    orgId = (await seedOrganization(ctx.db, { name: 'Alpha Cafe' })).id;
    otherOrgId = (await seedOrganization(ctx.db, { name: 'Beta Books' })).id;
    await ctx.db.insert(schema.organizationMemberships).values([
      { organizationId: orgId, systemUserId: ids.owner, role: 'OWNER' },
      { organizationId: orgId, systemUserId: ids.developer, role: 'BUSINESS_DEVELOPER' },
    ]);
    // Everyone opens their feed once, before anything happens: what follows is unread.
    for (const actor of ['owner', 'developer'] as const) await get(consolePath('/summary'), actor).expect(200);
    await get('/v1/platform/notifications/summary', 'admin').expect(200);
  });

  describe('console', () => {
    it('refuses anyone who is not an active Owner or Business Developer of the organization', async () => {
      for (const path of [consolePath(), consolePath('/summary'), consolePath('/open-items')])
        for (const actor of ['outsider', 'admin'] as const) await get(path, actor).expect(403);
      await post(consolePath('/read'), 'outsider', { upToSequence: 1 }).expect(403);
    });

    it('shows each role what it can act on, and nothing routine', async () => {
      await record('credits.earned', { transactionId: randomUUID() });
      const publishFailed = await record('voucher.publish.failed', { voucherId: randomUUID(), batchId: null });
      await record('budget.low', { threshold: 80, remaining: 20, capacity: 100 });
      const submitted = await record('voucher.submitted', { voucherId: randomUUID(), batchId: null });
      // Another organization's event is never anyone's here.
      await record('budget.low', { threshold: 80, remaining: 20, capacity: 100 }, undefined, otherOrgId);

      const owner = await get(consolePath(), 'owner').expect(200);
      expect(owner.body.items.map((n: { id: string }) => n.id)).toEqual([
        submitted.id,
        expect.any(String),
        publishFailed.id,
      ]);
      expect(owner.body.items.map((n: { severity: string }) => n.severity)).toEqual(['ACTION', 'WARNING', 'ACTION']);
      expect(owner.body.items[0]).toMatchObject({
        type: 'voucher.submitted',
        count: 1,
        unread: true,
        organizationId: orgId,
      });
      expect(owner.body.nextBeforeSequence).toBeNull();

      // A Business Developer sees no budget or approval notification: only an Owner resolves those.
      const developer = await get(consolePath(), 'developer').expect(200);
      expect(developer.body.items.map((n: { type: string }) => n.type)).toEqual(['voucher.publish.failed']);

      expect((await get(consolePath('/summary'), 'owner').expect(200)).body.unread).toBe(3);
      expect((await get(consolePath('/summary'), 'developer').expect(200)).body.unread).toBe(1);
    });

    it('shows a newcomer nothing from before they arrived unless they ask, while open items show what waits', async () => {
      const before = await record('voucher.publish.failed', { voucherId: randomUUID(), batchId: null });
      await ctx.db
        .insert(schema.vouchers)
        .values({ organizationId: orgId, code: 'FAIL', title: 'Failed', publishStatus: 'FAILED' });
      await ctx.db
        .insert(schema.organizationMemberships)
        .values({ organizationId: orgId, systemUserId: ids.outsider, role: 'BUSINESS_DEVELOPER' });

      // First look: nothing unread, an empty main view that offers earlier ones, and the open item.
      const summary = (await get(consolePath('/summary'), 'outsider').expect(200)).body;
      expect(summary).toMatchObject({ unread: 0, lastReadSequence: before.sequence, openItems: { total: 1 } });
      expect((await get(consolePath(), 'outsider').expect(200)).body).toEqual({
        items: [],
        nextBeforeSequence: null,
        hasEarlier: true,
      });
      // Asked for: what came before, already read.
      expect((await get(consolePath(), 'outsider', { earlier: 'true' }).expect(200)).body).toEqual({
        items: [expect.objectContaining({ id: before.id, unread: false })],
        nextBeforeSequence: null,
        hasEarlier: false,
      });

      const after = await record('voucher.publish.failed', { voucherId: randomUUID(), batchId: null });
      expect((await get(consolePath('/summary'), 'outsider').expect(200)).body.unread).toBe(1);
      const main = (await get(consolePath(), 'outsider').expect(200)).body;
      expect(main.items).toEqual([expect.objectContaining({ id: after.id, unread: true })]);
      expect(main.hasEarlier).toBe(true);
      // Someone who has been here all along sees both in the main view.
      const developer = (await get(consolePath(), 'developer').expect(200)).body;
      expect(developer.items.map((n: { id: string }) => n.id)).toEqual([after.id, before.id]);
      expect(developer.hasEarlier).toBe(false);
      await get(consolePath(), 'outsider', { earlier: 'yes' }).expect(400);
    });

    it('pages with beforeSequence and rejects unknown or invalid query fields', async () => {
      const events = [];
      for (let i = 0; i < 3; i++)
        events.push(await record('budget.low', { threshold: 80, remaining: i, capacity: 100 }));
      const first = await get(consolePath(), 'owner', { limit: '2' }).expect(200);
      expect(first.body.items.map((n: { id: string }) => n.id)).toEqual([events[2].id, events[1].id]);
      const second = await get(consolePath(), 'owner', {
        limit: '2',
        beforeSequence: String(first.body.nextBeforeSequence),
      }).expect(200);
      expect(second.body).toEqual({
        items: [expect.objectContaining({ id: events[0].id })],
        nextBeforeSequence: null,
        hasEarlier: false,
      });
      await get(consolePath(), 'owner', { limit: '0' }).expect(400);
      await get(consolePath(), 'owner', { beforeSequence: 'x' }).expect(400);
      await get(consolePath(), 'owner', { severity: 'ACTION' }).expect(400);
    });

    it('moves each user’s own read mark forward only, never past the latest event', async () => {
      const a = await record('budget.low', { threshold: 80, remaining: 1, capacity: 100 });
      const b = await record('budget.low', { threshold: 90, remaining: 1, capacity: 100 });
      await post(consolePath('/read'), 'owner', { upToSequence: a.sequence }).expect(200, {
        lastReadSequence: a.sequence,
      });
      let summary = (await get(consolePath('/summary'), 'owner').expect(200)).body;
      expect(summary).toMatchObject({ unread: 1, lastReadSequence: a.sequence });
      const feed = (await get(consolePath(), 'owner').expect(200)).body.items;
      expect(feed.map((n: { unread: boolean }) => n.unread)).toEqual([true, false]);

      // Back: ignored. Past the latest: stops at the latest.
      await post(consolePath('/read'), 'owner', { upToSequence: 0 }).expect(200, { lastReadSequence: a.sequence });
      await post(consolePath('/read'), 'owner', { upToSequence: b.sequence + 1000 }).expect(200, {
        lastReadSequence: b.sequence,
      });
      summary = (await get(consolePath('/summary'), 'owner').expect(200)).body;
      expect(summary.unread).toBe(0);
      // The Business Developer's mark is their own.
      await record('voucher.publish.failed', { voucherId: randomUUID(), batchId: null });
      expect((await get(consolePath('/summary'), 'developer').expect(200)).body.unread).toBe(1);

      await post(consolePath('/read'), 'owner', { upToSequence: -1 }).expect(400);
      await post(consolePath('/read'), 'owner', {}).expect(400);
    });

    it('groups earn failures by failure code per 15-minute bucket, and a new one makes the group unread', async () => {
      const at = (minute: number) => new Date(Date.UTC(2026, 10, 30, 10, minute));
      const failure = (failureCode: string) => ({ transactionId: randomUUID(), failureCode });
      await record('credits.earn.failed', failure('BUDGET_EXHAUSTED'), at(1));
      await record('credits.earn.failed', failure('BUDGET_EXHAUSTED'), at(5));
      await record('credits.earn.failed', failure('REJECTED'), at(6));
      const latest = await record('credits.earn.failed', failure('BUDGET_EXHAUSTED'), at(14));
      await record('credits.earn.failed', failure('BUDGET_EXHAUSTED'), at(16)); // the next bucket

      const feed = (await get(consolePath(), 'developer').expect(200)).body.items;
      expect(feed.map((n: { count: number; data: { failureCode: string } }) => [n.data.failureCode, n.count])).toEqual([
        ['BUDGET_EXHAUSTED', 1],
        ['BUDGET_EXHAUSTED', 3],
        ['REJECTED', 1],
      ]);
      expect(feed[1]).toMatchObject({
        id: latest.id,
        sequence: latest.sequence,
        firstAt: at(1).toISOString(),
        lastAt: at(14).toISOString(),
      });
      expect((await get(consolePath('/summary'), 'developer').expect(200)).body.unread).toBe(3);

      await post(consolePath('/read'), 'developer', { upToSequence: Number.MAX_SAFE_INTEGER }).expect(200);
      await record('credits.earn.failed', failure('BUDGET_EXHAUSTED'), at(3));
      // One more failure in a group already read: that group is unread again, counted once.
      expect((await get(consolePath('/summary'), 'developer').expect(200)).body.unread).toBe(1);
      const regrouped = (await get(consolePath(), 'developer').expect(200)).body.items;
      expect(regrouped[0]).toMatchObject({ count: 4, unread: true, data: { failureCode: 'BUDGET_EXHAUSTED' } });
    });

    it('never splits a group across pages: one that spans the cursor is not shown again in part', async () => {
      const at = (minute: number) => new Date(Date.UTC(2026, 10, 30, 10, minute));
      const failure = () => ({ transactionId: randomUUID(), failureCode: 'BUDGET_EXHAUSTED' });
      await record('credits.earn.failed', failure(), at(1));
      const between = await record('voucher.publish.failed', { voucherId: randomUUID(), batchId: null }, at(3));
      const newest = await record('credits.earn.failed', failure(), at(5));

      const first = (await get(consolePath(), 'developer', { limit: '1' }).expect(200)).body;
      expect(first.items).toEqual([expect.objectContaining({ id: newest.id, count: 2 })]);
      const second = (
        await get(consolePath(), 'developer', { limit: '1', beforeSequence: String(first.nextBeforeSequence) }).expect(
          200,
        )
      ).body;
      expect(second.items).toEqual([expect.objectContaining({ id: between.id, count: 1 })]);
      const third = (
        await get(consolePath(), 'developer', { limit: '1', beforeSequence: String(second.nextBeforeSequence) }).expect(
          200,
        )
      ).body;
      expect(third).toEqual({ items: [], nextBeforeSequence: null, hasEarlier: false });
    });

    it('keeps a group whole past a cursor whose own event has been trimmed', async () => {
      const at = (minute: number) => new Date(Date.UTC(2026, 10, 30, 10, minute));
      const failure = () => ({ transactionId: randomUUID(), failureCode: 'BUDGET_EXHAUSTED' });
      await record('credits.earn.failed', failure(), at(1));
      const older = await record('voucher.publish.failed', { voucherId: randomUUID(), batchId: null }, at(3));
      const cursor = await record('voucher.publish.failed', { voucherId: randomUUID(), batchId: null }, at(4));
      await record('credits.earn.failed', failure(), at(5));
      // As if retention had removed the cursor's event between two pages.
      await ctx.db.delete(schema.organizationEvents).where(eq(schema.organizationEvents.id, cursor.id));

      const page = (
        await get(consolePath(), 'developer', { limit: '5', beforeSequence: String(cursor.sequence) }).expect(200)
      ).body;
      // The earn-failure group's newest event is past the cursor: it was on an earlier page, whole.
      expect(page.items.map((n: { id: string }) => n.id)).toEqual([older.id]);
    });

    it('keeps open items until their records are resolved, whatever was read', async () => {
      const [pending] = await ctx.db
        .insert(schema.vouchers)
        .values({ organizationId: orgId, code: 'WAIT', title: 'Waiting', status: 'PENDING_APPROVAL' })
        .returning();
      const [approval] = await ctx.db
        .insert(schema.voucherApprovalRequests)
        .values({ organizationId: orgId, voucherId: pending.id, submittedByUserId: ids.developer })
        .returning();
      const [failed] = await ctx.db
        .insert(schema.vouchers)
        .values({ organizationId: orgId, code: 'FAIL', title: 'Failed', publishStatus: 'FAILED' })
        .returning();
      await ctx.db.insert(schema.vouchers).values({
        organizationId: orgId,
        code: 'GONE',
        title: 'Archived',
        publishStatus: 'FAILED',
        status: 'ARCHIVED',
      });
      // In grace: ended two days ago.
      const license = await seedLicense(ctx.db, orgId, plans.STARTER, {
        startsAt: new Date(Date.now() - 40 * DAY),
        endsAt: new Date(Date.now() - 2 * DAY),
      });
      const [order] = await ctx.db
        .insert(schema.licenseOrders)
        .values({
          organizationId: orgId,
          planId: plans.STARTER.id,
          tier: 'STARTER',
          planName: plans.STARTER.name,
          termMonths: 3,
          amountVnd: 2_970_000,
          monthlyPriceVnd: plans.STARTER.monthlyPriceVnd,
          entitlements: plans.STARTER.entitlements,
          paymentCode: 'OCTAP00000001',
          expiresAt: new Date(Date.now() + DAY),
        })
        .returning();
      for (const [n, amountVnd] of [
        [1, 1_000_000],
        [2, 500_000],
      ])
        await ctx.db.insert(schema.paymentTransfers).values({
          sepayId: n,
          source: 'WEBHOOK',
          gateway: 'MBBank',
          accountNumber: '0123456789',
          transferType: 'in',
          amountVnd,
          code: order.paymentCode,
          content: order.paymentCode,
          referenceCode: `FT${n}`,
          transactionAt: new Date(),
          raw: { id: n },
          status: 'UNMATCHED',
          reason: 'UNDERPAID',
          organizationId: orgId,
          orderId: order.id,
        });

      const owner = (await get(consolePath('/open-items'), 'owner').expect(200)).body.items;
      expect(owner).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            kind: 'voucherApproval',
            id: approval.id,
            voucherId: pending.id,
            voucherCode: 'WAIT',
          }),
          expect.objectContaining({ kind: 'voucherPublishFailed', id: failed.id, voucherCode: 'FAIL' }),
          expect.objectContaining({ kind: 'licenseRenewal', id: license.id, state: 'GRACE', tier: 'STARTER' }),
          expect.objectContaining({
            kind: 'paymentUnderpaid',
            id: order.id,
            expectedVnd: 2_970_000,
            receivedVnd: 1_500_000,
          }),
        ]),
      );
      // Closing: it can't renew, so renewing isn't waiting for anyone.
      const setClosesAt = (closesAt: Date | null) =>
        ctx.db.update(schema.organizations).set({ closesAt }).where(eq(schema.organizations.id, orgId));
      await setClosesAt(new Date(Date.now() + 20 * DAY));
      const closing = (await get(consolePath('/open-items'), 'owner').expect(200)).body.items as { kind: string }[];
      expect(closing.map((item) => item.kind)).not.toContain('licenseRenewal');
      expect(closing).toHaveLength(owner.length - 1);
      await setClosesAt(null);
      expect(owner).toHaveLength(4);
      // A Business Developer only fixes vouchers; approvals, licenses and payments are the Owner's.
      const developer = (await get(consolePath('/open-items'), 'developer').expect(200)).body.items;
      expect(developer.map((item: { kind: string }) => item.kind)).toEqual(['voucherPublishFailed']);

      // Reading changes nothing.
      await post(consolePath('/read'), 'owner', { upToSequence: Number.MAX_SAFE_INTEGER }).expect(200);
      expect((await get(consolePath('/summary'), 'owner').expect(200)).body.openItems).toEqual({
        total: 4,
        byKind: { voucherApproval: 1, voucherPublishFailed: 1, licenseRenewal: 1, paymentUnderpaid: 1 },
      });

      // Resolving does.
      await ctx.db
        .update(schema.voucherApprovalRequests)
        .set({ status: 'APPROVED' })
        .where(eq(schema.voucherApprovalRequests.id, approval.id));
      await ctx.db
        .update(schema.licenseOrders)
        .set({ status: 'CANCELED' })
        .where(eq(schema.licenseOrders.id, order.id));
      await seedLicense(ctx.db, orgId, plans.STARTER, {
        startsAt: license.endsAt,
        endsAt: new Date(Date.now() + 90 * DAY),
      });
      const after = (await get(consolePath('/open-items'), 'owner').expect(200)).body.items;
      expect(after.map((item: { kind: string }) => item.kind)).toEqual(['voucherPublishFailed']);
    });
  });

  describe('a campaign waiting for the Owner (W-8)', () => {
    it("shows the Owner a Business Developer's draft until it is activated, archived or its window passes", async () => {
      const campaign = async (
        name: string,
        createdByUserId: string | null,
        endsInDays = 10,
        status: (typeof schema.campaigns.$inferInsert)['status'] = 'DRAFT',
      ) =>
        (
          await ctx.db
            .insert(schema.campaigns)
            .values({
              organizationId: orgId,
              name,
              status,
              startsAt: new Date(Date.now() - 30 * DAY),
              endsAt: new Date(Date.now() + endsInDays * DAY),
              createdByUserId,
            })
            .returning()
        )[0];
      const waiting = await campaign('Tet week', ids.developer);
      // The creator's account was deleted: the draft still waits for the Owner.
      const orphan = await campaign('Old draft', null);
      // Not waiting for anyone: the Owner's own draft, a draft whose window passed, an active campaign,
      // and another organization's draft.
      await campaign('Owner idea', ids.owner);
      await campaign('Missed it', ids.developer, -1);
      await campaign('Running', ids.developer, 10, 'ACTIVE');
      await ctx.db.insert(schema.campaigns).values({
        organizationId: otherOrgId,
        name: 'Elsewhere',
        startsAt: new Date(Date.now() - DAY),
        endsAt: new Date(Date.now() + DAY),
        createdByUserId: ids.developer,
      });

      const owner = (await get(consolePath('/open-items'), 'owner').expect(200)).body.items;
      expect(owner).toEqual([
        expect.objectContaining({
          kind: 'campaignApproval',
          id: waiting.id,
          organizationId: orgId,
          campaignName: 'Tet week',
          createdAt: waiting.createdAt.toISOString(),
          startsAt: waiting.startsAt.toISOString(),
          endsAt: waiting.endsAt.toISOString(),
        }),
        expect.objectContaining({ kind: 'campaignApproval', id: orphan.id, campaignName: 'Old draft' }),
      ]);
      expect((await get(consolePath('/summary'), 'owner').expect(200)).body.openItems).toEqual({
        total: 2,
        byKind: { campaignApproval: 2 },
      });
      // Only the Owner activates a campaign, so the Business Developer has nothing to act on.
      expect((await get(consolePath('/open-items'), 'developer').expect(200)).body.items).toEqual([]);

      // Activating it is its approval; archiving it turns it down.
      await ctx.db.update(schema.campaigns).set({ status: 'ACTIVE' }).where(eq(schema.campaigns.id, waiting.id));
      await ctx.db.update(schema.campaigns).set({ status: 'ARCHIVED' }).where(eq(schema.campaigns.id, orphan.id));
      expect((await get(consolePath('/open-items'), 'owner').expect(200)).body.items).toEqual([]);
    });
  });

  describe('a change request decision', () => {
    it('reaches the Owner in-app, and no webhook endpoint', async () => {
      await ctx.db
        .insert(schema.webhookEndpoints)
        .values({ organizationId: orgId, url: 'https://hooks.example.com', secret: 's' });
      const request = await post(`/v1/platform/organizations/${orgId}/change-requests`, 'admin', {
        requestType: 'UPDATE_PROFILE',
        payload: { name: 'Alpha Coffee' },
        reason: 'Rebrand',
      }).expect(201);

      const pending = (await get('/v1/platform/notifications/open-items', 'admin').expect(200)).body.groups;
      expect(pending).toEqual([
        {
          organizationId: orgId,
          organizationName: 'Alpha Cafe',
          items: [
            expect.objectContaining({ kind: 'changeRequest', id: request.body.id, requestType: 'UPDATE_PROFILE' }),
          ],
        },
      ]);

      await post(`/v1/platform/change-requests/${request.body.id}/reject`, 'admin', { reason: 'Name taken' }).expect(
        201,
      );

      const [event] = await ctx.db
        .select()
        .from(schema.organizationEvents)
        .where(eq(schema.organizationEvents.type, 'organization.change_request.decided'));
      expect(event.payload).toEqual({
        changeRequestId: request.body.id,
        requestType: 'UPDATE_PROFILE',
        outcome: 'REJECTED',
        reason: 'Name taken',
      });
      expect(await ctx.db.select().from(schema.webhookDeliveries)).toEqual([]);
      // Audited once, by the decision itself.
      const audits = await ctx.db
        .select()
        .from(schema.auditLog)
        .where(and(eq(schema.auditLog.organizationId, orgId), eq(schema.auditLog.targetId, request.body.id)));
      expect(audits.map((row) => row.action).sort()).toEqual(['change_request.proposed', 'change_request.rejected']);

      const owner = (await get(consolePath(), 'owner').expect(200)).body.items;
      expect(owner[0]).toMatchObject({
        type: 'organization.change_request.decided',
        severity: 'WARNING',
        data: { outcome: 'REJECTED', reason: 'Name taken' },
      });
      expect((await get(consolePath(), 'developer').expect(200)).body.items).toEqual([]);
      expect((await get('/v1/platform/notifications/open-items', 'admin').expect(200)).body.groups).toEqual([]);
    });
  });

  describe('platform', () => {
    it('refuses anyone who is not a System Admin', async () => {
      for (const path of [
        '/v1/platform/notifications',
        '/v1/platform/notifications/summary',
        '/v1/platform/notifications/open-items',
      ])
        for (const actor of ['owner', 'developer'] as const) await get(path, actor).expect(403);
      await post('/v1/platform/notifications/read', 'owner', { upToSequence: 1 }).expect(403);
    });

    it('groups open items by organization, including transfers that name none', async () => {
      const transfer = (n: number, values: Partial<typeof schema.paymentTransfers.$inferInsert>) =>
        ctx.db.insert(schema.paymentTransfers).values({
          sepayId: n,
          source: 'WEBHOOK',
          gateway: 'MBBank',
          accountNumber: '0123456789',
          transferType: 'in',
          amountVnd: 100_000,
          content: 'x',
          referenceCode: `FT${n}`,
          transactionAt: new Date(),
          raw: { id: n },
          status: 'UNMATCHED',
          reason: 'UNKNOWN_CODE',
          ...values,
        });
      await transfer(1, {});
      await transfer(2, { organizationId: otherOrgId, status: 'MATCHED', reason: null, overpaidVnd: 50_000 });
      await transfer(3, { organizationId: otherOrgId, status: 'UNMATCHED', reason: 'ORDER_EXPIRED' });
      // Settled: not waiting for anyone.
      await transfer(4, {
        organizationId: orgId,
        status: 'MATCHED',
        reason: null,
        overpaidVnd: 50_000,
        refundedVnd: 50_000,
      });
      await transfer(5, { status: 'IGNORED' });
      await ctx.db.insert(schema.organizationChangeRequests).values({
        organizationId: orgId,
        requestedById: ids.owner,
        requestType: 'CREATE_ORGANIZATION',
      });

      const { groups } = (await get('/v1/platform/notifications/open-items', 'admin').expect(200)).body;
      expect(
        groups.map((g: { organizationName: string | null; items: { kind: string }[] }) => [
          g.organizationName,
          g.items.map((item) => item.kind),
        ]),
      ).toEqual([
        ['Beta Books', ['paymentTransfer', 'paymentTransfer']],
        [null, ['paymentTransfer']],
        ['Alpha Cafe', ['organizationApplication']],
      ]);
      expect(groups[0].items[0]).toMatchObject({ status: 'MATCHED', owedRefundVnd: 50_000 });

      const narrowed = (
        await get('/v1/platform/notifications/open-items', 'admin', { organizationId: orgId }).expect(200)
      ).body.groups;
      expect(narrowed).toHaveLength(1);
      await get('/v1/platform/notifications/open-items', 'admin', { organizationId: randomUUID() }).expect(404);

      const summary = (await get('/v1/platform/notifications/summary', 'admin').expect(200)).body;
      expect(summary.openItems).toEqual({ total: 4, byKind: { paymentTransfer: 3, organizationApplication: 1 } });
      expect(summary.organizations[0]).toEqual({
        organizationId: otherOrgId,
        organizationName: 'Beta Books',
        openItems: 2,
      });
    });

    it('still offers earlier notifications when a severity filter matches none of the newest ones', async () => {
      await record('program.provision.failed', { outcome: 'FAILED', reason: 'x' });
      for (let i = 0; i < 50; i++) await record('license.renewed', { licenseId: randomUUID() });
      // The System Admin's feed starts after all of them.
      const [{ latest }] = await ctx.db
        .select({ latest: max(schema.organizationEvents.sequence) })
        .from(schema.organizationEvents);
      await ctx.db
        .update(schema.notificationReadMarks)
        .set({ startSequence: Number(latest), lastReadSequence: Number(latest) })
        .where(eq(schema.notificationReadMarks.systemUserId, ids.admin));

      const warnings = (await get('/v1/platform/notifications', 'admin', { severity: 'WARNING' }).expect(200)).body;
      expect(warnings).toMatchObject({ items: [], hasEarlier: true });
      const earlier = (
        await get('/v1/platform/notifications', 'admin', { severity: 'WARNING', earlier: 'true' }).expect(200)
      ).body;
      expect(earlier.items.map((n: { type: string }) => n.type)).toEqual(['program.provision.failed']);
    });

    it('shows what went wrong across organizations, and records a read of one organization', async () => {
      await record('license.expiry_notice', { stage: 'DAYS_30' });
      const grace = await record('license.expiry_notice', { stage: 'GRACE' });
      const failed = await record(
        'program.provision.failed',
        { outcome: 'FAILED', reason: 'x' },
        undefined,
        otherOrgId,
      );
      const live = await record('license.renewed', { licenseId: randomUUID() });
      await record('voucher.submitted', { voucherId: randomUUID(), batchId: null });

      const all = (await get('/v1/platform/notifications', 'admin').expect(200)).body.items;
      expect(all.map((n: { id: string }) => n.id)).toEqual([live.id, failed.id, grace.id]);
      const warnings = (await get('/v1/platform/notifications', 'admin', { severity: 'WARNING' }).expect(200)).body
        .items;
      expect(warnings.map((n: { id: string }) => n.id)).toEqual([failed.id, grace.id]);
      expect(await auditRowsOf(orgId)).toEqual([]);

      const one = (await get('/v1/platform/notifications', 'admin', { organizationId: otherOrgId }).expect(200)).body
        .items;
      expect(one.map((n: { id: string }) => n.id)).toEqual([failed.id]);
      expect(await auditRowsOf(otherOrgId)).toHaveLength(1);

      expect((await get('/v1/platform/notifications/summary', 'admin').expect(200)).body.unread).toBe(3);
      await post('/v1/platform/notifications/read', 'admin', { upToSequence: live.sequence }).expect(200);
      expect((await get('/v1/platform/notifications/summary', 'admin').expect(200)).body.unread).toBe(0);
      // The platform mark is not the console's.
      expect((await get(consolePath('/summary'), 'owner').expect(200)).body.unread).toBeGreaterThan(0);
      await get('/v1/platform/notifications', 'admin', { severity: 'LOUD' }).expect(400);
    });
  });

  const auditRowsOf = (organizationId: string) =>
    ctx.db
      .select()
      .from(schema.auditLog)
      .where(
        and(
          eq(schema.auditLog.organizationId, organizationId),
          eq(schema.auditLog.action, 'platform.notifications.read'),
        ),
      );
});
