import { randomUUID } from 'node:crypto';
import { UnauthorizedException } from '@nestjs/common';
import { count, eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { signCustomerToken } from '#domain/identity/customer-token.js';
import { MEMBER_PORTAL_AUDIENCE, signMemberPortalToken } from '#domain/identity/member-portal-token.js';
import { VOUCHER_CLAIM_RESERVE_COMMAND_TYPE } from '#infra/db/repositories/credits.repository.js';
import { VOUCHER_USE_COMMAND_TYPE } from '#infra/db/repositories/rewards.repository.js';
import { createTestApp, fakeChainAdapters } from '../support/app.js';
import { customerToken } from '../support/customer.js';
import {
  insertLoyaltyTransaction,
  resetDb,
  schema,
  seedCredential,
  seedMember,
  seedOrganization,
  seedProgram,
  setOwnership,
} from '../support/db.js';

/**
 * The member portal's high-risk rules (`planning/2026-12-08_member-portal.md` §4, §9 and its
 * answered questions): a member sees only their own data, shops never read the portal, nothing
 * beyond the plan leaves, and the portal never enrolls anyone.
 */

const PORTAL = 'https://me.octap.test';
const PHONE = '+84912345678';
const DAY = 24 * 60 * 60 * 1000;
const portalKey = () => Buffer.from(process.env.MEMBER_PORTAL_TOKEN_SIGNING_KEY!, 'base64');
const portalToken = (endUserId: string) => signMemberPortalToken(portalKey(), endUserId);
const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });

const CONSOLE_ACTORS = ['owner'] as const;
const google = {
  verify: async (token: string) => {
    if (!(CONSOLE_ACTORS as readonly string[]).includes(token)) throw new UnauthorizedException();
    return { subject: token, email: `${token}@example.com`, fullName: token, avatarUrl: null, expiresAt: 0 };
  },
  verifyCustomer: vi.fn(async () => ({
    subject: 'sub',
    nonce: 'none',
    expiresAt: 0,
    email: 'lan@example.com',
    fullName: 'Lan',
    avatarUrl: null,
  })),
};

let ctx: Awaited<ReturnType<typeof createTestApp>>;
const adapters = fakeChainAdapters();

/** Two shops, members A and B at both, each with points, an order, an expiring bucket and a voucher. */
async function world() {
  const shopOne = await seedOrganization(ctx.db, { name: 'Sáng Coffee', signInOrigins: ['https://sang.example'] });
  const shopTwo = await seedOrganization(ctx.db, { name: 'Bean Shop', signInOrigins: [] });
  await seedProgram(ctx.db, shopOne.id, { pointValueVnd: 1000 });
  await seedProgram(ctx.db, shopTwo.id);
  const a = await seedMember(ctx.db, shopOne.id, { suiAddress: '0xzklogin' });
  const b = await seedMember(ctx.db, shopOne.id);
  await ctx.db.update(schema.customers).set({ email: 'lan@example.com' }).where(eq(schema.customers.id, a.endUser.id));
  const [aTwo] = await ctx.db
    .insert(schema.organizationCustomers)
    .values({
      organizationId: shopTwo.id,
      customerId: a.endUser.id,
      metadata: { note: 'vip' },
    })
    .returning();
  const [bTwo] = await ctx.db
    .insert(schema.organizationCustomers)
    .values({ organizationId: shopTwo.id, customerId: b.endUser.id })
    .returning();
  // Lan gave Sáng Coffee her name and number; Bean Shop has neither.
  await ctx.db
    .update(schema.organizationCustomers)
    .set({ displayName: 'Lan', phoneNumber: PHONE, phoneVerifiedAt: new Date(), infoConsentAt: new Date() })
    .where(eq(schema.organizationCustomers.id, a.memberId));

  const memberships = { aOne: a.memberId, aTwo: aTwo.id, bOne: b.memberId, bTwo: bTwo.id };
  const orgOf = { aOne: shopOne.id, aTwo: shopTwo.id, bOne: shopOne.id, bTwo: shopTwo.id };
  for (const [key, membershipId] of Object.entries(memberships) as [keyof typeof memberships, string][]) {
    const ownership = await setOwnership(ctx.db, membershipId, {
      suiCreditAccountId: `0xaccount-${key}`,
      confirmedBalance: key.startsWith('a') ? 1240 : 999,
      pendingEarn: 40,
    });
    const earn = await insertLoyaltyTransaction(ctx.db, {
      organizationId: orgOf[key],
      organizationCustomerId: membershipId,
      transactionType: 'EARN',
      status: 'CONFIRMED',
      pointsAmount: 400,
      purchaseAmount: 400_000,
      receiptReference: `ORDER-${key}`,
      idempotencyKey: `earn-${key}`,
    } as typeof schema.loyaltyTransactions.$inferInsert);
    await ctx.db.insert(schema.creditBuckets).values({
      creditOwnershipId: ownership.id,
      earnTransactionId: earn.id,
      amount: 400,
      remaining: 120,
      expiresAtMs: Date.now() + 10 * DAY,
    });
  }
  const [voucher] = await ctx.db
    .insert(schema.vouchers)
    .values({ organizationId: shopOne.id, title: 'Free drink', code: 'SANG20' } as typeof schema.vouchers.$inferInsert)
    .returning();
  const [aVoucher, bVoucher] = await ctx.db
    .insert(schema.voucherOwnerships)
    .values([
      { voucherId: voucher.id, organizationCustomerId: a.memberId, serialCode: 'SANG20-AAAAAAAAAAAAAAAA' },
      { voucherId: voucher.id, organizationCustomerId: b.memberId, serialCode: 'SANG20-BBBBBBBBBBBBBBBB' },
    ] as (typeof schema.voucherOwnerships.$inferInsert)[])
    .returning();
  return { shopOne, shopTwo, a: a.endUser, b: b.endUser, memberships, aVoucher, bVoucher };
}

