import { createHash } from 'node:crypto';
import { Redis } from 'ioredis';
import { readFileSync } from 'node:fs';
import { and, desc, eq, sql } from 'drizzle-orm';
import { REDIS_CLIENT } from '#infra/cache/redis.provider.js';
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
    return {
      subject: 'sub',
      nonce: credential === 'wrong-nonce' ? 'other' : 'nonce',
      expiresAt: 0,
      email: 'Shopper@Example.com'.toLowerCase(),
      fullName: googleName,
      avatarUrl: null,
    };
  }),
};
/** The name Google gives the customer; a test changes it to see Core keep up. */
let googleName = 'Sam Shopper';

const OTP_KEY = Buffer.alloc(32, 9).toString('base64');
const saved = { delivery: process.env.OTP_DELIVERY, key: process.env.OTP_CODE_KEY };
const PHONE = '+84912345678';

let ctx: Awaited<ReturnType<typeof createTestApp>>;
let orgId: string;

beforeAll(async () => {
  ctx = await createTestApp(undefined, google);
});

beforeEach(async () => {
  process.env.OTP_DELIVERY = 'mock';
  process.env.OTP_CODE_KEY = OTP_KEY;
  googleName = 'Sam Shopper';
  await resetDb(ctx.db);
  // Code limits live in Redis, which `resetDb` leaves alone. Ready once the app has answered.
  const redis = ctx.app.get<Redis>(REDIS_CLIENT);
  if (redis.status !== 'ready') await new Promise((ready) => redis.once('ready', ready));
  const keys = await redis.keys('otp:*');
  if (keys.length) await redis.del(...keys);
  orgId = (await seedOrganization(ctx.db, { name: 'Bean <Shop>', signInOrigins: [SHOP] })).id;
});

