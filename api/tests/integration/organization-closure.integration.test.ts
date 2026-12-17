import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { and, eq, ne } from 'drizzle-orm';
import { ORGANIZATION_CLOSURE_NOTICE_DAYS } from '@octap/contracts';
import { createTestApp } from './support/app.js';
import {
  insertLoyaltyTransaction,
  resetDb,
  schema,
  seedCredential,
  seedLicensePlans,
  seedMember,
  seedOrganization,
  seedProgram,
  setOwnership,
} from './support/db.js';
import { OrganizationClosureWorker } from '#domain/administration/organization-closure.worker.js';
import { OrganizationClosureService } from '#domain/administration/organization-closure.service.js';
import { OrganizationClosuresRepository } from '#infra/db/repositories/organization-closures.repository.js';
import { RewardsRepository } from '#infra/db/repositories/rewards.repository.js';

const DAY_MS = 86_400_000;

/** #19: a business closes itself, any Owner asking, OctaP approving, its customers given notice. */
describe('an organization closing itself', () => {
  let ctx: Awaited<ReturnType<typeof createTestApp>>;
  let orgId: string;
  let slug: string;
  let ids: Record<string, string>;
  const auth = (actor: string) => `Bearer ${actor}`;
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
  afterEach(() => vi.unstubAllEnvs());
  beforeEach(async () => {
    await resetDb(ctx.db);
    await seedLicensePlans(ctx.db);
    ids = {};
    const org = await seedOrganization(ctx.db);
    orgId = org.id;
    slug = org.slug;
    for (const actor of ['founder', 'coowner', 'developer', 'admin']) {
      ids[actor] = (await ctx.http().post('/v1/console/auth/google').send({ idToken: actor })).body.user.id;
      if (actor !== 'admin')
        await ctx.db.insert(schema.organizationMemberships).values({
          organizationId: orgId,
          systemUserId: ids[actor],
          role: actor === 'developer' ? 'BUSINESS_DEVELOPER' : 'OWNER',
        });
    }
    await ctx.db
      .update(schema.organizations)
      .set({ foundingOwnerId: ids.founder })
      .where(eq(schema.organizations.id, orgId));
    await ctx.db
      .update(schema.systemUsers)
      .set({ systemRole: 'SYSTEM_ADMIN' })
      .where(eq(schema.systemUsers.id, ids.admin));
  });
  const ask = (actor = 'founder', confirmation: string | undefined = slug) =>
    ctx
      .http()
      .post(`/v1/console/organizations/${orgId}/change-requests`)
      .set('Authorization', auth(actor))
      .send({ requestType: 'DEACTIVATE', reason: 'We are closing the shop', confirmation });
  const closure = (actor = 'founder') =>
    ctx.http().get(`/v1/console/organizations/${orgId}/closure`).set('Authorization', auth(actor));
  const cancel = (actor = 'founder') =>
    ctx.http().post(`/v1/console/organizations/${orgId}/closure/cancel`).set('Authorization', auth(actor));
  const approve = (id: string) =>
    ctx
      .http()
      .post(`/v1/platform/change-requests/${id}/approve`)
      .set('Authorization', auth('admin'))
      .send({ reason: 'Balances settled with customers' });
  const newCampaign = () =>
    ctx
      .http()
      .post(`/v1/console/organizations/${orgId}/campaigns`)
      .set('Authorization', auth('founder'))
      .send({
        name: 'Last weekend',
        startsAt: new Date(Date.now() + 60_000).toISOString(),
        endsAt: new Date(Date.now() + 2 * DAY_MS).toISOString(),
        multiplierBps: 20_000,
      });
  const closings = () => ctx.app.get(OrganizationClosureService);
  const worker = () => new OrganizationClosureWorker(closings());
  const askAsAdmin = (payload: Record<string, unknown>) =>
    ctx
      .http()
      .post(`/v1/platform/organizations/${orgId}/change-requests`)
      .set('Authorization', auth('admin'))
      .send({ requestType: 'DEACTIVATE', reason: 'Closed by OctaP', payload });
  const copy = async (id: string) =>
    (await ctx.db.select().from(schema.voucherOwnerships).where(eq(schema.voucherOwnerships.id, id)))[0];
  const auditOf = async (action: string) =>
    (
      await ctx.db
        .select({ action: schema.auditLog.action, changes: schema.auditLog.changes })
        .from(schema.auditLog)
        .where(eq(schema.auditLog.organizationId, orgId))
    ).filter((row) => row.action === action);
  /**
   * A live voucher and a member holding copies of it: `paid` bought with points under a policy that
   * refuses refunds of unused copies, and `free`, given with no points, with its own deadline in 90 days.
   */
  const seedCopies = async () => {
    const { memberId } = await seedMember(ctx.db, orgId);
    await setOwnership(ctx.db, memberId, { confirmedBalance: 100, suiCreditAccountId: '0xaccount' });
    const [voucher] = await ctx.db
      .insert(schema.vouchers)
      .values({
        organizationId: orgId,
        code: 'COFFEE',
        title: 'Coffee',
        discountType: 'FREE_ITEM',
        pointsCost: 100,
        status: 'ACTIVE',
        publishStatus: 'PUBLISHED',
      })
      .returning();
    const redeem = await insertLoyaltyTransaction(ctx.db, {
      organizationId: orgId,
      organizationCustomerId: memberId,
      transactionType: 'REDEEM',
      pointsAmount: 100,
      idempotencyKey: 'bought-coffee',
      status: 'CONFIRMED',
    });
    const policy = {
      version: 1,
      allowUnused: false,
      allowExpired: false,
      allowRedeemed: false,
      restockUnused: false,
      refundWindowDays: null,
    };
    const ownDeadline = new Date(Date.now() + 90 * DAY_MS);
    const [paid, free] = await ctx.db
      .insert(schema.voucherOwnerships)
      .values([
        {
          voucherId: voucher.id,
          organizationCustomerId: memberId,
          serialCode: 'COFFEE-PAID',
          status: 'AVAILABLE',
          loyaltyTransactionId: redeem.id,
          refundPolicySnapshot: policy,
          expiresAt: ownDeadline,
        },
        {
          voucherId: voucher.id,
          organizationCustomerId: memberId,
          serialCode: 'COFFEE-FREE',
          status: 'AVAILABLE',
          refundPolicySnapshot: policy,
          expiresAt: ownDeadline,
        },
      ])
      .returning();
    return { memberId, voucherId: voucher.id, redeemId: redeem.id, paidId: paid.id, freeId: free.id, ownDeadline };
  };
  const organization = async () =>
    (await ctx.db.select().from(schema.organizations).where(eq(schema.organizations.id, orgId)))[0];
  const newVoucher = (rawKey: string, code: string) =>
    ctx
      .http()
      .post('/v1/rewards/vouchers')
      .set('Authorization', `Bearer ${rawKey}`)
      .send({
        code,
        title: `Reward ${code}`,
        discountType: 'PERCENTAGE',
        discountValue: '20',
        pointsCost: 100,
        status: 'DRAFT',
      });

  it('lets any Owner ask, with the slug typed, once at a time, and any Owner withdraw it', async () => {
    await ask('developer').expect(403);
    expect((await ask('coowner', 'wrong').expect(400)).body.message).toContain('slug');
    // A System Admin's fields aren't an Owner's to send.
    await ctx
      .http()
      .post(`/v1/console/organizations/${orgId}/change-requests`)
      .set('Authorization', auth('coowner'))
      .send({ requestType: 'DEACTIVATE', reason: 'Now', confirmation: slug, payload: { immediate: true } })
      .expect(400);
    const asked = (await ask('coowner').expect(201)).body as { id: string; status: string };
    expect(asked.status).toBe('PENDING');
    await ask().expect(409);
    expect((await closure('founder').expect(200)).body).toMatchObject({
      state: 'PENDING',
      changeRequestId: asked.id,
      closesAt: null,
      paused: false,
      canRequest: false,
      noticeDays: ORGANIZATION_CLOSURE_NOTICE_DAYS,
      refundsPending: 0,
      impact: { organizationId: orgId, customers: { total: 0 } },
    });
    await closure('developer').expect(403);
    // Withdrawn before review, by an Owner who didn't ask: back to nothing, and the request is cancelled.
    await cancel('developer').expect(403);
    expect((await cancel('founder').expect(201)).body).toMatchObject({ state: 'NONE', canRequest: true });
    const [row] = await ctx.db
      .select()
      .from(schema.organizationChangeRequests)
      .where(eq(schema.organizationChangeRequests.id, asked.id));
    expect(row.status).toBe('CANCELLED');
    await cancel().expect(409);
  });

  it('gives customers notice once approved: no earn, campaign or license, vouchers still run, and any Owner can cancel', async () => {
    const { memberId } = await seedMember(ctx.db, orgId);
    const { rawKey } = await seedCredential(ctx.db, orgId);
    await seedProgram(ctx.db, orgId);
    vi.stubEnv('SEPAY_BANK_ACCOUNT', '0123456789');
    vi.stubEnv('SEPAY_BANK_CODE', 'MBBank');
    const [plan] = await ctx.db
      .select()
      .from(schema.licensePlans)
      .where(and(eq(schema.licensePlans.purchasable, true), ne(schema.licensePlans.tier, 'ENTERPRISE')));
    const orderLicense = () =>
      ctx
        .http()
        .post(`/v1/console/organizations/${orgId}/license/orders`)
        .set('Authorization', auth('founder'))
        .send({ planId: plan.id, termMonths: plan.termMonthsAllowed[0] });
    // An order placed before the request: its QR code must not renew the license during the notice.
    const open = (await orderLicense().expect(201)).body as { id: string };
    const asked = (await ask().expect(201)).body as { id: string };
    const before = Date.now();
    await approve(asked.id).expect(201);
    const org = await organization();
    expect(org.status).toBe('ACTIVE');
    const [order] = await ctx.db.select().from(schema.licenseOrders).where(eq(schema.licenseOrders.id, open.id));
    expect(order.status).toBe('CANCELED');
    expect(org.closesAt!.getTime()).toBeGreaterThanOrEqual(before + ORGANIZATION_CLOSURE_NOTICE_DAYS * DAY_MS - 1000);
    const view = (await closure('coowner').expect(200)).body;
    expect(view).toMatchObject({ state: 'SCHEDULED', closesAt: org.closesAt!.toISOString(), paused: false });
    const me = (await ctx.http().get('/v1/console/me').set('Authorization', auth('developer')).expect(200)).body;
    expect(me.organizations[0].scheduledClosure).toEqual({ closesAt: org.closesAt!.toISOString(), paused: false });
    // No new campaign: the console gets the date to show in its own words, not in the message.
    const refused = (await newCampaign().expect(409)).body;
    expect(refused).toMatchObject({ code: 'ORGANIZATION_CLOSING', closesAt: org.closesAt!.toISOString() });
    expect(refused.message).not.toMatch(/\d{4}-\d{2}-\d{2}/);
    // A purchase too small for a point is refused like any earn.
    const earn = (purchaseAmount: number, idempotencyKey: string) =>
      ctx
        .http()
        .post('/v1/credits/earn')
        .set('Authorization', `Bearer ${rawKey}`)
        .send({ organizationEndUserId: memberId, purchaseAmount, idempotencyKey });
    expect((await earn(50, 'tiny').expect(409)).body.code).toBe('ORGANIZATION_CLOSING');
    expect((await earn(50_000, 'big').expect(409)).body.code).toBe('ORGANIZATION_CLOSING');
    // No license time is bought for after the date.
    expect((await orderLicense().expect(409)).body.code).toBe('ORGANIZATION_CLOSING');
    // Vouchers still run, so customers can spend their points before the date.
    await newVoucher(rawKey, 'LATE').expect(201);
    const events = await ctx.db
      .select({ type: schema.organizationEvents.type })
      .from(schema.organizationEvents)
      .where(eq(schema.organizationEvents.organizationId, orgId));
    expect(events.map((event) => event.type)).toContain('organization.closure_scheduled');
    // Cancelled before the date by an Owner who didn't ask: everything works again.
    expect((await cancel('coowner').expect(201)).body).toMatchObject({ state: 'NONE', closesAt: null });
    expect((await organization()).closesAt).toBeNull();
    await newCampaign().expect(201);
    const after = await ctx.db
      .select({ type: schema.organizationEvents.type })
      .from(schema.organizationEvents)
      .where(eq(schema.organizationEvents.organizationId, orgId));
    expect(after.map((event) => event.type)).toContain('organization.closure_cancelled');
  });

  it('archives the organization when its notice runs out; its Owners keep reading its sealed records, nothing else', async () => {
    const { rawKey } = await seedCredential(ctx.db, orgId);
    const [endpoint] = await ctx.db
      .insert(schema.webhookEndpoints)
      .values({ organizationId: orgId, url: 'https://shop.example/hooks', secret: 'whsec_test' })
      .returning();
    const [invitation] = await ctx.db
      .insert(schema.invitations)
      .values({
        organizationId: orgId,
        invitedById: ids.founder,
        email: 'late@example.com',
        role: 'BUSINESS_DEVELOPER',
        token: 'closing-invitation-token',
        expiresAt: new Date(Date.now() + 7 * DAY_MS),
      })
      .returning();
    const asked = (await ask().expect(201)).body as { id: string };
    await approve(asked.id).expect(201);
    expect(await worker().pollOnce(new Date())).toBe(0);
    expect(await worker().pollOnce(new Date(Date.now() + (ORGANIZATION_CLOSURE_NOTICE_DAYS + 1) * DAY_MS))).toBe(1);
    const org = await organization();
    expect(org).toMatchObject({ status: 'ARCHIVED', closesAt: null });
    await ctx.http().get('/v1/credits/budget').set('Authorization', `Bearer ${rawKey}`).expect(401);
    const [disabled] = await ctx.db
      .select()
      .from(schema.webhookEndpoints)
      .where(eq(schema.webhookEndpoints.id, endpoint.id));
    expect(disabled.status).toBe('DISABLED');
    const [revoked] = await ctx.db.select().from(schema.invitations).where(eq(schema.invitations.id, invitation.id));
    expect(revoked.status).toBe('REVOKED');
    expect((await auditOf('organization.archived'))[0]?.changes).toMatchObject({
      changeRequestId: asked.id,
      revokedApiKeys: 1,
      disabledWebhookEndpoints: 1,
      revokedInvitations: 1,
    });
    // Only once: a second pass finds nothing due.
    expect(await worker().pollOnce(new Date(Date.now() + 60 * DAY_MS))).toBe(0);
    // Its Owners see it as closed, and read its sealed records; a Business Developer doesn't.
    const me = (await ctx.http().get('/v1/console/me').set('Authorization', auth('coowner'))).body;
    expect(me.organizations).toEqual([]);
    expect(me.archivedOrganizations).toEqual([
      { organizationId: orgId, name: org.name, slug: org.slug, closedAt: expect.any(String) },
    ]);
    expect(
      (await ctx.http().get('/v1/console/me').set('Authorization', auth('developer'))).body.archivedOrganizations,
    ).toEqual([]);
    const evidence = (actor: string, path = '') =>
      ctx.http().get(`/v1/console/organizations/${orgId}/evidence${path}`).set('Authorization', auth(actor));
    expect((await evidence('coowner').expect(200)).body.items).toEqual([]);
    await evidence('coowner', '/history').expect(200);
    await evidence('developer').expect(403);
    // Every other console read stays closed.
    await ctx
      .http()
      .get(`/v1/console/organizations/${orgId}/audit-log`)
      .set('Authorization', auth('coowner'))
      .expect(403);
    await ctx
      .http()
      .get(`/v1/console/organizations/${orgId}/members`)
      .set('Authorization', auth('coowner'))
      .expect(403);
    // Nothing more to read or take back about closing; an organization that doesn't exist is a 404.
    const closures = ctx.app.get(OrganizationClosuresRepository);
    await expect(closures.view(ids.founder, orgId)).rejects.toThrow('active or suspended');
    await expect(closures.cancel(ids.founder, orgId)).rejects.toThrow('active or suspended');
    await expect(closures.view(ids.founder, '00000000-0000-4000-8000-000000000000')).rejects.toThrow('not found');
  });

  it('counts the notice at approval: a program notice raised while the request waited is the one members get', async () => {
    expect((await closure().expect(200)).body.noticeDays).toBe(ORGANIZATION_CLOSURE_NOTICE_DAYS);
    const asked = (await ask().expect(201)).body as { id: string };
    await seedProgram(ctx.db, orgId, { noticeDays: 60 });
    expect((await closure().expect(200)).body.noticeDays).toBe(60);
    const before = Date.now();
    await approve(asked.id).expect(201);
    const closesAt = (await organization()).closesAt!.getTime();
    expect(closesAt).toBeGreaterThanOrEqual(before + 60 * DAY_MS - 1000);
    expect(closesAt).toBeLessThan(before + 61 * DAY_MS);
    expect((await closure().expect(200)).body.noticeDays).toBe(60);
  });

  it('refunds every unused copy bought with points, whatever its policy, retrying until done; caps the rest at the date', async () => {
    const { memberId, voucherId, redeemId, paidId, freeId, ownDeadline } = await seedCopies();
    // A copy whose purchase is still settling can't be refunded yet.
    await ctx.db
      .update(schema.loyaltyTransactions)
      .set({ status: 'PENDING' })
      .where(eq(schema.loyaltyTransactions.id, redeemId));
    const asked = (await ask().expect(201)).body as { id: string };
    await approve(asked.id).expect(201);
    const closesAt = (await organization()).closesAt!;
    // Every copy is capped at the closing date, keeping its own deadline to give back.
    expect(await copy(freeId)).toMatchObject({
      expiresAt: closesAt,
      cappedByClosure: true,
      expiresAtBeforeClosure: ownDeadline,
    });

    // First pass: the voucher ends; the refund fails, is recorded, and stays pending.
    expect(await closings().refundDue()).toBe(0);
    const [ended] = await ctx.db.select().from(schema.vouchers).where(eq(schema.vouchers.id, voucherId));
    expect(ended).toMatchObject({ status: 'EXPIRED', endedEarlyByUserId: ids.admin });
    expect((await copy(paidId)).status).toBe('AVAILABLE');
    expect((await closure().expect(200)).body.refundsPending).toBe(1);
    const failed = (await auditOf('organization.closure_refunds'))[0]?.changes as Record<string, unknown>;
    expect(failed).toMatchObject({ endedVouchers: 1, refundedCopies: 0, done: false });
    expect(failed.notRefunded).toEqual([
      { voucherOwnershipId: paidId, serialCode: 'COFFEE-PAID', reason: expect.any(String) },
    ]);
    const [request] = await ctx.db
      .select({ payload: schema.organizationChangeRequests.payload })
      .from(schema.organizationChangeRequests)
      .where(eq(schema.organizationChangeRequests.id, asked.id));
    expect(request.payload).toMatchObject({ refundsPending: true, refundsReportedAt: expect.any(String) });
    // Still settling a pass later: nothing more is recorded, so a stuck copy doesn't fill the audit log.
    expect(await closings().refundDue()).toBe(0);
    expect(await auditOf('organization.closure_refunds')).toHaveLength(1);

    // Settled: the next pass refunds it, though its policy refuses unused refunds, and is done.
    await ctx.db
      .update(schema.loyaltyTransactions)
      .set({ status: 'CONFIRMED' })
      .where(eq(schema.loyaltyTransactions.id, redeemId));
    expect(await closings().refundDue()).toBe(1);
    expect((await copy(paidId)).status).toBe('CANCELLED');
    const [ownership] = await ctx.db
      .select()
      .from(schema.creditOwnerships)
      .where(eq(schema.creditOwnerships.organizationCustomerId, memberId));
    expect(Number(ownership.confirmedBalance)).toBe(200);
    expect((await closure().expect(200)).body.refundsPending).toBe(0);
    // Done: a third pass has nothing to do and records nothing more.
    expect(await closings().refundDue()).toBe(0);
    const passes = await auditOf('organization.closure_refunds');
    expect(passes).toHaveLength(2);
    expect(passes.map((row) => (row.changes as { done: boolean }).done)).toEqual(expect.arrayContaining([false, true]));

    // Cancelled after the refunds ran: the voucher stays ended and the refund stays made, but the
    // free copy gets its own deadline back.
    await cancel().expect(201);
    expect((await ctx.db.select().from(schema.vouchers).where(eq(schema.vouchers.id, voucherId)))[0].status).toBe(
      'EXPIRED',
    );
    expect((await copy(paidId)).status).toBe('CANCELLED');
    expect(await copy(freeId)).toMatchObject({
      expiresAt: ownDeadline,
      cappedByClosure: false,
      expiresAtBeforeClosure: null,
    });
  });

  it('caps a copy claimed during the notice at the closing date, and loses it at the archive', async () => {
    await seedProgram(ctx.db, orgId);
    const { memberId } = await seedMember(ctx.db, orgId);
    await setOwnership(ctx.db, memberId, { suiCreditAccountId: '0xaccount' });
    const asked = (await ask().expect(201)).body as { id: string };
    await approve(asked.id).expect(201);
    const closesAt = (await organization()).closesAt!;
    const rewards = ctx.app.get(RewardsRepository);
    const created = await rewards.createVoucher({
      organizationId: orgId,
      code: 'LASTCALL',
      title: 'Last call',
      discountType: 'FREE_ITEM',
      pointsCost: 0,
      validForDays: 365,
    });
    await rewards.markVoucherPublished(created.id, `0xterms-${created.id}`);
    const claimed = await rewards.claimVoucher(orgId, created.id, memberId, 'last-call', { grant: true });
    expect(await copy(claimed.voucherOwnershipId)).toMatchObject({ expiresAt: closesAt, cappedByClosure: true });
    // The chain issues it: its deadline is fixed again, still not after the closing date.
    await rewards.confirmVoucherGrant({
      voucherOwnershipId: claimed.voucherOwnershipId,
      digest: '0xgrant',
      issuedAt: new Date(),
    });
    expect(await copy(claimed.voucherOwnershipId)).toMatchObject({
      status: 'AVAILABLE',
      expiresAt: closesAt,
      cappedByClosure: true,
    });
    // A voucher created during the notice isn't ended by the closing's refunds.
    await closings().refundDue();
    expect((await ctx.db.select().from(schema.vouchers).where(eq(schema.vouchers.id, created.id)))[0].status).toBe(
      'ACTIVE',
    );
    expect(await worker().pollOnce(new Date(closesAt.getTime() + 1000))).toBe(1);
  });

  it('lets a System Admin close at once only for fraud, a security incident or a legal request, refunding first', async () => {
    const { paidId } = await seedCopies();
    expect((await askAsAdmin({}).expect(400)).body.message).toContain('reasonCode');
    expect((await askAsAdmin({ reasonCode: 'UNPAID_LICENSE', immediate: true }).expect(400)).body.message).toContain(
      'SUSPECTED_FRAUD',
    );
    await askAsAdmin({ reasonCode: 'SUSPECTED_FRAUD', immediate: 'yes' }).expect(400);
    // Suspended first: OctaP may still close it.
    await ctx
      .http()
      .post(`/v1/platform/organizations/${orgId}/suspend`)
      .set('Authorization', auth('admin'))
      .send({ reasonCode: 'SUSPECTED_FRAUD', reason: 'Checking', notice: 'Paused', noticeDays: 0 })
      .expect(201);
    const asked = (await askAsAdmin({ reasonCode: 'SUSPECTED_FRAUD', immediate: true }).expect(201)).body as {
      id: string;
    };
    await approve(asked.id).expect(201);
    const org = await organization();
    expect(org).toMatchObject({ status: 'ARCHIVED', closesAt: null });
    // Refunded before the archive revoked anything.
    expect((await copy(paidId)).status).toBe('CANCELLED');
    const done = await auditOf('organization.closure_refunds');
    expect(done[0]?.changes).toMatchObject({ refundedCopies: 1, done: true });
  });

  it("gives a System Admin's closing for any other reason the same notice, paused while suspended", async () => {
    const asked = (await askAsAdmin({ reasonCode: 'TERMS_VIOLATION' }).expect(201)).body as { id: string };
    const before = Date.now();
    await approve(asked.id).expect(201);
    const org = await organization();
    expect(org.status).toBe('ACTIVE');
    expect(org.closesAt!.getTime()).toBeGreaterThanOrEqual(before + ORGANIZATION_CLOSURE_NOTICE_DAYS * DAY_MS - 1000);
    // The team never sees OctaP's reason code.
    const own = (
      await ctx
        .http()
        .get(`/v1/console/organizations/${orgId}/change-requests`)
        .set('Authorization', auth('founder'))
        .expect(200)
    ).body.items as { id: string; payload: Record<string, unknown> }[];
    expect(own.find((row) => row.id === asked.id)?.payload).not.toHaveProperty('reasonCode');
  });

  it('pauses the countdown while the organization is suspended, says so, and moves the date when reinstated', async () => {
    const { freeId, ownDeadline } = await seedCopies();
    const asked = (await ask().expect(201)).body as { id: string };
    await approve(asked.id).expect(201);
    const scheduledFor = (await organization()).closesAt!.getTime();
    await ctx
      .http()
      .post(`/v1/platform/organizations/${orgId}/suspend`)
      .set('Authorization', auth('admin'))
      .send({
        reasonCode: 'SUSPECTED_FRAUD',
        reason: 'Checking unusual earns',
        notice: 'Paused while we check',
        noticeDays: 0,
      })
      .expect(201);
    // The date no longer holds: cleared, and said to be paused; copies get their own deadline back.
    expect((await organization()).closesAt).toBeNull();
    expect(await copy(freeId)).toMatchObject({ expiresAt: ownDeadline, cappedByClosure: false });
    expect(await ctx.app.get(OrganizationClosuresRepository).view(ids.coowner, orgId)).toMatchObject({
      state: 'SCHEDULED',
      closesAt: null,
      paused: true,
    });
    const me = (await ctx.http().get('/v1/console/me').set('Authorization', auth('developer'))).body;
    expect(me.suspendedOrganizations[0].scheduledClosure).toEqual({ closesAt: null, paused: true });
    // Long past the date, a suspended organization is not archived.
    expect(await worker().pollOnce(new Date(scheduledFor + 10 * DAY_MS))).toBe(0);
    expect((await organization()).status).toBe('SUSPENDED');
    // Suspended for ten days: reinstated, the date moves ten days later, and copies are capped at it.
    const [request] = await ctx.db
      .select({ payload: schema.organizationChangeRequests.payload })
      .from(schema.organizationChangeRequests)
      .where(eq(schema.organizationChangeRequests.id, asked.id));
    await ctx.db
      .update(schema.organizationChangeRequests)
      .set({
        payload: {
          ...(request.payload as Record<string, unknown>),
          pausedAt: new Date(Date.now() - 10 * DAY_MS).toISOString(),
        },
      })
      .where(eq(schema.organizationChangeRequests.id, asked.id));
    await ctx
      .http()
      .post(`/v1/platform/organizations/${orgId}/reinstate`)
      .set('Authorization', auth('admin'))
      .send({ reason: 'Checked, all fine' })
      .expect(201);
    const org = await organization();
    expect(org.status).toBe('ACTIVE');
    expect(Math.abs(org.closesAt!.getTime() - (scheduledFor + 10 * DAY_MS))).toBeLessThan(60_000);
    expect(await copy(freeId)).toMatchObject({ expiresAt: org.closesAt, cappedByClosure: true });
  });

  it('runs one refund pass of a closing at a time: another worker skips it', async () => {
    const asked = (await ask().expect(201)).body as { id: string };
    await approve(asked.id).expect(201);
    const closures = ctx.app.get(OrganizationClosuresRepository);
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => (release = resolve));
    const empty = { endedVouchers: 0, refundedCopies: 0, failedToEnd: [], notRefunded: [] };
    const first = closures.refundPass(asked.id, new Date(), null, async () => {
      await held;
      return empty;
    });
    // Give the first pass time to take the lock.
    await new Promise((resolve) => setTimeout(resolve, 200));
    await expect(closures.refundPass(asked.id, new Date(), null, async () => empty)).resolves.toBeNull();
    release();
    await expect(first).resolves.toMatchObject({ done: true });
  });
});