let w: Awaited<ReturnType<typeof world>>;
const me = (path: string, endUserId = w.a.id) =>
  ctx
    .http()
    .get(`/v1/me${path}`)
    .set(bearer(portalToken(endUserId)));

beforeAll(async () => {
  ctx = await createTestApp(adapters, google);
});
beforeEach(async () => {
  await resetDb(ctx.db);
  w = await world();
});
afterAll(async () => {
  await ctx.close();
});

const NOT_FOUND = (res: { status: number; body: unknown }) => {
  expect(res.status).toBe(404);
  return res.body;
};

describe('member A never sees member B', () => {
  it("lists only A's memberships, with A's own balance, even at a shop B also belongs to", async () => {
    const { programs } = (await me('/programs').expect(200)).body;
    expect(programs.map((p: { membershipId: string }) => p.membershipId).sort()).toEqual(
      [w.memberships.aOne, w.memberships.aTwo].sort(),
    );
    for (const program of programs) expect(program.points).toBe(1240);
    // Each shop's own point value ("1 point = X ₫ off"), never added up across shops.
    expect(
      Object.fromEntries(
        programs.map((p: { shop: { name: string }; pointValueVnd: number }) => [p.shop.name, p.pointValueVnd]),
      ),
    ).toEqual({ 'Sáng Coffee': 1000, 'Bean Shop': 1 });
    // B's balance as a value anywhere: a random id may contain the digits 999.
    expect(JSON.stringify(programs)).not.toMatch(/[:[,]999[,\]}]/);
  });

  it("gives each of A's shops A's own public-record account, and never B's, on any route", async () => {
    const { programs } = (await me('/programs').expect(200)).body;
    expect(
      Object.fromEntries(
        programs.map((p: { membershipId: string; chain: { network: string; creditAccountId: string | null } }) => [
          p.membershipId,
          p.chain,
        ]),
      ),
    ).toEqual({
      [w.memberships.aOne]: { network: 'testnet', creditAccountId: '0xaccount-aOne' },
      [w.memberships.aTwo]: { network: 'testnet', creditAccountId: '0xaccount-aTwo' },
    });
    for (const path of ['', '/programs', `/programs/${w.memberships.aOne}/activity`, '/vouchers']) {
      const text = JSON.stringify((await me(path).expect(200)).body);
      for (const other of ['0xaccount-bOne', '0xaccount-bTwo'])
        expect(text, `${path} leaks ${other}`).not.toContain(other);
    }
    // B, at the very same shops, gets only B's own accounts.
    const forB = (await me('/programs', w.b.id).expect(200)).body.programs;
    expect(forB.map((p: { chain: { creditAccountId: string } }) => p.chain.creditAccountId).sort()).toEqual([
      '0xaccount-bOne',
      '0xaccount-bTwo',
    ]);
  });

  it("answers B's membership and an unknown one with the same 404", async () => {
    const forB = NOT_FOUND(await me(`/programs/${w.memberships.bOne}/activity`));
    const unknown = NOT_FOUND(await me(`/programs/${randomUUID()}/activity`));
    expect(forB).toEqual(unknown);
    expect([400, 404]).toContain((await me('/programs/not-a-uuid/activity')).status);
    expect([400, 404]).toContain((await me('/programs/..%2F..%2Fvouchers/activity')).status);
  });

  it("lists only A's vouchers, ignoring any id slipped in the query or a header", async () => {
    const plain = (await me('/vouchers').expect(200)).body;
    const tricked = (
      await me(`/vouchers?endUserId=${w.b.id}&membershipId=${w.memberships.bOne}&organizationId=${w.shopOne.id}`)
        .set('X-End-User-Id', w.b.id)
        .expect(200)
    ).body;
    expect(tricked).toEqual(plain);
    expect(plain.vouchers.map((v: { serialCode: string }) => v.serialCode)).toEqual(['SANG20-AAAAAAAAAAAAAAAA']);
  });

  it("returns A's own profile", async () => {
    expect((await me('').expect(200)).body).toMatchObject({ displayName: 'Lan', phoneNumber: PHONE });
    expect((await me('', w.b.id).expect(200)).body.displayName).not.toBe('Lan');
  });

  it("refuses to stop B's phone sharing, and changes nothing for anyone", async () => {
    await ctx.db
      .update(schema.organizationCustomers)
      .set({ phoneNumber: '+84900000002' })
      .where(eq(schema.organizationCustomers.id, w.memberships.bOne));
    NOT_FOUND(
      await ctx
        .http()
        .delete(`/v1/me/programs/${w.memberships.bOne}/phone-sharing`)
        .set(bearer(portalToken(w.a.id))),
    );
    const rows = await ctx.db.select().from(schema.organizationCustomers);
    expect(rows.find((row) => row.id === w.memberships.bOne)!.phoneNumber).toBe('+84900000002');
    expect(rows.find((row) => row.id === w.memberships.aOne)!.phoneNumber).toBe(PHONE);
    expect(await ctx.db.select().from(schema.auditLog)).toEqual([]);
  });

  it("refuses to change B's offers, and changes nothing for anyone", async () => {
    await ctx.db.update(schema.organizations).set({ signInProfileFields: ['MARKETING_EMAIL'] });
    NOT_FOUND(
      await ctx
        .http()
        .put(`/v1/me/programs/${w.memberships.bOne}/marketing`)
        .set(bearer(portalToken(w.a.id)))
        .send({ channel: 'EMAIL', consent: true }),
    );
    const rows = await ctx.db.select().from(schema.organizationCustomers);
    expect(rows.every((row) => row.emailMarketingConsentAt === null)).toBe(true);
    expect(await ctx.db.select().from(schema.auditLog)).toEqual([]);
  });

  it('refuses a token for an end user that no longer exists', async () => {
    await me('', randomUUID()).expect(401);
  });

  it("never lets a cursor from B's history read B's lines in A's session", async () => {
    const res = await me(`/programs/${w.memberships.aOne}/activity?before=${randomUUID()}`);
    expect([200, 400]).toContain(res.status);
    if (res.status === 200) expect(JSON.stringify(res.body)).not.toContain('ORDER-b');
  });

  it('is never cached by a shared cache', async () => {
    for (const path of ['', '/programs', '/vouchers'])
      expect((await me(path).expect(200)).headers['cache-control']).toContain('no-store');
  });
});

