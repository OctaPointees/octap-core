import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { UnauthorizedException } from '@nestjs/common';
import { and, eq } from 'drizzle-orm';
import type { MembershipSettingsInput } from '@octap/contracts';
import { createTestApp } from './support/app.js';
import { customerToken } from './support/customer.js';
import {
  insertLoyaltyTransaction,
  setOwnership,
  resetDb,
  schema,
  seedCredential,
  seedMember,
  seedLicense,
  seedLicensePlans,
  seedOrganization,
  seedProgram,
} from './support/db.js';
import { CreditsRepository } from '#infra/db/repositories/credits.repository.js';
import { MembershipRepository, requestLevelCheck } from '#infra/db/repositories/membership.repository.js';
import { ExportsRepository } from '#infra/db/repositories/exports.repository.js';
import { LEVEL_CHECK_SOON_MS, MembershipLevelWorker } from '#domain/membership/membership-level.worker.js';
import { LevelCheckSignal } from '#domain/membership/level-check.signal.js';
import { withTenant } from '#infra/db/rls.js';
import { POS_BENEFIT } from '../helpers/fixtures.js';

const ACTORS = ['owner', 'developer', 'outsider'] as const;
type Actor = (typeof ACTORS)[number];
const DAY = 24 * 3600_000;
const ago = (days: number) => new Date(Date.now() - days * DAY);
const ahead = (days: number) => new Date(Date.now() + days * DAY);

