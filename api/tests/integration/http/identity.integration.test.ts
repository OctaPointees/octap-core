import { Redis } from 'ioredis';
import { and, eq } from 'drizzle-orm';
import { UnauthorizedException } from '@nestjs/common';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { PUBLIC_RATE_LIMIT_MAX_REQUESTS } from '#infra/auth/public-rate-limit.guard.js';
import { EnokiTokenRejectedError } from '#infra/clients/enoki/enoki.client.js';
import type { DrizzleDb } from '#infra/db/postgres.provider.js';
import { endUsers, organizationEndUsers } from '#infra/db/schema/members.schema.js';
import { organizations } from '#infra/db/schema/organizations.schema.js';
import { createTestApp } from '../support/app.js';
import { EPHEMERAL_PUBLIC_KEY, customerToken } from '../support/customer.js';
import { resetDb, schema, seedCredential, seedOrganization } from '../support/db.js';

const SHOP = 'https://shop.example';
const CONSOLE_ACTORS = ['owner', 'developer', 'staff'] as const;
type ConsoleActor = (typeof CONSOLE_ACTORS)[number];

/** The console's Google sign-in for the actors, and the customer client's for everyone else. */
const google = {
  verify: async (token: string) => {
    if (!(CONSOLE_ACTORS as readonly string[]).includes(token)) throw new UnauthorizedException();
    return {
      subject: token,
      email: `${token}@example.com`,
      fullName: token,
      avatarUrl: null,
      expiresAt: Math.floor(Date.now() / 1000) + 3600,
    };
  },
  // The fake Enoki issues the nonce `nonce`; a credential named `wrong-nonce` was minted for another request.
  verifyCustomer: vi.fn(async (credential: string) => {
    if (credential === 'not-google') throw new UnauthorizedException('Google identity could not be verified');
    return { subject: 'sub', nonce: credential === 'wrong-nonce' ? 'other' : 'nonce', expiresAt: 0 };
  }),
};

let ctx: Awaited<ReturnType<typeof createTestApp>>;
let orgId: string;

beforeAll(async () => {
  ctx = await createTestApp(undefined, google);
});

beforeEach(async () => {
  await resetDb(ctx.db);
  orgId = (await seedOrganization(ctx.db, { name: 'Bean <Shop>', signInOrigins: [SHOP] })).id;
});

afterAll(async () => {
  await ctx.close();
});

const page = (query: Record<string, string> = {}) =>
  ctx
    .http()
    .get('/v1/identity/sign-in')
    .query({ organizationId: orgId, origin: SHOP, ephemeralPublicKey: EPHEMERAL_PUBLIC_KEY, ...query });

/** Starts a sign-in the way the popup does, and returns the request id the page carries. */
async function start(query: Record<string, string> = {}) {
  const res = await page(query).expect(200);
  const config = JSON.parse(/<script id="config" type="application\/json">(.*?)<\/script>/.exec(res.text)![1]) as {
    requestId: string;
  };
  return config.requestId;
}

const complete = (requestId: string, credential = 'google-jwt') =>
  ctx.http().post('/v1/identity/sign-in/complete').send({ requestId, credential });

async function signIn(query: Record<string, string> = {}, credential = 'google-jwt') {
  return (await complete(await start(query), credential).expect(200)).body as {
    customerToken: string;
    user: { endUserId: string; memberId: string; suiAddress: string };
    signer: { maxEpoch: number; expiresAt: number };
  };
}

describe("Core's hosted sign-in page", () => {
  it('shows the organization and carries the Google client and the nonce, never framed or cached', async () => {
    const res = await page().expect(200);

    expect(res.headers['content-type']).toMatch(/text\/html/);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.headers['x-frame-options']).toBe('DENY');
    expect(res.text).toContain('Sign in to Bean &#60;Shop&#62;');
    expect(res.text).toContain('"googleClientId":"customer-client"');
    expect(res.text).toContain('"nonce":"nonce"');
    expect(res.text).toContain(`"origin":"${SHOP}"`);
    expect(ctx.adapters.enoki.createZkLoginNonce).toHaveBeenCalledWith({ ephemeralPublicKey: EPHEMERAL_PUBLIC_KEY });
  });

  it('refuses, as a page, a website the organization did not allow, and an unusable request', async () => {
    const refused = await page({ origin: 'https://evil.example' }).expect(403);
    expect(refused.text).toContain('not allowed to sign customers in');
    expect(refused.text).not.toContain('googleClientId');

    await page({ origin: `${SHOP}/checkout` }).expect(400);
    await page({ ephemeralPublicKey: 'not a key' }).expect(400);
    await page({ organizationId: '00000000-0000-4000-8000-000000000000' }).expect(404);
    await page({ organizationId: 'not-a-uuid' }).expect(400);
    const suspended = await seedOrganization(ctx.db, { status: 'SUSPENDED', signInOrigins: [SHOP] });
    await page({ organizationId: suspended.id }).expect(409);
  });

  it('refuses every page while the organization allows none', async () => {
    const closed = await seedOrganization(ctx.db);
    await page({ organizationId: closed.id }).expect(403);
  });
});

