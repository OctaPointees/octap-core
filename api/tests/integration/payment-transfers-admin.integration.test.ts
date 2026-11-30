import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { PaymentTransfersRepository } from '#infra/db/repositories/payment-transfers.repository.js';
import { createTestApp } from './support/app.js';
import { eventsOfType, resetDb, schema, seedLicensePlans, seedOrganization } from './support/db.js';

const DAY = 86_400_000;
type TransferRow = typeof schema.paymentTransfers.$inferInsert;
type OrderRow = typeof schema.licenseOrders.$inferInsert;

describe("the System Admin's resolution of payment transfers (OCT-330, part 3)", () => {
  let ctx: Awaited<ReturnType<typeof createTestApp>>;
  let orgId: string;
  let adminId: string;
  let plans: Awaited<ReturnType<typeof seedLicensePlans>>;
  let nextId = 9000;
  const bearer = (actor: string) => ({ Authorization: `Bearer ${actor}` });
  const route = (path = '') => `/v1/platform/payment-transfers${path}`;
  const post = (id: string, action: string, body: object, actor = 'admin') =>
    ctx
      .http()
      .post(route(`/${id}/${action}`))
      .set(bearer(actor))
      .send(body);

  async function order(overrides: Partial<OrderRow> = {}) {
    const [row] = await ctx.db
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
        paymentCode: `OCTAP${String((nextId += 1)).padStart(8, '0')}`,
        expiresAt: new Date(Date.now() + DAY),
        ...overrides,
      })
      .returning();
    return row;
  }

  /** A transfer the worker already processed, as it left it. */
  async function transfer(overrides: Partial<TransferRow> = {}) {
    const [row] = await ctx.db
      .insert(schema.paymentTransfers)
      .values({
        sepayId: (nextId += 1),
        source: 'WEBHOOK',
        gateway: 'MBBank',
        accountNumber: '0123456789',
        transferType: 'in',
        amountVnd: 2_970_000,
        code: 'OCTAP12345678',
        content: 'OCTAP12345678',
        referenceCode: `FT${nextId}`,
        transactionAt: new Date(),
        raw: { id: nextId },
        status: 'UNMATCHED',
        reason: 'UNKNOWN_CODE',
        processedAt: new Date(),
        ...overrides,
      })
      .returning();
    return row;
  }
  const transferRow = async (id: string) =>
    (await ctx.db.select().from(schema.paymentTransfers).where(eq(schema.paymentTransfers.id, id)))[0];
  const orderRow = async (id: string) =>
    (await ctx.db.select().from(schema.licenseOrders).where(eq(schema.licenseOrders.id, id)))[0];
  const auditOf = (action: string) => ctx.db.select().from(schema.auditLog).where(eq(schema.auditLog.action, action));

  beforeAll(async () => {
    ctx = await createTestApp(undefined, {
      verify: async (subject: string) => ({
        subject,
        email: `${subject}@example.com`,
        fullName: subject,
        avatarUrl: null,
        expiresAt: Math.floor(Date.now() / 1000) + 3600,
      }),
    });
  });
  afterAll(async () => {
    await ctx?.close();
  });
  beforeEach(async () => {
    await resetDb(ctx.db);
    plans = await seedLicensePlans(ctx.db);
    orgId = (await seedOrganization(ctx.db)).id;
    for (const actor of ['admin', 'owner']) {
      const id = (await ctx.http().post('/v1/console/auth/google').send({ idToken: actor })).body.user.id;
      if (actor === 'admin') {
        adminId = id;
        await ctx.db
          .update(schema.systemUsers)
          .set({ systemRole: 'SYSTEM_ADMIN' })
          .where(eq(schema.systemUsers.id, id));
      } else {
        await ctx.db
          .insert(schema.organizationMemberships)
          .values({ organizationId: orgId, systemUserId: id, role: 'OWNER' });
      }
    }
  });

  describe('the list', () => {
    it('shows the System Admin what waits for them, newest first, a page at a time', async () => {
      const older = await transfer({ receivedAt: new Date(Date.now() - 60_000) });
      const newer = await transfer();
      await transfer({ status: 'MATCHED', reason: null });

      const first = await ctx.http().get(route('?limit=1')).set(bearer('admin')).expect(200);
      expect(first.body.items.map((t: { id: string }) => t.id)).toEqual([newer.id]);
      const second = await ctx
        .http()
        .get(route(`?limit=1&cursor=${first.body.nextCursor}`))
        .set(bearer('admin'));
      expect(second.body).toMatchObject({ items: [{ id: older.id, status: 'UNMATCHED' }], nextCursor: null });
      expect((await ctx.http().get(route('?status=ALL')).set(bearer('admin'))).body.items).toHaveLength(3);
      expect((await ctx.http().get(route('?status=MATCHED')).set(bearer('admin'))).body.items).toHaveLength(1);
    });

    it('is for the System Admin only, with a valid query', async () => {
      await ctx.http().get(route()).set(bearer('owner')).expect(403);
      await ctx.http().get(route()).expect(401);
      await ctx.http().get(route('?status=LOST')).set(bearer('admin')).expect(400);
      await ctx.http().get(route('?limit=500')).set(bearer('admin')).expect(400);
      await ctx.http().get(route('?sort=amount')).set(bearer('admin')).expect(400);
    });
  });

  describe('pay', () => {
    it('pays the order named with a transfer that had a wrong code, and records why', async () => {
      const placed = await order();
      const wrong = await transfer({ code: 'OCTAP00000000', reason: 'UNKNOWN_CODE' });
      const res = await post(wrong.id, 'pay', {
        orderId: placed.id,
        reason: 'Khách gõ sai mã, đã gọi xác nhận',
      }).expect(200);

      expect(res.body).toMatchObject({ status: 'MATCHED', orderId: placed.id, organizationId: orgId });
      expect(res.body.actions).toMatchObject([
        { action: 'PAY', reason: 'Khách gõ sai mã, đã gọi xác nhận', orderId: placed.id, actorId: adminId },
      ]);
      expect(await orderRow(placed.id)).toMatchObject({ status: 'PAID' });
      const [license] = await ctx.db.select().from(schema.licenses);
      expect(license).toMatchObject({ tier: 'STARTER', source: 'PURCHASE' });
      expect((await eventsOfType(ctx.db, 'license.activated'))[0].payload).toMatchObject({ orderId: placed.id });
      const [audit] = await auditOf('payment_transfer.paid');
      expect(audit).toMatchObject({ organizationId: orgId, targetType: 'payment_transfer', targetId: wrong.id });
    });

    it("pays the transfer's own order when it came too late or short", async () => {
      const late = await order({ expiresAt: new Date(Date.now() - DAY) });
      const lateTransfer = await transfer({ reason: 'ORDER_EXPIRED', organizationId: orgId, orderId: late.id });
      await post(lateTransfer.id, 'pay', { reason: 'Trả trễ vài giờ, giữ giá cũ' }).expect(200);
      expect(await orderRow(late.id)).toMatchObject({ status: 'PAID' });

      const short = await order();
      const shortTransfer = await transfer({
        amountVnd: 2_900_000,
        reason: 'UNDERPAID',
        organizationId: orgId,
        orderId: short.id,
      });
      const res = await post(shortTransfer.id, 'pay', { reason: 'Thiếu 70.000đ, chấp nhận' }).expect(200);
      expect(res.body).toMatchObject({ status: 'MATCHED', reason: 'UNDERPAID', overpaidVnd: 0 });
    });

    it('refuses what it cannot pay', async () => {
      const paid = await order({ status: 'PAID', paidAt: new Date() });
      const canceled = await order({ status: 'CANCELED' });
      const orphan = await transfer();
      await post(orphan.id, 'pay', { reason: 'x' }).expect(400); // no order to pay
      await post(orphan.id, 'pay', { orderId: paid.id, reason: 'x' }).expect(409);
      await post(orphan.id, 'pay', { orderId: canceled.id, reason: 'x' }).expect(409);
      await post(orphan.id, 'pay', { orderId: crypto.randomUUID(), reason: 'x' }).expect(404);
      await post(orphan.id, 'pay', { orderId: paid.id }).expect(400); // no reason
      await post(orphan.id, 'pay', { orderId: paid.id, reason: '   ' }).expect(400);
      await post(orphan.id, 'pay', { orderId: paid.id, reason: 'x', amountVnd: 1 }).expect(400);
      const matched = await transfer({ status: 'MATCHED', reason: null });
      await post(matched.id, 'pay', { orderId: (await order()).id, reason: 'x' }).expect(409);
      await post(crypto.randomUUID(), 'pay', { reason: 'x' }).expect(404);
      await post(orphan.id, 'pay', { orderId: paid.id, reason: 'x' }, 'owner').expect(403);
      expect(await ctx.db.select().from(schema.paymentTransferActions)).toEqual([]);
      expect(await ctx.db.select().from(schema.licenses)).toEqual([]);
    });

    it('pays an order once when two System Admins pay it at the same time', async () => {
      const placed = await order();
      const a = await transfer();
      const b = await transfer();
      // Hold the order's row, so both pays wait on it, then let them through together.
      let release!: () => void;
      const gate = new Promise<void>((resolve) => (release = resolve));
      let held!: () => void;
      const holding = new Promise<void>((resolve) => (held = resolve));
      const holder = ctx.db.transaction(async (tx) => {
        await tx.select().from(schema.licenseOrders).where(eq(schema.licenseOrders.id, placed.id)).for('update');
        held();
        await gate;
      });
      await holding;
      const repo = ctx.app.get(PaymentTransfersRepository, { strict: false });
      const results = Promise.allSettled([
        repo.pay(a.id, adminId, { orderId: placed.id, reason: 'one' }),
        repo.pay(b.id, adminId, { orderId: placed.id, reason: 'two' }),
      ]);
      await new Promise((resolve) => setTimeout(resolve, 300));
      release();
      await holder;
      const settled = await results;
      expect(settled.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      expect(settled.filter((r) => r.status === 'rejected')).toHaveLength(1);
      expect(await ctx.db.select().from(schema.licenses)).toHaveLength(1);
      expect(await ctx.db.select().from(schema.paymentTransferActions)).toHaveLength(1);
    });
  });

  describe('refund', () => {
    it('records refunds of an unmatched transfer up to what came in, then marks it REFUNDED', async () => {
      const stray = await transfer({ amountVnd: 500_000 });
      await post(stray.id, 'refund', { amountVnd: 200_000, reason: 'Hoàn một phần' }).expect(200);
      expect(await transferRow(stray.id)).toMatchObject({ status: 'UNMATCHED', refundedVnd: 200_000 });
      const over = await post(stray.id, 'refund', { amountVnd: 400_000, reason: 'Quá' }).expect(400);
      expect(over.body.message).toMatch(/At most 300000 VND/);
      const res = await post(stray.id, 'refund', {
        amountVnd: 300_000,
        reason: 'Hoàn phần còn lại',
        bankReference: 'FT-BACK-1',
      }).expect(200);
      expect(res.body).toMatchObject({ status: 'REFUNDED', refundedVnd: 500_000 });
      expect(res.body.actions.map((a: { amountVnd: number }) => a.amountVnd)).toEqual([200_000, 300_000]);
      expect(res.body.actions[1]).toMatchObject({ bankReference: 'FT-BACK-1' });
      await post(stray.id, 'refund', { amountVnd: 1, reason: 'Lần nữa' }).expect(409);
    });

    it('refunds only what a matched transfer paid above its order', async () => {
      const over = await transfer({ status: 'MATCHED', reason: null, organizationId: orgId, overpaidVnd: 30_000 });
      await post(over.id, 'refund', { amountVnd: 40_000, reason: 'x' }).expect(400);
      const res = await post(over.id, 'refund', { amountVnd: 30_000, reason: 'Hoàn tiền dư' }).expect(200);
      expect(res.body).toMatchObject({ status: 'MATCHED', refundedVnd: 30_000 });
      expect(await auditOf('payment_transfer.refunded')).toHaveLength(1);
      const exact = await transfer({ status: 'MATCHED', reason: null });
      await post(exact.id, 'refund', { amountVnd: 1, reason: 'x' }).expect(409);
      await post(exact.id, 'refund', { amountVnd: 0, reason: 'x' }).expect(400);
      await post(exact.id, 'refund', { amountVnd: 1.5, reason: 'x' }).expect(400);
    });
  });

  describe('ignore', () => {
    it('sets an unmatched transfer aside, recorded even when it belongs to no organization', async () => {
      const personal = await transfer({ code: null, reason: 'NO_CODE' });
      const res = await post(personal.id, 'ignore', { reason: 'Tiền cá nhân, không liên quan' }).expect(200);
      expect(res.body).toMatchObject({ status: 'IGNORED', actions: [{ action: 'IGNORE' }] });
      // No organization, so nothing in audit_log: payment_transfer_actions is the record.
      expect(await auditOf('payment_transfer.ignored')).toEqual([]);
      await post(personal.id, 'ignore', { reason: 'again' }).expect(409);
      await post(personal.id, 'pay', { orderId: (await order()).id, reason: 'x' }).expect(409);
    });

    it('shows a transfer with its payload and every action', async () => {
      const stray = await transfer({ amountVnd: 100_000 });
      await post(stray.id, 'refund', { amountVnd: 100_000, reason: 'Hoàn' }).expect(200);
      const res = await ctx
        .http()
        .get(route(`/${stray.id}`))
        .set(bearer('admin'))
        .expect(200);
      expect(res.body).toMatchObject({ id: stray.id, raw: { id: stray.sepayId }, status: 'REFUNDED' });
      expect(res.body.actions).toHaveLength(1);
      await ctx
        .http()
        .get(route(`/${crypto.randomUUID()}`))
        .set(bearer('admin'))
        .expect(404);
    });
  });
});