describe('shops never read the portal', () => {
  const routes = () =>
    [
      ['get', '/v1/me'],
      ['get', '/v1/me/programs'],
      ['get', `/v1/me/programs/${w.memberships.aOne}/activity`],
      ['get', '/v1/me/vouchers'],
      ['delete', `/v1/me/programs/${w.memberships.aOne}/phone-sharing`],
      ['put', `/v1/me/programs/${w.memberships.aOne}/marketing`],
    ] as const;

  it('refuses a console session, an API key, a customer token and no token on every portal route', async () => {
    await ctx.http().post('/v1/console/auth/google').send({ idToken: 'owner' }).expect(201);
    const { rawKey } = await seedCredential(ctx.db, w.shopOne.id);
    const customer = customerToken(w.shopOne.id, { endUserId: w.a.id, memberId: w.memberships.aOne });
    for (const [method, path] of routes()) {
      for (const headers of [
        bearer('owner'),
        { 'x-api-key': rawKey },
        bearer(rawKey),
        bearer(customer),
        {},
        { Authorization: 'Bearer ' },
        { Authorization: `Basic ${portalToken(w.a.id)}` },
      ])
        expect([401, 403], `${method} ${path} with ${JSON.stringify(headers)}`).toContain(
          (await ctx.http()[method](path).set(headers)).status,
        );
    }
  });

  it('refuses portal-audience tokens signed with another key, and portal-key tokens of another type', async () => {
    const customerKey = Buffer.from(process.env.CUSTOMER_TOKEN_SIGNING_KEY!, 'base64');
    await me('')
      .set(bearer(signMemberPortalToken(customerKey, w.a.id)))
      .expect(401);
    const now = Math.floor(Date.now() / 1000);
    const wrongType = signCustomerToken(portalKey(), {
      aud: MEMBER_PORTAL_AUDIENCE,
      sub: w.a.id,
      mid: w.memberships.aOne,
      adr: '0x1',
      iat: now,
      exp: now + 600,
    });
    await ctx.http().get('/v1/me').set(bearer(wrongType)).expect(401);
  });

  it('refuses a portal token on customer and shop routes', async () => {
    const token = portalToken(w.a.id);
    for (const [method, path] of [
      ['get', `/v1/console/organizations/${w.shopOne.id}/members`],
      ['get', `/v1/members/${w.memberships.aOne}`],
    ] as const)
      expect([401, 403], `${method} ${path}`).toContain((await ctx.http()[method](path).set(bearer(token))).status);
    // The customer's own routes take the customer token in the body: a portal session is not one.
    const mine = await ctx.http().post('/v1/membership/me').send({ customerToken: token });
    expect([400, 401, 403]).toContain(mine.status);
  });

  it('leaves no trace a shop can read when a member browses: no event, no audit row, no request log', async () => {
    for (const path of ['', '/programs', `/programs/${w.memberships.aOne}/activity`, '/vouchers'])
      await me(path).expect(200);
    await new Promise((settle) => setTimeout(settle, 200));
    for (const shop of [w.shopOne, w.shopTwo]) {
      const [events] = await ctx.db
        .select({ n: count() })
        .from(schema.organizationEvents)
        .where(eq(schema.organizationEvents.organizationId, shop.id));
      expect(events.n).toBe(0);
      const [audits] = await ctx.db
        .select({ n: count() })
        .from(schema.auditLog)
        .where(eq(schema.auditLog.organizationId, shop.id));
      expect(audits.n).toBe(0);
      const [logs] = await ctx.db
        .select({ n: count() })
        .from(schema.apiRequestLogs)
        .where(eq(schema.apiRequestLogs.organizationId, shop.id));
      expect(logs.n).toBe(0);
    }
  });

  it('stopping sharing hides the number from that shop only, tells its Owner in the audit log, and emits no event', async () => {
    await ctx
      .http()
      .delete(`/v1/me/programs/${w.memberships.aOne}/phone-sharing`)
      .set(bearer(portalToken(w.a.id)))
      .expect(200);
    const [row] = await ctx.db
      .select()
      .from(schema.organizationCustomers)
      .where(eq(schema.organizationCustomers.id, w.memberships.aOne));
    expect(row).toMatchObject({ phoneNumber: null, phoneVerifiedAt: null });
    const audits = await ctx.db.select().from(schema.auditLog);
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      organizationId: w.shopOne.id,
      actorType: 'MEMBER',
      actorId: w.memberships.aOne,
      targetId: w.memberships.aOne,
    });
    expect(JSON.stringify(audits[0])).not.toContain(PHONE);
    const [events] = await ctx.db.select({ n: count() }).from(schema.organizationEvents);
    expect(events.n).toBe(0);

    // Again: nothing more changes, and no second row.
    await ctx
      .http()
      .delete(`/v1/me/programs/${w.memberships.aOne}/phone-sharing`)
      .set(bearer(portalToken(w.a.id)))
      .expect(200);
    expect(await ctx.db.select().from(schema.auditLog)).toHaveLength(1);
    // Points, vouchers and the other shop are untouched.
    const ownership = await ctx.db
      .select()
      .from(schema.creditOwnerships)
      .where(eq(schema.creditOwnerships.organizationCustomerId, w.memberships.aOne));
    expect(ownership[0].confirmedBalance).toBe(1240);
  });
});

