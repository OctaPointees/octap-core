import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { UnauthorizedException } from '@nestjs/common';
import { and, eq } from 'drizzle-orm';
import { EarnService } from '#domain/credits/earn.service.js';
import { signMemberPortalToken } from '#domain/identity/member-portal-token.js';
import { CreditsRepository } from '#infra/db/repositories/credits.repository.js';
import { createTestApp } from '../support/app.js';
import {
  insertLoyaltyTransaction,
  resetDb,
  schema,
  seedMember,
  seedOrganization,
  seedProgram,
  setOwnership,
} from '../support/db.js';

const ACTORS = ['owner', 'developer', 'stranger', 'admin'] as const;
type Actor = (typeof ACTORS)[number];
const DAY = 24 * 60 * 60 * 1000;
const portalKey = () => Buffer.from(process.env.MEMBER_PORTAL_TOKEN_SIGNING_KEY!, 'base64');

/**
 * Members' disputes (role gaps, Hiếu 2026-12-21): filed on the member portal, answered in the console
 * by the Owner or a Business Developer; the fixes that give the member something are the Owner's.
 */
describe('member disputes', () => {
  let ctx: Awaited<ReturnType<typeof createTestApp>>;
  let orgId: string;
  let member: Awaited<ReturnType<typeof seedMember>>;
  let other: Awaited<ReturnType<typeof seedMember>>;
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
  const portal = (who = member) => ({
    Authorization: `Bearer ${signMemberPortalToken(portalKey(), who.endUser.id)}`,
  });
  const file = (body: object, who = member) =>
    ctx.http().post(`/v1/me/programs/${who.memberId}/disputes`).set(portal(who)).send(body);
  const myDisputes = (who = member) =>
    ctx.http().get(`/v1/me/programs/${who.memberId}/disputes`).set(portal(who)).expect(200);
  const console_ = (path: string, actor: Actor = 'owner') => ({
    get: () =>
      ctx
        .http()
        .get(`/v1/console/organizations/${orgId}/disputes${path}`)
        .set({ Authorization: `Bearer ${actor}` }),
    post: (body: object = {}) =>
      ctx
        .http()
        .post(`/v1/console/organizations/${orgId}/disputes${path}`)
        .set({ Authorization: `Bearer ${actor}` })
        .send(body),
  });
  const events = async (type: string) =>
    ctx.db
      .select()
      .from(schema.organizationEvents)
      .where(and(eq(schema.organizationEvents.organizationId, orgId), eq(schema.organizationEvents.type, type)));

  /** A confirmed spend of `points` by `who`. */
  async function spend(points: number, who = member) {
    return insertLoyaltyTransaction(ctx.db, {
      organizationId: orgId,
      organizationCustomerId: who.memberId,
      transactionType: 'REDEEM',
      status: 'CONFIRMED',
      pointsAmount: points,
      receiptReference: `ORDER-${randomUUID()}`,
      idempotencyKey: `redeem-${randomUUID()}`,
    } as typeof schema.loyaltyTransactions.$inferInsert);
  }
  const notCredited = (orderReference = 'HD-1001') => ({
    kind: 'NOT_CREDITED',
    orderReference,
    purchasedOn: new Date(Date.now() - DAY).toISOString().slice(0, 10),
    purchaseAmount: 250_000,
  });

  beforeAll(async () => {
    ctx = await createTestApp(undefined, google);
  });
  afterAll(async () => {
    await ctx?.close();
  });
  beforeEach(async () => {
    await resetDb(ctx.db);
    orgId = (await seedOrganization(ctx.db)).id;
    await seedProgram(ctx.db, orgId);
    member = await seedMember(ctx.db, orgId);
    other = await seedMember(ctx.db, orgId);
    await setOwnership(ctx.db, member.memberId, { confirmedBalance: 1000 });
    const ids = {} as Record<Actor, string>;
    for (const actor of ACTORS)
      ids[actor] = (await ctx.http().post('/v1/console/auth/google').send({ idToken: actor }).expect(201)).body.user.id;
    await ctx.db
      .update(schema.systemUsers)
      .set({ systemRole: 'SYSTEM_ADMIN' })
      .where(eq(schema.systemUsers.id, ids.admin));
    await ctx.db.insert(schema.organizationMemberships).values([
      { organizationId: orgId, systemUserId: ids.owner, role: 'OWNER' },
      { organizationId: orgId, systemUserId: ids.developer, role: 'BUSINESS_DEVELOPER' },
    ]);
  });

  it('files a returned spend once, tells the shop, and the Owner reverses it from the dispute', async () => {
    const line = await spend(300);
    const filed = (await file({ kind: 'RETURNED', transactionId: line.id, note: 'Đổi size' }).expect(201)).body;
    expect(filed).toMatchObject({ kind: 'RETURNED', status: 'OPEN', transactionId: line.id, note: 'Đổi size' });
    expect((await file({ kind: 'NOT_ME', transactionId: line.id }).expect(409)).body.code).toBe('DISPUTE_ALREADY_OPEN');
    // The portal lists the line with its id, as one the member may dispute.
    const activity = (await ctx.http().get(`/v1/me/programs/${member.memberId}/activity`).set(portal()).expect(200))
      .body.items;
    expect(activity).toContainEqual(expect.objectContaining({ transactionId: line.id, disputable: true }));
    expect((await events('member.dispute.opened'))[0]?.payload).toMatchObject({
      disputeId: filed.id,
      organizationEndUserId: member.memberId,
      kind: 'RETURNED',
      transactionId: line.id,
    });

    // Both the Owner and a Business Developer read the inbox; a stranger doesn't.
    for (const actor of ['owner', 'developer'] as const)
      expect((await console_('?status=OPEN', actor).get().expect(200)).body.items).toEqual([
        expect.objectContaining({ id: filed.id, organizationEndUserId: member.memberId, status: 'OPEN' }),
      ]);
    await console_('', 'stranger').get().expect(403);

    const body = { idempotencyKey: 'dispute-reverse', reasonCode: 'CUSTOMER_RETURN' };
    await console_(`/${filed.id}/reverse`, 'developer').post(body).expect(403);
    const closed = (await console_(`/${filed.id}/reverse`).post(body).expect(200)).body;
    expect(closed).toMatchObject({ status: 'RESOLVED', resolution: 'REVERSED' });
    expect(closed.resultTransactionId).toEqual(expect.any(String));
    expect((await myDisputes()).body.disputes).toEqual([
      expect.objectContaining({ id: filed.id, status: 'RESOLVED', resolution: 'REVERSED' }),
    ]);
    expect((await events('member.dispute.resolved'))[0]?.payload).toMatchObject({
      disputeId: filed.id,
      status: 'RESOLVED',
      resolution: 'REVERSED',
    });
    // Closed: no second fix, and a reversed line can't be filed again.
    await console_(`/${filed.id}/reject`).post({ reasonCode: 'AGAINST_TERMS' }).expect(409);
    await file({ kind: 'RETURNED', transactionId: line.id }).expect(409);
  });

  it('only takes the member’s own confirmed spends and used vouchers, with the fields of its kind', async () => {
    const theirs = await spend(100, other);
    await file({ kind: 'RETURNED', transactionId: theirs.id }).expect(404);
    const earn = await insertLoyaltyTransaction(ctx.db, {
      organizationId: orgId,
      organizationCustomerId: member.memberId,
      transactionType: 'EARN',
      status: 'CONFIRMED',
      pointsAmount: 100,
      purchaseAmount: 10_000,
      idempotencyKey: `earn-${randomUUID()}`,
    } as typeof schema.loyaltyTransactions.$inferInsert);
    await file({ kind: 'RETURNED', transactionId: earn.id }).expect(409);
    const tomorrow = new Date(Date.now() + 2 * DAY).toISOString().slice(0, 10);
    for (const body of [
      { kind: 'LOST' },
      { kind: 'RETURNED' },
      { kind: 'RETURNED', transactionId: 'not-a-uuid' },
      { kind: 'NOT_ME' },
      { kind: 'NOT_ME', transactionId: earn.id, voucherOwnershipId: randomUUID() },
      { kind: 'VOUCHER_BROKEN', transactionId: earn.id },
      { ...notCredited(), purchasedOn: tomorrow },
      { ...notCredited(), purchasedOn: '2026-02-30' },
      { ...notCredited(), purchaseAmount: 0 },
      { ...notCredited(), orderReference: ' ' },
      { ...notCredited(), transactionId: earn.id },
      { kind: 'RETURNED', transactionId: earn.id, orderReference: 'HD-1' },
      { ...notCredited(), extra: true },
    ])
      await file(body).expect(400);
    // Another customer's membership is not theirs to file on.
    await ctx.http().post(`/v1/me/programs/${other.memberId}/disputes`).set(portal()).send(notCredited()).expect(404);
  });

  it('keeps at most 5 open per member, one per order, and lets a rejected one be filed again', async () => {
    const first = (await file(notCredited('HD-1')).expect(201)).body;
    await file(notCredited('HD-1')).expect(409);
    for (const order of ['HD-2', 'HD-3', 'HD-4', 'HD-5']) await file(notCredited(order)).expect(201);
    await file(notCredited('HD-6')).expect(409);

    await console_(`/${first.id}/reject`, 'developer').post({ reasonCode: 'OTHER' }).expect(400);
    await console_(`/${first.id}/reject`, 'developer').post({ reasonCode: 'BORED' }).expect(400);
    const rejected = (
      await console_(`/${first.id}/reject`, 'developer')
        .post({ reasonCode: 'ORDER_NOT_FOUND', note: 'no such bill' })
        .expect(200)
    ).body;
    expect(rejected).toMatchObject({ status: 'REJECTED', rejectReason: 'ORDER_NOT_FOUND', rejectNote: 'no such bill' });
    // The member reads a reason they can act on, never the note.
    const mine = (await myDisputes()).body.disputes.find((d: { id: string }) => d.id === first.id);
    expect(mine).toMatchObject({ status: 'REJECTED', rejectReason: 'ORDER_NOT_FOUND' });
    expect(mine).not.toHaveProperty('rejectNote');
    await file(notCredited('HD-1')).expect(201);
  });

  it('hides an internal reject reason from the member', async () => {
    const filed = (await file(notCredited()).expect(201)).body;
    await console_(`/${filed.id}/reject`).post({ reasonCode: 'SUSPECTED_FRAUD', note: 'three this week' }).expect(200);
    expect((await myDisputes()).body.disputes[0]).toMatchObject({ status: 'REJECTED', rejectReason: null });
    expect((await console_('?status=CLOSED').get().expect(200)).body.items[0]).toMatchObject({
      rejectReason: 'SUSPECTED_FRAUD',
      rejectNote: 'three this week',
    });
  });

  it('earns for the disputed order from the Owner, and closes it once the points are confirmed', async () => {
    const filed = (await file(notCredited('HD-77')).expect(201)).body;
    await console_(`/${filed.id}/credit`, 'developer')
      .post({ purchaseAmount: 250_000, idempotencyKey: 'c-1' })
      .expect(403);
    await console_(`/${filed.id}/reissue`).post({ idempotencyKey: 'r-1' }).expect(409);
    await console_(`/${filed.id}/reverse`).post({ idempotencyKey: 'v-1', reasonCode: 'WRONG_ORDER' }).expect(409);
    const sent = (
      await console_(`/${filed.id}/credit`).post({ purchaseAmount: 200_000, idempotencyKey: 'c-1' }).expect(200)
    ).body;
    expect(sent).toMatchObject({ status: 'OPEN', resultTransactionId: expect.any(String) });
    const [earn] = await ctx.db
      .select()
      .from(schema.loyaltyTransactions)
      .where(eq(schema.loyaltyTransactions.id, sent.resultTransactionId));
    expect(earn).toMatchObject({ transactionType: 'EARN', receiptReference: 'HD-77', purchaseAmount: 200_000 });
    // The store sending the same order later, spelled its own way, earns nothing twice.
    await expect(
      ctx.app.get(EarnService).executeEarn(orgId, {
        organizationEndUserId: member.memberId,
        purchaseAmount: 200_000,
        idempotencyKey: 'store-late',
        receiptReference: 'hd 77',
      }),
    ).rejects.toMatchObject({ status: 409 });

    await ctx.app.get(CreditsRepository).confirmEarnOnChain({
      loyaltyTransactionId: earn.id,
      organizationEndUserId: member.memberId,
      confirmedPointsAmount: Number(earn.pointsAmount ?? 1),
      digest: randomUUID(),
      sender: '0xsender',
      bucketExpiresAtMs: Date.now() + 100 * DAY,
    });
    expect((await myDisputes()).body.disputes[0]).toMatchObject({ status: 'RESOLVED', resolution: 'CREDITED' });
    expect((await events('member.dispute.resolved'))[0]?.payload).toMatchObject({
      disputeId: filed.id,
      resolution: 'CREDITED',
      resultTransactionId: earn.id,
    });
  });

  it('closes one at once when the order earns 0 points, and refuses an order that already earned', async () => {
    const filed = (await file(notCredited('HD-0')).expect(201)).body;
    // 1 ₫ earns nothing: confirmed at once, never on chain, so the dispute closes with it.
    const sent = (await console_(`/${filed.id}/credit`).post({ purchaseAmount: 1, idempotencyKey: 'c-0' }).expect(200))
      .body;
    expect(sent).toMatchObject({ status: 'RESOLVED', resolution: 'CREDITED', resultTransactionId: expect.any(String) });

    await insertLoyaltyTransaction(ctx.db, {
      organizationId: orgId,
      organizationCustomerId: member.memberId,
      transactionType: 'EARN',
      status: 'CONFIRMED',
      pointsAmount: 50,
      receiptReference: 'HD-55',
      idempotencyKey: `earn-${randomUUID()}`,
    } as typeof schema.loyaltyTransactions.$inferInsert);
    expect((await file(notCredited('HD-55')).expect(409)).body.code).toBe('DISPUTE_ALREADY_CREDITED');
  });

  it('lets an Owner or Business Developer mark one handled outside OctaP', async () => {
    const filed = (await file(notCredited()).expect(201)).body;
    const done = (
      await console_(`/${filed.id}/resolve`, 'developer').post({ note: 'Gave a coupon at the till' }).expect(200)
    ).body;
    expect(done).toMatchObject({ status: 'RESOLVED', resolution: 'HANDLED', resolveNote: 'Gave a coupon at the till' });
    await console_(`/${randomUUID()}/resolve`).post({}).expect(404);
  });

  it('matches order numbers on their letters and digits, and shows whose earn holds one', async () => {
    const storeEarn = (who: typeof member, receiptReference: string) =>
      insertLoyaltyTransaction(ctx.db, {
        organizationId: orgId,
        organizationCustomerId: who.memberId,
        transactionType: 'EARN',
        status: 'CONFIRMED',
        pointsAmount: 40,
        purchaseAmount: 40_000,
        receiptReference,
        idempotencyKey: `earn-${randomUUID()}`,
      } as typeof schema.loyaltyTransactions.$inferInsert);
    await storeEarn(member, 'HD-0012');
    expect((await file(notCredited('hd 0012')).expect(409)).body.code).toBe('DISPUTE_ALREADY_CREDITED');

    // The cashier scanned another member for this order: the dispute shows whose earn holds it, and an
    // earn from the dispute is refused rather than crediting the order twice.
    const held = await storeEarn(other, 'HD-0013');
    const filed = (await file(notCredited('hd0013')).expect(201)).body;
    expect((await file(notCredited('HD-0013')).expect(409)).body.code).toBe('DISPUTE_ALREADY_OPEN');
    const [shown] = (await console_('?status=OPEN').get().expect(200)).body.items;
    expect(shown.orderEarn).toMatchObject({
      transactionId: held.id,
      organizationEndUserId: other.memberId,
      sameMember: false,
      status: 'CONFIRMED',
      receiptReference: 'HD-0013',
    });
    const refused = await console_(`/${filed.id}/credit`).post({ purchaseAmount: 40_000, idempotencyKey: 'c-x' });
    expect(refused.status).toBe(409);
    expect(refused.body).toMatchObject({ code: 'ORDER_ALREADY_EARNED', transactionId: held.id });
  });

  it('waits for points on their way before a reject or a resolve, and shows a failed earn', async () => {
    const filed = (await file(notCredited('HD-88')).expect(201)).body;
    const sent = (
      await console_(`/${filed.id}/credit`).post({ purchaseAmount: 200_000, idempotencyKey: 'c-88' }).expect(200)
    ).body;
    expect(sent).toMatchObject({ status: 'OPEN', resultTransactionStatus: 'PENDING' });
    for (const [path, body] of [
      ['reject', { reasonCode: 'ORDER_NOT_FOUND' }],
      ['resolve', {}],
    ] as const)
      expect((await console_(`/${filed.id}/${path}`, 'developer').post(body).expect(409)).body.code).toBe(
        'DISPUTE_POINTS_ON_THE_WAY',
      );
    // The earn failed: nothing is on its way, the console says so, and the dispute can be answered.
    await ctx.db
      .update(schema.loyaltyTransactions)
      .set({ status: 'FAILED' })
      .where(eq(schema.loyaltyTransactions.id, sent.resultTransactionId));
    expect((await console_('?status=OPEN').get().expect(200)).body.items[0]).toMatchObject({
      resultTransactionStatus: 'FAILED',
    });
    const rejected = (
      await console_(`/${filed.id}/reject`, 'developer').post({ reasonCode: 'ORDER_NOT_FOUND' }).expect(200)
    ).body;
    expect(rejected).toMatchObject({ status: 'REJECTED', closedByName: 'developer' });
  });

  it('closes a dispute whose line was reversed from the transactions page, and shows the line', async () => {
    const line = await spend(300);
    const filed = (await file({ kind: 'RETURNED', transactionId: line.id }).expect(201)).body;
    expect((await console_('?status=OPEN').get().expect(200)).body.items[0].transaction).toMatchObject({
      id: line.id,
      pointsAmount: 300,
      status: 'CONFIRMED',
      voucherTitle: null,
    });
    // A reason that doesn't fit the kind is refused: a returned order was never "already credited".
    await console_(`/${filed.id}/reject`).post({ reasonCode: 'ALREADY_CREDITED' }).expect(400);
    await ctx
      .http()
      .post(`/v1/console/organizations/${orgId}/transactions/${line.id}/reverse`)
      .set({ Authorization: 'Bearer owner' })
      .send({ idempotencyKey: 'page-reverse', reasonCode: 'CUSTOMER_RETURN' })
      .expect(200);
    const [closed] = (await console_('?status=CLOSED').get().expect(200)).body.items;
    expect(closed).toMatchObject({ id: filed.id, status: 'RESOLVED', resolution: 'REVERSED', closedBy: null });
    expect(closed.transaction).toMatchObject({ status: 'REVERSED' });
    expect((await myDisputes()).body.disputes[0]).toMatchObject({ status: 'RESOLVED', resolution: 'REVERSED' });
  });

  it('closes a dispute when the store sends an earn of 0 points for the order', async () => {
    const filed = (await file(notCredited('HD-ZERO')).expect(201)).body;
    const earned = await ctx.app.get(EarnService).executeEarn(orgId, {
      organizationEndUserId: member.memberId,
      purchaseAmount: 1,
      idempotencyKey: 'store-zero',
      receiptReference: 'HD-ZERO',
    });
    expect(earned.status).toBe('CONFIRMED');
    expect((await myDisputes()).body.disputes[0]).toMatchObject({
      id: filed.id,
      status: 'RESOLVED',
      resolution: 'CREDITED',
    });
  });

  it('takes no dispute at a paused or closed shop, and no membership id that is not one', async () => {
    await ctx.db.update(schema.organizations).set({ status: 'SUSPENDED' }).where(eq(schema.organizations.id, orgId));
    expect((await file(notCredited()).expect(409)).body.code).toBe('DISPUTE_SHOP_NOT_ACTIVE');
    await ctx.http().post('/v1/me/programs/not-a-uuid/disputes').set(portal()).send(notCredited()).expect(404);
    await ctx.http().get('/v1/me/programs/not-a-uuid/disputes').set(portal()).expect(404);
  });

  it('shows the member the timeline the Owner reads, with only what the member may see', async () => {
    const line = await spend(120);
    const filed = (await file({ kind: 'RETURNED', transactionId: line.id }).expect(201)).body;
    const evidence = (
      await ctx.http().get(`/v1/me/programs/${member.memberId}/disputes/${filed.id}/evidence`).set(portal()).expect(200)
    ).body;
    expect(evidence.disputeId).toBe(filed.id);
    expect(evidence.steps).toHaveLength(1);
    const [step] = evidence.steps;
    expect(step).toMatchObject({ step: 'redeem', verified: false });
    // Picked field by field: no request, key, person, tool, record or digest.
    expect(Object.keys(step).sort()).toEqual(['channel', 'step', 'timeline', 'verified']);
    for (const moment of step.timeline)
      expect(Object.keys(moment).every((key) => ['kind', 'at', 'by'].includes(key))).toBe(true);
    // Never another member's dispute, and nothing for an id that isn't one.
    await ctx
      .http()
      .get(`/v1/me/programs/${member.memberId}/disputes/${filed.id}/evidence`)
      .set(portal(other))
      .expect(404);
    await ctx.http().get(`/v1/me/programs/${member.memberId}/disputes/not-a-uuid/evidence`).set(portal()).expect(404);
    // A purchase that earned nothing has nothing to follow yet.
    const order = (await file(notCredited('HD-EV')).expect(201)).body;
    expect(
      (
        await ctx
          .http()
          .get(`/v1/me/programs/${member.memberId}/disputes/${order.id}/evidence`)
          .set(portal())
          .expect(200)
      ).body.steps,
    ).toEqual([]);
  });

  it('keeps an open dispute in the team’s notifications until it is answered, and counts it for a System Admin', async () => {
    const filed = (await file(notCredited('HD-N1')).expect(201)).body;
    const openItems = async (actor: Actor) =>
      (
        await ctx
          .http()
          .get(`/v1/console/organizations/${orgId}/notifications/open-items`)
          .set({ Authorization: `Bearer ${actor}` })
          .expect(200)
      ).body.items as Array<{ kind: string; id: string }>;
    for (const actor of ['owner', 'developer'] as const)
      expect(await openItems(actor)).toContainEqual(
        expect.objectContaining({ kind: 'memberDispute', id: filed.id, disputeKind: 'NOT_CREDITED' }),
      );
    const platform = async () =>
      (await ctx.http().get(`/v1/platform/organizations/${orgId}`).set({ Authorization: 'Bearer admin' }).expect(200))
        .body.openDisputes;
    expect(await platform()).toMatchObject({ count: 1, oldestOpenedAt: filed.createdAt });

    await console_(`/${filed.id}/reject`, 'developer').post({ reasonCode: 'ORDER_NOT_FOUND' }).expect(200);
    expect((await openItems('owner')).some((item) => item.kind === 'memberDispute')).toBe(false);
    expect(await platform()).toEqual({ count: 0, oldestOpenedAt: null });
  });

  it("shows a System Admin the shop's disputes, view only, in any status of the shop, each read in its audit log", async () => {
    const line = await spend(300);
    const filed = (await file({ kind: 'RETURNED', transactionId: line.id }).expect(201)).body;
    const platform = (query: Record<string, string> = {}, actor: Actor = 'admin', org = orgId) =>
      ctx
        .http()
        .get(`/v1/platform/organizations/${org}/disputes`)
        .query(query)
        .set({ Authorization: `Bearer ${actor}` });
    const reads = () =>
      ctx.db
        .select()
        .from(schema.auditLog)
        .where(and(eq(schema.auditLog.organizationId, orgId), eq(schema.auditLog.action, 'platform.disputes.read')));

    // The same list the team reads.
    const team = (await console_('').get().expect(200)).body;
    expect((await platform().expect(200)).body).toEqual(team);
    expect((await platform({ status: 'OPEN' }).expect(200)).body.items.map((d: { id: string }) => d.id)).toEqual([
      filed.id,
    ]);
    expect((await platform({ status: 'CLOSED' }).expect(200)).body.items).toEqual([]);
    const recorded = (await reads()).map((row) => row.changes);
    expect(recorded).toHaveLength(3);
    expect(recorded).toEqual(
      expect.arrayContaining([
        { filters: { status: null } },
        { filters: { status: 'OPEN' } },
        { filters: { status: 'CLOSED' } },
      ]),
    );

    // A suspended shop stays open to the System Admin.
    await ctx.db.update(schema.organizations).set({ status: 'SUSPENDED' }).where(eq(schema.organizations.id, orgId));
    expect((await platform().expect(200)).body.items).toHaveLength(1);

    // Nobody else, and nothing recorded for a refused or bad call.
    const before = (await reads()).length;
    await platform({}, 'owner').expect(403);
    await platform({}, 'developer').expect(403);
    await platform({}, 'stranger').expect(403);
    await ctx.http().get(`/v1/platform/organizations/${orgId}/disputes`).expect(401);
    await platform({}, 'admin', randomUUID()).expect(404);
    await platform({ status: 'RESOLVED' }).expect(400);
    expect(await reads()).toHaveLength(before);

    // View only: the team's actions stay the team's.
    await ctx
      .http()
      .post(`/v1/console/organizations/${orgId}/disputes/${filed.id}/resolve`)
      .set({ Authorization: 'Bearer admin' })
      .send({})
      .expect(403);
  });
});