describe('POST /v1/identity/sign-in/complete', () => {
  it('signs the customer in and enrolls them, returning a token and a proof but never the Google token', async () => {
    const result = await signIn();

    expect(result.user).toMatchObject({ suiAddress: '0xzklogin' });
    expect(result.signer).toMatchObject({ maxEpoch: 3, expiresAt: expect.any(Number) });
    expect(JSON.stringify(result)).not.toContain('google-jwt');
    expect(ctx.adapters.enoki.createZkLoginProof).toHaveBeenCalledWith(
      expect.objectContaining({ jwt: 'google-jwt', ephemeralPublicKey: EPHEMERAL_PUBLIC_KEY, randomness: 'rand' }),
    );
    const [member] = await ctx.db.select().from(organizationEndUsers);
    expect(member).toMatchObject({ id: result.user.memberId, organizationId: orgId, externalMemberId: null });
  });

  it('enrolls once: a later sign-in returns the same member, also under concurrent sign-ins', async () => {
    const first = await signIn();
    expect((await signIn()).user.memberId).toBe(first.user.memberId);

    await resetDb(ctx.db);
    orgId = (await seedOrganization(ctx.db, { signInOrigins: [SHOP] })).id;
    const requests = await Promise.all([1, 2, 3].map(() => start()));
    const results = await Promise.all(requests.map((id) => complete(id).expect(200)));
    expect(new Set(results.map((res) => res.body.user.memberId)).size).toBe(1);
    expect(await ctx.db.select().from(organizationEndUsers)).toHaveLength(1);
  });

  it('works once per request, and refuses a Google sign-in made for another request', async () => {
    const requestId = await start();
    await complete(requestId).expect(200);
    await complete(requestId).expect(404);

    ctx.adapters.enoki.resolveZkLoginAddress.mockClear();
    await complete(await start(), 'wrong-nonce').expect(401);
    await complete(await start(), 'not-google').expect(401);
    expect(ctx.adapters.enoki.resolveZkLoginAddress).not.toHaveBeenCalled();
    await complete('made-up').expect(404);
  });

  it('refuses when the website was removed from the list during sign-in', async () => {
    const requestId = await start();
    await ctx.db.update(organizations).set({ signInOrigins: [] }).where(eq(organizations.id, orgId));
    await complete(requestId).expect(403);
    expect(await ctx.db.select().from(organizationEndUsers)).toEqual([]);
  });

  it('answers 401, not 5xx, for a token Enoki rejects, and 500 for anything else', async () => {
    ctx.adapters.enoki.resolveZkLoginAddress.mockRejectedValueOnce(new EnokiTokenRejectedError('jwt_error'));
    await complete(await start()).expect(401);

    ctx.adapters.enoki.resolveZkLoginAddress.mockRejectedValueOnce(new Error('Enoki is down'));
    await complete(await start()).expect(500);
  });

  it('refuses a blocked customer', async () => {
    await signIn();
    await ctx.db.update(endUsers).set({ status: 'BLOCKED' });
    await complete(await start()).expect(403);
  });

  describe('when the organization is suspended during token resolution', () => {
    type Resolved = { address: string; publicKey: string; salt: string };
    const resolved: Resolved = { address: '0xrace', publicKey: 'pk', salt: 'salt' };

    /** Starts a sign-in and returns once it is paused inside Enoki. */
    async function completePausedInEnoki() {
      const requestId = await start();
      let release: (value: Resolved) => void = () => {};
      const resolve = ctx.adapters.enoki.resolveZkLoginAddress;
      resolve.mockClear();
      resolve.mockImplementationOnce(() => new Promise<Resolved>((done) => (release = done)));
      const response = complete(requestId).then((res) => res);
      await vi.waitFor(() => expect(resolve).toHaveBeenCalled());
      return { response, release: () => release(resolved) };
    }

    const memberships = () =>
      ctx.db.select().from(organizationEndUsers).where(eq(organizationEndUsers.organizationId, orgId));
    const suspend = (db: DrizzleDb) =>
      db.update(organizations).set({ status: 'SUSPENDED' }).where(eq(organizations.id, orgId));

    it('creates no membership after a committed suspension', async () => {
      const { response, release } = await completePausedInEnoki();

      await suspend(ctx.db);
      release();

      expect((await response).status).toBe(409);
      expect(await memberships()).toEqual([]);
    });

    it('waits for a suspension still in progress, then refuses', async () => {
      const { response, release } = await completePausedInEnoki();
      let settled = false;
      void response.then(() => (settled = true));

      await ctx.db.transaction(async (tx) => {
        await suspend(tx as unknown as DrizzleDb);
        release();
        await new Promise((done) => setTimeout(done, 300));
        expect(settled).toBe(false);
      });

      expect((await response).status).toBe(409);
      expect(await memberships()).toEqual([]);
    });
  });

  it('answers 404, not 500, for a request with no JSON body', async () => {
    await ctx.http().post('/v1/identity/sign-in/complete').expect(404);
    await ctx.http().post('/v1/identity/sign-in/complete').set('content-type', 'text/plain').send('x').expect(404);
  });

  it('no longer serves the routes that took a Google token from a merchant page', async () => {
    for (const path of [
      '/v1/identity/google-login',
      `/v1/identity/organizations/${orgId}/enroll`,
      '/v1/identity/zklogin/nonce',
      '/v1/identity/zklogin/proof',
    ])
      await ctx.http().post(path).send({ idToken: 'google-jwt' }).expect(404);
  });
});