afterAll(async () => {
  for (const [name, value] of [
    ['OTP_DELIVERY', saved.delivery],
    ['OTP_CODE_KEY', saved.key],
  ] as const)
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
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

type SignedIn = {
  customerToken: string;
  user: { endUserId: string; memberId: string; suiAddress: string };
  signer: { maxEpoch: number; expiresAt: number };
};

const sendPhone = (requestId: string, phoneNumber: string = PHONE, consent: unknown = true) =>
  ctx.http().post('/v1/identity/sign-in/phone').send({ requestId, phoneNumber, consent });
const verifyPhone = (requestId: string, code: string) =>
  ctx.http().post('/v1/identity/sign-in/phone/verify').send({ requestId, code });

/** The resend wait is Redis's; dropping it stands in for 60 seconds passing. */
async function waitResend() {
  const redis = ctx.app.get<Redis>(REDIS_CLIENT);
  const keys = await redis.keys('otp:cooldown:*');
  if (keys.length) await redis.del(...keys);
}

/** The code mock delivery kept for the last message to this number. */
async function lastCode(phoneNumber = PHONE) {
  const [row] = await ctx.db
    .select({ code: schema.testMessages.code })
    .from(schema.testMessages)
    .innerJoin(schema.oneTimeCodes, eq(schema.oneTimeCodes.id, schema.testMessages.oneTimeCodeId))
    .where(eq(schema.oneTimeCodes.destination, phoneNumber))
    .orderBy(desc(schema.testMessages.createdAt))
    .limit(1);
  return row?.code;
}

const sharePhone = (requestId: string, share: unknown) =>
  ctx.http().post('/v1/identity/sign-in/phone/share').send({ requestId, share });

/**
 * Signs in as the popup would, through the phone step when Core asks for it, sharing a verified
 * number with a business joined for the first time when `share` says so (OCT-424).
 */
async function signIn(
  query: Record<string, string> = {},
  credential = 'google-jwt',
  phoneNumber = PHONE,
  share = true,
) {
  const requestId = await start(query);
  const { body } = await complete(requestId, credential).expect(200);
  if (body.phoneShareRequired) return (await sharePhone(requestId, share).expect(200)).body as SignedIn;
  if (!body.phoneRequired) return body as SignedIn;
  const sent = await sendPhone(requestId, phoneNumber).expect(200);
  return (await verifyPhone(requestId, (await lastCode(sent.body.phoneNumber))!).expect(200)).body as SignedIn;
}

/** A customer from before OCT-280: already a member somewhere, with no number. */
async function existingCustomer(suiAddress = '0xzklogin') {
  const [endUser] = await ctx.db.insert(endUsers).values({ suiAddress }).returning();
  const elsewhere = await seedOrganization(ctx.db);
  await ctx.db.insert(organizationEndUsers).values({ organizationId: elsewhere.id, endUserId: endUser.id });
  return endUser;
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
    expect(ctx.adapters.enoki.createZkLoginNonce).toHaveBeenCalledWith({
      ephemeralPublicKey: EPHEMERAL_PUBLIC_KEY,
      additionalEpochs: 0,
    });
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

    // The same customer joining another business, three times at once.
    orgId = (await seedOrganization(ctx.db, { signInOrigins: [SHOP] })).id;
    const requests = await Promise.all([1, 2, 3].map(() => start()));
    // Each is asked whether to share the number with it first (OCT-424).
    const asked = await Promise.all(requests.map((id) => complete(id).expect(200)));
    expect(asked.map((res) => res.body.phoneShareRequired)).toEqual([true, true, true]);
    const results = await Promise.all(requests.map((id, i) => sharePhone(id, i === 0).expect(200)));
    expect(new Set(results.map((res) => res.body.user.memberId)).size).toBe(1);
    expect(
      await ctx.db.select().from(organizationEndUsers).where(eq(organizationEndUsers.organizationId, orgId)),
    ).toHaveLength(1);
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
      // An existing customer: they join at once, with no phone step.
      await existingCustomer(resolved.address);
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

describe('the phone step of a new customer (OCT-280)', () => {
  const memberships = () => ctx.db.select().from(organizationEndUsers);
  const customer = async () => (await ctx.db.select().from(endUsers))[0];

  it('finishes sign-in only once the number is verified, and joins the business then', async () => {
    const requestId = await start();
    const first = await complete(requestId).expect(200);
    expect(first.body).toEqual({ phoneRequired: true, displayName: 'Sam Shopper' });
    expect(await memberships()).toEqual([]);
    // Google's profile is kept on the customer already.
    expect(await customer()).toMatchObject({
      email: 'shopper@example.com',
      displayName: 'Sam Shopper',
      phoneNumber: null,
    });

    await verifyPhone(requestId, '123456').expect(400);
    const sent = await sendPhone(requestId, '0912 345 678').expect(200);
    expect(sent.body).toEqual({ phoneNumber: PHONE, expiresAt: expect.any(String), resendAfter: expect.any(String) });
    const code = (await lastCode())!;
    const wrong = code === '000000' ? '111111' : '000000';
    expect((await verifyPhone(requestId, wrong).expect(400)).body.message).toMatch(/wrong or has expired/);
    expect(await memberships()).toEqual([]);

    const done = await verifyPhone(requestId, code).expect(200);
    expect(done.body).toMatchObject({
      customerToken: expect.any(String),
      user: { suiAddress: '0xzklogin' },
      signer: { maxEpoch: 3 },
    });
    expect(JSON.stringify(done.body)).not.toContain('google-jwt');
    const [member] = await memberships();
    expect(member).toMatchObject({ id: done.body.user.memberId, organizationId: orgId });
    expect(await customer()).toMatchObject({
      phoneNumber: PHONE,
      phoneVerifiedAt: expect.any(Date),
      phoneConsentAt: expect.any(Date),
    });

    // Used once; the next sign-in isn't asked again.
    await verifyPhone(requestId, code).expect(404);
    const again = await complete(await start()).expect(200);
    expect(again.body.user.memberId).toBe(member.id);
  });

  it('needs consent and a Vietnamese mobile number before sending a code', async () => {
    const requestId = await start();
    await complete(requestId).expect(200);

    expect((await sendPhone(requestId, PHONE, false).expect(400)).body.message).toMatch(/Agree to share/);
    for (const number of ['12345', '+14155550100', '0212 345 678', '']) await sendPhone(requestId, number).expect(400);
    expect(await ctx.db.select().from(schema.testMessages)).toEqual([]);
    await sendPhone('made-up').expect(404);
  });

  it("refuses another customer's number only after its right code, so the page tells no one whose it is", async () => {
    await ctx.db.insert(endUsers).values({ suiAddress: '0xother', phoneNumber: PHONE, phoneVerifiedAt: new Date() });
    const requestId = await start();
    await complete(requestId).expect(200);

    // Sent like any number: a wrong code reads the same as for a free one.
    await sendPhone(requestId, '0912345678').expect(200);
    const code = (await lastCode())!;
    await verifyPhone(requestId, code === '000000' ? '111111' : '000000').expect(400);
    await waitResend();
    await sendPhone(requestId, '0912345678').expect(200);
    expect((await verifyPhone(requestId, (await lastCode())!).expect(409)).body.message).toMatch(/another account/);
    // The step stays: another number works.
    await waitResend();
    await sendPhone(requestId, '0987 654 321').expect(200);
    await verifyPhone(requestId, (await lastCode('+84987654321'))!).expect(200);
  });

  it('tells a new customer at once, in plain words, when codes are off here', async () => {
    delete process.env.OTP_DELIVERY;
    try {
      const refused = await complete(await start()).expect(503);
      expect(refused.body.message).toBe("New accounts can't be created here right now. Please try again later.");
      expect(await ctx.db.select().from(schema.organizationEndUsers)).toEqual([]);
    } finally {
      process.env.OTP_DELIVERY = 'mock';
    }
  });

  it('gives the phone step only what is left of the 10 minutes', async () => {
    const requestId = await start();
    const redis = ctx.app.get<Redis>(REDIS_CLIENT);
    const requestKey = `customer-sign-in:${createHash('sha256').update(requestId).digest('hex')}`;
    const pending = JSON.parse((await redis.get(requestKey))!);
    await redis.set(requestKey, JSON.stringify({ ...pending, expiresAt: Date.now() + 120_000 }), 'EX', 120);
    await complete(requestId).expect(200);
    const ttl = await redis.ttl(`customer-sign-in:phone:${createHash('sha256').update(requestId).digest('hex')}`);
    expect(ttl).toBeGreaterThan(100);
    expect(ttl).toBeLessThanOrEqual(120);
  });

  it('waits 60 seconds between codes, and the newest code is the one that works', async () => {
    const requestId = await start();
    await complete(requestId).expect(200);
    await sendPhone(requestId).expect(200);
    const first = (await lastCode())!;
    await sendPhone(requestId).expect(429);

    const redis = ctx.app.get<Redis>(REDIS_CLIENT);
    await redis.del(...(await redis.keys('otp:cooldown:*')));
    await sendPhone(requestId).expect(200);
    const second = (await lastCode())!;
    if (first !== second) await verifyPhone(requestId, first).expect(400);
    await verifyPhone(requestId, second).expect(200);
  });

  it('ends with the sign-in: 10 minutes, then the customer starts again', async () => {
    const requestId = await start();
    await complete(requestId).expect(200);
    const redis = ctx.app.get<Redis>(REDIS_CLIENT);
    await redis.del(...(await redis.keys('customer-sign-in:phone:*')));
    await sendPhone(requestId).expect(404);
    expect(await memberships()).toEqual([]);
  });

  it('does not ask an existing customer, who can add a number later', async () => {
    await existingCustomer();
    const result = (await complete(await start()).expect(200)).body;
    expect(result.customerToken).toEqual(expect.any(String));
    expect(await customer()).toMatchObject({ phoneNumber: null, email: 'shopper@example.com' });
  });

  it("keeps Google's name up to date", async () => {
    await signIn();
    googleName = 'Samantha Shopper';
    await signIn();
    expect(await customer()).toMatchObject({ displayName: 'Samantha Shopper' });
  });

  /** Signs up with the name typed in the phone step. */
  const signUpAs = async (displayName: unknown) => {
    const requestId = await start();
    await complete(requestId).expect(200);
    await ctx
      .http()
      .post('/v1/identity/sign-in/phone')
      .send({ requestId, phoneNumber: PHONE, consent: true, displayName })
      .expect(200);
    await verifyPhone(requestId, (await lastCode())!).expect(200);
  };

  it('saves the name typed at sign-up once the number is verified, and Google no longer replaces it', async () => {
    const requestId = await start();
    await complete(requestId).expect(200);
    await ctx
      .http()
      .post('/v1/identity/sign-in/phone')
      .send({ requestId, phoneNumber: PHONE, consent: true, displayName: '  Sam   Nguyen ' })
      .expect(200);
    // Nothing is saved before the code.
    expect(await customer()).toMatchObject({ displayName: 'Sam Shopper' });
    await verifyPhone(requestId, (await lastCode())!).expect(200);
    expect(await customer()).toMatchObject({ displayName: 'Sam Nguyen', metadata: { ownName: true } });

    googleName = 'Samantha Shopper';
    await signIn();
    expect(await customer()).toMatchObject({ displayName: 'Sam Nguyen' });
  });

  it("keeps following Google when the customer kept Google's name", async () => {
    await signUpAs('Sam Shopper');
    expect((await customer()).metadata).toEqual({});
    googleName = 'Samantha Shopper';
    await signIn();
    expect(await customer()).toMatchObject({ displayName: 'Samantha Shopper' });
  });

  it('refuses an empty or too long name before sending a code', async () => {
    const requestId = await start();
    await complete(requestId).expect(200);
    for (const displayName of ['   ', 'x'.repeat(81), 42, 'Sam\u0000']) {
      const refused = await ctx
        .http()
        .post('/v1/identity/sign-in/phone')
        .send({ requestId, phoneNumber: PHONE, consent: true, displayName })
        .expect(400);
      expect(refused.body.message).toBe('Enter your name, up to 80 characters.');
    }
    expect(await ctx.db.select().from(schema.testMessages)).toEqual([]);
  });

  it('never stores an email another customer already has', async () => {
    await ctx.db.insert(endUsers).values({ suiAddress: '0xother', email: 'shopper@example.com' });
    await signIn();
    const mine = await ctx.db.select().from(endUsers).where(eq(endUsers.suiAddress, '0xzklogin'));
    expect(mine[0]).toMatchObject({ email: null, displayName: 'Sam Shopper' });
    // Nothing else changed: the next sign-in writes nothing.
    await signIn();
    const again = await ctx.db.select().from(endUsers).where(eq(endUsers.suiAddress, '0xzklogin'));
    expect(again[0].updatedAt).toEqual(mine[0].updatedAt);
  });
});

describe('a signed-in customer changes their number (OCT-280)', () => {
  const send = (body: object) => ctx.http().post('/v1/identity/phone/send').send(body);
  const confirm = (body: object) => ctx.http().post('/v1/identity/phone/confirm').send(body);
  const NEW = '+84987654321';

  it('verifies the new number, which replaces the old one and frees it', async () => {
    const { customerToken } = await signIn();
    await send({ customerToken, phoneNumber: '0987 654 321', consent: true }).expect(200);
    const code = (await lastCode(NEW))!;
    await confirm({ customerToken, phoneNumber: '0987.654.321', code: code === '000000' ? '111111' : '000000' }).expect(
      400,
    );
    const done = await confirm({ customerToken, phoneNumber: '0987 654 321', code }).expect(200);
    expect(done.body).toEqual({ phoneNumber: NEW, phoneVerifiedAt: expect.any(String) });

    const [me] = await ctx.db.select().from(endUsers);
    expect(me.phoneNumber).toBe(NEW);
    // The old number is free: another customer can take it.
    await ctx.db.insert(endUsers).values({ suiAddress: '0xother', phoneNumber: PHONE });
  });

  it('refuses a number another customer has, the number they already have, and a bad sign-in', async () => {
    const { customerToken } = await signIn();
    await ctx.db.insert(endUsers).values({ suiAddress: '0xother', phoneNumber: NEW });

    // A code goes out like for any number; the number is refused only after the right code.
    await send({ customerToken, phoneNumber: NEW, consent: true }).expect(200);
    expect(
      (await confirm({ customerToken, phoneNumber: NEW, code: (await lastCode(NEW))! }).expect(409)).body.message,
    ).toMatch(/another account/);
    await send({ customerToken, phoneNumber: PHONE, consent: true }).expect(400);
    await send({ customerToken, phoneNumber: '0911 111 111', consent: false }).expect(400);
    await send({ customerToken: `${customerToken}x`, phoneNumber: '0911 111 111', consent: true }).expect(401);
    await send({ phoneNumber: '0911 111 111', consent: true }).expect(401);
    await confirm({ customerToken: 'nope', phoneNumber: NEW, code: '123456' }).expect(401);

    await ctx.db.update(endUsers).set({ status: 'BLOCKED' }).where(eq(endUsers.suiAddress, '0xzklogin'));
    await send({ customerToken, phoneNumber: '0911 111 111', consent: true }).expect(403);
  });

  it('refuses the code once the number was taken in the meantime', async () => {
    const { customerToken } = await signIn();
    await send({ customerToken, phoneNumber: NEW, consent: true }).expect(200);
    const code = (await lastCode(NEW))!;
    await ctx.db.insert(endUsers).values({ suiAddress: '0xother', phoneNumber: NEW });
    await confirm({ customerToken, phoneNumber: NEW, code }).expect(409);
  });
});

describe('phone consent per business (OCT-424)', () => {
  let otherId: string;
  const as = { Authorization: 'Bearer owner' };
  const members = (organizationId: string, q?: string) =>
    ctx
      .http()
      .get(`/v1/console/organizations/${organizationId}/members`)
      .query(q ? { q } : {})
      .set(as)
      .expect(200)
      .then((res) => res.body.items as { phoneNumber: string | null; phoneVerifiedAt: string | null }[]);
  /** The phone and phone_verified_at columns of the members CSV, one row per member. */
  const csvPhones = async (organizationId: string) => {
    const res = await ctx
      .http()
      .get(`/v1/console/organizations/${organizationId}/exports/members.csv`)
      .set(as)
      .buffer(true)
      .expect(200);
    return res.text
      .replace(/^\uFEFF/, '')
      .split('\r\n')
      .filter(Boolean)
      .slice(1)
      .map((line) => line.split(',').slice(4, 6));
  };
  const membership = async (organizationId: string) =>
    (
      await ctx.db.select().from(organizationEndUsers).where(eq(organizationEndUsers.organizationId, organizationId))
    )[0];

  beforeEach(async () => {
    otherId = (await seedOrganization(ctx.db, { name: 'Tea House', signInOrigins: [SHOP] })).id;
    const owner = (await ctx.http().post('/v1/console/auth/google').send({ idToken: 'owner' }).expect(201)).body.user
      .id as string;
    await ctx.db.insert(schema.organizationMemberships).values([
      { organizationId: orgId, systemUserId: owner, role: 'OWNER' },
      { organizationId: otherId, systemUserId: owner, role: 'OWNER' },
    ]);
  });

  it('asks once, without a code, when a customer with a number joins another business; declining hides it there', async () => {
    await signIn();
    expect((await membership(orgId)).phoneConsentAt).toEqual(expect.any(Date));

    const requestId = await start({ organizationId: otherId });
    expect((await complete(requestId).expect(200)).body).toEqual({
      phoneShareRequired: true,
      phoneNumberEnding: '5678',
    });
    expect(await membership(otherId)).toBeUndefined();
    // This step takes no code, and the code routes take no share.
    await sendPhone(requestId).expect(400);
    await verifyPhone(requestId, '123456').expect(400);
    await sharePhone(requestId, 'yes').expect(400);

    const declined = await sharePhone(requestId, false).expect(200);
    expect(declined.body.customerToken).toEqual(expect.any(String));
    expect(await membership(otherId)).toMatchObject({ id: declined.body.user.memberId, phoneConsentAt: null });
    await sharePhone(requestId, true).expect(404);

    // The business they signed up with sees the number; the other one doesn't, nor finds them by it.
    expect(await members(orgId)).toEqual([
      expect.objectContaining({ phoneNumber: PHONE, phoneVerifiedAt: expect.any(String) }),
    ]);
    expect(await members(otherId)).toEqual([expect.objectContaining({ phoneNumber: null, phoneVerifiedAt: null })]);
    expect(await members(orgId, '912345678')).toHaveLength(1);
    expect(await members(otherId, '912345678')).toEqual([]);
    expect(await members(otherId, 'Sam')).toHaveLength(1);
    expect(await csvPhones(orgId)).toEqual([["'" + PHONE, expect.stringMatching(/^\d{4}-/)]]);
    expect(await csvPhones(otherId)).toEqual([['', '']]);

    // Asked once: the next sign-in there goes straight through.
    expect((await complete(await start({ organizationId: otherId })).expect(200)).body.customerToken).toEqual(
      expect.any(String),
    );
  });

  it('shows the number to both businesses once the customer agrees, and a new number too', async () => {
    await signIn();
    const { customerToken } = await signIn({ organizationId: otherId }, 'google-jwt', PHONE, true);
    expect(await members(otherId)).toEqual([expect.objectContaining({ phoneNumber: PHONE })]);
    expect(await csvPhones(otherId)).toEqual([["'" + PHONE, expect.stringMatching(/^\d{4}-/)]]);

    // Changed through the second business: both still see it, now the new one.
    const NEW = '+84987654321';
    await ctx
      .http()
      .post('/v1/identity/phone/send')
      .send({ customerToken, phoneNumber: NEW, consent: true })
      .expect(200);
    await ctx
      .http()
      .post('/v1/identity/phone/confirm')
      .send({ customerToken, phoneNumber: NEW, code: (await lastCode(NEW))! })
      .expect(200);
    expect(await members(orgId)).toEqual([expect.objectContaining({ phoneNumber: NEW })]);
    expect(await members(otherId)).toEqual([expect.objectContaining({ phoneNumber: NEW })]);
  });

  it('shares a number added later only with the business whose sign-in the customer used', async () => {
    // A customer from before OCT-280, a member of `orgId` and of another business, with no number.
    const endUser = await existingCustomer();
    await ctx.db.insert(organizationEndUsers).values({ organizationId: otherId, endUserId: endUser.id });
    const { customerToken } = await signIn({ organizationId: otherId });

    await ctx
      .http()
      .post('/v1/identity/phone/send')
      .send({ customerToken, phoneNumber: PHONE, consent: true })
      .expect(200);
    await ctx
      .http()
      .post('/v1/identity/phone/confirm')
      .send({ customerToken, phoneNumber: PHONE, code: (await lastCode())! })
      .expect(200);
    expect(await members(otherId)).toEqual([expect.objectContaining({ phoneNumber: PHONE })]);
    // Joining `orgId` now asks, like any business they never shared it with.
    const requestId = await start();
    expect((await complete(requestId).expect(200)).body).toMatchObject({ phoneShareRequired: true });
    await sharePhone(requestId, false).expect(200);
    expect(await members(orgId)).toEqual([expect.objectContaining({ phoneNumber: null })]);
  });

  it('backfills the consent a customer gave at sign-up onto the first business they joined', async () => {
    const [endUser] = await ctx.db
      .insert(endUsers)
      .values({ suiAddress: '0xold', phoneNumber: PHONE, phoneVerifiedAt: new Date(), phoneConsentAt: new Date() })
      .returning();
    await ctx.db.insert(organizationEndUsers).values([
      { organizationId: orgId, endUserId: endUser.id, joinedAt: new Date(Date.now() - 60_000) },
      { organizationId: otherId, endUserId: endUser.id },
    ]);
    const migration = readFileSync(
      new URL('../../../db/postgres/migrations/0066_organization_phone_consent.sql', import.meta.url),
      'utf8',
    );
    await ctx.db.execute(sql.raw(migration.split('--> statement-breakpoint')[1]));
    expect((await membership(orgId)).phoneConsentAt).toEqual(endUser.phoneConsentAt);
    expect((await membership(otherId)).phoneConsentAt).toBeNull();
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

  // A website signs customers in to one organization only (trust.md §9.3, decided 2026-12-09): a
  // session key made on it must only ever serve that organization.
  it('refuses a website another organization already signs customers in on, without naming it', async () => {
    await seedOrganization(ctx.db, { name: 'Tea House', signInOrigins: ['https://taken.example'] });
    const res = await ctx
      .http()
      .put(path())
      .set(as('owner'))
      .send({ origins: [SHOP, 'https://taken.example/'] })
      .expect(409);
    expect(res.body.message).toContain('https://taken.example');
    expect(res.body.message).not.toContain('Tea House');
    expect((await ctx.http().get(path()).set(as('owner')).expect(200)).body).toEqual({ origins: [SHOP] });
    // Its own list again, unchanged or trimmed, is always fine.
    await ctx
      .http()
      .put(path())
      .set(as('owner'))
      .send({ origins: [SHOP] })
      .expect(200);
    await ctx.http().put(path()).set(as('owner')).send({ origins: [] }).expect(200);
  });

  // T4: an archived organization is gone for good, so its websites are free for the store's next
  // organization. A suspended one may come back, so it keeps them.
  it("frees the websites of an archived organization, and keeps a suspended one's", async () => {
    await seedOrganization(ctx.db, { name: 'Old shop', signInOrigins: ['https://moved.example'], status: 'ARCHIVED' });
    await seedOrganization(ctx.db, { name: 'Paused', signInOrigins: ['https://paused.example'], status: 'SUSPENDED' });
    await ctx
      .http()
      .put(path())
      .set(as('owner'))
      .send({ origins: [SHOP, 'https://moved.example'] })
      .expect(200);
    await ctx
      .http()
      .put(path())
      .set(as('owner'))
      .send({ origins: [SHOP, 'https://paused.example'] })
      .expect(409);
  });

  // Decided 2026-12-09 (Hiếu): every developer's own machine is http://localhost:3000, so local
  // addresses are exempt; only a real website belongs to one organization.
  it("lets several organizations list a developer's own machine", async () => {
    await seedOrganization(ctx.db, {
      name: 'Tea House',
      signInOrigins: ['http://localhost:3000', 'http://127.0.0.1:5173', 'http://[::1]:8080'],
    });
    const local = ['http://localhost:3000', 'http://127.0.0.1:5173', 'http://[::1]:8080'];
    await ctx.http().put(path()).set(as('owner')).send({ origins: local }).expect(200);
    // A real website still belongs to one organization only.
    await seedOrganization(ctx.db, { name: 'Copycat', signInOrigins: ['https://taken.example'] });
    await ctx
      .http()
      .put(path())
      .set(as('owner'))
      .send({ origins: [...local, 'https://taken.example'] })
      .expect(409);
  });

  it("refuses OctaP's own member portal as a store's website", async () => {
    const res = await ctx
      .http()
      .put(path())
      .set(as('owner'))
      .send({ origins: [SHOP, 'https://me.octap.test'] })
      .expect(409);
    expect(res.body.message).toContain('https://me.octap.test');
    expect((await ctx.http().get(path()).set(as('owner')).expect(200)).body).toEqual({ origins: [SHOP] });
    // Access still comes first: staff are refused for being staff.
    await ctx
      .http()
      .put(path())
      .set(as('staff'))
      .send({ origins: ['https://me.octap.test'] })
      .expect(403);
  });

  it('lets only one of two organizations claim the same website at the same time', async () => {
    const other = await seedOrganization(ctx.db, { name: 'Tea House' });
    await ctx.db
      .insert(schema.organizationMemberships)
      .values({ organizationId: other.id, systemUserId: ids.owner, role: 'OWNER' });
    const claim = (organizationId: string) =>
      ctx
        .http()
        .put(`/v1/console/organizations/${organizationId}/sign-in-origins`)
        .set(as('owner'))
        .send({ origins: ['https://contested.example'] });
    const statuses = (await Promise.all([claim(orgId), claim(other.id)])).map((res) => res.status).sort();
    expect(statuses).toEqual([200, 409]);
  });
});

describe('sign-in profile fields: what a new customer is asked besides name and phone', () => {
  let ids: Record<ConsoleActor, string>;
  const path = () => `/v1/console/organizations/${orgId}/sign-in-profile-fields`;
  const as = (actor: ConsoleActor) => ({ Authorization: `Bearer ${actor}` });
  const membership = async () => (await ctx.db.select().from(organizationEndUsers))[0];
  const customer = async () => (await ctx.db.select().from(endUsers))[0];

  /** A new customer signs up through the phone step with `details`, and is joined to the business. */
  async function signUp(details: Record<string, unknown>) {
    const requestId = await start();
    await complete(requestId).expect(200);
    await ctx
      .http()
      .post('/v1/identity/sign-in/phone')
      .send({ requestId, phoneNumber: PHONE, consent: true, ...details })
      .expect(200);
    return (await verifyPhone(requestId, (await lastCode())!).expect(200)).body as SignedIn;
  }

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

  it('asks for nothing more by default, and shows only the details the business turns on', async () => {
    expect((await ctx.http().get(path()).set(as('owner')).expect(200)).body).toEqual({ fields: [] });
    const plain = (await page().expect(200)).text;
    expect(plain).not.toContain('id="date-of-birth"');
    expect(plain).not.toContain('id="gender"');
    expect(plain).not.toContain('id="address"');

    const saved = await ctx
      .http()
      .put(path())
      .set(as('developer'))
      .send({ fields: ['ADDRESS', 'DATE_OF_BIRTH'] })
      .expect(200);
    // Kept in the page's order, whatever order they were sent in.
    expect(saved.body).toEqual({ fields: ['DATE_OF_BIRTH', 'ADDRESS'] });
    const asking = (await page().expect(200)).text;
    expect(asking).toContain('id="date-of-birth"');
    expect(asking).toContain('id="address"');
    expect(asking).not.toContain('id="gender"');
    expect(asking.indexOf('id="date-of-birth"')).toBeLessThan(asking.indexOf('id="address"'));

    const [audit] = await ctx.db
      .select()
      .from(schema.auditLog)
      .where(eq(schema.auditLog.action, 'organization.sign_in_profile_fields_updated'));
    expect(audit).toMatchObject({
      organizationId: orgId,
      actorId: ids.developer,
      changes: { signInProfileFields: { from: [], to: ['DATE_OF_BIRTH', 'ADDRESS'] } },
    });
  });

  it('refuses staff, strangers and invalid lists', async () => {
    await ctx.http().get(path()).set(as('staff')).expect(403);
    await ctx.http().put(path()).set(as('staff')).send({ fields: [] }).expect(403);
    await ctx.http().get(path()).expect(401);
    await ctx
      .http()
      .put(path())
      .set(as('owner'))
      .send({ fields: ['SHOE_SIZE'] })
      .expect(400);
    await ctx.http().put(path()).set(as('owner')).send({ fields: 'GENDER' }).expect(400);
    await ctx.http().put(path()).set(as('owner')).send({ fields: [], extra: true }).expect(400);
    expect((await ctx.http().get(path()).set(as('owner')).expect(200)).body).toEqual({ fields: [] });
  });

  it('saves what the customer gave once the number is verified, and shares it with this business', async () => {
    await ctx
      .http()
      .put(path())
      .set(as('owner'))
      .send({ fields: ['DATE_OF_BIRTH', 'GENDER', 'ADDRESS'] })
      .expect(200);
    // Every detail is optional: this customer leaves the address empty.
    const done = await signUp({ dateOfBirth: '1995-08-24', gender: 'FEMALE', address: '  ' });
    expect(await customer()).toMatchObject({ dateOfBirth: '1995-08-24', gender: 'FEMALE', address: null });
    expect(await membership()).toMatchObject({
      id: done.user.memberId,
      sharedProfileFields: ['DATE_OF_BIRTH', 'GENDER'],
    });

    const members = await ctx.http().get(`/v1/console/organizations/${orgId}/members`).set(as('owner')).expect(200);
    expect(members.body.items[0]).toMatchObject({ dateOfBirth: '1995-08-24', gender: 'FEMALE', address: null });
  });

  it('shows a business only the details shared with it', async () => {
    await ctx
      .http()
      .put(path())
      .set(as('owner'))
      .send({ fields: ['GENDER'] })
      .expect(200);
    await signUp({ gender: 'MALE' });
    // Given to another business, say: kept on the customer, not shared with this one.
    await ctx.db.update(endUsers).set({ dateOfBirth: '1990-01-02', address: '1 Main St' });
    const members = await ctx.http().get(`/v1/console/organizations/${orgId}/members`).set(as('owner')).expect(200);
    expect(members.body.items[0]).toMatchObject({ gender: 'MALE', dateOfBirth: null, address: null });
  });

  it('refuses, before sending a code, a detail the business does not ask for and one that is not valid', async () => {
    await ctx
      .http()
      .put(path())
      .set(as('owner'))
      .send({ fields: ['DATE_OF_BIRTH', 'GENDER'] })
      .expect(200);
    const requestId = await start();
    await complete(requestId).expect(200);
    const send = (details: Record<string, unknown>) =>
      ctx
        .http()
        .post('/v1/identity/sign-in/phone')
        .send({ requestId, phoneNumber: PHONE, consent: true, ...details });
    expect((await send({ address: '1 Main St' }).expect(400)).body.message).toMatch(/doesn't ask for ADDRESS/);
    await send({ dateOfBirth: '1995-02-30' }).expect(400);
    await send({ dateOfBirth: '2999-01-01' }).expect(400);
    await send({ gender: 'UNKNOWN' }).expect(400);
    expect(await lastCode()).toBeUndefined();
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