/** OCT-408: each organization's own membership levels. */
describe('membership levels', () => {
  let ctx: Awaited<ReturnType<typeof createTestApp>>;
  let ids: Record<Actor, string>;
  let orgId: string;
  let otherOrgId: string;
  let key: { Authorization: string };
  let member: Awaited<ReturnType<typeof seedMember>>;
  let memberId: string;
  let repo: MembershipRepository;
  let worker: MembershipLevelWorker;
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
  const base = (org = orgId) => `/v1/console/organizations/${org}`;
  const read = async (actor: Actor = 'owner') =>
    (await ctx.http().get(`${base()}/membership`).set(as(actor)).expect(200)).body;
  const put = (body: object, actor: Actor = 'owner', org = orgId) =>
    ctx
      .http()
      .put(`${base(org)}/membership`)
      .set(as(actor))
      .send(body);
  const preview = async (body: object) =>
    (await ctx.http().post(`${base()}/membership/preview`).set(as('owner')).send(body).expect(200)).body;
  const points = (extra: Partial<MembershipSettingsInput> = {}): MembershipSettingsInput => ({
    mode: 'OCTAP',
    rule: 'POINTS_EARNED',
    downgrade: 'NEVER',
    levels: [
      { name: 'Silver', target: 100 },
      { name: 'Gold', target: 500 },
    ],
    ...extra,
  });
  /** The current settings as an input, so a test changes only what it means to. */
  const same = async (extra: Partial<MembershipSettingsInput> = {}): Promise<MembershipSettingsInput> => {
    const { mode, rule, downgrade, levels } = await read();
    return {
      mode,
      rule,
      downgrade,
      levels: levels.map(
        ({
          id,
          name,
          target,
          multiplierBps,
        }: {
          id: string;
          name: string;
          target: number | null;
          multiplierBps: number;
        }) => ({
          id,
          name,
          target,
          multiplierBps,
        }),
      ),
      ...extra,
    };
  };
  const turnOn = async (extra: Partial<MembershipSettingsInput> = {}) => {
    const { levels } = (await put(points(extra)).expect(200)).body;
    return Object.fromEntries(levels.map((l: { name: string; id: string }) => [l.name, l.id])) as Record<
      string,
      string
    >;
  };
  /** A confirmed earn, as the chain worker would leave it. */
  const earned = async (
    amount: number,
    { to = memberId, at = new Date(), purchase = amount * 1000 }: { to?: string; at?: Date; purchase?: number } = {},
  ) => {
    const row = await insertLoyaltyTransaction(ctx.db, {
      organizationId: orgId,
      organizationCustomerId: to,
      transactionType: 'EARN',
      pointsAmount: amount,
      purchaseAmount: purchase,
      status: 'CONFIRMED',
      idempotencyKey: randomUUID(),
      createdAt: at,
    });
    await requestLevelCheck(ctx.db, orgId, to);
    return row;
  };
  const progress = async (id = memberId) =>
    (await ctx.http().get(`/v1/membership/members/${id}`).set(key).expect(200)).body;
  const levelName = async (id = memberId) => (await progress(id)).level?.name ?? null;
  const setByOwner = (levelId: string | null, id = memberId) =>
    ctx.http().put(`${base()}/members/${id}/level`).set(as('owner')).send({ levelId, reason: 'VIP guest' });
  const setByServer = (levelId: string | null, id = memberId) =>
    ctx.http().put(`/v1/membership/members/${id}/level`).set(key).send({ levelId });
  const history = async (id = memberId) =>
    (await ctx.http().get(`${base()}/members/${id}/level/history`).set(as('developer')).expect(200)).body.items;

  beforeAll(async () => {
    ctx = await createTestApp(undefined, google);
    repo = ctx.app.get(MembershipRepository);
    worker = new MembershipLevelWorker(repo);
  });
  afterAll(async () => {
    await ctx?.close();
  });
  beforeEach(async () => {
    await resetDb(ctx.db);
    ids = {} as Record<Actor, string>;
    for (const actor of ACTORS) {
      ids[actor] = (await ctx.http().post('/v1/console/auth/google').send({ idToken: actor }).expect(201)).body.user.id;
    }
    orgId = (await seedOrganization(ctx.db)).id;
    otherOrgId = (await seedOrganization(ctx.db)).id;
    await seedProgram(ctx.db, orgId);
    await ctx.db.insert(schema.organizationMemberships).values([
      { organizationId: orgId, systemUserId: ids.owner, role: 'OWNER' },
      { organizationId: orgId, systemUserId: ids.developer, role: 'BUSINESS_DEVELOPER' },
      { organizationId: otherOrgId, systemUserId: ids.outsider, role: 'OWNER' },
    ]);
    key = { Authorization: `Bearer ${(await seedCredential(ctx.db, orgId, { scopes: ['read', 'write'] })).rawKey}` };
    member = await seedMember(ctx.db, orgId);
    memberId = member.memberId;
  });

  describe('settings', () => {
    it('is off by default: no levels, and earns give none', async () => {
      expect(await read()).toEqual({ mode: 'OFF', rule: null, downgrade: 'NEVER', levels: [] });
      await earned(10_000);
      expect(await worker.pollOnce()).toBe(0);
      expect(await progress()).toEqual({ mode: 'OFF', level: null, progress: null });
      expect(member.member.tier).toBeNull();
      await setByOwner(null).expect(409);
      await setByServer(null).expect(409);
    });

    it('offers four templates', async () => {
      const templates = (await ctx.http().get(`${base()}/membership/templates`).set(as('developer')).expect(200)).body;
      expect(templates.map((t: { rule: string }) => t.rule)).toEqual([
        'POINTS_EARNED',
        'MONEY_SPENT',
        'PURCHASE_COUNT',
        'MANUAL',
      ]);
      // Each one can be saved as it is.
      for (const template of templates) {
        const current = (await read()).levels.map((l: { id: string }) => ({ levelId: l.id }));
        await put({ mode: 'OCTAP', ...template, removed: current }).expect(200);
      }
    });

    it('lets only the Owner change them, and a Business Developer look', async () => {
      await turnOn();
      expect((await read('developer')).levels).toHaveLength(2);
      await put(await same(), 'developer').expect(403);
      await ctx.http().post(`${base()}/membership/preview`).set(as('developer')).send(points()).expect(403);
      await ctx.http().get(`${base()}/membership`).set(as('outsider')).expect(403);
      await put(points(), 'outsider').expect(403);
      await ctx
        .http()
        .put(`${base()}/members/${memberId}/level`)
        .set(as('developer'))
        .send({ levelId: null })
        .expect(403);
      await ctx.http().delete(`${base()}/members/${memberId}/level/manual`).set(as('developer')).expect(403);
    });

    it('checks every field', async () => {
      for (const [body, message] of [
        [points({ mode: 'ON' as never }), /mode must be one of/],
        [points({ rule: null }), /has a target only|Pick a rule/],
        [{ ...points({ rule: null }), levels: [{ name: 'Silver' }] }, /Pick a rule/],
        [points({ levels: [] }), /at least one level/],
        [points({ levels: [{ name: ' ', target: 1 }] }), /name must be nonempty/],
        [points({ levels: [{ name: 'Silver' }] }), /needs a target/],
        [points({ levels: [{ name: 'Silver', target: -1 }] }), /whole number/],
        [points({ levels: [{ name: 'Silver', target: 1.5 }] }), /whole number/],
        [
          points({
            levels: [
              { name: 'A', target: 5 },
              { name: 'B', target: 5 },
            ],
          }),
          /must be above/,
        ],
        [
          points({
            levels: [
              { name: 'Gold', target: 5 },
              { name: 'gold', target: 6 },
            ],
          }),
          /same name/,
        ],
        [points({ rule: 'MANUAL' }), /has a target only/],
        [{ ...points(), extra: 1 }, /Unsupported fields/],
        [points({ levels: [{ id: 'x', name: 'A', target: 1 }] }), /must be an id/],
      ] as const) {
        expect((await put(body).expect(400)).body.message).toMatch(message);
      }
    });

    it('renames and reorders, and refuses a form that missed a level', async () => {
      const level = await turnOn({ rule: 'MANUAL', levels: [{ name: 'A' }, { name: 'B' }] });
      const renamed = (
        await put(
          await same({
            levels: [
              { id: level.B, name: 'A' },
              { id: level.A, name: 'B' },
            ],
          }),
        ).expect(200)
      ).body;
      expect(renamed.levels.map((l: { id: string; name: string }) => [l.id, l.name])).toEqual([
        [level.B, 'A'],
        [level.A, 'B'],
      ]);
      await put(await same({ levels: [{ id: level.A, name: 'A' }] })).expect(409);
      await put(await same({ levels: [...(await same()).levels, { id: randomUUID(), name: 'C' }] })).expect(409);
      const audit = await ctx.db
        .select()
        .from(schema.auditLog)
        .where(eq(schema.auditLog.action, 'membership.settings_updated'));
      expect(audit).toHaveLength(2);
      expect(audit[0]).toMatchObject({ actorType: 'USER', actorId: ids.owner });
    });

    it("never reads or uses another organization's levels or customers", async () => {
      const level = await turnOn();
      const theirs = (await put(points(), 'outsider', otherOrgId).expect(200)).body.levels[0].id;
      const stranger = await seedMember(ctx.db, otherOrgId);
      await setByOwner(theirs).expect(404);
      await setByServer(theirs).expect(404);
      await setByOwner(level.Gold, stranger.memberId).expect(404);
      await setByServer(level.Gold, stranger.memberId).expect(404);
      await ctx.http().get(`/v1/membership/members/${stranger.memberId}`).set(key).expect(404);
      await ctx.http().get(`${base()}/members/${stranger.memberId}/level/history`).set(as('owner')).expect(404);
      await put(await same({ levels: [...(await same()).levels, { id: theirs, name: 'X', target: 999 }] })).expect(409);
      // The database itself refuses it, whatever the code does.
      await expect(
        ctx.db
          .insert(schema.membershipCustomerLevels)
          .values({ organizationId: orgId, memberId, levelId: theirs })
          .onConflictDoUpdate({ target: schema.membershipCustomerLevels.memberId, set: { levelId: theirs } }),
      ).rejects.toThrow();
      const seen = await withTenant(ctx.db, orgId, (tx) => tx.select().from(schema.membershipLevels));
      expect(seen.every((row) => row.organizationId === orgId)).toBe(true);
    });

    it('needs to know what happens to customers of a removed level', async () => {
      const level = await turnOn();
      const third = await seedMember(ctx.db, orgId);
      await earned(600);
      await earned(600, { to: third.memberId });
      await worker.pollOnce();
      await setByOwner(level.Gold, third.memberId).expect(200);
      const silverOnly = [{ id: level.Silver, name: 'Argent', target: 100 }];
      const refused = await put(await same({ levels: silverOnly, removed: [{ levelId: level.Gold }] })).expect(409);
      expect(refused.body.message).toContain('Customers hold Gold (2)');
      await put(
        await same({ levels: silverOnly, removed: [{ levelId: level.Gold, moveToLevelId: level.Gold }] }),
      ).expect(400);
      await put(
        await same({ levels: silverOnly, removed: [{ levelId: level.Gold, moveToLevelId: level.Silver }] }),
      ).expect(200);
      expect(await levelName()).toBe('Argent');
      expect((await progress(third.memberId)).level).toMatchObject({ name: 'Argent', source: 'MANUAL' });
      expect((await history())[0]).toMatchObject({
        cause: 'LEVEL_REMOVED',
        from: { name: 'Gold' },
        to: { name: 'Argent' },
        actorType: 'USER',
        actorId: ids.owner,
      });
      // To no level at all.
      await put(
        await same({
          rule: 'MANUAL',
          levels: [{ name: 'New' }],
          removed: [{ levelId: level.Silver, moveToLevelId: null }],
        }),
      ).expect(200);
      expect(await levelName()).toBeNull();
    });

    it('hides levels while off and gives every customer the same one back', async () => {
      const level = await turnOn({ downgrade: 'YEARLY' });
      const held = await seedMember(ctx.db, orgId);
      await earned(600, { at: ago(1) });
      await worker.pollOnce();
      await setByOwner(level.Silver, held.memberId).expect(200);
      await put(await same({ mode: 'OFF' })).expect(200);

      expect((await read()).levels).toHaveLength(2);
      expect((await ctx.http().get('/v1/membership').set(key).expect(200)).body).toEqual({
        mode: 'OFF',
        rule: null,
        downgrade: 'NEVER',
        levels: [],
      });
      expect(await levelName()).toBeNull();
      const listed = (await ctx.http().get(`${base()}/members`).set(as('owner')).expect(200)).body.items;
      expect(listed.every((m: { level: unknown }) => m.level === null)).toBe(true);
      const filtered = await ctx.http().get(`${base()}/members?levelId=${level.Gold}`).set(as('owner')).expect(200);
      expect(filtered.body.items).toEqual([]);
      // Their 12 months end, and their purchases grow old, while the feature is off: nothing runs.
      await ctx.db.update(schema.loyaltyTransactions).set({ createdAt: ago(500) });
      await ctx.db
        .update(schema.membershipCustomerLevels)
        .set({ nextDownCheckAt: ago(30) })
        .where(eq(schema.membershipCustomerLevels.memberId, memberId));
      expect(await worker.pollOnce()).toBe(0);

      await put(await same({ mode: 'OCTAP' })).expect(200);
      expect(await worker.pollOnce()).toBe(0);
      expect(await levelName()).toBe('Gold');
      expect((await progress(held.memberId)).level).toMatchObject({ name: 'Silver', source: 'MANUAL' });
    });
  });

  describe('a level set directly', () => {
    it('is set by the Owner and by the server, with a history of who, when and why', async () => {
      const level = await turnOn();
      await setByOwner(level.Gold).expect(200);
      await setByOwner(level.Gold).expect(200);
      expect((await progress()).level).toMatchObject({ name: 'Gold', source: 'MANUAL' });
      await setByServer(level.Silver).expect(200);
      await setByServer(null).expect(200);
      const items = await history();
      expect(items.map((i: { cause: string }) => i.cause)).toEqual(['SET_BY_SERVER', 'SET_BY_SERVER', 'SET_BY_OWNER']);
      expect(items[2]).toMatchObject({
        from: null,
        to: { id: level.Gold, name: 'Gold' },
        actorType: 'USER',
        actorId: ids.owner,
        reason: 'VIP guest',
      });
      expect(items[0]).toMatchObject({ from: { name: 'Silver' }, to: null, actorType: 'CREDENTIAL' });
      // Pages, and an unknown cursor.
      const page = (
        await ctx.http().get(`${base()}/members/${memberId}/level/history?limit=2`).set(as('owner')).expect(200)
      ).body;
      expect(page.nextCursor).toBe(items[1].id);
      const rest = (
        await ctx
          .http()
          .get(`${base()}/members/${memberId}/level/history?limit=2&cursor=${page.nextCursor}`)
          .set(as('owner'))
          .expect(200)
      ).body;
      expect(rest).toEqual({ items: [items[2]], nextCursor: null });
      await ctx
        .http()
        .get(`${base()}/members/${memberId}/level/history?cursor=${randomUUID()}`)
        .set(as('owner'))
        .expect(400);
      // The history cannot be rewritten by the tenant role.
      await withTenant(ctx.db, orgId, (tx) => tx.update(schema.membershipLevelChanges).set({ reason: 'x' }));
      await withTenant(ctx.db, orgId, (tx) => tx.delete(schema.membershipLevelChanges));
      expect(await history()).toEqual(items);
    });

    it('survives automatic checks until the Owner removes the manual choice', async () => {
      const level = await turnOn({ downgrade: 'YEARLY' });
      await setByOwner(level.Silver).expect(200);
      await earned(600);
      expect(await worker.pollOnce()).toBe(0);
      expect(await worker.pollOnce(ahead(800))).toBe(0);
      expect(await levelName()).toBe('Silver');

      await ctx.http().delete(`${base()}/members/${memberId}/level/manual`).set(as('owner')).expect(200);
      expect((await progress()).level).toMatchObject({ name: 'Silver', source: 'AUTOMATIC' });
      expect(await worker.pollOnce()).toBe(1);
      expect(await levelName()).toBe('Gold');
      expect((await history()).map((i: { cause: string }) => i.cause)).toEqual([
        'MOVED_UP',
        'MANUAL_REMOVED',
        'SET_BY_OWNER',
      ]);
    });

    it('clearing by hand keeps the customer without a level', async () => {
      await turnOn();
      await earned(600);
      await worker.pollOnce();
      await setByOwner(null).expect(200);
      await earned(600);
      expect(await worker.pollOnce()).toBe(0);
      expect(await levelName()).toBeNull();
    });

    it('is all there is in own-code mode: no checks, and the server sends levels', async () => {
      const level = await turnOn({ mode: 'OWN_CODE' });
      await earned(10_000);
      expect(await worker.pollOnce()).toBe(0);
      expect(await progress()).toEqual({ mode: 'OWN_CODE', level: null, progress: null });
      await setByServer(level.Gold).expect(200);
      expect((await progress()).level).toMatchObject({ name: 'Gold', source: 'OWN_CODE' });
      // No levels at all is fine too.
      await put(
        await same({
          rule: null,
          levels: [],
          removed: [{ levelId: level.Gold, moveToLevelId: null }, { levelId: level.Silver }],
        }),
      ).expect(200);
    });

    it('shows in the member reads and the CSV export', async () => {
      const level = await turnOn();
      await setByOwner(level.Gold).expect(200);
      const detail = (await ctx.http().get(`${base()}/members/${memberId}`).set(as('developer')).expect(200)).body;
      expect(detail.level).toMatchObject({ id: level.Gold, name: 'Gold', source: 'MANUAL' });
      expect(detail).not.toHaveProperty('levelName');
      const listed = (await ctx.http().get(`${base()}/members`).set(as('developer')).expect(200)).body.items;
      expect(listed[0].level.name).toBe('Gold');
      await seedMember(ctx.db, orgId);
      const byLevel = async (id: string) =>
        (await ctx.http().get(`${base()}/members?levelId=${id}`).set(as('developer')).expect(200)).body.items;
      expect((await byLevel(level.Gold)).map((m: { id: string }) => m.id)).toEqual([memberId]);
      expect(await byLevel(level.Silver)).toEqual([]);
      await ctx.http().get(`${base()}/members?levelId=gold`).set(as('developer')).expect(400);
      const rows = await ctx.app.get(ExportsRepository).membersPage(orgId, 10);
      expect(rows.find((row) => row.id === memberId)).toMatchObject({ levelName: 'Gold', levelMode: 'OCTAP' });
    });
  });

  describe('automatic moves', () => {
    it("move a customer within moments of a confirmed earn's request, not at the next poll", async () => {
      await turnOn();
      const signal = new LevelCheckSignal();
      const listening = new MembershipLevelWorker(repo, signal);
      listening.onModuleInit();
      try {
        // Let the start-up poll finish, so only the request can move the customer.
        await new Promise((resolve) => setTimeout(resolve, LEVEL_CHECK_SOON_MS * 2));
        await earned(600);
        expect(await levelName()).toBeNull();
        signal.request();
        await new Promise((resolve) => setTimeout(resolve, LEVEL_CHECK_SOON_MS * 4));
        expect(await levelName()).toBe('Gold');
      } finally {
        listening.onModuleDestroy();
      }
    });

    it('follow a real earn once the chain confirms it', async () => {
      await turnOn();
      const accepted = (
        await ctx
          .http()
          .post('/v1/credits/earn')
          .set(key)
          .send({ organizationEndUserId: memberId, purchaseAmount: 20_000, idempotencyKey: 'earn-1' })
          .expect(201)
      ).body;
      await worker.pollOnce();
      expect(await levelName()).toBeNull();
      const credits = ctx.app.get(CreditsRepository);
      const confirm = () =>
        credits.confirmEarnOnChain({
          loyaltyTransactionId: accepted.transactionId,
          organizationEndUserId: memberId,
          confirmedPointsAmount: 200,
          digest: randomUUID(),
          sender: '0xsender',
          bucketExpiresAtMs: Date.now() + 100 * DAY,
        });
      await confirm();
      expect(await confirm()).toBeNull();
      expect(await worker.pollOnce()).toBe(1);
      expect(await levelName()).toBe('Silver');
      expect(await worker.pollOnce()).toBe(0);
      expect(await history()).toHaveLength(1);
    });

    it.each([
      ['POINTS_EARNED', 300, 'Gold'],
      ['MONEY_SPENT', 40_000, 'Gold'],
      ['PURCHASE_COUNT', 3, 'Gold'],
      ['PURCHASE_COUNT', 4, 'Silver'],
    ] as const)('%s with Gold at %i gives %s, from purchases before it was on too', async (rule, gold, expected) => {
      for (const at of [ago(700), ago(300), ago(1)]) await earned(100, { at, purchase: 20_000 });
      await turnOn({
        rule,
        levels: [
          { name: 'Silver', target: 1 },
          { name: 'Gold', target: gold },
        ],
      });
      expect(await worker.pollOnce()).toBe(1);
      expect(await levelName()).toBe(expected);
      expect((await history())[0]).toMatchObject({
        cause: 'MOVED_UP',
        actorType: 'SYSTEM',
        rule: { rule, countedSince: null },
      });
    });

    it('move a customer once when earns arrive together and checks race', async () => {
      await turnOn();
      await Promise.all(Array.from({ length: 6 }, () => earned(100)));
      const moves = await Promise.all(Array.from({ length: 5 }, () => repo.checkCustomer(orgId, memberId)));
      expect(moves.filter(Boolean)).toHaveLength(1);
      expect(await levelName()).toBe('Gold');
      expect(await history()).toHaveLength(1);
    });

    it('never undo a level set by hand at the same moment', async () => {
      const level = await turnOn();
      for (let i = 0; i < 5; i++) {
        const { memberId: id } = await seedMember(ctx.db, orgId);
        await earned(600, { to: id });
        await Promise.all([repo.checkCustomer(orgId, id), setByOwner(level.Silver, id).expect(200)]);
        await worker.pollOnce();
        expect((await progress(id)).level).toMatchObject({ name: 'Silver', source: 'MANUAL' });
      }
    });

    it('do not count reversed, pending or failed earns, and spending lowers nothing', async () => {
      await turnOn();
      const row = await earned(600);
      await worker.pollOnce();
      await insertLoyaltyTransaction(ctx.db, {
        organizationId: orgId,
        organizationCustomerId: memberId,
        transactionType: 'REDEEM',
        pointsAmount: 600,
        status: 'CONFIRMED',
        idempotencyKey: randomUUID(),
      });
      await ctx.db
        .update(schema.loyaltyTransactions)
        .set({ status: 'REVERSED' })
        .where(eq(schema.loyaltyTransactions.id, row.id));
      await requestLevelCheck(ctx.db, orgId, memberId);
      // Reversed after it moved them: they keep the level, as no one moves down here.
      expect(await worker.pollOnce()).toBe(0);
      expect(await levelName()).toBe('Gold');
      const other = await seedMember(ctx.db, orgId);
      for (const status of ['PENDING', 'FAILED', 'REVERSED'] as const) {
        const earn = await earned(600, { to: other.memberId });
        await ctx.db
          .update(schema.loyaltyTransactions)
          .set({ status })
          .where(eq(schema.loyaltyTransactions.id, earn.id));
      }
      expect(await worker.pollOnce()).toBe(0);
      expect((await progress(other.memberId)).progress.total).toBe(0);
    });

    it('move down after 12 months only if the Owner chose that', async () => {
      await turnOn({ downgrade: 'YEARLY' });
      await earned(600);
      await earned(150, { at: ahead(200) });
      await worker.pollOnce();
      expect(await levelName()).toBe('Gold');
      // Nothing before the 12 months are over, whatever the total is by then.
      expect(await worker.pollOnce(ahead(360))).toBe(0);
      expect(await worker.pollOnce(ahead(370))).toBe(1);
      expect(await levelName()).toBe('Silver');
      const [down] = await history();
      expect(down).toMatchObject({
        cause: 'MOVED_DOWN',
        from: { name: 'Gold' },
        to: { name: 'Silver' },
        rule: { total: 150, target: 500 },
      });
      // Another 12 months, then nothing left to count.
      expect(await worker.pollOnce(ahead(380))).toBe(0);
      expect(await worker.pollOnce(ahead(740))).toBe(1);
      expect(await levelName()).toBeNull();
    });

    it('never move down by default, and not at once when the Owner switches to yearly', async () => {
      await turnOn();
      await earned(600, { at: ago(1000) });
      await worker.pollOnce();
      expect(await worker.pollOnce(ahead(3000))).toBe(0);
      expect(await levelName()).toBe('Gold');
      await put(await same({ downgrade: 'YEARLY' })).expect(200);
      expect(await worker.pollOnce()).toBe(0);
      expect(await levelName()).toBe('Gold');
      // One level per yearly check: Gold, then Silver a year later, then none.
      expect(await worker.pollOnce(ahead(370))).toBe(1);
      expect(await levelName()).toBe('Silver');
      expect(await worker.pollOnce(ahead(500))).toBe(0);
      expect(await worker.pollOnce(ahead(740))).toBe(1);
      expect(await levelName()).toBeNull();
    });

    it('keep a level for another year when the customer still reaches it', async () => {
      await turnOn({ downgrade: 'YEARLY' });
      await earned(600);
      await earned(600, { at: ahead(300) });
      await worker.pollOnce();
      expect(await worker.pollOnce(ahead(370))).toBe(0);
      expect(await levelName()).toBe('Gold');
      const [row] = await ctx.db
        .select()
        .from(schema.membershipCustomerLevels)
        .where(eq(schema.membershipCustomerLevels.memberId, memberId));
      expect(row.nextDownCheckAt!.getTime()).toBeGreaterThan(ahead(700).getTime());
    });

    it('give a level open at 0 to a customer who only enrolled', async () => {
      await turnOn({ levels: [{ name: 'Member', target: 0 }] });
      expect(await worker.pollOnce()).toBe(1);
      const late = await seedMember(ctx.db, orgId);
      await requestLevelCheck(ctx.db, orgId, late.memberId);
      expect(await worker.pollOnce()).toBe(1);
      expect(await levelName(late.memberId)).toBe('Member');
    });

    it('stop when the rule is by hand, and leave other organizations alone', async () => {
      await turnOn({ rule: 'MANUAL', levels: [{ name: 'VIP' }] });
      await earned(10_000);
      expect(await worker.pollOnce()).toBe(0);
      expect(await repo.due(10, new Date())).toEqual([]);
    });

    it('go on after one customer fails', async () => {
      await turnOn();
      const second = await seedMember(ctx.db, orgId);
      await earned(600);
      await earned(600, { to: second.memberId });
      const broken = new MembershipLevelWorker({
        due: repo.due.bind(repo),
        checkCustomer: (org: string, id: string) => {
          if (id === memberId) throw new Error('boom');
          return repo.checkCustomer(org, id);
        },
      } as unknown as MembershipRepository);
      expect(await broken.pollOnce()).toBe(1);
      expect(await worker.pollOnce()).toBe(1);
      expect(await levelName()).toBe('Gold');
    });
  });

  describe('refunds, reasons, own code and the license (review of #156)', () => {
    /** A real earn, confirmed as the chain worker would, so it can be refunded. */
    const confirmedEarn = async (purchaseAmount: number, points: number, idempotencyKey: string) => {
      const accepted = (
        await ctx
          .http()
          .post('/v1/credits/earn')
          .set(key)
          .send({ organizationEndUserId: memberId, purchaseAmount, idempotencyKey })
          .expect(201)
      ).body;
      await ctx.app.get(CreditsRepository).confirmEarnOnChain({
        loyaltyTransactionId: accepted.transactionId,
        organizationEndUserId: memberId,
        confirmedPointsAmount: points,
        digest: randomUUID(),
        sender: '0xsender',
        bucketExpiresAtMs: Date.now() + 100 * DAY,
      });
      return accepted.transactionId as string;
    };
    const refund = (transactionId: string) =>
      ctx
        .http()
        .post(`/v1/credits/transactions/${transactionId}/reverse`)
        .set(key)
        .send({ idempotencyKey: `refund-${transactionId}`, reason: 'refund' })
        .expect(201);

    it('lowers the level at once when the purchase that bought it is refunded, and says why', async () => {
      await turnOn();
      // The seeded program earns 1%: 60,000 is 600 points, Gold.
      const big = await confirmedEarn(60_000, 600, 'big');
      await worker.pollOnce();
      expect(await levelName()).toBe('Gold');
      await refund(big);
      expect(await worker.pollOnce()).toBe(1);
      expect(await levelName()).toBeNull();
      expect((await history())[0]).toMatchObject({
        from: { name: 'Gold' },
        to: null,
        cause: 'MOVED_DOWN',
        actorType: 'SYSTEM',
        rule: { rule: 'POINTS_EARNED', total: 0, target: 500, reversedTransactionId: big },
      });
      const [row] = await ctx.db
        .select()
        .from(schema.membershipCustomerLevels)
        .where(eq(schema.membershipCustomerLevels.memberId, memberId));
      expect(row.reversedTransactionId).toBeNull();
    });

    it('keeps the level a refund leaves reached, and lowers only as far as what remains', async () => {
      await turnOn();
      const small = await confirmedEarn(20_000, 200, 'small');
      await confirmedEarn(40_000, 400, 'medium');
      await worker.pollOnce();
      expect(await levelName()).toBe('Gold');
      await refund(small);
      expect(await worker.pollOnce()).toBe(1);
      expect(await levelName()).toBe('Silver');
    });

    it('leaves a level set by hand alone after a refund', async () => {
      const levels = await turnOn();
      const big = await confirmedEarn(60_000, 600, 'big');
      await setByOwner(levels.Gold).expect(200);
      await refund(big);
      await worker.pollOnce();
      expect(await levelName()).toBe('Gold');
    });

    it('shows a refund waiting for its check in the preview, as the worker will apply it', async () => {
      await turnOn();
      const big = await confirmedEarn(60_000, 600, 'big');
      await worker.pollOnce();
      await refund(big);
      expect(await preview(await same())).toMatchObject({
        levels: [
          { name: 'Silver', customers: 0 },
          { name: 'Gold', customers: 0 },
        ],
        withoutLevel: 1,
      });
    });

    it('lowers one level per yearly check, in the preview too', async () => {
      await turnOn({ downgrade: 'YEARLY' });
      await earned(600);
      await worker.pollOnce();
      // Make the down check due now, with nothing counted in the last 12 months.
      await ctx.db
        .update(schema.loyaltyTransactions)
        .set({ createdAt: ago(400) })
        .where(eq(schema.loyaltyTransactions.organizationCustomerId, memberId));
      await ctx.db
        .update(schema.membershipCustomerLevels)
        .set({ nextDownCheckAt: ago(1) })
        .where(eq(schema.membershipCustomerLevels.memberId, memberId));
      expect((await preview(await same())).levels).toEqual([
        { name: 'Silver', customers: 1 },
        { name: 'Gold', customers: 0 },
      ]);
      expect(await worker.pollOnce()).toBe(1);
      expect(await levelName()).toBe('Silver');
    });

    it('needs a reason when the Owner sets a level, but not with an API key', async () => {
      const levels = await turnOn({ rule: 'MANUAL', levels: [{ name: 'VIP', target: null }] });
      const owner = (body: object) => ctx.http().put(`${base()}/members/${memberId}/level`).set(as('owner')).send(body);
      await owner({ levelId: levels.VIP }).expect(400);
      await owner({ levelId: levels.VIP, reason: '   ' }).expect(400);
      await owner({ levelId: levels.VIP, reason: 'VIP guest' }).expect(200);
      // A Business Developer still hears 403 first, reason or not.
      await ctx
        .http()
        .put(`${base()}/members/${memberId}/level`)
        .set(as('developer'))
        .send({ levelId: null })
        .expect(403);
      await setByServer(null).expect(200);
      expect((await history())[0]).toMatchObject({ cause: 'SET_BY_SERVER', reason: null });
    });

    it("refuses the business's server over a level the Owner set by hand, until the Owner hands it back", async () => {
      const { levels } = (
        await put({
          mode: 'OWN_CODE',
          rule: null,
          downgrade: 'NEVER',
          levels: [
            { name: 'Silver', target: null },
            { name: 'Gold', target: null },
          ],
        }).expect(200)
      ).body;
      const [silver, gold] = levels.map((l: { id: string }) => l.id);
      await setByServer(silver).expect(200);
      await setByOwner(gold).expect(200);
      await setByServer(silver).expect(409);
      expect(await levelName()).toBe('Gold');
      await ctx.http().delete(`${base()}/members/${memberId}/level/manual`).set(as('owner')).expect(200);
      await setByServer(silver).expect(200);
      expect(await levelName()).toBe('Silver');
    });

    it('is a license feature: a plan without it reads levels but changes nothing (402)', async () => {
      const levels = await turnOn();
      const plans = await seedLicensePlans(ctx.db);
      await seedLicense(ctx.db, orgId, plans.STARTER);
      const refused = async (request: { expect: (status: number) => Promise<{ body: unknown }> }) =>
        expect((await request.expect(402)).body).toMatchObject({
          code: 'LICENSE_FEATURE_NOT_INCLUDED',
          feature: 'membership.levels',
        });
      await refused(put(await same()));
      await refused(setByOwner(levels.Gold));
      await refused(ctx.http().delete(`${base()}/members/${memberId}/level/manual`).set(as('owner')));
      await refused(setByServer(levels.Gold));
      // Reads keep working, the preview too.
      expect((await read()).levels).toHaveLength(2);
      await preview(await same());
      await progress();
      await ctx.http().get('/v1/membership').set(key).expect(200);

      // Growth includes it.
      await ctx.db.delete(schema.licenses).where(eq(schema.licenses.organizationId, orgId));
      await seedLicense(ctx.db, orgId, plans.GROWTH);
      await setByOwner(levels.Gold).expect(200);
    });
  });

  describe('extra points by level (OCT-411)', () => {
    const manual = (silver: number, gold: number): Partial<MembershipSettingsInput> => ({
      rule: 'MANUAL',
      levels: [
        { name: 'Silver', target: null, multiplierBps: silver },
        { name: 'Gold', target: null, multiplierBps: gold },
      ],
    });
    const earnApi = (body: Record<string, unknown>) =>
      ctx
        .http()
        .post('/v1/credits/earn')
        .set(key)
        .send({ organizationEndUserId: memberId, purchaseAmount: 100_000, ...body });
    const txRow = async (id: string) =>
      (await ctx.db.select().from(schema.loyaltyTransactions).where(eq(schema.loyaltyTransactions.id, id)))[0];
    const command = async (idempotencyKey: string) =>
      (await ctx.db.select().from(schema.operations).where(eq(schema.operations.idempotencyKey, idempotencyKey)))[0];

    it('lets the Owner set extra points per level, 1x to 10x, and shows them', async () => {
      const levels = await turnOn(manual(12_000, 15_000));
      expect((await read()).levels).toMatchObject([
        { name: 'Silver', multiplierBps: 12_000 },
        { name: 'Gold', multiplierBps: 15_000 },
      ]);
      await put(points({ levels: [{ name: 'Silver', target: 100, multiplierBps: 9_999 }] })).expect(400);
      await put(points({ levels: [{ name: 'Silver', target: 100, multiplierBps: 100_001 }] })).expect(400);
      await put(points({ levels: [{ name: 'Silver', target: 100, multiplierBps: 1.5 }] })).expect(400);
      // Left out, a level gives none.
      const kept = await same();
      kept.levels = kept.levels.map(({ id, name, target }) => ({ id, name, target }));
      expect((await put(kept).expect(200)).body.levels.map((l: { multiplierBps: number }) => l.multiplierBps)).toEqual([
        10_000, 10_000,
      ]);
      await setByOwner(levels.Gold).expect(200);
      expect((await progress()).level).toMatchObject({ name: 'Gold', multiplierBps: 10_000 });
      const templates = (await ctx.http().get(`${base()}/membership/templates`).set(as('owner')).expect(200)).body;
      for (const template of templates) for (const level of template.levels) expect(level.multiplierBps).toBe(10_000);
    });

    it("boosts an earn by the customer's level, and records it for the chain and on the transaction", async () => {
      const levels = await turnOn(manual(12_000, 15_000));
      await setByOwner(levels.Gold).expect(200);
      const res = (await earnApi({ idempotencyKey: 'gold-1' }).expect(201)).body;
      // 100000 at the seeded 100 bps is 1000; at Gold's 1.5x, 1500.
      expect(res).toMatchObject({
        estimatedPoints: 1500,
        multiplierBps: 15_000,
        level: { id: levels.Gold, name: 'Gold', multiplierBps: 15_000 },
      });
      expect(await txRow(res.transactionId)).toMatchObject({
        pointsAmount: 1500,
        multiplierBps: 15_000,
        levelId: levels.Gold,
        levelName: 'Gold',
        levelMultiplierBps: 15_000,
        campaignId: null,
      });
      expect((await command('gold-1')).payload).toMatchObject({
        multiplierBps: 10_000,
        levelMultiplierBps: 15_000,
        levelId: levels.Gold,
      });
      const [event] = await ctx.db
        .select()
        .from(schema.organizationEvents)
        .where(
          and(
            eq(schema.organizationEvents.organizationId, orgId),
            eq(schema.organizationEvents.type, 'credits.earned'),
          ),
        );
      expect(event.payload).toMatchObject({
        estimatedPoints: 1500,
        multiplierBps: 15_000,
        level: { id: levels.Gold, name: 'Gold', multiplierBps: 15_000 },
      });
      const history = (await ctx.http().get(`/v1/credits/members/${memberId}/transactions`).set(key).expect(200)).body;
      expect(history.items[0]).toMatchObject({
        multiplierBps: 15_000,
        level: { id: levels.Gold, name: 'Gold', multiplierBps: 15_000 },
      });
    });

    it("adds a campaign's extra to the level's: 2x and 1.5x give 2.5x, capped at 10x", async () => {
      const levels = await turnOn(manual(12_000, 15_000));
      await setByOwner(levels.Gold).expect(200);
      const campaign = async (multiplierBps: number) =>
        (
          await ctx.db
            .insert(schema.campaigns)
            .values({
              organizationId: orgId,
              name: `x${multiplierBps}`,
              status: 'ACTIVE',
              startsAt: ago(1),
              endsAt: ahead(1),
              multiplierBps,
            })
            .returning()
        )[0].id;
      const both = (await earnApi({ idempotencyKey: 'both', campaignId: await campaign(20_000) }).expect(201)).body;
      expect(both).toMatchObject({ estimatedPoints: 2500, multiplierBps: 25_000 });
      expect((await command('both')).payload).toMatchObject({ multiplierBps: 20_000, levelMultiplierBps: 15_000 });
      const capped = (await earnApi({ idempotencyKey: 'capped', campaignId: await campaign(100_000) }).expect(201))
        .body;
      expect(capped).toMatchObject({ estimatedPoints: 10_000, multiplierBps: 100_000 });
    });

    it('gives nothing extra while off, at a level without extra points, or without a level', async () => {
      const levels = await turnOn(manual(10_000, 15_000));
      expect((await earnApi({ idempotencyKey: 'none' }).expect(201)).body).toMatchObject({
        estimatedPoints: 1000,
        multiplierBps: 10_000,
        level: null,
      });
      await setByOwner(levels.Silver).expect(200);
      expect((await earnApi({ idempotencyKey: 'silver' }).expect(201)).body.estimatedPoints).toBe(1000);
      await setByOwner(levels.Gold).expect(200);
      await put(await same({ mode: 'OFF' })).expect(200);
      const off = (await earnApi({ idempotencyKey: 'off' }).expect(201)).body;
      expect(off).toMatchObject({ estimatedPoints: 1000, level: null });
      expect((await command('off')).payload).not.toHaveProperty('levelId');
      // Own-code mode: the business's server sets the level, and its extra points apply.
      await put(await same({ mode: 'OWN_CODE' })).expect(200);
      expect((await earnApi({ idempotencyKey: 'own' }).expect(201)).body.estimatedPoints).toBe(1500);
    });

    it('gives a retry the points it was accepted with, after the level changed', async () => {
      const levels = await turnOn(manual(12_000, 15_000));
      await setByOwner(levels.Gold).expect(200);
      expect((await earnApi({ idempotencyKey: 'retry' }).expect(201)).body.estimatedPoints).toBe(1500);
      await setByOwner(levels.Silver).expect(200);
      expect((await earnApi({ idempotencyKey: 'retry' }).expect(201)).body).toMatchObject({
        estimatedPoints: 1500,
        level: { name: 'Gold' },
      });
      expect((await earnApi({ idempotencyKey: 'after' }).expect(201)).body.estimatedPoints).toBe(1200);
    });

    it('holds an earn the budget cannot cover once the extra points are counted', async () => {
      const levels = await turnOn(manual(12_000, 100_000));
      await setByOwner(levels.Gold).expect(200);
      // The seeded budget is 1,000,000 points. 20,000,000 at 1% is 200,000, which fits; at 10x it is 2,000,000.
      const held = (await earnApi({ purchaseAmount: 20_000_000, idempotencyKey: 'too-much' }).expect(201)).body;
      expect(held).toMatchObject({ status: 'AWAITING_BUDGET', estimatedPoints: 2_000_000 });
      expect(await command('too-much')).toMatchObject({ status: 'AWAITING_BUDGET' });
    });

    it('takes back every point of a boosted earn when it is reversed', async () => {
      const levels = await turnOn(manual(12_000, 15_000));
      await setByOwner(levels.Gold).expect(200);
      const accepted = (await earnApi({ idempotencyKey: 'boosted' }).expect(201)).body;
      await ctx.app.get(CreditsRepository).confirmEarnOnChain({
        loyaltyTransactionId: accepted.transactionId,
        organizationEndUserId: memberId,
        confirmedPointsAmount: 1500,
        digest: randomUUID(),
        sender: '0xsender',
        bucketExpiresAtMs: Date.now() + 100 * DAY,
      });
      const reversed = (
        await ctx
          .http()
          .post(`/v1/credits/transactions/${accepted.transactionId}/reverse`)
          .set(key)
          .send({ idempotencyKey: 'reverse-boosted', reason: 'refund' })
          .expect(201)
      ).body;
      expect(reversed).toMatchObject({ pointsAmount: 1500, newBalance: 0 });
    });

    it("doesn't count a level's extra points toward the next level, but records them on the earn", async () => {
      // Silver 1,000 points at 2x, Gold 1,500. Silver is set by hand, then handed back to the rules.
      const levels = await turnOn({
        levels: [
          { name: 'Silver', target: 1000, multiplierBps: 20_000 },
          { name: 'Gold', target: 1500, multiplierBps: 10_000 },
        ],
      });
      await setByOwner(levels.Silver).expect(200);
      await ctx.http().delete(`${base()}/members/${memberId}/level/manual`).set(as('owner')).expect(200);
      await worker.pollOnce();
      // 100,000 at the seeded 1% is 1,000 points; at Silver's 2x, 2,000. Only 1,000 count for Gold.
      const accepted = (await earnApi({ idempotencyKey: 'silver-earn' }).expect(201)).body;
      expect(accepted.estimatedPoints).toBe(2000);
      expect(await txRow(accepted.transactionId)).toMatchObject({ pointsAmount: 2000, levelBonusPoints: 1000 });
      await ctx.app.get(CreditsRepository).confirmEarnOnChain({
        loyaltyTransactionId: accepted.transactionId,
        organizationEndUserId: memberId,
        confirmedPointsAmount: 2000,
        digest: randomUUID(),
        sender: '0xsender',
        bucketExpiresAtMs: Date.now() + 100 * DAY,
      });
      await worker.pollOnce();
      expect(await levelName()).toBe('Silver');
      expect((await progress()).progress).toMatchObject({ total: 1000, next: { name: 'Gold', remaining: 500 } });
    });

    it("counts a campaign's extra points, which aren't the level's", async () => {
      const levels = await turnOn(manual(15_000, 10_000));
      await setByOwner(levels.Silver).expect(200);
      const [campaign] = await ctx.db
        .insert(schema.campaigns)
        .values({
          organizationId: orgId,
          name: 'x2',
          status: 'ACTIVE',
          startsAt: ago(1),
          endsAt: ahead(1),
          multiplierBps: 20_000,
        })
        .returning();
      // 2x and 1.5x give 2.5x: 2,500 points, of which 500 are the level's.
      const res = (await earnApi({ idempotencyKey: 'both', campaignId: campaign.id }).expect(201)).body;
      expect(await txRow(res.transactionId)).toMatchObject({ pointsAmount: 2500, levelBonusPoints: 500 });
    });

    it('gives no extra points without membership.levels in the license, and never refuses the earn', async () => {
      const levels = await turnOn(manual(12_000, 15_000));
      await setByOwner(levels.Gold).expect(200);
      const plans = await seedLicensePlans(ctx.db);
      await seedLicense(ctx.db, orgId, plans.STARTER);
      const res = (await earnApi({ idempotencyKey: 'starter' }).expect(201)).body;
      expect(res).toMatchObject({ estimatedPoints: 1000, multiplierBps: 10_000, level: null });
      expect(await txRow(res.transactionId)).toMatchObject({
        levelId: null,
        levelBonusPoints: 0,
        multiplierBps: 10_000,
      });
      expect((await command('starter')).payload).not.toHaveProperty('levelId');
      // The customer-facing reads say 1x, what an earn gets; the console shows what is configured.
      expect((await progress()).level).toMatchObject({ name: 'Gold', multiplierBps: 10_000 });
      const mine = (
        await ctx
          .http()
          .post('/v1/membership/me')
          .send({
            organizationId: orgId,
            idToken: customerToken(orgId, { endUserId: member.endUser.id, memberId }),
          })
          .expect(200)
      ).body;
      expect(mine.level).toMatchObject({ name: 'Gold', multiplierBps: 10_000 });
      const configured = (await ctx.http().get(`${base()}/members/${memberId}/level`).set(as('owner')).expect(200))
        .body;
      expect(configured.level).toMatchObject({ name: 'Gold', multiplierBps: 15_000 });
      expect((await read()).levels.map((l: { multiplierBps: number }) => l.multiplierBps)).toEqual([12_000, 15_000]);

      // Back on Growth, the extra points apply again.
      await ctx.db.delete(schema.licenses).where(eq(schema.licenses.organizationId, orgId));
      await seedLicense(ctx.db, orgId, plans.GROWTH);
      expect((await earnApi({ idempotencyKey: 'growth' }).expect(201)).body.estimatedPoints).toBe(1500);
      expect((await progress()).level.multiplierBps).toBe(15_000);
    });

    it('refuses an earn whose license changed between the level read and its transaction (409)', async () => {
      const levels = await turnOn(manual(12_000, 15_000));
      await setByOwner(levels.Gold).expect(200);
      const plans = await seedLicensePlans(ctx.db);
      const credits = ctx.app.get(CreditsRepository);
      const record = credits.recordEarnTransaction.bind(credits);
      credits.recordEarnTransaction = async (params) => {
        await seedLicense(ctx.db, orgId, plans.STARTER);
        return record(params);
      };
      try {
        await earnApi({ idempotencyKey: 'raced' }).expect(409);
      } finally {
        credits.recordEarnTransaction = record;
      }
      expect((await earnApi({ idempotencyKey: 'raced' }).expect(201)).body.estimatedPoints).toBe(1000);
    });

    it('keeps every flow a merchant runs working once the license loses the feature', async () => {
      const plans = await seedLicensePlans(ctx.db);
      await seedLicense(ctx.db, orgId, plans.GROWTH);
      const levels = await turnOn({
        levels: [
          { name: 'Silver', target: 100, multiplierBps: 15_000 },
          { name: 'Gold', target: 5000, multiplierBps: 20_000 },
        ],
      });
      await earned(200);
      await worker.pollOnce();
      expect(await levelName()).toBe('Silver');
      // Renewed onto Starter.
      await ctx.db.delete(schema.licenses).where(eq(schema.licenses.organizationId, orgId));
      await seedLicense(ctx.db, orgId, plans.STARTER);

      // Earn, at the campaign's rate only.
      const [campaign] = await ctx.db
        .insert(schema.campaigns)
        .values({
          organizationId: orgId,
          name: 'x2',
          status: 'ACTIVE',
          startsAt: ago(1),
          endsAt: ahead(1),
          multiplierBps: 20_000,
        })
        .returning();
      const accepted = (await earnApi({ idempotencyKey: 'lost', campaignId: campaign.id }).expect(201)).body;
      expect(accepted).toMatchObject({ estimatedPoints: 2000, multiplierBps: 20_000, level: null });
      await ctx.app.get(CreditsRepository).confirmEarnOnChain({
        loyaltyTransactionId: accepted.transactionId,
        organizationEndUserId: memberId,
        confirmedPointsAmount: 2000,
        digest: randomUUID(),
        sender: '0xsender',
        bucketExpiresAtMs: Date.now() + 100 * DAY,
      });
      // Reversal. It takes back every point, the campaign's too.
      await ctx
        .http()
        .post(`/v1/credits/transactions/${accepted.transactionId}/reverse`)
        .set(key)
        .send({ idempotencyKey: 'reverse-lost', reason: 'refund' })
        .expect(201);
      // POS reserve and finalize, on a new earn, once the chain opened the customer's account.
      const plain = (await earnApi({ idempotencyKey: 'plain' }).expect(201)).body;
      expect(plain).toMatchObject({ estimatedPoints: 1000, level: null });
      await ctx.app.get(CreditsRepository).confirmEarnOnChain({
        loyaltyTransactionId: plain.transactionId,
        organizationEndUserId: memberId,
        confirmedPointsAmount: 1000,
        digest: randomUUID(),
        sender: '0xsender',
        bucketExpiresAtMs: Date.now() + 100 * DAY,
      });
      await setOwnership(ctx.db, memberId, { suiCreditAccountId: '0xacc' });
      const held = (
        await ctx
          .http()
          .post('/v1/credits/redeem/reserve')
          .set(key)
          .send({ organizationEndUserId: memberId, pointsAmount: 100, idempotencyKey: 'pos', ...POS_BENEFIT })
          .expect(201)
      ).body;
      expect(held.status).toBe('PENDING');
      await ctx.http().post('/v1/credits/redeem/finalize').send({ digest: held.digest, signature: 'sig' }).expect(201);
      // Reads.
      await ctx.http().get('/v1/membership').set(key).expect(200);
      expect((await progress()).level).toMatchObject({ name: 'Silver', multiplierBps: 10_000 });
      await ctx
        .http()
        .post('/v1/membership/me')
        .send({ organizationId: orgId, idToken: customerToken(orgId, { endUserId: member.endUser.id, memberId }) })
        .expect(200);
      // Automatic moves.
      await earned(6000);
      await worker.pollOnce();
      expect((await progress()).level).toMatchObject({ id: levels.Gold, multiplierBps: 10_000 });
      // Only the gated writes are refused.
      await setByServer(levels.Silver).expect(402);
    });

    it('boosts a sandbox earn by the level, like live, under the same license rule', async () => {
      const levels = await turnOn(manual(12_000, 15_000));
      await setByOwner(levels.Gold).expect(200);
      const sandbox = {
        Authorization: `Bearer ${(await seedCredential(ctx.db, orgId, { environment: 'SANDBOX' })).rawKey}`,
      };
      const earnSandbox = (idempotencyKey: string) =>
        ctx
          .http()
          .post('/v1/credits/earn')
          .set(sandbox)
          .send({ organizationEndUserId: memberId, purchaseAmount: 100_000, idempotencyKey });
      expect((await earnSandbox('sandbox-gold').expect(201)).body).toMatchObject({
        pointsEarned: 1500,
        isSandbox: true,
      });
      // A replay reports the first earn.
      await setByOwner(levels.Silver).expect(200);
      expect((await earnSandbox('sandbox-gold').expect(201)).body.pointsEarned).toBe(1500);
      expect((await earnSandbox('sandbox-silver').expect(201)).body.pointsEarned).toBe(1200);
      const plans = await seedLicensePlans(ctx.db);
      await seedLicense(ctx.db, orgId, plans.GROWTH);
      await ctx.db
        .update(schema.licenses)
        .set({ entitlements: { ...plans.GROWTH.entitlements, features: ['sandbox'] } })
        .where(eq(schema.licenses.organizationId, orgId));
      expect((await earnSandbox('sandbox-lost').expect(201)).body.pointsEarned).toBe(1000);
      // The real ledger is untouched, so no level moves.
      expect(await ctx.db.select().from(schema.loyaltyTransactions)).toHaveLength(0);
    });

    it("shows a customer's extra points and the next level's", async () => {
      await turnOn({
        levels: [
          { name: 'Silver', target: 100, multiplierBps: 12_000 },
          { name: 'Gold', target: 500, multiplierBps: 15_000 },
        ],
      });
      await earned(200);
      await worker.pollOnce();
      expect(await progress()).toMatchObject({
        level: { name: 'Silver', multiplierBps: 12_000 },
        progress: { next: { name: 'Gold', remaining: 300, multiplierBps: 15_000 } },
      });
    });
  });

  describe('preview and progress', () => {
    it('previews exactly what saving does, and saves nothing', async () => {
      const level = await turnOn({ rule: 'MANUAL', levels: [{ name: 'Silver' }, { name: 'Gold' }] });
      const customers = [memberId];
      for (let i = 0; i < 5; i++) customers.push((await seedMember(ctx.db, orgId)).memberId);
      for (const [i, total] of [0, 99, 100, 499, 500, 9000].entries())
        if (total) await earned(total, { to: customers[i], at: i % 2 ? ago(500) : ago(5) });
      await setByOwner(level.Gold, customers[0]).expect(200);
      await setByOwner(null, customers[5]).expect(200);
      for (const downgrade of ['NEVER', 'YEARLY'] as const) {
        const input = await same({
          rule: 'POINTS_EARNED',
          downgrade,
          levels: [
            { id: level.Silver, name: 'Silver', target: 100 },
            { id: level.Gold, name: 'Gold', target: 500 },
            { name: 'Platinum', target: 5000 },
          ],
        });
        const before = await read();
        const expected = await preview(input);
        expect(await read()).toEqual(before);
        if (downgrade === 'NEVER') {
          expect(expected).toEqual({
            levels: [
              { name: 'Silver', customers: 2 },
              { name: 'Gold', customers: 2 },
              { name: 'Platinum', customers: 0 },
            ],
            withoutLevel: 2,
          });
        }
        await put(input).expect(200);
        await worker.pollOnce();
        const after = await read();
        expect(after.levels.map((l: { customers: number }) => l.customers)).toEqual(
          expected.levels.map((l: { customers: number }) => l.customers),
        );
        await put(
          await same({
            rule: 'MANUAL',
            levels: after.levels.slice(0, 2).map((l: { id: string; name: string }) => ({ id: l.id, name: l.name })),
            removed: [{ levelId: after.levels[2].id, moveToLevelId: null }],
          }),
        ).expect(200);
        // Back to no automatic level for the next round.
        await ctx.db
          .update(schema.membershipCustomerLevels)
          .set({ levelId: null, nextDownCheckAt: null })
          .where(eq(schema.membershipCustomerLevels.source, 'AUTOMATIC'));
      }
    });

    it('previews a removed level, and refuses a stale form', async () => {
      const level = await turnOn();
      await earned(600);
      await worker.pollOnce();
      expect(
        await preview(
          await same({
            levels: [{ id: level.Silver, name: 'Silver', target: 100 }],
            removed: [{ levelId: level.Gold, moveToLevelId: null }],
          }),
        ),
      ).toEqual({ levels: [{ name: 'Silver', customers: 1 }], withoutLevel: 0 });
      await ctx.http().post(`${base()}/membership/preview`).set(as('owner')).send(points()).expect(409);
    });

    it('says how far the next level is', async () => {
      await turnOn({ downgrade: 'YEARLY' });
      await earned(150);
      await worker.pollOnce();
      const { progress: p, level } = await progress();
      expect(level).toMatchObject({ name: 'Silver', source: 'AUTOMATIC' });
      expect(p).toMatchObject({
        rule: 'POINTS_EARNED',
        total: 150,
        next: { name: 'Gold', target: 500, remaining: 350 },
      });
      expect(p.countedSince).not.toBeNull();
      expect(p.nextDownCheckAt).not.toBeNull();
      const console = (await ctx.http().get(`${base()}/members/${memberId}/level`).set(as('developer')).expect(200))
        .body;
      expect(console.level).toEqual(level);
    });

    it('lets a customer read only their own', async () => {
      await turnOn();
      const friend = await seedMember(ctx.db, orgId);
      await earned(600);
      await worker.pollOnce();
      const mine = (body: object) => ctx.http().post('/v1/membership/me').send(body);
      const tokenOf = (m: typeof member, org = orgId) =>
        customerToken(org, { endUserId: m.endUser.id, memberId: m.memberId });
      expect((await mine({ organizationId: orgId, idToken: tokenOf(member) }).expect(200)).body.level.name).toBe(
        'Gold',
      );
      expect((await mine({ organizationId: orgId, idToken: tokenOf(friend) }).expect(200)).body.level).toBeNull();
      // Naming someone else is not possible, a token for another organization or a bad one is refused.
      await mine({ organizationId: orgId, idToken: tokenOf(friend), memberId }).expect(400);
      await mine({ organizationId: orgId, idToken: tokenOf(member, otherOrgId) }).expect(401);
      await mine({ organizationId: otherOrgId, idToken: tokenOf(member) }).expect(401);
      await mine({ organizationId: otherOrgId, idToken: tokenOf(member, otherOrgId) }).expect(403);
      await mine({ organizationId: orgId, idToken: 'nope' }).expect(401);
      await mine({ organizationId: orgId }).expect(400);
      await ctx.db
        .update(schema.organizationCustomers)
        .set({ status: 'BLOCKED' })
        .where(and(eq(schema.organizationCustomers.id, memberId)));
      await mine({ organizationId: orgId, idToken: tokenOf(member) }).expect(403);
    });

    it('refuses a read-only key and a sandbox key the write', async () => {
      const level = await turnOn();
      for (const credential of [
        await seedCredential(ctx.db, orgId, { scopes: ['read'] }),
        await seedCredential(ctx.db, orgId, { scopes: ['read', 'write'], environment: 'SANDBOX' }),
      ]) {
        const res = await ctx
          .http()
          .put(`/v1/membership/members/${memberId}/level`)
          .set({ Authorization: `Bearer ${credential.rawKey}` })
          .send({ levelId: level.Gold });
        expect(res.status).toBe(403);
      }
    });
  });

  describe('webhook events (OCT-429)', () => {
    const events = async (type: string) =>
      (
        await ctx.db
          .select()
          .from(schema.organizationEvents)
          .where(and(eq(schema.organizationEvents.organizationId, orgId), eq(schema.organizationEvents.type, type)))
          .orderBy(schema.organizationEvents.sequence)
      ).map((row) => row.payload as Record<string, unknown>);
    const audits = async (action: string) =>
      ctx.db
        .select()
        .from(schema.auditLog)
        .where(and(eq(schema.auditLog.organizationId, orgId), eq(schema.auditLog.action, action)));

    it('sends the saved settings once, audited by the settings row only', async () => {
      const level = await turnOn();
      const [sent, ...more] = await events('membership.settings.changed');
      expect(more).toEqual([]);
      expect(sent).toEqual({
        mode: 'OCTAP',
        rule: 'POINTS_EARNED',
        downgrade: 'NEVER',
        levels: [
          { id: level.Silver, name: 'Silver', target: 100, multiplierBps: 10_000 },
          { id: level.Gold, name: 'Gold', target: 500, multiplierBps: 10_000 },
        ],
        removedLevelIds: [],
      });
      expect(await audits('membership.settings_updated')).toHaveLength(1);
      expect(await audits('membership.settings.changed')).toEqual([]);
    });

    it('sends a move up once, and nothing for a check that keeps the level', async () => {
      const level = await turnOn({
        levels: [
          { name: 'Silver', target: 100 },
          { name: 'Gold', target: 500, multiplierBps: 15_000 },
        ],
      });
      await earned(600);
      expect(await worker.pollOnce()).toBe(1);
      await earned(10);
      expect(await worker.pollOnce()).toBe(0);
      expect(await events('membership.level.changed')).toEqual([
        {
          organizationEndUserId: memberId,
          from: null,
          to: { id: level.Gold, name: 'Gold', multiplierBps: 15_000 },
          direction: 'UP',
          cause: 'MOVED_UP',
          reversedTransactionId: null,
        },
      ]);
    });

    it('names the refund that lowered the level', async () => {
      const level = await turnOn();
      const accepted = (
        await ctx
          .http()
          .post('/v1/credits/earn')
          .set(key)
          .send({ organizationEndUserId: memberId, purchaseAmount: 60_000, idempotencyKey: 'big' })
          .expect(201)
      ).body;
      await ctx.app.get(CreditsRepository).confirmEarnOnChain({
        loyaltyTransactionId: accepted.transactionId,
        organizationEndUserId: memberId,
        confirmedPointsAmount: 600,
        digest: randomUUID(),
        sender: '0xsender',
        bucketExpiresAtMs: Date.now() + 100 * DAY,
      });
      await worker.pollOnce();
      await ctx
        .http()
        .post(`/v1/credits/transactions/${accepted.transactionId}/reverse`)
        .set(key)
        .send({ idempotencyKey: 'refund-big', reason: 'refund' })
        .expect(201);
      await worker.pollOnce();
      expect((await events('membership.level.changed')).at(-1)).toEqual({
        organizationEndUserId: memberId,
        from: { id: level.Gold, name: 'Gold', multiplierBps: 10_000 },
        to: null,
        direction: 'DOWN',
        cause: 'MOVED_DOWN',
        reversedTransactionId: accepted.transactionId,
      });
    });

    it('sends a level set by hand, and nothing when only who set it changes', async () => {
      const level = await turnOn({ rule: 'MANUAL', levels: [{ name: 'Silver' }, { name: 'Gold' }] });
      await setByOwner(level.Gold).expect(200);
      await setByOwner(level.Gold).expect(200);
      await setByOwner(level.Silver).expect(200);
      await ctx.http().delete(`${base()}/members/${memberId}/level/manual`).set(as('owner')).expect(200);
      expect(
        (await events('membership.level.changed')).map((e) => [e.cause, e.direction, (e.to as { name: string }).name]),
      ).toEqual([
        ['SET_BY_OWNER', 'UP', 'Gold'],
        ['SET_BY_OWNER', 'DOWN', 'Silver'],
      ]);
      // The change's own audit row (`member.level_set`), not a second one for the event.
      expect(await audits('member.level_set')).toHaveLength(2);
      expect(await audits('membership.level.changed')).toEqual([]);
    });

    it("moves a removed level's customers with one event each, under the level's new name", async () => {
      const level = await turnOn({ rule: 'MANUAL', levels: [{ name: 'Silver' }, { name: 'Gold' }] });
      const second = (await seedMember(ctx.db, orgId)).memberId;
      await setByOwner(level.Gold).expect(200);
      await setByOwner(level.Gold, second).expect(200);
      await put(
        await same({
          levels: [{ id: level.Silver, name: 'Silver Plus', target: null, multiplierBps: 12_000 }],
          removed: [{ levelId: level.Gold, moveToLevelId: level.Silver }],
        }),
      ).expect(200);
      const removed = (await events('membership.level.changed')).filter((e) => e.cause === 'LEVEL_REMOVED');
      expect(removed.map((e) => e.organizationEndUserId).sort()).toEqual([memberId, second].sort());
      expect(removed[0]).toMatchObject({
        from: { id: level.Gold, name: 'Gold' },
        to: { id: level.Silver, name: 'Silver Plus', multiplierBps: 12_000 },
        direction: 'DOWN',
      });
      expect((await events('membership.settings.changed')).at(-1)).toMatchObject({ removedLevelIds: [level.Gold] });
    });
  });
});
