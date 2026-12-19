import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { UnauthorizedException } from '@nestjs/common';
import { eq } from 'drizzle-orm';
import type { Redis } from 'ioredis';
import { REDIS_CLIENT } from '#infra/cache/redis.provider.js';
import { OneTimeCodesRepository } from '#infra/db/repositories/one-time-codes.repository.js';
import { createTestApp } from '../support/app.js';
import { resetDb, schema, seedOrganization } from '../support/db.js';

const ACTORS = ['admin', 'owner'] as const;
type Actor = (typeof ACTORS)[number];
const KEY = Buffer.alloc(32, 7).toString('base64');

/** OCT-423: one-time codes, mock-delivered as test messages a System Admin reads and checks. */
describe('one-time codes and test messages', () => {
  let ctx: Awaited<ReturnType<typeof createTestApp>>;
  let redis: Redis;
  const saved = { delivery: process.env.OTP_DELIVERY, key: process.env.OTP_CODE_KEY };
  const google = {
    verify: async (token: string) => {
      if (!(ACTORS as readonly string[]).includes(token)) throw new UnauthorizedException();
      return {
        subject: token,
        email: `${token}@example.com`,
        fullName: `${token} name`,
        avatarUrl: null,
        expiresAt: Math.floor(Date.now() / 1000) + 3600,
      };
    },
  };
  const as = (actor: Actor) => ({ Authorization: `Bearer ${actor}` });
  const send = (body: object, actor: Actor = 'admin') =>
    ctx.http().post('/v1/platform/test-messages').set(as(actor)).send(body);
  const verify = (body: object) => ctx.http().post('/v1/platform/test-messages/verify').set(as('admin')).send(body);
  const list = (query: Record<string, string> = {}) =>
    ctx.http().get('/v1/platform/test-messages').query(query).set(as('admin'));
  const phone = { channel: 'SMS', destination: '+84912345678' };
  /** The resend wait is Redis's; dropping it stands in for 60 seconds passing. */
  const waitResend = async () => {
    const keys = await redis.keys('otp:cooldown:*');
    if (keys.length) await redis.del(...keys);
  };
  const latest = async () => (await list().expect(200)).body.items[0];

  beforeAll(async () => {
    ctx = await createTestApp(undefined, google);
    redis = ctx.app.get<Redis>(REDIS_CLIENT);
  });
  afterAll(async () => {
    process.env.OTP_DELIVERY = saved.delivery;
    process.env.OTP_CODE_KEY = saved.key;
    if (saved.delivery === undefined) delete process.env.OTP_DELIVERY;
    if (saved.key === undefined) delete process.env.OTP_CODE_KEY;
    await ctx?.close();
  });
  beforeEach(async () => {
    process.env.OTP_DELIVERY = 'mock';
    process.env.OTP_CODE_KEY = KEY;
    await resetDb(ctx.db);
    // The limits live in Redis, which `resetDb` leaves alone. Only this spec's keys.
    const keys = await redis.keys('otp:*');
    if (keys.length) await redis.del(...keys);
    const ids: Partial<Record<Actor, string>> = {};
    for (const actor of ACTORS)
      ids[actor] = (await ctx.http().post('/v1/console/auth/google').send({ idToken: actor }).expect(201)).body.user.id;
    await ctx.db
      .update(schema.systemUsers)
      .set({ systemRole: 'SYSTEM_ADMIN' })
      .where(eq(schema.systemUsers.id, ids.admin!));
    const org = await seedOrganization(ctx.db);
    await ctx.db
      .insert(schema.organizationMemberships)
      .values({ organizationId: org.id, systemUserId: ids.owner!, role: 'OWNER' });
  });

  it('is for System Admins only', async () => {
    await send(phone, 'owner').expect(403);
    await ctx.http().get('/v1/platform/test-messages').set(as('owner')).expect(403);
    await ctx.http().get('/v1/platform/test-messages/status').set(as('owner')).expect(403);
    await ctx.http().get('/v1/platform/test-messages').expect(401);
  });

  it('shows nothing, and sends nothing, without mock delivery', async () => {
    delete process.env.OTP_DELIVERY;
    expect((await ctx.http().get('/v1/platform/test-messages/status').set(as('admin')).expect(200)).body).toEqual({
      delivery: 'off',
    });
    await list().expect(404);
    await send(phone).expect(404);
    await verify({ ...phone, code: '123456' }).expect(404);
    // A code key alone isn't enough either.
    process.env.OTP_DELIVERY = 'mock';
    delete process.env.OTP_CODE_KEY;
    await list().expect(404);
  });

  it('keeps an SMS code as a test message, stores only its hash, and takes it once', async () => {
    const sent = (await send({ channel: 'SMS', destination: '0912 345 678' }).expect(201)).body;
    expect(sent).toMatchObject({ channel: 'SMS', destination: '+84912345678' });
    const message = await latest();
    expect(message).toMatchObject({
      channel: 'SMS',
      destination: '+84912345678',
      purpose: 'TEST',
      emailed: false,
      status: 'WAITING',
      attempts: 0,
      usedAt: null,
    });
    expect(message.code).toMatch(/^\d{6}$/);
    expect(message.body).toContain(message.code);
    const [row] = await ctx.db.select().from(schema.oneTimeCodes);
    expect(row.codeHash).not.toContain(message.code);
    expect(row.codeHash).toMatch(/^[0-9a-f]{64}$/);

    const wrong = message.code === '000000' ? '111111' : '000000';
    expect((await verify({ ...phone, code: wrong }).expect(200)).body).toEqual({ valid: false });
    expect((await latest()).attempts).toBe(1);
    // Written another way, the same number.
    expect(
      (await verify({ channel: 'SMS', destination: '+84 912.345.678', code: message.code }).expect(200)).body,
    ).toEqual({
      valid: true,
    });
    expect(await latest()).toMatchObject({ status: 'USED' });
    expect((await verify({ ...phone, code: message.code }).expect(200)).body).toEqual({ valid: false });
  });

  it('keeps an email lowercased, and a code for one destination never works for another', async () => {
    await send({ channel: 'EMAIL', destination: ' Alice@Example.COM ' }).expect(201);
    const message = await latest();
    expect(message).toMatchObject({ channel: 'EMAIL', destination: 'alice@example.com' });
    expect(message.body).toContain(message.code);
    expect(
      (await verify({ channel: 'EMAIL', destination: 'bob@example.com', code: message.code }).expect(200)).body.valid,
    ).toBe(false);
    expect(
      (await verify({ channel: 'SMS', destination: '+84912345678', code: message.code }).expect(200)).body.valid,
    ).toBe(false);
    expect(
      (await verify({ channel: 'EMAIL', destination: 'ALICE@example.com', code: message.code }).expect(200)).body.valid,
    ).toBe(true);
  });

  it('waits 60 seconds between codes, and a newer code replaces the older', async () => {
    await send(phone).expect(201);
    const first = await latest();
    const refused = await send(phone).expect(429);
    expect(refused.body.message).toMatch(/Wait \d+ seconds/);
    await waitResend();
    await send(phone).expect(201);
    const [second, older] = (await list().expect(200)).body.items;
    expect(older).toMatchObject({ id: first.id, status: 'REPLACED' });
    expect(second.status).toBe('WAITING');
    expect((await verify({ ...phone, code: first.code }).expect(200)).body.valid).toBe(first.code === second.code);
    if (first.code !== second.code)
      expect((await verify({ ...phone, code: second.code }).expect(200)).body.valid).toBe(true);
  });

  it('sends a destination at most 5 codes an hour', async () => {
    for (let i = 0; i < 5; i += 1) {
      await send(phone).expect(201);
      await waitResend();
    }
    const refused = await send(phone).expect(429);
    expect(refused.body.message).toMatch(/last hour/);
    // Another destination still gets one.
    await send({ channel: 'SMS', destination: '+84987654321' }).expect(201);
  });

  it('sends an IP 20 codes an hour, and a refused IP spends nothing of the destination', async () => {
    await send(phone).expect(201);
    const [ipKey] = await redis.keys('otp:hour:ip:*');
    expect(ipKey).toBeDefined();
    await redis.set(ipKey, '20');
    await waitResend();
    const other = { channel: 'SMS', destination: '+84987654321' };
    expect((await send(other).expect(429)).body.message).toMatch(/last hour/);
    // The number refused for the IP got no resend wait and no count: it gets a code at once.
    expect(await redis.keys('otp:cooldown:*')).toEqual([]);
    expect(await redis.get('otp:hour:destination:SMS:+84987654321')).toBeNull();
    await redis.del(ipKey);
    await send(other).expect(201);
  });

  it('sends a requester 10 codes an hour, across destinations, and spends nothing of the destination', async () => {
    for (let i = 0; i < 10; i += 1) await send({ channel: 'EMAIL', destination: `user${i}@example.com` }).expect(201);
    expect((await send(phone).expect(429)).body.message).toMatch(/last hour/);
    expect(await redis.get('otp:hour:destination:SMS:+84912345678')).toBeNull();
    expect(await redis.keys('otp:cooldown:SMS:*')).toEqual([]);
  });

  it('sends no code when Redis cannot count', async () => {
    const incr = vi.spyOn(redis, 'incr').mockRejectedValueOnce(new Error('connection lost'));
    try {
      expect((await send(phone).expect(503)).body.message).toMatch(/cannot be sent right now/);
    } finally {
      incr.mockRestore();
    }
    expect(await ctx.db.select().from(schema.oneTimeCodes)).toHaveLength(0);
    await send(phone).expect(201);
  });

  it('locks a code after 5 wrong tries, even for the right one', async () => {
    await send(phone).expect(201);
    const { code } = await latest();
    const wrong = code === '000000' ? '111111' : '000000';
    for (let i = 0; i < 5; i += 1) expect((await verify({ ...phone, code: wrong }).expect(200)).body.valid).toBe(false);
    expect((await verify({ ...phone, code }).expect(200)).body.valid).toBe(false);
    expect(await latest()).toMatchObject({ status: 'LOCKED', attempts: 5 });
  });

  it('refuses an expired code', async () => {
    await send(phone).expect(201);
    const { code } = await latest();
    await ctx.db.update(schema.oneTimeCodes).set({ expiresAt: new Date(Date.now() - 1000) });
    expect((await verify({ ...phone, code }).expect(200)).body.valid).toBe(false);
    expect(await latest()).toMatchObject({ status: 'EXPIRED', attempts: 0 });
  });

  it('filters by channel and destination, and pages newest first', async () => {
    await send(phone).expect(201);
    await send({ channel: 'SMS', destination: '+84987654321' }).expect(201);
    await send({ channel: 'EMAIL', destination: 'alice@example.com' }).expect(201);
    expect((await list({ channel: 'EMAIL' }).expect(200)).body.items).toHaveLength(1);
    const mine = (await list({ channel: 'SMS', destination: '0912345678' }).expect(200)).body.items;
    expect(mine.map((item: { destination: string }) => item.destination)).toEqual(['+84912345678']);
    await list({ destination: '0912345678' }).expect(400);

    const first = (await list({ limit: '2' }).expect(200)).body;
    expect(first.items.map((item: { channel: string }) => item.channel)).toEqual(['EMAIL', 'SMS']);
    const second = (await list({ limit: '2', cursor: first.nextCursor }).expect(200)).body;
    expect(second.items.map((item: { destination: string }) => item.destination)).toEqual(['+84912345678']);
    expect(second.nextCursor).toBeNull();
  });

  it('refuses malformed requests', async () => {
    await send({ channel: 'FAX', destination: '+84912345678' }).expect(400);
    await send({ channel: 'SMS', destination: '12' }).expect(400);
    await send({ channel: 'EMAIL', destination: 'not-an-email' }).expect(400);
    await send({ ...phone, purpose: 'PHONE_VERIFY' }).expect(400);
    await verify({ ...phone }).expect(400);
    await list({ limit: '0' }).expect(400);
    await list({ cursor: 'nope' }).expect(400);
    // A malformed code is just wrong, never a hint.
    await send(phone).expect(201);
    expect((await verify({ ...phone, code: 'abc' }).expect(200)).body.valid).toBe(false);
  });

  it('deletes codes, and their test messages, a day after they were sent', async () => {
    await send(phone).expect(201);
    await ctx.db.update(schema.oneTimeCodes).set({ createdAt: new Date(Date.now() - 25 * 3600 * 1000) });
    await waitResend();
    await send({ channel: 'EMAIL', destination: 'alice@example.com' }).expect(201);
    const deleted = await ctx.app
      .get(OneTimeCodesRepository)
      .deleteSentBefore(new Date(Date.now() - 24 * 3600 * 1000), 100);
    expect(deleted).toBe(1);
    const left = (await list().expect(200)).body.items;
    expect(left.map((item: { channel: string }) => item.channel)).toEqual(['EMAIL']);
    expect(await ctx.db.select().from(schema.testMessages)).toHaveLength(1);
  });
});