describe('nothing beyond the plan leaves, and nobody is enrolled', () => {
  it('never adds points up across shops, nor sends metadata, external ids or another member', async () => {
    for (const path of ['', '/programs', `/programs/${w.memberships.aTwo}/activity`, '/vouchers']) {
      const text = JSON.stringify((await me(path).expect(200)).body);
      for (const banned of ['2480', 'total', 'metadata', 'externalMemberId', 'vip', w.b.id, 'organizationId'])
        expect(text, `${path} leaks ${banned}`).not.toContain(banned);
    }
  });

  it('lists only points ending within 30 days, and no shop link for a closed shop', async () => {
    const ownership = await ctx.db
      .select()
      .from(schema.creditOwnerships)
      .where(eq(schema.creditOwnerships.organizationCustomerId, w.memberships.aOne));
    const later = await insertLoyaltyTransaction(ctx.db, {
      organizationId: w.shopOne.id,
      organizationCustomerId: w.memberships.aOne,
      transactionType: 'EARN',
      status: 'CONFIRMED',
      pointsAmount: 50,
      idempotencyKey: 'later',
    } as typeof schema.loyaltyTransactions.$inferInsert);
    await ctx.db.insert(schema.creditBuckets).values({
      creditOwnershipId: ownership[0].id,
      earnTransactionId: later.id,
      amount: 50,
      remaining: 50,
      expiresAtMs: Date.now() + 60 * DAY,
    });
    await ctx.db
      .update(schema.organizations)
      .set({ status: 'SUSPENDED' })
      .where(eq(schema.organizations.id, w.shopTwo.id));
    const { programs } = (await me('/programs').expect(200)).body;
    const one = programs.find((p: { membershipId: string }) => p.membershipId === w.memberships.aOne);
    expect(one.expiring).toEqual([{ points: 120, expiresAt: expect.any(String) }]);
    expect(one.shop).toMatchObject({ status: 'ACTIVE', websiteUrl: 'https://sang.example' });
    const two = programs.find((p: { membershipId: string }) => p.membershipId === w.memberships.aTwo);
    // Suspended by OctaP: paused, its points kept and still shown (OCT-439 D6).
    expect(two.shop).toMatchObject({ status: 'PAUSED', websiteUrl: null });
    expect(two.points).toBeGreaterThan(0);
    await ctx.db
      .update(schema.organizations)
      .set({ status: 'ARCHIVED' })
      .where(eq(schema.organizations.id, w.shopTwo.id));
    const archived = (await me('/programs').expect(200)).body.programs.find(
      (p: { membershipId: string }) => p.membershipId === w.memberships.aTwo,
    );
    expect(archived.shop).toMatchObject({ status: 'CLOSED', websiteUrl: null });
  });

  it("shows the shop's order number on a purchase only: never a reversal's reason or an internal reference", async () => {
    const line = (values: Partial<typeof schema.loyaltyTransactions.$inferInsert>) =>
      insertLoyaltyTransaction(ctx.db, {
        organizationId: w.shopOne.id,
        organizationCustomerId: w.memberships.aOne,
        status: 'CONFIRMED',
        pointsAmount: 10,
        idempotencyKey: `line-${randomUUID()}`,
        ...values,
      } as typeof schema.loyaltyTransactions.$inferInsert);
    const earn = await line({ transactionType: 'EARN', purchaseAmount: 10_000, receiptReference: 'A-1029' });
    await line({
      transactionType: 'REVERSAL',
      receiptReference: 'customer was rude, undo',
      reversesTransactionId: earn.id,
    });
    await line({ transactionType: 'REDEEM', receiptReference: `pos-redeem-${randomUUID()}:${'a'.repeat(64)}` });
    await line({ transactionType: 'REDEEM', receiptReference: `voucher-claim-${randomUUID()}` });
    await line({ transactionType: 'ADJUSTMENT', receiptReference: 'staff note' });

    const { items } = (await me(`/programs/${w.memberships.aOne}/activity`).expect(200)).body;
    const text = JSON.stringify(items);
    for (const leaked of ['customer was rude', 'pos-redeem-', 'voucher-claim-', 'staff note'])
      expect(text).not.toContain(leaked);
    expect(
      items
        .filter((item: { orderReference: string | null }) => item.orderReference)
        .map((item: { orderReference: string }) => item.orderReference)
        .sort(),
    ).toEqual(['A-1029', 'ORDER-aOne']);
  });

  it('shows each shop’s rules in force and the change it announced, with its date', async () => {
    const DAY = 24 * 60 * 60 * 1000;
    const effectiveAt = new Date(Date.now() + 14 * DAY);
    // The shop's set-up wrote its own first version: these replace it.
    await ctx.db.delete(schema.programRuleChanges).where(eq(schema.programRuleChanges.organizationId, w.shopOne.id));
    await ctx.db.insert(schema.programRuleChanges).values([
      {
        organizationId: w.shopOne.id,
        version: 1,
        change: 'SET_UP',
        earnBps: 500,
        pointValueVnd: 100,
        expiryMs: 12 * 30 * DAY,
        noticeDays: 14,
        favourable: true,
        effectiveAt: new Date(Date.now() - 30 * DAY),
        announcedAt: new Date(Date.now() - 30 * DAY),
        status: 'APPLIED',
      },
      {
        organizationId: w.shopOne.id,
        version: 2,
        change: 'POINT_VALUE',
        pointValueVnd: 80,
        favourable: false,
        effectiveAt,
        status: 'SCHEDULED',
      },
    ] as (typeof schema.programRuleChanges.$inferInsert)[]);

    const { programs } = (await me('/programs').expect(200)).body;
    const one = programs.find((program: { membershipId: string }) => program.membershipId === w.memberships.aOne);
    expect(one.rules).toEqual({
      current: expect.objectContaining({ earnBps: 500, pointValueVnd: 100 }),
      upcoming: [expect.objectContaining({ earnBps: 500, pointValueVnd: 80, effectiveAt: effectiveAt.toISOString() })],
    });
    // The other shop shows its own rules, with nothing announced.
    const two = programs.find((program: { membershipId: string }) => program.membershipId === w.memberships.aTwo);
    expect(two.rules).toMatchObject({ current: expect.any(Object), upcoming: [] });
  });

  it('tells the member why the shop reversed a purchase, only for a reason they may read, never the note', async () => {
    const reversal = (metadata: Record<string, unknown> | null) =>
      insertLoyaltyTransaction(ctx.db, {
        organizationId: w.shopOne.id,
        organizationCustomerId: w.memberships.aOne,
        transactionType: 'REVERSAL',
        status: 'CONFIRMED',
        pointsAmount: 10,
        idempotencyKey: `reversal-${randomUUID()}`,
        metadata,
      } as typeof schema.loyaltyTransactions.$inferInsert);
    await reversal({ reversedTransactionType: 'EARN', reasonCode: 'CUSTOMER_RETURN', note: 'size too small' });
    await reversal({ reversedTransactionType: 'EARN', reasonCode: 'OTHER', note: 'asked by the manager' });
    await reversal({ reversedTransactionType: 'EARN' });

    const { items } = (await me(`/programs/${w.memberships.aOne}/activity`).expect(200)).body;
    const reasons = items
      .filter((item: { reversalReason?: string | null }) => item.reversalReason !== null)
      .map((item: { reversalReason: string }) => item.reversalReason);
    expect(reasons).toEqual(['CUSTOMER_RETURN']);
    const text = JSON.stringify(items);
    for (const leaked of ['size too small', 'asked by the manager', 'OTHER']) expect(text).not.toContain(leaked);
  });

  it("links a shop's real website: never a local one, nor one another shop also lists", async () => {
    const setOrigins = (id: string, signInOrigins: string[]) =>
      ctx.db.update(schema.organizations).set({ signInOrigins }).where(eq(schema.organizations.id, id));
    const website = async () =>
      (await me('/programs').expect(200)).body.programs.find(
        (p: { membershipId: string }) => p.membershipId === w.memberships.aOne,
      ).shop.websiteUrl;

    await setOrigins(w.shopOne.id, ['http://localhost:3000', 'http://127.0.0.1:5173', 'https://sang.example']);
    expect(await website()).toBe('https://sang.example');

    await setOrigins(w.shopOne.id, ['http://localhost:3000']);
    expect(await website()).toBeNull();

    // Old data from before one website per organization: shared, so it names neither shop.
    await setOrigins(w.shopOne.id, ['https://shared.example', 'https://sang.example']);
    await setOrigins(w.shopTwo.id, ['https://shared.example']);
    expect(await website()).toBe('https://sang.example');

    // An archived organization's websites are free again (T4): the one left listing it is named.
    await ctx.db
      .update(schema.organizations)
      .set({ status: 'ARCHIVED' })
      .where(eq(schema.organizations.id, w.shopTwo.id));
    expect(await website()).toBe('https://shared.example');
  });

  it('says a voucher is still being issued, or that its use is on its way, as the chain has not caught up', async () => {
    const [claim] = await ctx.db
      .insert(schema.operations)
      .values({
        tenantId: w.shopOne.id,
        idempotencyKey: `claim-${randomUUID()}`,
        commandType: VOUCHER_CLAIM_RESERVE_COMMAND_TYPE,
        status: 'PENDING',
      })
      .returning();
    await ctx.db
      .update(schema.voucherOwnerships)
      .set({ status: 'RESERVED', pendingOperationId: claim.id })
      .where(eq(schema.voucherOwnerships.id, w.aVoucher.id));
    const status = async () =>
      (await me('/vouchers').expect(200)).body.vouchers.find(
        (v: { serialCode: string }) => v.serialCode === w.aVoucher.serialCode,
      ).status;
    expect(await status()).toBe('ISSUING');
    expect(
      (await ctx.http().get(`/v1/public/receipts/vouchers/${w.aVoucher.serialCode}`).expect(200)).body.voucher.status,
    ).toBe('ISSUING');

    const [use] = await ctx.db
      .insert(schema.operations)
      .values({
        tenantId: w.shopOne.id,
        idempotencyKey: `use-${randomUUID()}`,
        commandType: VOUCHER_USE_COMMAND_TYPE,
        status: 'PENDING',
        payload: { voucherOwnershipId: w.aVoucher.id, organizationEndUserId: w.memberships.aOne },
      })
      .returning();
    await ctx.db
      .update(schema.voucherOwnerships)
      .set({ status: 'AVAILABLE', pendingOperationId: use.id })
      .where(eq(schema.voucherOwnerships.id, w.aVoucher.id));
    expect(await status()).toBe('IN_USE');
    const receipt = (await ctx.http().get(`/v1/public/receipts/vouchers/${w.aVoucher.serialCode}`).expect(200)).body;
    expect(receipt.voucher.status).toBe('IN_USE');
    expect(receipt.steps.map((step: { kind: string }) => step.kind)).toContain('VOUCHER_USED');

    await ctx.db
      .update(schema.voucherOwnerships)
      .set({ pendingOperationId: null })
      .where(eq(schema.voucherOwnerships.id, w.aVoucher.id));
    expect(await status()).toBe('AVAILABLE');
  });

  // P5 (decided 2026-12-09): a purchase too small to earn a point gave the customer nothing.
  it('leaves a purchase that earned 0 points out of the history, and keeps paging past it', async () => {
    const before = (await me(`/programs/${w.memberships.aOne}/activity`).expect(200)).body.items.length;
    await insertLoyaltyTransaction(ctx.db, {
      organizationId: w.shopOne.id,
      organizationCustomerId: w.memberships.aOne,
      transactionType: 'EARN',
      status: 'CONFIRMED',
      pointsAmount: 0,
      purchaseAmount: 500,
      receiptReference: 'ORDER-tiny',
      idempotencyKey: 'tiny',
    } as typeof schema.loyaltyTransactions.$inferInsert);
    const { items } = (await me(`/programs/${w.memberships.aOne}/activity`).expect(200)).body;
    expect(items).toHaveLength(before);
    expect(JSON.stringify(items)).not.toContain('ORDER-tiny');
    // Page by page, it never shows up either.
    const first = (await me(`/programs/${w.memberships.aOne}/activity?limit=1`).expect(200)).body;
    expect(first.items).toHaveLength(1);
    expect(first.items[0].points).not.toBe(0);
  });

  it('shows an earn waiting for the shop to top up as pending, never as failed', async () => {
    await insertLoyaltyTransaction(ctx.db, {
      organizationId: w.shopOne.id,
      organizationCustomerId: w.memberships.aOne,
      transactionType: 'EARN',
      status: 'AWAITING_BUDGET',
      // Until confirmed, an earn's points hold its estimate.
      pointsAmount: 700,
      purchaseAmount: 70_000,
      receiptReference: 'ORDER-waits',
      idempotencyKey: 'waits-for-budget',
    } as typeof schema.loyaltyTransactions.$inferInsert);
    const { items } = (await me(`/programs/${w.memberships.aOne}/activity`).expect(200)).body;
    const line = items.find((item: { orderReference: string | null }) => item.orderReference === 'ORDER-waits');
    expect(line).toMatchObject({ awaitingBudget: true, ledger: { status: 'PENDING' } });
    // Every other line leaves the flag out.
    expect(items.filter((item: { awaitingBudget?: true }) => item.awaitingBudget)).toHaveLength(1);
  });

  it('offers no way to earn, spend, claim or enrol through the portal', async () => {
    const token = portalToken(w.a.id);
    for (const [method, path] of [
      ['post', '/v1/me/programs'],
      ['post', `/v1/me/programs/${w.memberships.aOne}/activity`],
      ['post', '/v1/me/vouchers'],
      ['patch', '/v1/me'],
      ['delete', `/v1/me/programs/${w.memberships.aOne}`],
    ] as const)
      expect([404, 405], `${method} ${path}`).toContain((await ctx.http()[method](path).set(bearer(token))).status);
  });
});

