import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { UnauthorizedException } from '@nestjs/common';
import { and, eq, like } from 'drizzle-orm';
import { createTestApp } from '../support/app.js';
import { insertLoyaltyTransaction, resetDb, schema, seedMember, seedOrganization } from '../support/db.js';

const ACTORS = ['owner', 'developer', 'stranger'] as const;
type Actor = (typeof ACTORS)[number];
const DAY_MS = 24 * 60 * 60 * 1000;

/** The rows of a CSV answer, without the byte order mark: simple fields only (the tests use no quotes). */
const rowsOf = (text: string) =>
  text
    .replace(/^\uFEFF/, '')
    .split('\r\n')
    .filter(Boolean)
    .map((line) => line.split(','));

describe('CSV exports for the console and the assistant', () => {
  let ctx: Awaited<ReturnType<typeof createTestApp>>;
  let orgId: string;
  let alice: string;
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
  const download = (actor: Actor, file: string, query: Record<string, string> = {}) =>
    ctx.http().get(`/v1/console/organizations/${orgId}/exports/${file}`).query(query).set(as(actor)).buffer(true);
  const audits = () =>
    ctx.db
      .select()
      .from(schema.auditLog)
      .where(and(eq(schema.auditLog.organizationId, orgId), like(schema.auditLog.action, 'export.%')));

  beforeAll(async () => {
    ctx = await createTestApp(undefined, google);
  });
  afterAll(async () => {
    await ctx?.close();
  });
  afterEach(() => {
    delete process.env.PUBLIC_API_URL;
  });
  beforeEach(async () => {
    await resetDb(ctx.db);
    orgId = (await seedOrganization(ctx.db, { timeZone: 'Asia/Ho_Chi_Minh' })).id;
    const seeded = await seedMember(ctx.db, orgId);
    alice = seeded.memberId;
    await ctx.db
      .update(schema.customers)
      .set({ displayName: 'Alice Tran', email: 'alice@example.test', phoneNumber: '+84900000001' })
      .where(eq(schema.customers.id, seeded.endUser.id));
    // Text a merchant typed: a spreadsheet must not run it. Alice shared her number with this business.
    await ctx.db
      .update(schema.organizationCustomers)
      .set({ externalMemberId: '=HYPERLINK("http://x")', phoneConsentAt: new Date() })
      .where(eq(schema.organizationCustomers.id, alice));
    const ids = {} as Record<Actor, string>;
    for (const actor of ACTORS)
      ids[actor] = (await ctx.http().post('/v1/console/auth/google').send({ idToken: actor }).expect(201)).body.user.id;
    await ctx.db.insert(schema.organizationMemberships).values([
      { organizationId: orgId, systemUserId: ids.owner, role: 'OWNER' },
      { organizationId: orgId, systemUserId: ids.developer, role: 'BUSINESS_DEVELOPER' },
      { organizationId: orgId, systemUserId: ids.stranger, role: 'STAFF' },
    ]);
  });

  it('streams every transaction in order across pages, in the time zone, with formulas defused', async () => {
    // More than a page, all in the same millisecond: the cursor must not repeat or skip one.
    const at = new Date(Date.now() - DAY_MS);
    await ctx.db.insert(schema.loyaltyTransactions).values(
      Array.from({ length: 1005 }, (_, i) => ({
        organizationId: orgId,
        organizationCustomerId: alice,
        transactionType: i % 2 ? ('REDEEM' as const) : ('EARN' as const),
        pointsAmount: i,
        idempotencyKey: `bulk-${i}`,
        status: 'CONFIRMED' as const,
        createdAt: at,
      })),
    );
    const response = await download('developer', 'transactions.csv').expect(200);
    expect(response.headers['content-type']).toBe('text/csv; charset=utf-8');
    expect(response.headers['content-disposition']).toMatch(
      /^attachment; filename="octap-transactions-\d{4}-\d{2}-\d{2}\.csv"$/,
    );
    expect(response.headers['x-export-rows']).toBe('1005');
    expect(response.text.startsWith('\uFEFF')).toBe(true);
    const [header, ...rows] = rowsOf(response.text);
    expect(header).toEqual([
      'created_at',
      'transaction_id',
      'member_id',
      'pos_id',
      'type',
      'status',
      'points',
      'purchase_amount',
      'campaign_id',
      'reverses_transaction_id',
    ]);
    expect(rows).toHaveLength(1005);
    expect(new Set(rows.map((row) => row[1])).size).toBe(1005);
    expect(rows[0][0]).toMatch(/\+07:00$/);
    expect(response.text).toContain(`'=HYPERLINK(""http://x"")`);

    // Filtered: only redemptions.
    expect(rowsOf((await download('owner', 'transactions.csv', { type: 'REDEEM' }).expect(200)).text)).toHaveLength(
      503,
    );
    // Recorded, with the filters and the row count.
    const recorded = await audits();
    expect(recorded.map((row) => row.action)).toEqual(['export.transactions', 'export.transactions']);
    expect(recorded[1].changes).toMatchObject({ type: 'REDEEM', rows: 502 });
  });

  it('exports members with their contact details and lifetime points, for the Owner only', async () => {
    await insertLoyaltyTransaction(ctx.db, {
      organizationId: orgId,
      organizationCustomerId: alice,
      transactionType: 'EARN',
      pointsAmount: 120,
      idempotencyKey: 'earn',
      status: 'CONFIRMED',
    });
    // A member whose number this business may not see: they never shared it with it (OCT-424).
    const bob = await seedMember(ctx.db, orgId);
    await ctx.db
      .update(schema.customers)
      .set({ phoneNumber: '+84900000002', phoneVerifiedAt: new Date() })
      .where(eq(schema.customers.id, bob.endUser.id));
    await download('developer', 'members.csv').expect(403);
    const response = await download('owner', 'members.csv').expect(200);
    const [header, ...rows] = rowsOf(response.text);
    expect(header).toContain('email');
    expect(rows).toHaveLength(2);
    const row = rows.find((cells) => cells[0] === alice)!;
    expect(row.slice(2, 5)).toEqual(['Alice Tran', 'alice@example.test', "'+84900000001"]);
    expect(row[5]).toBe('');
    expect(row[9]).toBe('120');
    expect(rows.find((cells) => cells[0] === bob.memberId)!.slice(4, 6)).toEqual(['', '']);
    expect(response.text).not.toContain('+84900000002');
    await download('owner', 'members.csv', { from: new Date().toISOString() }).expect(400);
  });

  it('exports voucher claims, the daily program report and the audit log', async () => {
    const [voucher] = await ctx.db
      .insert(schema.vouchers)
      .values({ organizationId: orgId, code: 'COFFEE', title: 'Free coffee' })
      .returning();
    await ctx.db.insert(schema.voucherOwnerships).values({
      voucherId: voucher.id,
      organizationCustomerId: alice,
      serialCode: 'SECRET-SERIAL',
      claimedAt: new Date(Date.now() - DAY_MS),
    });
    const vouchers = await download('developer', 'vouchers.csv').expect(200);
    expect(rowsOf(vouchers.text)[1]).toContain('COFFEE');
    expect(vouchers.text).not.toContain('SECRET-SERIAL');

    const from = new Date(Date.UTC(2026, 10, 1)).toISOString();
    const to = new Date(Date.UTC(2026, 10, 4)).toISOString();
    const report = rowsOf((await download('developer', 'program-report.csv', { from, to }).expect(200)).text);
    expect(report.map((row) => row[0])).toEqual(['day_utc', '2026-11-01', '2026-11-02', '2026-11-03']);

    await download('developer', 'audit-log.csv').expect(403);
    const log = rowsOf((await download('owner', 'audit-log.csv', { action: 'export.' }).expect(200)).text);
    // The earlier exports, not this one: it is recorded once it has been counted.
    expect(log.slice(1).map((row) => row[3])).toEqual(['export.vouchers', 'export.program_report']);
  });

  it('refuses unknown files, bad filters, long windows and strangers before sending anything', async () => {
    await download('owner', 'secrets.csv').expect(404);
    await download('owner', 'transactions.json').expect(404);
    await download('owner', 'transactions.csv', { type: 'GIFT' }).expect(400);
    await download('owner', 'transactions.csv', { memberId: 'nope' }).expect(400);
    await download('owner', 'transactions.csv', { colour: 'red' }).expect(400);
    await download('owner', 'transactions.csv', { from: '2025-01-01T00:00:00Z', to: '2026-03-01T00:00:00Z' }).expect(
      400,
    );
    await download('owner', 'audit-log.csv', { action: 'DROP TABLE' }).expect(400);
    await download('stranger', 'transactions.csv').expect(403);
    expect(await audits()).toEqual([]);
  });

  it('gives the assistant a link that works once, for the dataset it was made for', async () => {
    const link = (body: Record<string, unknown>) =>
      ctx.http().post(`/v1/console/organizations/${orgId}/exports`).set(as('owner')).send(body);
    await link({ dataset: 'transactions' }).expect(503);
    process.env.PUBLIC_API_URL = 'https://api.octap.test/';
    await link({}).expect(400);
    await link({ dataset: 'members', type: 'EARN' }).expect(400);
    await ctx
      .http()
      .post(`/v1/console/organizations/${orgId}/exports`)
      .set(as('developer'))
      .send({ dataset: 'members' })
      .expect(403);

    const made = (await link({ dataset: 'transactions', type: 'EARN' }).expect(201)).body;
    expect(made).toMatchObject({ dataset: 'transactions', rows: 0 });
    const url = new URL(made.url);
    expect(url.origin).toBe('https://api.octap.test');
    // Making the link records nothing: the download does.
    expect(await audits()).toEqual([]);

    // The file name is cosmetic: renaming it can't turn the link into another dataset.
    const renamed = url.pathname.replace(/octap-transactions-/, 'octap-members-');
    const file = await ctx.http().get(renamed).buffer(true).expect(200);
    expect(rowsOf(file.text)[0][0]).toBe('created_at');
    await ctx.http().get(url.pathname).expect(410);
    await ctx.http().get('/v1/exports/short/x.csv').expect(404);
    const [recorded] = await audits();
    expect(recorded).toMatchObject({ action: 'export.transactions', actorType: 'USER' });
    expect(recorded.changes).toMatchObject({ type: 'EARN', rows: 0 });
  });

  it('ends a link when its user lost access in between', async () => {
    process.env.PUBLIC_API_URL = 'https://api.octap.test';
    const made = (
      await ctx
        .http()
        .post(`/v1/console/organizations/${orgId}/exports`)
        .set(as('developer'))
        .send({ dataset: 'vouchers' })
        .expect(201)
    ).body;
    await ctx.db
      .delete(schema.organizationMemberships)
      .where(eq(schema.organizationMemberships.role, 'BUSINESS_DEVELOPER'));
    await ctx.http().get(new URL(made.url).pathname).expect(403);
  });
});
