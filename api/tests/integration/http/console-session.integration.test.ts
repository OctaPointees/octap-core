import { createHash } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { UnauthorizedException } from '@nestjs/common';
import { eq } from 'drizzle-orm';
import type { Redis } from 'ioredis';
import { consoleCors } from '#api/rest/console-cors.js';
import { CONSOLE_REQUEST_HEADER, CONSOLE_SESSION_COOKIE } from '#api/rest/console-session.cookie.js';
import { REDIS_CLIENT } from '#infra/cache/redis.provider.js';
import { createTestApp } from '../support/app.js';
import { resetDb, schema, seedOrganization } from '../support/db.js';

const CONSOLE = 'https://dash.octap.test';

describe('console sessions: signed in across reloads without asking Google again (OCT-432)', () => {
  let ctx: Awaited<ReturnType<typeof createTestApp>>;
  let redis: Redis;
  let orgId: string;
  let googleUp = true;
  const google = {
    verify: async (token: string) => {
      if (!googleUp || !['owner', 'outsider'].includes(token)) throw new UnauthorizedException();
      return {
        subject: token,
        email: `${token}@example.com`,
        fullName: token,
        avatarUrl: null,
        expiresAt: Math.floor(Date.now() / 1000) + 3600,
      };
    },
  };
  const consoleHeader = { [CONSOLE_REQUEST_HEADER]: '1' };

  /** Signs in with Google and returns the session cookie the answer set. */
  async function signIn(idToken = 'owner') {
    const response = await ctx.http().post('/v1/console/auth/google').send({ idToken }).expect(201);
    const header = ([] as string[]).concat(response.headers['set-cookie'] ?? []);
    // The session's cookie, not the one expiring the old path.
    const cookie = header.find(
      (value) => value.startsWith(`${CONSOLE_SESSION_COOKIE}=`) && !value.startsWith(`${CONSOLE_SESSION_COOKIE}=;`),
    );
    expect(cookie).toBeDefined();
    return { response, setCookie: cookie!, cookie: cookie!.split(';')[0] };
  }
  /**
   * The Redis key of this cookie's session: the hash of its id. Other test files sign in against the
   * same Redis, so a test only ever looks at its own session's key.
   */
  const keyOf = (cookie: string) =>
    `console-session:${createHash('sha256').update(cookie.split('=').slice(1).join('=')).digest('hex')}`;
  const me = (cookie: string, headers: Record<string, string> = consoleHeader) =>
    ctx.http().get('/v1/console/me').set('Cookie', cookie).set(headers);
  const organization = (cookie: string) =>
    ctx.http().get(`/v1/console/organizations/${orgId}`).set('Cookie', cookie).set(consoleHeader);

  beforeAll(async () => {
    process.env.CONSOLE_SESSION_IDLE_MINUTES = '30';
    process.env.CONSOLE_SESSION_MAX_HOURS = '2';
    ctx = await createTestApp(undefined, google, (app) => app.enableCors(consoleCors(CONSOLE, ['X-Request-Id'])));
    redis = ctx.app.get<Redis>(REDIS_CLIENT);
  });
  afterAll(async () => {
    delete process.env.CONSOLE_SESSION_IDLE_MINUTES;
    delete process.env.CONSOLE_SESSION_MAX_HOURS;
    await ctx?.close();
  });
  beforeEach(async () => {
    googleUp = true;
    await resetDb(ctx.db);
    orgId = (await seedOrganization(ctx.db)).id;
  });
  afterEach(() => {
    googleUp = true;
  });

  async function makeOwner() {
    const ownerId = (await ctx.http().post('/v1/console/auth/google').send({ idToken: 'owner' }).expect(201)).body.user
      .id;
    await ctx.db.insert(schema.organizationMemberships).values({
      organizationId: orgId,
      systemUserId: ownerId,
      role: 'OWNER',
    });
    return ownerId;
  }

  it('sets an HttpOnly, SameSite=Lax cookie on every /v1 route, and answers with the session', async () => {
    const { response, setCookie, cookie } = await signIn();
    expect(setCookie).toMatch(/HttpOnly/i);
    expect(setCookie).toMatch(/SameSite=Lax/i);
    // `/v1`, not `/v1/console`: the admin console also calls `/v1/platform/**` with the session.
    expect(setCookie).toMatch(/Path=\/v1;/);
    // A cookie left on the old path, which the browser would send first, is expired.
    expect(([] as string[]).concat(response.headers['set-cookie'] ?? []).join('\n')).toMatch(
      new RegExp(`${CONSOLE_SESSION_COOKIE}=; Path=/v1/console;.*Expires=Thu, 01 Jan 1970`),
    );
    expect(setCookie).toMatch(/Max-Age=7200/);
    // The cookie's value is never in the body, and the session's end is its idle period.
    expect(JSON.stringify(response.body)).not.toContain(setCookie.split(';')[0].split('=')[1]);
    const idleEnd = Date.parse(response.body.expiresAt) - Date.now();
    expect(idleEnd).toBeGreaterThan(29 * 60_000);
    expect(idleEnd).toBeLessThanOrEqual(30 * 60_000);
    // Redis keeps the hash, never the id.
    expect(await redis.exists(keyOf(cookie))).toBe(1);
    expect(keyOf(cookie)).not.toContain(cookie.split('=')[1]);
  });

  it('keeps the user signed in on a reload, with Google unreachable, and renews the idle period', async () => {
    await makeOwner();
    const { cookie } = await signIn();
    googleUp = false;
    const key = keyOf(cookie);
    await redis.pexpire(key, 1000);
    const identity = (await me(cookie).expect(200)).body;
    expect(identity.user.email).toBe('owner@example.com');
    expect(identity.organizations.map((item: { organizationId: string }) => item.organizationId)).toEqual([orgId]);
    expect(await redis.pttl(key)).toBeGreaterThan(29 * 60_000);
    await organization(cookie).expect(200);
  });

  it('applies a removed membership on the next request', async () => {
    const ownerId = await makeOwner();
    const { cookie } = await signIn();
    await organization(cookie).expect(200);
    await ctx.db
      .update(schema.organizationMemberships)
      .set({ status: 'SUSPENDED' })
      .where(eq(schema.organizationMemberships.systemUserId, ownerId));
    await organization(cookie).expect(403);
    expect((await me(cookie).expect(200)).body.organizations).toEqual([]);
  });

  it('authenticates the System Admin routes too, which are outside /v1/console', async () => {
    await makeOwner();
    const { cookie } = await signIn();
    // Signed in, but not a System Admin: 403, not 401.
    await ctx.http().get('/v1/platform/analytics/summary').set('Cookie', cookie).set(consoleHeader).expect(403);
    await ctx.http().get('/v1/platform/analytics/summary').set(consoleHeader).expect(401);
  });

  it('ends a session on sign-out, so another tab is signed out too', async () => {
    const { cookie } = await signIn();
    const out = await ctx.http().post('/v1/console/auth/sign-out').set('Cookie', cookie).set(consoleHeader).expect(200);
    const cleared = ([] as string[]).concat(out.headers['set-cookie'] ?? []).join('\n');
    for (const path of ['/v1/console', '/v1'])
      expect(cleared).toMatch(new RegExp(`${CONSOLE_SESSION_COOKIE}=; Path=${path};.*Expires=Thu, 01 Jan 1970`));
    await me(cookie).expect(401);
    expect(await redis.exists(keyOf(cookie))).toBe(0);
    // Signing out without a session is fine too.
    await ctx.http().post('/v1/console/auth/sign-out').expect(200, { signedOut: true });
  });

  it('ends an idle session, and one past its absolute lifetime', async () => {
    const idle = await signIn();
    await redis.del(keyOf(idle.cookie));
    await me(idle.cookie).expect(401);

    const old = await signIn();
    const key = keyOf(old.cookie);
    const record = JSON.parse((await redis.get(key))!);
    await redis.set(key, JSON.stringify({ ...record, endsAt: Date.now() - 1 }), 'PX', 60_000);
    await me(old.cookie).expect(401);
    expect(await redis.exists(key)).toBe(0);

    await me(`${CONSOLE_SESSION_COOKIE}=made-up`).expect(401);
    await ctx.http().get('/v1/console/me').expect(401);
  });

  it('refuses a cookie request without the console header, so another site cannot act with it', async () => {
    await makeOwner();
    const { cookie } = await signIn();
    await me(cookie, {}).expect(403);
    await ctx.http().get(`/v1/console/organizations/${orgId}`).set('Cookie', cookie).expect(403);
    await ctx.http().post('/v1/console/auth/sign-out').set('Cookie', cookie).expect(403);
    await me(cookie).expect(200);
  });

  it('lets only a console origin send credentials', async () => {
    const preflight = (origin: string) =>
      ctx
        .http()
        .options('/v1/console/me')
        .set('Origin', origin)
        .set('Access-Control-Request-Method', 'GET')
        .set('Access-Control-Request-Headers', CONSOLE_REQUEST_HEADER);
    const allowed = await preflight(CONSOLE);
    expect(allowed.headers['access-control-allow-origin']).toBe(CONSOLE);
    expect(allowed.headers['access-control-allow-credentials']).toBe('true');
    const other = await preflight('https://evil.example');
    expect(other.headers['access-control-allow-origin']).toBe('*');
    expect(other.headers['access-control-allow-credentials']).toBeUndefined();
  });

  it('still accepts a Google ID token as a bearer, which wins over the cookie', async () => {
    await makeOwner();
    const { cookie } = await signIn('outsider');
    const identity = (
      await ctx.http().get('/v1/console/me').set('Cookie', cookie).set('Authorization', 'Bearer owner').expect(200)
    ).body;
    expect(identity.user.email).toBe('owner@example.com');
    await ctx.http().get(`/v1/console/organizations/${orgId}`).set('Authorization', 'Bearer owner').expect(200);
  });
});