describe('signing in to the portal', () => {
  const page = (origin?: string) =>
    ctx
      .http()
      .get('/v1/identity/portal/sign-in')
      .query(origin === undefined ? {} : { origin });
  const config = (html: string) =>
    JSON.parse(/<script id="config" type="application\/json">(.*?)<\/script>/.exec(html)![1]) as {
      requestId: string;
      nonce: string;
      origin: string;
    };
  async function signIn(address: string) {
    const { requestId, nonce } = config((await page(PORTAL).expect(200)).text);
    google.verifyCustomer.mockResolvedValueOnce({ ...(await google.verifyCustomer()), nonce });
    adapters.enoki.resolveZkLoginAddress.mockResolvedValueOnce({ address, publicKey: 'pk', salt: 'salt' });
    return ctx.http().post('/v1/identity/portal/sign-in/complete').send({ requestId, credential: 'google-jwt' });
  }

  it('starts only for an allowed portal origin, never for a look-alike or a shop origin', async () => {
    expect(config((await page(PORTAL).expect(200)).text).origin).toBe(PORTAL);
    for (const origin of [
      undefined,
      '',
      'https://evil.example',
      `${PORTAL}.evil.example`,
      PORTAL.replace('https', 'http'),
      `${PORTAL}:8443`,
      'https://user@me.octap.test.evil.example',
      'https://sang.example',
    ]) {
      const res = await page(origin);
      expect(res.status, String(origin)).toBeGreaterThanOrEqual(400);
      expect(res.text).not.toContain('"requestId"');
    }
  });

  it('signs a member in for at most an hour, as the end user their Google address belongs to', async () => {
    const res = await signIn('0xzklogin');
    expect(res.status).toBe(200);
    const claims = JSON.parse(Buffer.from(res.body.token.split('.')[1], 'base64url').toString());
    expect(claims).toMatchObject({ aud: MEMBER_PORTAL_AUDIENCE, sub: w.a.id });
    expect(claims.exp - claims.iat).toBeLessThanOrEqual(3600);
    await ctx.http().get('/v1/me').set(bearer(res.body.token)).expect(200);
  });

  it('creates nobody and no membership for someone who is a member nowhere', async () => {
    const before = await Promise.all([
      ctx.db.select({ n: count() }).from(schema.customers),
      ctx.db.select({ n: count() }).from(schema.organizationCustomers),
    ]);
    const res = await signIn('0xnobody');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ token: null, expiresAt: null });
    const after = await Promise.all([
      ctx.db.select({ n: count() }).from(schema.customers),
      ctx.db.select({ n: count() }).from(schema.organizationCustomers),
    ]);
    expect(after).toEqual(before);
  });

  it('uses a request once, and refuses a Google sign-in made for another request', async () => {
    const { requestId } = config((await page(PORTAL).expect(200)).text);
    google.verifyCustomer.mockResolvedValueOnce({ ...(await google.verifyCustomer()), nonce: 'other' });
    await ctx.http().post('/v1/identity/portal/sign-in/complete').send({ requestId, credential: 'jwt' }).expect(401);
    await ctx.http().post('/v1/identity/portal/sign-in/complete').send({ requestId, credential: 'jwt' }).expect(401);
  });

  it('refuses tokens that expired, or that live longer than an hour', async () => {
    const now = Date.now();
    await me('')
      .set(bearer(signMemberPortalToken(portalKey(), w.a.id, now - 2 * 3600 * 1000)))
      .expect(401);
    const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
    const { createHmac } = await import('node:crypto');
    const iat = Math.floor(now / 1000);
    const payload = Buffer.from(
      JSON.stringify({
        iss: 'octap',
        typ: 'octap-member-portal',
        aud: MEMBER_PORTAL_AUDIENCE,
        sub: w.a.id,
        iat,
        exp: iat + 86400,
      }),
    ).toString('base64url');
    const signature = createHmac('sha256', portalKey()).update(`${header}.${payload}`).digest('base64url');
    await ctx
      .http()
      .get('/v1/me')
      .set(bearer(`${header}.${payload}.${signature}`))
      .expect(401);
  });
});