describe('POST /v1/identity/verify (merchant API key)', () => {
  const verify = (rawKey: string, idToken: unknown) =>
    ctx.http().post('/v1/identity/verify').set('authorization', `Bearer ${rawKey}`).send({ idToken });

  it('confirms the member the sign-in returned, and writes nothing', async () => {
    const { rawKey } = await seedCredential(ctx.db, orgId, { scopes: ['read'] });
    const { customerToken: token, user } = await signIn();

    const res = await verify(rawKey, token).expect(200);

    expect(res.body).toEqual({
      endUserId: user.endUserId,
      suiAddress: '0xzklogin',
      memberId: user.memberId,
      active: true,
    });
    expect(res.headers['cache-control']).toBe('no-store');
  });

  it("refuses a token issued for another organization: one merchant's sign-in is not another's", async () => {
    const other = await seedOrganization(ctx.db, { signInOrigins: ['https://other.example'] });
    const { rawKey: otherKey } = await seedCredential(ctx.db, other.id, { scopes: ['read'] });
    const { customerToken: token } = await signIn();

    const res = await verify(otherKey, token).expect(401);
    expect(res.body.message).toMatch(/another organization/);
  });

  it('refuses a Google id_token, an expired token and a forged one', async () => {
    const { rawKey } = await seedCredential(ctx.db, orgId, { scopes: ['read'] });
    await verify(rawKey, 'google-jwt').expect(401);
    await verify(rawKey, customerToken(orgId, { expiresIn: -1 })).expect(401);
    const [header, payload] = customerToken(orgId).split('.');
    await verify(rawKey, `${header}.${payload}.forged`).expect(401);
  });

  it('reports a member blocked after signing in as inactive', async () => {
    const { rawKey } = await seedCredential(ctx.db, orgId, { scopes: ['read'] });
    const { customerToken: token, user } = await signIn();
    await ctx.db
      .update(organizationEndUsers)
      .set({ status: 'BLOCKED' })
      .where(and(eq(organizationEndUsers.id, user.memberId)));

    expect((await verify(rawKey, token).expect(200)).body).toMatchObject({ memberId: user.memberId, active: false });
  });

  it('requires a credential with the read scope, and a token', async () => {
    const token = customerToken(orgId);
    await ctx.http().post('/v1/identity/verify').send({ idToken: token }).expect(401);
    const { rawKey: writeOnly } = await seedCredential(ctx.db, orgId, { scopes: ['write'] });
    await verify(writeOnly, token).expect(403);
    const { rawKey } = await seedCredential(ctx.db, orgId, { scopes: ['read'] });
    await verify(rawKey, 42).expect(400);
  });
});

