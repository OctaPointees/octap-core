import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { desc, eq } from 'drizzle-orm';
import type { Redis } from 'ioredis';
import { EMAIL_CODE_REQUIRED } from '@octap/contracts';
import { CONSOLE_REQUEST_HEADER, CONSOLE_SESSION_COOKIE } from '#api/rest/console-session.cookie.js';
import { REDIS_CLIENT } from '#infra/cache/redis.provider.js';
import { createTestApp } from '../support/app.js';
import { resetDb, schema, seedMember, seedOrganization, seedProgram } from '../support/db.js';

const SOME_ID = '00000000-0000-4000-8000-000000000000';

describe('a code from the sign-in email before sensitive changes', () => {
  let ctx: Awaited<ReturnType<typeof createTestApp>>;
  let redis: Redis;
  let orgId: string;
  let otherOrgId: string;
  let memberId: string;
  let developerId: string;
  const owner = { Authorization: 'Bearer owner' };
  const route = (path: string, org = orgId) => `/v1/console/organizations/${org}/${path}`;

  type Change = { method: 'post' | 'put' | 'patch' | 'delete'; path: string; body?: object };
  /** Every change that needs a code, as the console sends it. */
  const guarded = (): Change[] => [
    { method: 'post', path: `transactions/${SOME_ID}/reverse`, body: { reason: 'x' } },
    {
      method: 'post',
      path: 'change-requests',
      body: { requestType: 'PROGRAM_CAP_CHANGE', payload: { budgetCap: 9_000_000 }, reason: 'x' },
    },
    { method: 'post', path: 'change-requests', body: { requestType: 'DEACTIVATE', reason: 'x', confirmation: 'x' } },
    { method: 'patch', path: `staff/${developerId}`, body: { status: 'ACTIVE' } },
    { method: 'patch', path: `staff/${developerId}`, body: { persona: 'BUSINESS_OWNER' } },
    { method: 'post', path: 'invitations', body: { email: 'second-owner@example.com', persona: 'BUSINESS_OWNER' } },
    { method: 'post', path: 'founder-change', body: { targetUserId: SOME_ID, reason: 'Sold' } },
  ];
  /** Made in the console with no code since 2026-12-22 (Khánh), though never through an AI app. */
  const consoleOnly = (): Change[] => [
    { method: 'patch', path: `members/${memberId}`, body: { status: 'BLOCKED' } },
    { method: 'post', path: `disputes/${SOME_ID}/credit`, body: { amount: 1 } },
    { method: 'put', path: `members/${memberId}/level`, body: { levelId: SOME_ID } },
    { method: 'delete', path: `members/${memberId}/level/manual` },
    { method: 'put', path: 'membership', body: { enabled: false } },
    { method: 'put', path: 'sign-in-profile-fields', body: { fields: ['GENDER'] } },
    { method: 'post', path: `campaigns/${SOME_ID}/end` },
    { method: 'post', path: `campaigns/${SOME_ID}/archive` },
    { method: 'patch', path: `campaigns/${SOME_ID}`, body: { name: 'x' } },
    { method: 'post', path: 'webhooks/endpoints', body: { url: 'https://merchant.example/hooks' } },
    { method: 'post', path: `webhooks/endpoints/${SOME_ID}/rotate-secret` },
    { method: 'post', path: 'exports', body: { kind: 'members' } },
    { method: 'post', path: 'export-jobs', body: { kind: 'members' } },
    { method: 'put', path: 'sign-in-origins', body: { origins: ['https://shop.example'] } },
  ];
  /** A change that asks for a code and succeeds once the code is in: making the Developer an Owner. */
  const promote = (): Change => ({
    method: 'patch',
    path: `staff/${developerId}`,
    body: { persona: 'BUSINESS_OWNER' },
  });
  const send = (change: Change, headers: Record<string, string> = owner, org = orgId) => {
    const http = ctx.http();
    return http[change.method](route(change.path, org))
      .set(headers)
      .send(change.body ?? {});
  };

  const clearOtpLimits = async () => {
    const keys = await redis.keys('otp:*');
    if (keys.length) await redis.del(...keys);
  };
  const lastCode = async () => {
    const [message] = await ctx.db
      .select({ code: schema.testMessages.code })
      .from(schema.testMessages)
      .orderBy(desc(schema.testMessages.createdAt))
      .limit(1);
    await clearOtpLimits();
    return message.code;
  };
  const unlock = async (headers: Record<string, string> = owner, org = orgId) => {
    await ctx.http().post(route('verification-code', org)).set(headers).expect(201);
    return ctx
      .http()
      .post(route('verification', org))
      .set(headers)
      .send({ code: await lastCode() })
      .expect(200);
  };
  const memberStatus = async () =>
    (
      await ctx.db
        .select({ status: schema.organizationCustomers.status })
        .from(schema.organizationCustomers)
        .where(eq(schema.organizationCustomers.id, memberId))
    )[0]?.status;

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
    ctx.requireEmailCodes();
    redis = ctx.app.get<Redis>(REDIS_CLIENT);
  });
  afterAll(async () => {
    await ctx?.close();
  });
  beforeEach(async () => {
    vi.stubEnv('OTP_DELIVERY', 'mock');
    vi.stubEnv('OTP_CODE_KEY', Buffer.alloc(32, 9).toString('base64'));
    await resetDb(ctx.db);
    await clearOtpLimits();
    const windows = await redis.keys('email-code:*');
    if (windows.length) await redis.del(...windows);
    orgId = (await seedOrganization(ctx.db, { name: 'A Coffee' })).id;
    otherOrgId = (await seedOrganization(ctx.db, { name: 'B Bakery' })).id;
    await seedProgram(ctx.db, orgId);
    const ownerId = (await ctx.http().post('/v1/console/auth/google').send({ idToken: 'owner' }).expect(201)).body.user
      .id;
    developerId = (await ctx.http().post('/v1/console/auth/google').send({ idToken: 'developer' }).expect(201)).body
      .user.id;
    await ctx.http().post('/v1/console/auth/google').send({ idToken: 'outsider' }).expect(201);
    await ctx.db.insert(schema.organizationMemberships).values([
      { organizationId: orgId, systemUserId: ownerId, role: 'OWNER' },
      { organizationId: otherOrgId, systemUserId: ownerId, role: 'OWNER' },
      { organizationId: orgId, systemUserId: developerId, role: 'BUSINESS_DEVELOPER' },
    ]);
    memberId = (await seedMember(ctx.db, orgId)).memberId;
  });

  it('asks the founder for a code to suspend an Owner, though suspending a Developer stays fast', async () => {
    const [owner] = await ctx.db
      .select({ id: schema.systemUsers.id })
      .from(schema.systemUsers)
      .where(eq(schema.systemUsers.email, 'owner@example.com'));
    await ctx.db
      .update(schema.organizations)
      .set({ foundingOwnerId: owner.id })
      .where(eq(schema.organizations.id, orgId));
    await ctx.db
      .update(schema.organizationMemberships)
      .set({ role: 'OWNER' })
      .where(eq(schema.organizationMemberships.systemUserId, developerId));
    const suspend = () => send({ method: 'patch', path: `staff/${developerId}`, body: { status: 'SUSPENDED' } });
    const refused = await suspend().expect(403);
    expect(refused.body).toMatchObject({ statusCode: 403, code: EMAIL_CODE_REQUIRED });
    expect(refused.body.message).toContain('Suspending an Owner needs a code from your sign-in email first');
    // Demoting needs the code too.
    await send({ method: 'patch', path: `staff/${developerId}`, body: { persona: 'BUSINESS_DEVELOPER' } }).expect(403);
    await unlock();
    await suspend().expect(200);
  });

  it('refuses each listed change without a code, before anything runs, and lets it through after one', async () => {
    for (const change of guarded()) {
      const refused = await send(change).expect(403);
      expect(refused.body, `${change.method} ${change.path}`).toMatchObject({
        statusCode: 403,
        code: EMAIL_CODE_REQUIRED,
      });
      expect(refused.body.message).toContain('needs a code from your sign-in email first');
    }

    await unlock();
    for (const change of guarded()) {
      const answer = await send(change);
      // The route itself runs now: it may still refuse what it is sent, but never for a code.
      expect(answer.body?.code, `${change.method} ${change.path}`).not.toBe(EMAIL_CODE_REQUIRED);
    }
  });

  it('asks no code for the changes made in the console only', async () => {
    for (const change of consoleOnly()) {
      const answer = await send(change);
      // The route itself runs: it may still refuse what it is sent, but never for a code.
      expect(answer.body?.code, `${change.method} ${change.path}`).not.toBe(EMAIL_CODE_REQUIRED);
    }
    expect(await memberStatus()).toBe('BLOCKED');
  });

  it('leaves the changes that reduce exposure, and the harmless ones, without a code', async () => {
    await ctx
      .http()
      .patch(route(`members/${memberId}`))
      .set(owner)
      .send({ metadata: { tier: 'vip' } })
      .expect(200);
    for (const change of [
      { method: 'patch' as const, path: `staff/${developerId}`, body: { status: 'SUSPENDED' } },
      { method: 'patch' as const, path: `api-credentials/${SOME_ID}`, body: { name: 'x' } },
      // An API key, live or sandbox, or a Developer's invitation needs no code in the console (an AI app
      // still can't).
      { method: 'post' as const, path: 'api-credentials', body: { name: 'POS', scope: 'read' } },
      { method: 'post' as const, path: 'api-credentials', body: { name: 'POS', scope: 'read', environment: 'LIVE' } },
      {
        method: 'post' as const,
        path: 'api-credentials',
        body: { name: 'POS', scope: 'read', environment: 'SANDBOX' },
      },
      { method: 'post' as const, path: 'invitations', body: { email: 'new@example.com' } },
      { method: 'post' as const, path: `campaigns/${SOME_ID}/pause` },
      { method: 'post' as const, path: `webhooks/endpoints/${SOME_ID}/disable` },
      { method: 'post' as const, path: `webhooks/endpoints/${SOME_ID}/enable` },
      { method: 'patch' as const, path: `webhooks/endpoints/${SOME_ID}`, body: { eventTypes: ['credits.earned'] } },
      { method: 'post' as const, path: `campaigns/${SOME_ID}/vouchers/archive` },
      { method: 'post' as const, path: `voucher-batches/${SOME_ID}/archive` },
      { method: 'post' as const, path: `webhooks/endpoints/${SOME_ID}/test`, body: { message: 'x' } },
      {
        method: 'post' as const,
        path: 'change-requests',
        body: { requestType: 'BUDGET_TOP_UP', payload: { amount: 1 }, reason: 'x' },
      },
    ])
      expect((await send(change)).body?.code, change.path).not.toBe(EMAIL_CODE_REQUIRED);
  });

  it('opens the window for one business only, and someone outside it gets the route’s own refusal', async () => {
    const verified = await unlock();
    expect(Date.parse(verified.body.verifiedUntil)).toBeGreaterThan(Date.now() + 29 * 60_000);
    const promotion = promote();
    expect((await send(promotion, owner, otherOrgId).expect(403)).body.code).toBe(EMAIL_CODE_REQUIRED);

    // A code asked for under one business never opens another, even for the same person.
    await ctx.http().post(route('verification-code')).set(owner).expect(201);
    await ctx
      .http()
      .post(route('verification', otherOrgId))
      .set(owner)
      .send({ code: await lastCode() })
      .expect(400);
    expect((await send(promotion, owner, otherOrgId).expect(403)).body.code).toBe(EMAIL_CODE_REQUIRED);

    const outsider = { Authorization: 'Bearer outsider' };
    expect((await send(promotion, outsider).expect(403)).body.code).toBeUndefined();
    await ctx.http().post(route('verification-code')).set(outsider).expect(403);
    await ctx.http().post(route('verification')).set(outsider).send({ code: '123456' }).expect(403);
  });

  it('asks a Business Developer for no code on an Owner-only change: the route refuses them first', async () => {
    const developer = { Authorization: 'Bearer developer' };
    const refused = await send({ method: 'post', path: 'invitations', body: { email: 'new@example.com' } }, developer);
    expect(refused.status).toBe(403);
    expect(refused.body.code).toBeUndefined();
    // A member's metadata and a hand-set level are the Owner's (Hiếu, 2026-12-14).
    for (const change of [
      { method: 'patch' as const, path: `members/${memberId}`, body: { metadata: { tier: 'gold' } } },
      { method: 'delete' as const, path: `members/${memberId}/level/manual`, body: {} },
    ]) {
      const response = await send(change, developer);
      expect(response.status).toBe(403);
      expect(response.body.code).toBeUndefined();
    }
  });

  it('lets a Business Developer promotion a member with no code (role gaps)', async () => {
    const developer = { Authorization: 'Bearer developer' };
    await send({ method: 'patch', path: `members/${memberId}`, body: { status: 'BLOCKED' } }, developer).expect(200);
    expect(await memberStatus()).toBe('BLOCKED');
  });

  it('opens the window for one console session, not for the same person signed in elsewhere', async () => {
    const signIn = async () => {
      const response = await ctx.http().post('/v1/console/auth/google').send({ idToken: 'owner' }).expect(201);
      const cookie = ([] as string[])
        .concat(response.headers['set-cookie'] ?? [])
        .find(
          (value) => value.startsWith(`${CONSOLE_SESSION_COOKIE}=`) && !value.startsWith(`${CONSOLE_SESSION_COOKIE}=;`),
        )!;
      return { Cookie: cookie.split(';')[0], [CONSOLE_REQUEST_HEADER]: '1' };
    };
    const [laptop, phone] = [await signIn(), await signIn()];
    await unlock(laptop);
    const promotion = promote();
    expect((await send(promotion, phone).expect(403)).body.code).toBe(EMAIL_CODE_REQUIRED);
    // Nor the same person with a Google ID token, which has no session.
    expect((await send(promotion, owner).expect(403)).body.code).toBe(EMAIL_CODE_REQUIRED);
    await send(promotion, laptop).expect(200);
  });

  it('refuses a wrong code, and has no code to send where codes are off', async () => {
    await ctx.http().post(route('verification-code')).set(owner).expect(201);
    const code = await lastCode();
    const wrong = code === '000000' ? '111111' : '000000';
    for (const bad of [wrong, 123456, undefined])
      await ctx.http().post(route('verification')).set(owner).send({ code: bad }).expect(400);
    expect(
      await ctx.db.select().from(schema.auditLog).where(eq(schema.auditLog.action, 'console.email_code_verified')),
    ).toEqual([]);

    vi.stubEnv('OTP_DELIVERY', '');
    await ctx.http().post(route('verification-code')).set(owner).expect(503);
  });
});
