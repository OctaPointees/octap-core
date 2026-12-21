import { createHash } from 'node:crypto';
import { Redis } from 'ioredis';
import { and, desc, eq } from 'drizzle-orm';
import { REDIS_CLIENT } from '#infra/cache/redis.provider.js';
import { UnauthorizedException } from '@nestjs/common';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { PUBLIC_RATE_LIMIT_MAX_REQUESTS } from '#infra/auth/public-rate-limit.guard.js';
import { EnokiTokenRejectedError } from '#infra/clients/enoki/enoki.client.js';
import type { DrizzleDb } from '#infra/db/postgres.provider.js';
import { customers, organizationCustomers } from '#infra/db/schema/members.schema.js';
import { organizations } from '#infra/db/schema/organizations.schema.js';
import { createTestApp } from '../support/app.js';
import { EPHEMERAL_PUBLIC_KEY, customerToken } from '../support/customer.js';
import { resetDb, schema, seedCredential, seedMember, seedOrganization } from '../support/db.js';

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

/** Signs in as the popup would, through the phone step when Core asks for it. */
async function signIn(query: Record<string, string> = {}, credential = 'google-jwt', phoneNumber = PHONE) {
  const requestId = await start(query);
  const { body } = await complete(requestId, credential).expect(200);
  if (!body.phoneRequired) return body as SignedIn;
  const sent = await sendPhone(requestId, phoneNumber).expect(200);
  return (await verifyPhone(requestId, (await lastCode(sent.body.phoneNumber))!).expect(200)).body as SignedIn;
}

/** A member of `organizationId` from before OCT-280: no number there. */
async function existingMember(organizationId = orgId, suiAddress = '0xzklogin') {
  const [customer] = await ctx.db.insert(customers).values({ suiAddress }).returning();
  await ctx.db.insert(organizationCustomers).values({ organizationId, customerId: customer.id });
  return customer;
}

/** Another customer, a member of `organizationId` with `phoneNumber` there. */
async function memberWithNumber(organizationId: string, phoneNumber: string) {
  const { member } = await seedMember(ctx.db, organizationId);
  await ctx.db
    .update(organizationCustomers)
    .set({ phoneNumber, phoneVerifiedAt: new Date(), infoConsentAt: new Date() })
    .where(eq(organizationCustomers.id, member.id));
}