describe('offers from a shop, per channel', () => {
  const marketing = (membershipId: string, body: object) =>
    ctx
      .http()
      .put(`/v1/me/programs/${membershipId}/marketing`)
      .set(bearer(portalToken(w.a.id)))
      .send(body);
  const row = async () =>
    (
      await ctx.db
        .select()
        .from(schema.organizationCustomers)
        .where(eq(schema.organizationCustomers.id, w.memberships.aOne))
    )[0];
  const audits = () => ctx.db.select().from(schema.auditLog).orderBy(schema.auditLog.occurredAt);

  beforeEach(async () => {
    // Sáng Coffee asks about email and SMS; Lan agreed to email when she signed up there.
    await ctx.db
      .update(schema.organizations)
      .set({ signInProfileFields: ['DATE_OF_BIRTH', 'MARKETING_EMAIL', 'MARKETING_SMS'] })
      .where(eq(schema.organizations.id, w.shopOne.id));
    await ctx.db
      .update(schema.organizationCustomers)
      .set({ emailMarketingConsentAt: new Date() })
      .where(eq(schema.organizationCustomers.id, w.memberships.aOne));
  });

  it("shows each shop's channels and what the customer agreed to there", async () => {
    const { programs } = (await me('/programs').expect(200)).body as {
      programs: { membershipId: string; marketing: unknown }[];
    };
    const of = (id: string) => programs.find((program) => program.membershipId === id)!.marketing;
    expect(of(w.memberships.aOne)).toEqual({ email: true, sms: false, zalo: false, channels: ['EMAIL', 'SMS'] });
    expect(of(w.memberships.aTwo)).toEqual({ email: false, sms: false, zalo: false, channels: [] });
  });

  it('turns a channel on or off, tells the Owner in the audit log, and records a repeat once', async () => {
    const on = await marketing(w.memberships.aOne, { channel: 'SMS', consent: true }).expect(200);
    expect(on.body).toEqual({
      membershipId: w.memberships.aOne,
      marketing: { email: true, sms: true, zalo: false, channels: ['EMAIL', 'SMS'] },
    });
    expect((await row()).smsMarketingConsentAt).toEqual(expect.any(Date));
    await marketing(w.memberships.aOne, { channel: 'SMS', consent: true }).expect(200);

    await marketing(w.memberships.aOne, { channel: 'EMAIL', consent: false }).expect(200);
    expect(await row()).toMatchObject({ emailMarketingConsentAt: null, smsMarketingConsentAt: expect.any(Date) });

    expect(await audits()).toEqual([
      expect.objectContaining({
        organizationId: w.shopOne.id,
        actorType: 'MEMBER',
        actorId: w.memberships.aOne,
        action: 'member.marketing_consent_given',
        changes: { marketingSms: { from: false, to: true } },
      }),
      expect.objectContaining({
        action: 'member.marketing_consent_withdrawn',
        changes: { marketingEmail: { from: true, to: false } },
      }),
    ]);
    const [events] = await ctx.db.select({ n: count() }).from(schema.organizationEvents);
    expect(events.n).toBe(0);
  });

  it('turns on only a channel the shop asks about, and always lets the customer turn one off', async () => {
    expect((await marketing(w.memberships.aOne, { channel: 'ZALO', consent: true }).expect(400)).body.message).toMatch(
      /doesn't send offers on this channel/,
    );
    await marketing(w.memberships.aTwo, { channel: 'EMAIL', consent: true }).expect(400);
    // The shop stopped asking about email: the customer can still withdraw it.
    await ctx.db
      .update(schema.organizations)
      .set({ signInProfileFields: [] })
      .where(eq(schema.organizations.id, w.shopOne.id));
    await marketing(w.memberships.aOne, { channel: 'EMAIL', consent: false }).expect(200);
    expect((await row()).emailMarketingConsentAt).toBeNull();
  });

  it('refuses an unknown channel, a consent that is not true or false, and a made-up membership', async () => {
    await marketing(w.memberships.aOne, { channel: 'FAX', consent: true }).expect(400);
    await marketing(w.memberships.aOne, { channel: 'email', consent: true }).expect(400);
    await marketing(w.memberships.aOne, { channel: 'SMS', consent: 'yes' }).expect(400);
    await marketing(w.memberships.aOne, { channel: 'SMS' }).expect(400);
    await marketing('not-a-uuid', { channel: 'SMS', consent: true }).expect(404);
    await marketing(randomUUID(), { channel: 'SMS', consent: true }).expect(404);
    expect(await audits()).toEqual([]);
  });
});