describe('sign-in origins in the console', () => {
  let ids: Record<ConsoleActor, string>;
  const path = () => `/v1/console/organizations/${orgId}/sign-in-origins`;
  const as = (actor: ConsoleActor) => ({ Authorization: `Bearer ${actor}` });

  beforeEach(async () => {
    ids = {} as Record<ConsoleActor, string>;
    for (const actor of CONSOLE_ACTORS) {
      ids[actor] = (await ctx.http().post('/v1/console/auth/google').send({ idToken: actor }).expect(201)).body.user.id;
    }
    await ctx.db.insert(schema.organizationMemberships).values([
      { organizationId: orgId, systemUserId: ids.owner, role: 'OWNER' },
      { organizationId: orgId, systemUserId: ids.developer, role: 'BUSINESS_DEVELOPER' },
      { organizationId: orgId, systemUserId: ids.staff, role: 'STAFF' },
    ]);
  });

  it('lets the Owner and a Business Developer read and replace the list, recording each change', async () => {
    expect((await ctx.http().get(path()).set(as('owner')).expect(200)).body).toEqual({ origins: [SHOP] });

    const replaced = await ctx
      .http()
      .put(path())
      .set(as('developer'))
      .send({ origins: ['https://new.example/', 'http://localhost:3000'] })
      .expect(200);
    expect(replaced.body).toEqual({ origins: ['https://new.example', 'http://localhost:3000'] });

    await page().expect(403);
    await page({ origin: 'http://localhost:3000' }).expect(200);
    const [audit] = await ctx.db
      .select()
      .from(schema.auditLog)
      .where(eq(schema.auditLog.action, 'organization.sign_in_origins_updated'));
    expect(audit).toMatchObject({
      organizationId: orgId,
      actorId: ids.developer,
      changes: { signInOrigins: { from: [SHOP], to: ['https://new.example', 'http://localhost:3000'] } },
    });
  });

  it('refuses staff, strangers and invalid lists', async () => {
    await ctx.http().get(path()).set(as('staff')).expect(403);
    await ctx.http().put(path()).set(as('staff')).send({ origins: [] }).expect(403);
    await ctx.http().get(path()).expect(401);
    await ctx
      .http()
      .put(path())
      .set(as('owner'))
      .send({ origins: ['http://shop.example'] })
      .expect(400);
    await ctx.http().put(path()).set(as('owner')).send({ origins: SHOP }).expect(400);
    await ctx.http().put(path()).set(as('owner')).send({ origins: [], extra: true }).expect(400);
  });
});

describe('public route rate limit', () => {
  const windowBucket = () => Math.floor(Date.now() / 1000 / 60);
  let redis: Redis;

  beforeAll(() => {
    redis = new Redis(process.env.REDIS_URL!);
  });

  // Exhausted windows would otherwise reject every later public request in this run.
  afterEach(async () => {
    const keys = await redis.keys('ratelimit:public-ip:*');
    if (keys.length > 0) {
      await redis.del(...keys);
    }
  });

  afterAll(() => {
    redis.disconnect();
  });

  /** Pre-fills every address the local test client can appear as, instead of firing real requests. */
  const exhaust = async (...addresses: string[]) => {
    for (const address of addresses) {
      await redis.set(
        `ratelimit:public-ip:${address}:${windowBucket()}`,
        String(PUBLIC_RATE_LIMIT_MAX_REQUESTS),
        'EX',
        60,
      );
    }
  };
  const localAddresses = ['127.0.0.1', '0:0:0:0::/64'];

  it.each([
    ['the sign-in page', () => page()],
    ['sign-in completion', () => complete('r')],
    ['finalize', () => ctx.http().post('/v1/credits/redeem/finalize').send({ digest: 'd', signature: 's' })],
  ])('%s answers 429 past the limit without calling Enoki', async (_name, send) => {
    await exhaust(...localAddresses);
    const enoki = Object.values(ctx.adapters.enoki);
    enoki.forEach((fn) => fn.mockClear());

    const res = await send().expect(429);

    expect(res.body.message).toMatch(/Too many requests/);
    expect(Number(res.headers['retry-after'])).toBeGreaterThan(0);
    enoki.forEach((fn) => expect(fn).not.toHaveBeenCalled());
  });

  it('ignores X-Forwarded-For by default, so a client cannot forge a new address', async () => {
    await exhaust(...localAddresses);
    await complete('r').set('x-forwarded-for', '203.0.113.9').expect(429);
  });

  it('counts the forwarded client behind a trusted proxy', async () => {
    const express = ctx.app.getHttpAdapter().getInstance();
    express.set('trust proxy', 1);
    try {
      await exhaust('203.0.113.9');
      await complete('r').set('x-forwarded-for', '203.0.113.9').expect(429);
      await complete('r').set('x-forwarded-for', '203.0.113.10').expect(404);
    } finally {
      express.set('trust proxy', false);
    }
  });

  it('does not touch credentialed routes', async () => {
    await exhaust(...localAddresses);
    const { rawKey } = await seedCredential(ctx.db, orgId, { scopes: ['read'] });
    await ctx
      .http()
      .post('/v1/identity/verify')
      .set('authorization', `Bearer ${rawKey}`)
      .send({ idToken: customerToken(orgId) })
      .expect(200);
  });
});
