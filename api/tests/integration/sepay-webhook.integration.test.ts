import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { PaymentTransferWorker } from '#domain/licensing/payment-transfer.worker.js';
import { signSepayWebhook } from '#domain/licensing/sepay-signature.js';
import { PaymentTransfersRepository } from '#infra/db/repositories/payment-transfers.repository.js';
import { addMonths } from '#infra/db/repositories/license-period.js';
import { createTestApp } from './support/app.js';
import { eventsOfType, resetDb, schema, seedLicense, seedLicensePlans, seedOrganization } from './support/db.js';

const SECRET = 'whsec-test-0123456789';
const DAY = 86_400_000;

/** SePay's `transactionDate`: Vietnam time, `YYYY-MM-DD HH:mm:ss`. */
const vnTime = (at: Date) => new Date(at.getTime() + 7 * 3_600_000).toISOString().slice(0, 19).replace('T', ' ');

describe('SePay webhook and transfer matching (OCT-330, part 2)', () => {
  let ctx: Awaited<ReturnType<typeof createTestApp>>;
  let orgId: string;
  let plans: Awaited<ReturnType<typeof seedLicensePlans>>;
  let nextId = 1000;
  const repo = () => ctx.app.get(PaymentTransfersRepository, { strict: false });
  const work = () => new PaymentTransferWorker(repo()).pollOnce();

  /** A transfer as SePay sends it; `code` is what SePay extracted from `content`. */
  // Each transfer has its own bank reference, as at a bank: Part 3 tells transfers apart by it.
  const transfer = (overrides: Record<string, unknown> = {}) => ({
    id: (nextId += 1),
    gateway: 'MBBank',
    transactionDate: vnTime(new Date()),
    accountNumber: '0123456789',
    subAccount: '',
    code: null,
    content: 'chuyen tien',
    transferType: 'in',
    transferAmount: 2_970_000,
    accumulated: 0,
    referenceCode: `FT${nextId}`,
    description: '',
    ...overrides,
  });

  /** Posts `payload` the way SePay does: the exact bytes, signed with the timestamp. */
  const deliver = (
    payload: unknown,
    {
      timestamp = String(Math.floor(Date.now() / 1000)),
      secret = SECRET,
      signature,
    }: { timestamp?: string; secret?: string; signature?: string } = {},
  ) => {
    const body = JSON.stringify(payload);
    return ctx
      .http()
      .post('/v1/billing/sepay/webhook')
      .set('Content-Type', 'application/json')
      .set('X-SePay-Timestamp', timestamp)
      .set('X-SePay-Signature', signature ?? signSepayWebhook(body, timestamp, secret))
      .send(body);
  };

  /** A PENDING order for `organizationId`, as the Owner would place it (part 1). */
  async function order(organizationId = orgId, overrides: Partial<typeof schema.licenseOrders.$inferInsert> = {}) {
    const [row] = await ctx.db
      .insert(schema.licenseOrders)
      .values({
        organizationId,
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
  const transfers = () => ctx.db.select().from(schema.paymentTransfers).orderBy(schema.paymentTransfers.receivedAt);
  const licensesOf = (organizationId = orgId) =>
    ctx.db
      .select()
      .from(schema.licenses)
      .where(eq(schema.licenses.organizationId, organizationId))
      .orderBy(schema.licenses.startsAt);
  const orderRow = async (id: string) =>
    (await ctx.db.select().from(schema.licenseOrders).where(eq(schema.licenseOrders.id, id)))[0];

  beforeAll(async () => {
    ctx = await createTestApp();
  });
  afterAll(async () => {
    await ctx?.close();
  });
  beforeEach(async () => {
    vi.stubEnv('SEPAY_WEBHOOK_SECRET', SECRET);
    await resetDb(ctx.db);
    plans = await seedLicensePlans(ctx.db);
    orgId = (await seedOrganization(ctx.db)).id;
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  describe('the webhook', () => {
    it('records a signed transfer and answers exactly {"success": true}, before any matching', async () => {
      const paid = await order();
      const res = await deliver(transfer({ code: paid.paymentCode })).expect(200);
      expect(res.body).toEqual({ success: true });
      const [recorded] = await transfers();
      expect(recorded).toMatchObject({
        status: 'RECEIVED',
        code: paid.paymentCode,
        amountVnd: 2_970_000,
        source: 'WEBHOOK',
      });
      expect(await licensesOf()).toEqual([]);
    });

    it('records a resent transfer once, and still answers success', async () => {
      const paid = await order();
      const sent = transfer({ code: paid.paymentCode });
      await deliver(sent).expect(200);
      expect((await deliver(sent).expect(200)).body).toEqual({ success: true });
      expect(await transfers()).toHaveLength(1);
      await work();
      await deliver(sent).expect(200);
      await work();
      expect(await licensesOf()).toHaveLength(1);
    });

    it('refuses a wrong, stale or missing signature (401) and records nothing', async () => {
      const sent = transfer();
      await deliver(sent, { secret: 'someone-else' }).expect(401);
      await deliver(sent, { timestamp: String(Math.floor(Date.now() / 1000) - 301) }).expect(401);
      await deliver(sent, { signature: '' }).expect(401);
      // A body changed after signing: the signature covers the exact bytes.
      const timestamp = String(Math.floor(Date.now() / 1000));
      await ctx
        .http()
        .post('/v1/billing/sepay/webhook')
        .set('Content-Type', 'application/json')
        .set('X-SePay-Timestamp', timestamp)
        .set('X-SePay-Signature', signSepayWebhook(JSON.stringify(sent), timestamp, SECRET))
        .send(JSON.stringify({ ...sent, transferAmount: 999_999_999 }))
        .expect(401);
      expect(await transfers()).toEqual([]);
    });

    it('answers 503 until the secret is set, so SePay sends it again later', async () => {
      vi.stubEnv('SEPAY_WEBHOOK_SECRET', '');
      await deliver(transfer()).expect(503);
      expect(await transfers()).toEqual([]);
    });

    it('refuses a signed body it cannot read (400)', async () => {
      await deliver(transfer({ transferAmount: 'lots' })).expect(400);
      await deliver(transfer({ transferType: 'sideways' })).expect(400);
      await deliver(transfer({ transactionDate: 'yesterday' })).expect(400);
      expect(await transfers()).toEqual([]);
    });
  });

  describe('matching', () => {
    it('pays the order and grants the license once, from now when none is in force', async () => {
      const paid = await order();
      await deliver(transfer({ code: paid.paymentCode })).expect(200);
      expect(await work()).toBe(1);

      const [license] = await licensesOf();
      expect(license).toMatchObject({ tier: 'STARTER', source: 'PURCHASE', entitlements: plans.STARTER.entitlements });
      expect(license.endsAt).toEqual(addMonths(license.startsAt, 3));
      expect(await orderRow(paid.id)).toMatchObject({ status: 'PAID', licenseId: license.id });
      const [matched] = await transfers();
      expect(matched).toMatchObject({ status: 'MATCHED', orderId: paid.id, organizationId: orgId, overpaidVnd: 0 });
      const events = await eventsOfType(ctx.db, 'license.activated');
      expect(events).toHaveLength(1);
      expect(events[0].payload).toMatchObject({ licenseId: license.id, orderId: paid.id, amountVnd: 2_970_000 });
      expect(await work()).toBe(0);
    });

    it('extends a license still in force from its end, as a renewal, on the same or a lower tier', async () => {
      const now = new Date();
      const current = await seedLicense(ctx.db, orgId, plans.GROWTH, {
        startsAt: new Date(now.getTime() - 80 * DAY),
        endsAt: new Date(now.getTime() + 10 * DAY),
      });
      const paid = await order();
      await deliver(transfer({ code: paid.paymentCode })).expect(200);
      await work();
      const [, renewed] = await licensesOf();
      expect(renewed.startsAt).toEqual(current.endsAt);
      expect(await eventsOfType(ctx.db, 'license.renewed')).toHaveLength(1);
      expect(await eventsOfType(ctx.db, 'license.activated')).toEqual([]);
    });

    it('upgrades at once on a higher tier, adding the days left of the old license', async () => {
      const now = new Date();
      const starter = await seedLicense(ctx.db, orgId, plans.STARTER, {
        startsAt: new Date(now.getTime() - 30 * DAY),
        endsAt: new Date(now.getTime() + 60 * DAY),
      });
      const paid = await order(orgId, {
        planId: plans.GROWTH.id,
        tier: 'GROWTH',
        planName: plans.GROWTH.name,
        amountVnd: 8_970_000,
        monthlyPriceVnd: plans.GROWTH.monthlyPriceVnd,
        entitlements: plans.GROWTH.entitlements,
      });
      await deliver(transfer({ code: paid.paymentCode, transferAmount: 8_970_000 })).expect(200);
      await work();
      const all = await ctx.db
        .select()
        .from(schema.licenses)
        .where(eq(schema.licenses.organizationId, orgId))
        .orderBy(schema.licenses.createdAt);
      const [old, growth] = all;
      // Starter's 60 days at 990,000 a month are worth 19 days of Growth: the order's price never changes.
      expect(growth).toMatchObject({ tier: 'GROWTH', source: 'PURCHASE' });
      expect(Math.abs(growth.startsAt.getTime() - now.getTime())).toBeLessThan(60_000);
      expect(growth.endsAt).toEqual(new Date(addMonths(growth.startsAt, 3).getTime() + 19 * DAY));
      expect(old).toMatchObject({ id: starter.id, replacedByLicenseId: growth.id });
      expect(await orderRow(paid.id)).toMatchObject({ status: 'PAID', licenseId: growth.id });
      const [upgraded] = await eventsOfType(ctx.db, 'license.upgraded');
      expect(upgraded.payload).toMatchObject({ licenseId: growth.id, tier: 'GROWTH', bonusDays: 19 });
      expect(await eventsOfType(ctx.db, 'license.renewed')).toEqual([]);
    });

    it('finds the code in the content when SePay extracted none', async () => {
      const paid = await order();
      await deliver(transfer({ code: null, content: `thanh toan ${paid.paymentCode.toLowerCase()} license` })).expect(
        200,
      );
      await work();
      expect((await transfers())[0]).toMatchObject({ status: 'MATCHED', code: paid.paymentCode });
    });

    it('activates on an overpayment and records the extra to refund', async () => {
      const paid = await order();
      await deliver(transfer({ code: paid.paymentCode, transferAmount: 3_000_000 })).expect(200);
      await work();
      expect((await transfers())[0]).toMatchObject({ status: 'MATCHED', overpaidVnd: 30_000 });
      expect((await eventsOfType(ctx.db, 'license.activated'))[0].payload).toMatchObject({ overpaidVnd: 30_000 });
      expect(await licensesOf()).toHaveLength(1);
    });

    it.each([
      ['an underpayment', async () => ({ code: (await order()).paymentCode, transferAmount: 1_000_000 }), 'UNDERPAID'],
      [
        'an order that expired before the money moved',
        async () => ({
          code: (await order(undefined, { expiresAt: new Date(Date.now() - 60_000) })).paymentCode,
          transactionDate: vnTime(new Date()),
        }),
        'ORDER_EXPIRED',
      ],
      [
        'a canceled order',
        async () => ({ code: (await order(undefined, { status: 'CANCELED' })).paymentCode }),
        'ORDER_CANCELED',
      ],
    ])('leaves %s unmatched, for OctaP to review, and tells the organization', async (_label, make, reason) => {
      await deliver(transfer(await make())).expect(200);
      await work();
      expect((await transfers())[0]).toMatchObject({ status: 'UNMATCHED', reason, organizationId: orgId });
      expect(await licensesOf()).toEqual([]);
      const attention = await eventsOfType(ctx.db, 'license.payment_needs_attention');
      expect(attention).toHaveLength(1);
      expect(attention[0].payload).toMatchObject({ reason });
    });

    it('pays an order once: a second transfer for it is unmatched', async () => {
      const paid = await order();
      await deliver(transfer({ code: paid.paymentCode })).expect(200);
      await deliver(transfer({ code: paid.paymentCode })).expect(200);
      await work();
      expect((await transfers()).map((t) => [t.status, t.reason])).toEqual([
        ['MATCHED', null],
        ['UNMATCHED', 'ORDER_ALREADY_PAID'],
      ]);
      expect(await licensesOf()).toHaveLength(1);
    });

    it('leaves a transfer without a known code unmatched, and ignores money going out', async () => {
      await deliver(transfer({ content: 'tien nha' })).expect(200);
      await deliver(transfer({ code: 'OCTAP99999999' })).expect(200);
      await deliver(transfer({ transferType: 'out', code: (await order()).paymentCode })).expect(200);
      await work();
      expect((await transfers()).map((t) => [t.status, t.reason, t.organizationId])).toEqual([
        ['UNMATCHED', 'NO_CODE', null],
        ['UNMATCHED', 'UNKNOWN_CODE', null],
        ['IGNORED', 'OUTGOING', null],
      ]);
      expect(await eventsOfType(ctx.db, 'license.payment_needs_attention')).toEqual([]);
      expect(await licensesOf()).toEqual([]);
    });

    it('pays an order once even when two transfers for it are processed at the same time', async () => {
      const paid = await order();
      await deliver(transfer({ code: paid.paymentCode })).expect(200);
      await deliver(transfer({ code: paid.paymentCode })).expect(200);
      // Each worker takes one of the two transfers at once.
      await Promise.all([repo().processNext(), repo().processNext()]);
      expect((await transfers()).map((t) => t.status).sort()).toEqual(['MATCHED', 'UNMATCHED']);
      expect(await licensesOf()).toHaveLength(1);
    });

    it('lets two workers run at once, each transfer taken by one', async () => {
      for (let i = 0; i < 6; i += 1) {
        const other = (await seedOrganization(ctx.db)).id;
        await deliver(transfer({ code: (await order(other)).paymentCode })).expect(200);
      }
      const [a, b] = await Promise.all([work(), work()]);
      expect(a + b).toBe(6);
      expect((await transfers()).every((t) => t.status === 'MATCHED')).toBe(true);
      expect(await ctx.db.select().from(schema.licenses)).toHaveLength(6);
    });

    it('sets a transfer that fails aside for review, and goes on with the next', async () => {
      const first = await order();
      const second = await order((await seedOrganization(ctx.db)).id);
      await deliver(transfer({ code: first.paymentCode })).expect(200);
      await deliver(transfer({ code: second.paymentCode })).expect(200);
      const real = Object.getPrototypeOf(repo()).process;
      let calls = 0;
      vi.spyOn(Object.getPrototypeOf(repo()), 'process').mockImplementation(function (
        this: unknown,
        ...args: unknown[]
      ) {
        calls += 1;
        if (calls === 1) throw new Error('boom');
        return real.apply(this, args);
      });
      expect(await work()).toBe(2);
      expect((await transfers()).map((t) => [t.status, t.reason])).toEqual([
        ['UNMATCHED', 'PROCESSING_ERROR'],
        ['MATCHED', null],
      ]);
      expect(await orderRow(first.id)).toMatchObject({ status: 'PENDING' });
    });

    describe('topping up a short payment', () => {
      it('adds two half transfers with the same code: the order is paid once, both are matched', async () => {
        const paid = await order();
        await deliver(transfer({ code: paid.paymentCode, transferAmount: 1_485_000 })).expect(200);
        await work();
        expect((await transfers())[0]).toMatchObject({ status: 'UNMATCHED', reason: 'UNDERPAID' });
        expect(await orderRow(paid.id)).toMatchObject({ status: 'PENDING' });

        await deliver(transfer({ code: paid.paymentCode, transferAmount: 1_485_000 })).expect(200);
        await work();
        expect(await orderRow(paid.id)).toMatchObject({ status: 'PAID' });
        expect(await licensesOf()).toHaveLength(1);
        const rows = await transfers();
        expect(rows.map((t) => [t.status, t.orderId, t.organizationId, t.overpaidVnd])).toEqual([
          ['MATCHED', paid.id, orgId, 0],
          ['MATCHED', paid.id, orgId, 0],
        ]);
        expect(rows.every((t) => t.processedAt !== null)).toBe(true);
        // The first one keeps why it waited; only one license event, and one warning, for the first.
        expect(rows[0].reason).toBe('UNDERPAID');
        expect(await eventsOfType(ctx.db, 'license.activated')).toHaveLength(1);
        expect(await eventsOfType(ctx.db, 'license.payment_needs_attention')).toHaveLength(1);
      });

      it('puts what is above the amount on the last transfer, the one that completed it', async () => {
        const paid = await order();
        for (const transferAmount of [1_000_000, 1_000_000, 1_500_000])
          await deliver(transfer({ code: paid.paymentCode, transferAmount })).expect(200);
        await work();
        expect(await orderRow(paid.id)).toMatchObject({ status: 'PAID' });
        expect((await transfers()).map((t) => [t.status, t.overpaidVnd])).toEqual([
          ['MATCHED', 0],
          ['MATCHED', 0],
          ['MATCHED', 530_000],
        ]);
        expect((await eventsOfType(ctx.db, 'license.activated'))[0].payload).toMatchObject({ overpaidVnd: 530_000 });
        expect(await licensesOf()).toHaveLength(1);
      });

      it('leaves out what a System Admin already sent back of an earlier transfer', async () => {
        const paid = await order();
        await deliver(transfer({ code: paid.paymentCode, transferAmount: 1_500_000 })).expect(200);
        await work();
        await ctx.db.update(schema.paymentTransfers).set({ refundedVnd: 500_000 });
        // 1,000,000 kept + 1,500,000 = 2,500,000: short. Counting the refunded part would pay it.
        await deliver(transfer({ code: paid.paymentCode, transferAmount: 1_500_000 })).expect(200);
        await work();
        expect(await orderRow(paid.id)).toMatchObject({ status: 'PENDING' });
        expect((await transfers()).map((t) => t.status)).toEqual(['UNMATCHED', 'UNMATCHED']);
        await deliver(transfer({ code: paid.paymentCode, transferAmount: 470_000 })).expect(200);
        await work();
        expect(await orderRow(paid.id)).toMatchObject({ status: 'PAID' });
        expect((await transfers()).map((t) => [t.status, t.overpaidVnd, t.refundedVnd])).toEqual([
          ['MATCHED', 0, 500_000],
          ['MATCHED', 0, 0],
          ['MATCHED', 0, 0],
        ]);
      });

      it('skips an earlier transfer a System Admin holds, instead of waiting on it', async () => {
        const paid = await order();
        await deliver(transfer({ code: paid.paymentCode, transferAmount: 1_485_000 })).expect(200);
        await work();
        const [earlier] = await transfers();
        let release!: () => void;
        const gate = new Promise<void>((resolve) => (release = resolve));
        let held!: () => void;
        const holding = new Promise<void>((resolve) => (held = resolve));
        // An admin's action has locked the transfer, as `pay`, `refund` and `ignore` do first.
        const admin = ctx.db.transaction(async (tx) => {
          await tx
            .select()
            .from(schema.paymentTransfers)
            .where(eq(schema.paymentTransfers.id, earlier.id))
            .for('update');
          held();
          await gate;
        });
        await holding;
        await deliver(transfer({ code: paid.paymentCode, transferAmount: 1_485_000 })).expect(200);
        const outcome = await Promise.race([
          work().then(() => 'done'),
          new Promise((resolve) => setTimeout(() => resolve('stuck'), 5_000)),
        ]);
        release();
        await admin;
        expect(outcome).toBe('done');
        expect(await orderRow(paid.id)).toMatchObject({ status: 'PENDING' });
        expect(await licensesOf()).toEqual([]);
        expect((await transfers()).map((t) => [t.status, t.reason])).toEqual([
          ['UNMATCHED', 'UNDERPAID'],
          ['UNMATCHED', 'UNDERPAID'],
        ]);
      });

      it('does not add up for an order that expired before the money moved', async () => {
        const paid = await order(undefined, { expiresAt: new Date(Date.now() + 3_600_000) });
        await deliver(transfer({ code: paid.paymentCode, transferAmount: 1_485_000 })).expect(200);
        await work();
        await deliver(
          transfer({
            code: paid.paymentCode,
            transferAmount: 1_485_000,
            transactionDate: vnTime(new Date(Date.now() + 2 * 3_600_000)),
          }),
        ).expect(200);
        await work();
        expect(await orderRow(paid.id)).toMatchObject({ status: 'PENDING' });
        expect((await transfers()).map((t) => [t.status, t.reason])).toEqual([
          ['UNMATCHED', 'UNDERPAID'],
          ['UNMATCHED', 'ORDER_EXPIRED'],
        ]);
      });
    });

    it('grants what the order froze, not the plan as it is when the money arrives', async () => {
      const paid = await order();
      // The System Admin changes the plan after the order was placed.
      await ctx.db
        .update(schema.licensePlans)
        .set({
          monthlyPriceVnd: 1_500_000,
          entitlements: {
            features: ['voucher.batches'],
            limits: { transactionsMonthly: 1, members: 1, apiKeys: 1, teamMembers: 1, assistantTokensMonthly: 1 },
          },
        })
        .where(eq(schema.licensePlans.id, plans.STARTER.id));
      await deliver(transfer({ code: paid.paymentCode })).expect(200);
      await work();
      const [license] = await licensesOf();
      expect(license).toMatchObject({ monthlyPriceVnd: 990_000, entitlements: plans.STARTER.entitlements });
    });
  });
});
