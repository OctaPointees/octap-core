import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import type { Redis } from 'ioredis';
import { REDIS_CLIENT } from '#infra/cache/redis.provider.js';
import { createTestApp } from './support/app.js';
import { resetDb, schema, seedLicensePlans, seedOrganization, testNationalId } from './support/db.js';
import { SLUG_CHECK_RATE_LIMIT_PER_MINUTE } from '#domain/organizations/organization-slugs.service.js';

/** OCT-367: one set of slug rules, an availability check with suggestions, and Owner renames that redirect. */
describe('organization slugs', () => {
  let ctx: Awaited<ReturnType<typeof createTestApp>>;
  let orgId: string;
  let ids: Record<string, string>;
  const auth = (actor: string) => `Bearer ${actor}`;
  const check = (query: Record<string, string>, actor = 'applicant') =>
    ctx.http().get('/v1/console/organization-slugs/check').query(query).set('Authorization', auth(actor));
  const resolve = (slug: string) => ctx.http().get(`/v1/organizations/resolve/${encodeURIComponent(slug)}`);
  const apply = (slug: string) =>
    ctx.http().post('/v1/console/organization-requests').set('Authorization', auth('applicant')).send({
      name: 'New Business',
      slug,
      organizationType: 'INDIVIDUAL_HOUSEHOLD',
      nationalId: testNationalId(),
      website: 'https://shop.example/',
      termsUrl: 'https://shop.example/terms',
      description: 'A shop that sells things',
      representativeName: 'Business Owner',
    });
  const changeSlug = (slug: unknown, actor = 'owner') =>
    ctx.http().put(`/v1/console/organizations/${orgId}/slug`).set('Authorization', auth(actor)).send({ slug });
  const rename = (slug: string) => changeSlug(slug).expect(200);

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
  beforeEach(async () => {
    // Stubs are undone after each test (`unstubEnvs` in vitest.config.ts).
    vi.stubEnv('ORG_SLUG_ENTRY_ENABLED', 'true');
    await resetDb(ctx.db);
    await seedLicensePlans(ctx.db);
    // Rate-limit counters live in Redis, which `resetDb` leaves alone. Only this spec's: other spec
    // files share the Redis.
    const redis = ctx.app.get<Redis>(REDIS_CLIENT);
    const keys = await redis.keys('ratelimit:slug-check:*');
    if (keys.length) await redis.del(...keys);
    ids = {};
    for (const actor of ['owner', 'developer', 'admin', 'applicant'])
      ids[actor] = (await ctx.http().post('/v1/console/auth/google').send({ idToken: actor })).body.user.id;
    await ctx.db
      .update(schema.systemUsers)
      .set({ systemRole: 'SYSTEM_ADMIN' })
      .where(eq(schema.systemUsers.id, ids.admin));
    orgId = (await seedOrganization(ctx.db, { slug: 'cafe-old', name: 'Cafe Old' })).id;
    await ctx.db.insert(schema.organizationMemberships).values([
      { organizationId: orgId, systemUserId: ids.owner, role: 'OWNER' },
      { organizationId: orgId, systemUserId: ids.developer, role: 'BUSINESS_DEVELOPER' },
    ]);
  });

  describe('check', () => {
    it('answers available, TAKEN, RESERVED or INVALID, with the normalized slug', async () => {
      expect((await check({ slug: ' Brand-New ' }).expect(200)).body).toEqual({
        slug: 'brand-new',
        available: true,
        reason: null,
        suggestions: [],
      });
      expect((await check({ slug: 'CAFE-OLD' }).expect(200)).body).toMatchObject({
        slug: 'cafe-old',
        available: false,
        reason: 'TAKEN',
      });
      expect((await check({ slug: 'admin' }).expect(200)).body).toMatchObject({ available: false, reason: 'RESERVED' });
      expect((await check({ slug: 'my--shop' }).expect(200)).body).toMatchObject({
        available: false,
        reason: 'INVALID',
      });
    });

    it('suggests available slugs from a Vietnamese business name, suffixed once the plain one is taken', async () => {
      expect((await check({ name: 'Cà Phê Sữa Đá' }).expect(200)).body).toMatchObject({
        slug: null,
        available: false,
        reason: null,
        suggestions: ['ca-phe-sua-da', 'ca-phe-sua-da-2', 'ca-phe-sua-da-3'],
      });
      await seedOrganization(ctx.db, { slug: 'ca-phe-sua-da' });
      const taken = (await check({ name: 'Cà Phê Sữa Đá', slug: 'ca-phe-sua-da' }).expect(200)).body;
      expect(taken).toMatchObject({
        reason: 'TAKEN',
        suggestions: ['ca-phe-sua-da-2', 'ca-phe-sua-da-3', 'ca-phe-sua-da-4'],
      });
    });

    it('needs a console sign-in, checks its input and is rate-limited per user', async () => {
      await ctx.http().get('/v1/console/organization-slugs/check').query({ slug: 'x-shop' }).expect(401);
      await check({}).expect(400);
      await check({ slug: 'x-shop', page: '1' }).expect(400);
      for (let i = 0; i < SLUG_CHECK_RATE_LIMIT_PER_MINUTE; i++) await check({ slug: `shop-${i}` }).expect(200);
      await check({ slug: 'one-more' }).expect(429);
      // Another user has their own limit.
      await check({ slug: 'one-more' }, 'owner').expect(200);
    });
  });

  describe('application and resolve', () => {
    it('stores a normalized slug and refuses doubled hyphens and reserved words', async () => {
      await apply('My-Shop').expect(201);
      const [org] = await ctx.db
        .select()
        .from(schema.organizations)
        .where(eq(schema.organizations.name, 'New Business'));
      expect(org.slug).toBe('my-shop');
      await apply('my--shop').expect(400);
      for (const slug of ['admin', 'mcp', 'orgs', 'status']) await apply(slug).expect(400);
      await apply('MY-SHOP').expect(409);
    });

    it('resolves a slug whatever its case', async () => {
      const lower = (await resolve('cafe-old').expect(200)).body;
      expect(lower).toEqual({ organizationId: orgId, name: 'Cafe Old', slug: 'cafe-old' });
      expect((await resolve('Cafe-Old').expect(200)).body).toEqual(lower);
      await resolve('a--b').expect(400);
      await resolve('nobody-here').expect(404);
    });
  });

  describe('rename', () => {
    it('moves the organization at once, keeps the old slug redirecting and taken, and audits it', async () => {
      const changed = (await rename(' Cafe-New ')).body;
      expect(changed).toMatchObject({ slug: 'cafe-new', previousSlug: 'cafe-old' });
      expect(Date.parse(changed.redirectUntil)).toBeGreaterThan(Date.now() + 89 * 86_400_000);
      const [org] = await ctx.db.select().from(schema.organizations).where(eq(schema.organizations.id, orgId));
      expect(org.slug).toBe('cafe-new');

      expect((await resolve('cafe-new').expect(200)).body).toEqual({
        organizationId: orgId,
        name: 'Cafe Old',
        slug: 'cafe-new',
      });
      expect((await resolve('cafe-old').expect(200)).body).toEqual({
        organizationId: orgId,
        name: 'Cafe Old',
        slug: 'cafe-new',
        redirectTo: 'cafe-new',
      });

      // Nobody else can take the old slug while it redirects.
      expect((await check({ slug: 'cafe-old' }).expect(200)).body.reason).toBe('TAKEN');
      await apply('cafe-old').expect(409);

      const [history] = await ctx.db.select().from(schema.organizationSlugHistory);
      const days = (history.redirectUntil.getTime() - Date.now()) / 86_400_000;
      expect(days).toBeGreaterThan(89.9);
      expect(days).toBeLessThanOrEqual(90);

      const [audit] = await ctx.db
        .select()
        .from(schema.auditLog)
        .where(eq(schema.auditLog.action, 'organization.slug_changed'));
      expect(audit).toMatchObject({
        organizationId: orgId,
        actorId: ids.owner,
        changes: { from: 'cafe-old', to: 'cafe-new' },
      });

      // No review: nothing waits for a System Admin.
      expect(await ctx.db.select().from(schema.organizationChangeRequests)).toEqual([]);
    });

    it('frees an old slug once its redirect ends, and lets the organization take its own back', async () => {
      await rename('cafe-new');
      await rename('cafe-old');
      expect((await resolve('cafe-old').expect(200)).body).toEqual({
        organizationId: orgId,
        name: 'Cafe Old',
        slug: 'cafe-old',
      });
      expect((await resolve('cafe-new').expect(200)).body.redirectTo).toBe('cafe-old');

      await ctx.db.update(schema.organizationSlugHistory).set({ redirectUntil: new Date(Date.now() - 1000) });
      await resolve('cafe-new').expect(404);
      expect((await check({ slug: 'cafe-new' }).expect(200)).body.available).toBe(true);
    });

    it('refuses a bad, reserved, taken or unchanged slug, and anyone but an Owner', async () => {
      await seedOrganization(ctx.db, { slug: 'someone-else' });
      await changeSlug('my--shop').expect(400);
      await changeSlug('admin').expect(400);
      await changeSlug(42).expect(400);
      await changeSlug('someone-else').expect(409);
      await changeSlug('CAFE-OLD').expect(400);
      await changeSlug('cafe-new', 'developer').expect(403);
      await changeSlug('cafe-new', 'applicant').expect(403);
      const [org] = await ctx.db.select().from(schema.organizations).where(eq(schema.organizations.id, orgId));
      expect(org.slug).toBe('cafe-old');
    });

    it('allows 3 changes in 30 days, then refuses until older ones age out', async () => {
      await rename('cafe-one');
      await rename('cafe-two');
      await rename('cafe-three');
      const refused = await changeSlug('cafe-four').expect(409);
      expect(refused.body.message).toMatch(/at most 3 times in 30 days/);

      await ctx.db
        .update(schema.organizationSlugHistory)
        .set({ createdAt: new Date(Date.now() - 31 * 86_400_000) })
        .where(eq(schema.organizationSlugHistory.slug, 'cafe-old'));
      await rename('cafe-four');
    });
  });
});