/** The customer's membership of `organizationId`. */
const membershipAt = async (organizationId = orgId) =>
  (
    await ctx.db.select().from(organizationCustomers).where(eq(organizationCustomers.organizationId, organizationId))
  )[0];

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
    const [member] = await ctx.db.select().from(organizationCustomers);
    expect(member).toMatchObject({ id: result.user.memberId, organizationId: orgId });
  });

  it('enrolls once: a later sign-in returns the same member, also under concurrent sign-ins', async () => {
    const first = await signIn();
    expect((await signIn()).user.memberId).toBe(first.user.memberId);

    // The same customer joining another business in three tabs at once, each with its own number.
    orgId = (await seedOrganization(ctx.db, { signInOrigins: [SHOP] })).id;
    const requests = await Promise.all([1, 2, 3].map(() => start()));
    const asked = await Promise.all(requests.map((id) => complete(id).expect(200)));
    expect(asked.map((res) => res.body.phoneRequired)).toEqual([true, true, true]);
    const numbers = ['+84911111111', '+84922222222', '+84933333333'];
    for (const [i, id] of requests.entries()) await sendPhone(id, numbers[i]).expect(200);
    const codes = await Promise.all(numbers.map((number) => lastCode(number)));
    const results = await Promise.all(requests.map((id, i) => verifyPhone(id, codes[i]!).expect(200)));
    expect(new Set(results.map((res) => res.body.user.memberId)).size).toBe(1);
    const joined = await ctx.db
      .select()
      .from(organizationCustomers)
      .where(eq(organizationCustomers.organizationId, orgId));
    expect(joined).toHaveLength(1);
    expect(numbers).toContain(joined[0].phoneNumber);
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
    expect(await ctx.db.select().from(organizationCustomers)).toEqual([]);
  });

  it('answers 401, not 5xx, for a token Enoki rejects, and 500 for anything else', async () => {
    ctx.adapters.enoki.resolveZkLoginAddress.mockRejectedValueOnce(new EnokiTokenRejectedError('jwt_error'));
    await complete(await start()).expect(401);

    ctx.adapters.enoki.resolveZkLoginAddress.mockRejectedValueOnce(new Error('Enoki is down'));
    await complete(await start()).expect(500);
  });

  it('refuses a blocked customer', async () => {
    await signIn();
    await ctx.db.update(customers).set({ status: 'BLOCKED' });
    await complete(await start()).expect(403);
  });

  describe('when the organization is suspended while a new customer signs up', () => {
    /** Signs up as far as the code, and returns the call that verifies it. */
    async function readyToVerify() {
      const requestId = await start();
      await complete(requestId).expect(200);
      await sendPhone(requestId).expect(200);
      const code = (await lastCode())!;
      return () => verifyPhone(requestId, code).then((res) => res);
    }

    const memberships = () =>
      ctx.db.select().from(organizationCustomers).where(eq(organizationCustomers.organizationId, orgId));
    const suspend = (db: DrizzleDb) =>
      db.update(organizations).set({ status: 'SUSPENDED' }).where(eq(organizations.id, orgId));

    it('creates no membership after a committed suspension', async () => {
      const verify = await readyToVerify();
      await suspend(ctx.db);
      expect((await verify()).status).toBe(409);
      expect(await memberships()).toEqual([]);
    });

    it('waits for a suspension still in progress, then refuses', async () => {
      const verify = await readyToVerify();
      let response!: ReturnType<typeof verify>;
      let settled = false;

      await ctx.db.transaction(async (tx) => {
        await suspend(tx as unknown as DrizzleDb);
        response = verify();
        void response.then(() => (settled = true));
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

describe('the phone step of a customer new to the business (OCT-280)', () => {
  const memberships = () => ctx.db.select().from(organizationCustomers);
  const customer = async () => (await ctx.db.select().from(customers))[0];

  it('finishes sign-in only once the number is verified, and joins the business with it then', async () => {
    const requestId = await start();
    const first = await complete(requestId).expect(200);
    expect(first.body).toEqual({ phoneRequired: true, displayName: 'Sam Shopper' });
    expect(await memberships()).toEqual([]);
    // Google's email is kept on the customer already; a name and a number are the business's.
    expect(await customer()).toMatchObject({ email: 'shopper@example.com' });

    await verifyPhone(requestId, '123456').expect(400);
    const sent = await sendPhone(requestId, '0912 345 678').expect(200);
    expect(sent.body).toEqual({ phoneNumber: PHONE, expiresAt: expect.any(String), resendAfter: expect.any(String) });
    const code = (await lastCode())!;
    // The sign-in template, naming the business as one GSM-7 SMS can carry it ("Bean <Shop>").
    const [message] = await ctx.db.select({ body: schema.testMessages.body }).from(schema.testMessages);
    expect(message!.body).toBe(
      `OctaP: Ma xac minh so dien thoai de tham gia Bean Shop la ${code}. Het han sau 5 phut. Khong chia se ma nay voi bat ky ai.`,
    );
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
    expect(member).toMatchObject({
      id: done.body.user.memberId,
      organizationId: orgId,
      displayName: 'Sam Shopper',
      phoneNumber: PHONE,
      phoneVerifiedAt: expect.any(Date),
      infoConsentAt: expect.any(Date),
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

  it("refuses another member's number only after its right code, so the page tells no one whose it is", async () => {
    await memberWithNumber(orgId, PHONE);
    const requestId = await start();
    await complete(requestId).expect(200);

    // Sent like any number: a wrong code reads the same as for a free one.
    await sendPhone(requestId, '0912345678').expect(200);
    const code = (await lastCode())!;
    await verifyPhone(requestId, code === '000000' ? '111111' : '000000').expect(400);
    await waitResend();
    await sendPhone(requestId, '0912345678').expect(200);
    expect((await verifyPhone(requestId, (await lastCode())!).expect(409)).body.message).toMatch(/another member/);
    // The step stays: another number works.
    await waitResend();
    await sendPhone(requestId, '0987 654 321').expect(200);
    await verifyPhone(requestId, (await lastCode('+84987654321'))!).expect(200);
  });

  it("takes a number another business's member has: a number is unique within one business only", async () => {
    const elsewhere = (await seedOrganization(ctx.db)).id;
    await memberWithNumber(elsewhere, PHONE);
    await signIn();
    expect(await membershipAt()).toMatchObject({ phoneNumber: PHONE });
  });

  it('tells a new customer at once, in plain words, when codes are off here', async () => {
    delete process.env.OTP_DELIVERY;
    try {
      const refused = await complete(await start()).expect(503);
      expect(refused.body.message).toBe("New accounts can't be created here right now. Please try again later.");
      expect(await ctx.db.select().from(schema.organizationCustomers)).toEqual([]);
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

  it('refuses a share step left from before this release: that sign-in starts again', async () => {
    const requestId = await start();
    await complete(requestId).expect(200);
    const redis = ctx.app.get<Redis>(REDIS_CLIENT);
    const key = `customer-sign-in:phone:${createHash('sha256').update(requestId).digest('hex')}`;
    await redis.set(key, JSON.stringify({ ...JSON.parse((await redis.get(key))!), step: 'SHARE' }), 'EX', 60);
    await sendPhone(requestId).expect(404);
    await ctx.http().post('/v1/identity/sign-in/phone/share').send({ requestId, share: true }).expect(404);
  });

  it('does not ask a member of this business again, who can add a number later', async () => {
    await existingMember();
    const result = (await complete(await start()).expect(200)).body;
    expect(result.customerToken).toEqual(expect.any(String));
    expect(await membershipAt()).toMatchObject({ phoneNumber: null });
  });

  it('asks a customer of another business too: each business keeps its own name and number', async () => {
    await signIn();
    const other = (await seedOrganization(ctx.db, { signInOrigins: [SHOP] })).id;
    const requestId = await start({ organizationId: other });
    expect((await complete(requestId).expect(200)).body).toEqual({ phoneRequired: true, displayName: 'Sam Shopper' });
    await ctx
      .http()
      .post('/v1/identity/sign-in/phone')
      .send({ requestId, phoneNumber: '0987 654 321', consent: true, displayName: 'Sam N.' })
      .expect(200);
    await verifyPhone(requestId, (await lastCode('+84987654321'))!).expect(200);
    expect(await membershipAt(orgId)).toMatchObject({ displayName: 'Sam Shopper', phoneNumber: PHONE });
    expect(await membershipAt(other)).toMatchObject({ displayName: 'Sam N.', phoneNumber: '+84987654321' });
  });

  it("offers Google's current name at each sign-up, and never renames a member", async () => {
    await signIn();
    googleName = 'Samantha Shopper';
    await signIn();
    expect(await membershipAt()).toMatchObject({ displayName: 'Sam Shopper' });
    const other = (await seedOrganization(ctx.db, { signInOrigins: [SHOP] })).id;
    expect((await complete(await start({ organizationId: other })).expect(200)).body).toMatchObject({
      displayName: 'Samantha Shopper',
    });
  });

  it('gives the business the name typed at sign-up once the number is verified', async () => {
    const requestId = await start();
    await complete(requestId).expect(200);
    await ctx
      .http()
      .post('/v1/identity/sign-in/phone')
      .send({ requestId, phoneNumber: PHONE, consent: true, displayName: '  Sam   Nguyen ' })
      .expect(200);
    // Nothing is saved before the code.
    expect(await memberships()).toEqual([]);
    await verifyPhone(requestId, (await lastCode())!).expect(200);
    expect(await membershipAt()).toMatchObject({ displayName: 'Sam Nguyen' });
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
    await ctx.db.insert(customers).values({ suiAddress: '0xother', email: 'shopper@example.com' });
    await signIn();
    const mine = await ctx.db.select().from(customers).where(eq(customers.suiAddress, '0xzklogin'));
    expect(mine[0]).toMatchObject({ email: null });
    // Nothing else changed: the next sign-in writes nothing.
    await signIn();
    const again = await ctx.db.select().from(customers).where(eq(customers.suiAddress, '0xzklogin'));
    expect(again[0].updatedAt).toEqual(mine[0].updatedAt);
  });
});

describe('a signed-in member changes their number at a business (OCT-280)', () => {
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
    expect(await membershipAt()).toMatchObject({ phoneNumber: NEW });
    // The old number is free: another member of the business can have it.
    await memberWithNumber(orgId, PHONE);
  });

  it('refuses a number another member has, the number they already have, and a bad sign-in', async () => {
    const { customerToken } = await signIn();
    await memberWithNumber(orgId, NEW);

    // A code goes out like for any number; the number is refused only after the right code.
    await send({ customerToken, phoneNumber: NEW, consent: true }).expect(200);
    expect(
      (await confirm({ customerToken, phoneNumber: NEW, code: (await lastCode(NEW))! }).expect(409)).body.message,
    ).toMatch(/another member/);
    await send({ customerToken, phoneNumber: PHONE, consent: true }).expect(400);
    await send({ customerToken, phoneNumber: '0911 111 111', consent: false }).expect(400);
    await send({ customerToken: `${customerToken}x`, phoneNumber: '0911 111 111', consent: true }).expect(401);
    await send({ phoneNumber: '0911 111 111', consent: true }).expect(401);
    await confirm({ customerToken: 'nope', phoneNumber: NEW, code: '123456' }).expect(401);

    await ctx.db.update(customers).set({ status: 'BLOCKED' }).where(eq(customers.suiAddress, '0xzklogin'));
    await send({ customerToken, phoneNumber: '0911 111 111', consent: true }).expect(403);
  });

  it('refuses the code once the number was taken in the meantime', async () => {
    const { customerToken } = await signIn();
    await send({ customerToken, phoneNumber: NEW, consent: true }).expect(200);
    const code = (await lastCode(NEW))!;
    await memberWithNumber(orgId, NEW);
    await confirm({ customerToken, phoneNumber: NEW, code }).expect(409);
  });

  it('changes the number at the business whose sign-in the customer used only', async () => {
    await signIn();
    const other = (await seedOrganization(ctx.db, { signInOrigins: [SHOP] })).id;
    const { customerToken } = await signIn({ organizationId: other }, 'google-jwt', '+84911111111');
    await send({ customerToken, phoneNumber: NEW, consent: true }).expect(200);
    await confirm({ customerToken, phoneNumber: NEW, code: (await lastCode(NEW))! }).expect(200);
    expect(await membershipAt(orgId)).toMatchObject({ phoneNumber: PHONE });
    expect(await membershipAt(other)).toMatchObject({ phoneNumber: NEW });
  });
});

describe('what each business sees of a member (OCT-424)', () => {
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
      .map((line) => line.split(',').slice(3, 5));
  };

  beforeEach(async () => {
    otherId = (await seedOrganization(ctx.db, { name: 'Tea House', signInOrigins: [SHOP] })).id;
    const owner = (await ctx.http().post('/v1/console/auth/google').send({ idToken: 'owner' }).expect(201)).body.user
      .id as string;
    await ctx.db.insert(schema.organizationMemberships).values([
      { organizationId: orgId, systemUserId: owner, role: 'OWNER' },
      { organizationId: otherId, systemUserId: owner, role: 'OWNER' },
    ]);
  });

  it('shows each business only the number given to it, and finds the member by it there only', async () => {
    await signIn();
    await signIn({ organizationId: otherId }, 'google-jwt', '+84987654321');

    expect(await members(orgId)).toEqual([
      expect.objectContaining({ phoneNumber: PHONE, phoneVerifiedAt: expect.any(String) }),
    ]);
    expect(await members(otherId)).toEqual([expect.objectContaining({ phoneNumber: '+84987654321' })]);
    expect(await members(orgId, '912345678')).toHaveLength(1);
    expect(await members(otherId, '912345678')).toEqual([]);
    expect(await members(otherId, '987654321')).toHaveLength(1);
    expect(await members(otherId, 'Sam')).toHaveLength(1);
    expect(await csvPhones(orgId)).toEqual([["'" + PHONE, expect.stringMatching(/^\d{4}-/)]]);
    expect(await csvPhones(otherId)).toEqual([["'+84987654321", expect.stringMatching(/^\d{4}-/)]]);
  });

  it('shows no number for a member from before who gave none, until they add one there', async () => {
    await existingMember(otherId);
    const { customerToken } = await signIn({ organizationId: otherId });
    expect(await members(otherId)).toEqual([expect.objectContaining({ phoneNumber: null })]);
    expect(await csvPhones(otherId)).toEqual([['', '']]);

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
      .update(organizationCustomers)
      .set({ status: 'BLOCKED' })
      .where(and(eq(organizationCustomers.id, user.memberId)));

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
  const membership = async () => (await ctx.db.select().from(organizationCustomers))[0];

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

  it('gives what the customer typed to this business once the number is verified', async () => {
    await ctx
      .http()
      .put(path())
      .set(as('owner'))
      .send({ fields: ['DATE_OF_BIRTH', 'GENDER', 'ADDRESS'] })
      .expect(200);
    // Every detail is optional: this customer leaves the address empty.
    const done = await signUp({ dateOfBirth: '1995-08-24', gender: 'FEMALE', address: '  ' });
    expect(await membership()).toMatchObject({
      id: done.user.memberId,
      dateOfBirth: '1995-08-24',
      gender: 'FEMALE',
      address: null,
    });

    const members = await ctx.http().get(`/v1/console/organizations/${orgId}/members`).set(as('owner')).expect(200);
    expect(members.body.items[0]).toMatchObject({ dateOfBirth: '1995-08-24', gender: 'FEMALE', address: null });
  });

  it('asks for occupation, monthly income and marital status when the business turns them on', async () => {
    const saved = await ctx
      .http()
      .put(path())
      .set(as('owner'))
      .send({ fields: ['MARITAL_STATUS', 'OCCUPATION', 'MONTHLY_INCOME'] })
      .expect(200);
    expect(saved.body).toEqual({ fields: ['OCCUPATION', 'MONTHLY_INCOME', 'MARITAL_STATUS'] });
    const asking = (await page().expect(200)).text;
    const at = (id: string) => asking.indexOf(`id="${id}"`);
    expect(at('occupation')).toBeGreaterThan(0);
    expect(at('occupation')).toBeLessThan(at('monthly-income'));
    expect(at('monthly-income')).toBeLessThan(at('marital-status'));

    await signUp({ occupation: '  Kỹ sư   phần mềm ', monthlyIncome: 'FROM_20M_TO_50M', maritalStatus: 'MARRIED' });
    const given = { occupation: 'Kỹ sư phần mềm', monthlyIncome: 'FROM_20M_TO_50M', maritalStatus: 'MARRIED' };
    expect(await membership()).toMatchObject(given);
    const members = await ctx.http().get(`/v1/console/organizations/${orgId}/members`).set(as('owner')).expect(200);
    expect(members.body.items[0]).toMatchObject(given);
    // In the members CSV after the earlier details, before the marketing consents.
    const csv = await ctx
      .http()
      .get(`/v1/console/organizations/${orgId}/exports/members.csv`)
      .set(as('owner'))
      .buffer(true)
      .expect(200);
    const [header, row] = csv.text.replace(/^\uFEFF/, '').split('\r\n');
    expect(header.split(',').slice(-6, -3)).toEqual(['occupation', 'monthly_income', 'marital_status']);
    expect(row.split(',').slice(-6, -3)).toEqual(['Kỹ sư phần mềm', 'FROM_20M_TO_50M', 'MARRIED']);
  });

  it('asks about offers per channel, unticked, and records each yes with the time the customer agreed', async () => {
    await ctx
      .http()
      .put(path())
      .set(as('owner'))
      .send({ fields: ['MARKETING_ZALO', 'MARKETING_EMAIL'] })
      .expect(200);
    const asking = (await page().expect(200)).text;
    expect(asking).toContain('<input id="marketing-email" type="checkbox">');
    expect(asking).toContain('<input id="marketing-zalo" type="checkbox">');
    expect(asking).not.toContain('id="marketing-sms"');
    // Only boxes: the page asks for no other detail.
    expect(asking).not.toContain('a few details');

    // An unticked box says no; a ticked one for a channel the business doesn't ask about is refused.
    const requestId = await start();
    await complete(requestId).expect(200);
    const send = (details: Record<string, unknown>) =>
      ctx
        .http()
        .post('/v1/identity/sign-in/phone')
        .send({ requestId, phoneNumber: PHONE, consent: true, ...details });
    expect((await send({ marketingSms: true }).expect(400)).body.message).toMatch(/doesn't ask for MARKETING_SMS/);
    await send({ marketingEmail: 'yes' }).expect(400);
    expect(await lastCode()).toBeUndefined();
    await send({ marketingEmail: true, marketingSms: false, marketingZalo: false }).expect(200);
    await verifyPhone(requestId, (await lastCode())!).expect(200);

    const joined = await membership();
    expect(joined.emailMarketingConsentAt).toEqual(joined.infoConsentAt);
    expect(joined).toMatchObject({ smsMarketingConsentAt: null, zaloMarketingConsentAt: null });
    const members = await ctx.http().get(`/v1/console/organizations/${orgId}/members`).set(as('owner')).expect(200);
    expect(members.body.items[0].marketingConsent).toEqual({
      email: joined.infoConsentAt!.toISOString(),
      sms: null,
      zalo: null,
    });
    const csv = await ctx
      .http()
      .get(`/v1/console/organizations/${orgId}/exports/members.csv`)
      .set(as('owner'))
      .buffer(true)
      .expect(200);
    const [header, row] = csv.text.replace(/^\uFEFF/, '').split('\r\n');
    expect(header.split(',').slice(-3)).toEqual([
      'email_marketing_consent_at',
      'sms_marketing_consent_at',
      'zalo_marketing_consent_at',
    ]);
    const [email, sms, zalo] = row.split(',').slice(-3);
    expect(email).toMatch(/^\d{4}-\d{2}-\d{2}/);
    expect([sms, zalo]).toEqual(['', '']);
  });

  it("keeps each business's details apart", async () => {
    await ctx
      .http()
      .put(path())
      .set(as('owner'))
      .send({ fields: ['GENDER'] })
      .expect(200);
    await signUp({ gender: 'MALE' });
    const other = (await seedOrganization(ctx.db, { signInOrigins: [SHOP], signInProfileFields: ['GENDER'] })).id;
    const requestId = await start({ organizationId: other });
    await complete(requestId).expect(200);
    await waitResend();
    await ctx
      .http()
      .post('/v1/identity/sign-in/phone')
      .send({ requestId, phoneNumber: PHONE, consent: true, gender: 'OTHER' })
      .expect(200);
    await verifyPhone(requestId, (await lastCode())!).expect(200);

    const members = await ctx.http().get(`/v1/console/organizations/${orgId}/members`).set(as('owner')).expect(200);
    expect(members.body.items[0]).toMatchObject({ gender: 'MALE', dateOfBirth: null, address: null });
    const there = await ctx.db
      .select()
      .from(organizationCustomers)
      .where(eq(organizationCustomers.organizationId, other));
    expect(there[0]).toMatchObject({ gender: 'OTHER' });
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
