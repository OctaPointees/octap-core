import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { expiryMsFor, MONTH_MS } from '@octap/contracts';
import { EarnRateChangeProcessor } from '#domain/organizations/earn-rate-change.processor.js';
import { ProgramsService } from '#domain/programs/programs.service.js';
import type { ProgramAdminClient } from '#infra/clients/sui/program-admin.client.js';
import { OperationsRepository } from '#infra/db/repositories/operations.repository.js';
import {
  ORGANIZATION_EARN_RATE_CHANGE_COMMAND,
  OrganizationsRepository,
} from '#infra/db/repositories/organizations.repository.js';
import { ProgramsRepository } from '#infra/db/repositories/programs.repository.js';
import { stub } from '../helpers/stub.js';
import { createTestApp } from './support/app.js';
import {
  eventsOfType,
  resetDb,
  schema,
  seedCredential,
  seedMember,
  seedOrganization,
  seedProgram,
} from './support/db.js';

const DAY = 24 * 60 * 60 * 1000;

/**
 * Changes to a live program's rules (plan §7.2–7.4): what is good for members applies at once, what
 * gives them less waits the program's notice period N (30–90 days, exact), each change is a version
 * with its dates, and a date once announced never moves. Starting rules: 3% back, 1 point = 10 ₫, points last 24 months, N = 30.
 */
describe('program rules after launch', () => {
  let ctx: Awaited<ReturnType<typeof createTestApp>>;
  let orgId: string;
  let slug: string;
  let otherOrgId: string;
  let memberId: string;
  let sandbox: { authorization: string };
  let ids: Record<string, string>;
  const as = (actor: string) => ({ Authorization: `Bearer ${actor}` });
  const propose = (requestType: string, payload: unknown, actor = 'owner', confirmation: string | null = slug) =>
    ctx
      .http()
      .post(`/v1/console/organizations/${orgId}/change-requests`)
      .set(as(actor))
      .send({ requestType, payload, reason: 'Season change', confirmation: confirmation ?? undefined });
  const rules = async (actor = 'owner', org = orgId) =>
    (await ctx.http().get(`/v1/console/organizations/${org}/program/rules`).set(as(actor)).expect(200)).body;
  const program = async () =>
    (await ctx.db.query.programs.findFirst({ where: eq(schema.programs.organizationId, orgId) }))!;
  const programs = () => new ProgramsRepository(ctx.db);
  const rotations = () =>
    ctx.db
      .select()
      .from(schema.operations)
      .where(eq(schema.operations.commandType, ORGANIZATION_EARN_RATE_CHANGE_COMMAND));
  /** Runs the queued policy rotation as the worker would, against a chain that accepts it. */
  const rotate = async () => {
    const [job] = await new OperationsRepository(ctx.db).claimNextPending([ORGANIZATION_EARN_RATE_CHANGE_COMMAND]);
    const rotatePolicy = vi.fn(async () => ({ policyVersionId: `0xpolicy-${Date.now()}` }));
    await new EarnRateChangeProcessor(
      ctx.app.get(OrganizationsRepository, { strict: false }),
      new ProgramsService(new ProgramsRepository(ctx.db), stub<ProgramAdminClient>({ rotatePolicy })),
    ).process(job);
    return rotatePolicy;
  };
  let earnKey = 0;
  const earn = (purchaseAmount: number) =>
    ctx
      .http()
      .post('/v1/credits/earn')
      .set(sandbox)
      .send({ organizationEndUserId: memberId, purchaseAmount, idempotencyKey: `earn-${++earnKey}` });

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
    await resetDb(ctx.db);
    ids = {};
    ({ id: orgId, slug } = await seedOrganization(ctx.db));
    await seedProgram(ctx.db, orgId, { earnBps: 300, pointValueVnd: 10, expiryMs: expiryMsFor(24) });
    otherOrgId = (await seedOrganization(ctx.db)).id;
    await seedProgram(ctx.db, otherOrgId);
    memberId = (await seedMember(ctx.db, orgId)).memberId;
    sandbox = {
      authorization: `Bearer ${(await seedCredential(ctx.db, orgId, { environment: 'SANDBOX' })).rawKey}`,
    };
    for (const actor of ['owner', 'developer', 'admin', 'stranger']) {
      ids[actor] = (await ctx.http().post('/v1/console/auth/google').send({ idToken: actor })).body.user.id;
      if (actor === 'owner' || actor === 'developer')
        await ctx.db.insert(schema.organizationMemberships).values({
          organizationId: orgId,
          systemUserId: ids[actor],
          role: actor === 'owner' ? 'OWNER' : 'BUSINESS_DEVELOPER',
        });
    }
    await ctx.db
      .update(schema.systemUsers)
      .set({ systemRole: 'SYSTEM_ADMIN' })
      .where(eq(schema.systemUsers.id, ids.admin));
  });

  it('starts at version 1, readable by the organization only', async () => {
    expect(await rules()).toMatchObject({
      current: {
        version: 1,
        change: 'SET_UP',
        earnBps: 300,
        pointValueVnd: 10,
        expiryMonths: 24,
        noticeDays: 30,
        favourable: true,
      },
      upcoming: [],
      history: [{ version: 1 }],
    });
    expect((await earn(100_000).expect(201)).body.pointsEarned).toBe(300);
    await ctx.http().get(`/v1/console/organizations/${orgId}/program/rules`).set(as('stranger')).expect(403);
    await ctx.http().get(`/v1/console/organizations/${otherOrgId}/program/rules`).set(as('owner')).expect(403);
    // An API key reads its own organization's rules.
    const own = await ctx.http().get('/v1/credits/program/rules').set(sandbox).expect(200);
    expect(own.body.current).toMatchObject({ earnBps: 300, pointValueVnd: 10 });
  });

  it('only the Owner changes the rules, with the slug typed, and the bands still apply', async () => {
    for (const [type, payload] of [
      ['UPDATE_POINT_VALUE', { pointValueVnd: 20 }],
      ['UPDATE_POINT_EXPIRY', { expiryMonths: 36 }],
      ['UPDATE_NOTICE_PERIOD', { noticeDays: 60 }],
    ] as const)
      await propose(type, payload, 'developer').expect(403);
    await ctx
      .http()
      .post(`/v1/platform/organizations/${orgId}/change-requests`)
      .set(as('admin'))
      .send({ requestType: 'UPDATE_POINT_VALUE', payload: { pointValueVnd: 20 }, reason: 'On their behalf' })
      .expect(403);
    await propose('UPDATE_POINT_VALUE', { pointValueVnd: 20 }, 'owner', null).expect(400);
    await propose('UPDATE_POINT_VALUE', { pointValueVnd: 20 }, 'owner', 'other-slug').expect(400);
    // 0% and above 50% are refused; above 10% needs a reason.
    await propose('UPDATE_EARN_RATE', { earnBps: 0 }).expect(400);
    await propose('UPDATE_EARN_RATE', { earnBps: 5001 }).expect(400);
    await propose('UPDATE_EARN_RATE', { earnBps: 2000 }).expect(400);
    await propose('UPDATE_POINT_VALUE', { pointValueVnd: 0 }).expect(400);
    await propose('UPDATE_POINT_VALUE', { pointValueVnd: 1_000_001 }).expect(400);
    await propose('UPDATE_POINT_EXPIRY', { expiryMonths: 5 }).expect(400);
    await propose('UPDATE_POINT_EXPIRY', { expiryMonths: 37 }).expect(400);
    // 6–11 months needs a reason.
    await propose('UPDATE_POINT_EXPIRY', { expiryMonths: 6 }).expect(400);
    // The value already in force is no change.
    await propose('UPDATE_POINT_VALUE', { pointValueVnd: 10 }).expect(400);
    await propose('UPDATE_POINT_EXPIRY', { expiryMonths: 24 }).expect(400);
    expect((await rules()).history).toHaveLength(1);
    expect(await ctx.db.select().from(schema.organizationChangeRequests)).toEqual([]);

    await propose('UPDATE_EARN_RATE', { earnBps: 2000, flagReasons: { EARN_RATE_HIGH: 'Grand opening week' } }).expect(
      201,
    );
    await propose('UPDATE_POINT_EXPIRY', {
      expiryMonths: 6,
      flagReasons: { POINT_EXPIRY_SHORT: 'Seasonal menu' },
    }).expect(201);
  });

  it('an earn-rate increase applies at once; a decrease waits exactly N days', async () => {
    const sent = Date.now();
    await propose('UPDATE_EARN_RATE', { earnBps: 500 }).expect(201);
    expect((await rules()).upcoming).toEqual([]);
    expect(await rotate()).toHaveBeenCalledWith(expect.objectContaining({ earnBps: 500, expiryMs: expiryMsFor(24) }));
    expect((await rules()).current).toMatchObject({ version: 2, change: 'EARN_RATE', earnBps: 500, favourable: true });
    expect((await eventsOfType(ctx.db, 'program.rules.changed')).map((e) => e.payload)).toMatchObject([
      { rules: { version: 2, earnBps: 500 } },
    ]);
    expect((await earn(100_000).expect(201)).body.pointsEarned).toBe(500);

    await propose('UPDATE_EARN_RATE', { earnBps: 200 }).expect(201);
    const waiting = await rules();
    expect(waiting.current).toMatchObject({ version: 2, earnBps: 500 });
    expect(waiting.upcoming).toMatchObject([{ version: 3, change: 'EARN_RATE', earnBps: 200, favourable: false }]);
    const effectiveAt = Date.parse(waiting.upcoming[0].effectiveAt);
    expect(effectiveAt - Date.parse(waiting.upcoming[0].announcedAt)).toBe(30 * DAY);
    expect(effectiveAt).toBeGreaterThanOrEqual(sent + 30 * DAY);
    expect((await eventsOfType(ctx.db, 'program.rules.scheduled')).map((e) => e.payload)).toMatchObject([
      { rules: { version: 3, earnBps: 200, effectiveAt: waiting.upcoming[0].effectiveAt } },
    ]);
    // Nothing moves before the date, and members still earn 5%.
    await programs().applyDueRuleChanges(new Date(effectiveAt - 1));
    expect(await rotations()).toHaveLength(1);
    expect((await earn(100_000).expect(201)).body.pointsEarned).toBe(500);

    await programs().applyDueRuleChanges(new Date(effectiveAt));
    await rotate();
    expect(await rules()).toMatchObject({ current: { version: 3, earnBps: 200 }, upcoming: [] });
    expect((await rules()).history.map((v: { version: number }) => v.version)).toEqual([3, 2, 1]);
    expect((await earn(100_000).expect(201)).body.pointsEarned).toBe(200);
  });

  it('a new change of the same kind replaces the waiting one and restarts the notice', async () => {
    await propose('UPDATE_EARN_RATE', { earnBps: 200 }).expect(201);
    const first = (await rules()).upcoming[0];
    await propose('UPDATE_EARN_RATE', { earnBps: 250 }).expect(201);
    const second = (await rules()).upcoming;
    expect(second).toMatchObject([{ earnBps: 250 }]);
    expect(Date.parse(second[0].effectiveAt)).toBeGreaterThanOrEqual(Date.parse(first.effectiveAt));
    // Sending the rate in force only cancels the waiting decrease.
    await propose('UPDATE_EARN_RATE', { earnBps: 300 }).expect(201);
    expect((await rules()).upcoming).toEqual([]);
    // An increase cancels a waiting decrease too.
    await propose('UPDATE_EARN_RATE', { earnBps: 200 }).expect(201);
    await propose('UPDATE_EARN_RATE', { earnBps: 400 }).expect(201);
    expect((await rules()).upcoming).toEqual([]);
    const statuses = (await ctx.db.select().from(schema.programRuleChanges)).map((r) => r.status).sort();
    expect(statuses.filter((s) => s === 'CANCELLED')).toHaveLength(3);
  });

  it('sending the value in force cancels a waiting change of each kind, and is refused when none waits', async () => {
    // Starting rules: 1 point = 10 ₫, points last 24 months, N = 30.
    await propose('UPDATE_POINT_VALUE', { pointValueVnd: 10 }).expect(400);
    await propose('UPDATE_POINT_EXPIRY', { expiryMonths: 24 }).expect(400);
    await propose('UPDATE_NOTICE_PERIOD', { noticeDays: 30 }).expect(400);

    await propose('UPDATE_NOTICE_PERIOD', { noticeDays: 60 }).expect(201);
    await propose('UPDATE_POINT_VALUE', { pointValueVnd: 5 }).expect(201);
    await propose('UPDATE_POINT_EXPIRY', { expiryMonths: 12 }).expect(201);
    await propose('UPDATE_NOTICE_PERIOD', { noticeDays: 45 }).expect(201);
    expect((await rules()).upcoming.map((v: { change: string }) => v.change).sort()).toEqual([
      'NOTICE_PERIOD',
      'POINT_EXPIRY',
      'POINT_VALUE',
    ]);

    await propose('UPDATE_POINT_VALUE', { pointValueVnd: 10 }).expect(201);
    await propose('UPDATE_POINT_EXPIRY', { expiryMonths: 24 }).expect(201);
    await propose('UPDATE_NOTICE_PERIOD', { noticeDays: 60 }).expect(201);
    expect((await rules()).upcoming).toEqual([]);
    expect(await program()).toMatchObject({ pointValueVnd: 10, noticeDays: 60, expiryMs: 24 * MONTH_MS });
    expect(await rotations()).toEqual([]);
    const cancelled = (await ctx.db.select().from(schema.programRuleChanges)).filter((r) => r.status === 'CANCELLED');
    expect(cancelled.map((r) => r.change).sort()).toEqual(['NOTICE_PERIOD', 'POINT_EXPIRY', 'POINT_VALUE']);
  });

  it('a longer expiry replaces a waiting shorter one and applies at once', async () => {
    await propose('UPDATE_POINT_EXPIRY', { expiryMonths: 12 }).expect(201);
    expect((await rules()).upcoming).toMatchObject([{ change: 'POINT_EXPIRY', expiryMonths: 12 }]);
    await propose('UPDATE_POINT_EXPIRY', { expiryMonths: 36 }).expect(201);
    expect(await rotate()).toHaveBeenCalledWith(expect.objectContaining({ expiryMs: 36 * MONTH_MS }));
    expect(await rules()).toMatchObject({ current: { expiryMonths: 36 }, upcoming: [] });
  });

  it('refuses a rule change for an organization without a live program', async () => {
    await ctx.db.delete(schema.programRuleChanges).where(eq(schema.programRuleChanges.organizationId, orgId));
    await ctx.db.delete(schema.programs).where(eq(schema.programs.organizationId, orgId));
    for (const [type, payload] of [
      ['UPDATE_POINT_VALUE', { pointValueVnd: 20 }],
      ['UPDATE_POINT_EXPIRY', { expiryMonths: 36 }],
      ['UPDATE_NOTICE_PERIOD', { noticeDays: 60 }],
    ] as const)
      await propose(type, payload).expect(409);
  });

  it('point value: up at once with % back unchanged, down after N days', async () => {
    // N = 45 for this program: raising it applies at once.
    await propose('UPDATE_NOTICE_PERIOD', { noticeDays: 45 }).expect(201);
    await propose('UPDATE_POINT_VALUE', { pointValueVnd: 20 }).expect(201);
    expect(await program()).toMatchObject({ pointValueVnd: 20 });
    expect((await rules()).current).toMatchObject({ change: 'POINT_VALUE', pointValueVnd: 20, favourable: true });
    // 100,000 ₫ at 3% back = 3,000 ₫ = 150 points of 20 ₫.
    expect((await earn(100_000).expect(201)).body.pointsEarned).toBe(150);
    expect(await rotations()).toEqual([]);

    await propose('UPDATE_POINT_VALUE', { pointValueVnd: 5 }).expect(201);
    const waiting = await rules();
    expect(waiting.upcoming).toMatchObject([{ pointValueVnd: 5, favourable: false }]);
    const effectiveAt = Date.parse(waiting.upcoming[0].effectiveAt);
    expect(effectiveAt - Date.parse(waiting.upcoming[0].announcedAt)).toBe(45 * DAY);
    expect(await program()).toMatchObject({ pointValueVnd: 20 });
    const pending = { vnd: 5, effectiveAt: waiting.upcoming[0].effectiveAt };
    const org = await ctx.http().get(`/v1/console/organizations/${orgId}`).set(as('owner')).expect(200);
    expect(org.body.program).toMatchObject({
      pointValueVnd: 20,
      pendingPointValue: pending,
      noticeDays: 45,
    });

    await programs().applyDueRuleChanges(new Date(effectiveAt));
    expect(await program()).toMatchObject({ pointValueVnd: 5 });
    expect((await rules()).current).toMatchObject({ pointValueVnd: 5 });
    expect((await earn(100_000).expect(201)).body.pointsEarned).toBe(600);
  });

  it('expiry: longer (or never) at once for new points, shorter after 30 days', async () => {
    await propose('UPDATE_POINT_EXPIRY', { expiryMonths: 36 }).expect(201);
    expect(await rotate()).toHaveBeenCalledWith(expect.objectContaining({ earnBps: 300, expiryMs: 36 * MONTH_MS }));
    expect((await rules()).current).toMatchObject({ change: 'POINT_EXPIRY', expiryMonths: 36, favourable: true });
    // An expiry rotation keeps the rate, so it is no earn-rate change.
    expect(await eventsOfType(ctx.db, 'program.earn_rate.changed')).toEqual([]);

    await propose('UPDATE_POINT_EXPIRY', { expiryMonths: null }).expect(201);
    await rotate();
    expect((await rules()).current).toMatchObject({ expiryMonths: null, expiryDays: null });

    // Never → 36 months is shorter.
    await propose('UPDATE_POINT_EXPIRY', { expiryMonths: 36 }).expect(201);
    const waiting = (await rules()).upcoming;
    expect(waiting).toMatchObject([{ expiryMonths: 36, favourable: false }]);
    expect(Date.parse(waiting[0].effectiveAt) - Date.parse(waiting[0].announcedAt)).toBe(30 * DAY);
    await programs().applyDueRuleChanges(new Date(Date.parse(waiting[0].effectiveAt)));
    await rotate();
    expect((await rules()).current).toMatchObject({ expiryMonths: 36 });
    expect(Number((await program()).expiryMs)).toBe(36 * MONTH_MS);
  });

  it('each change request shows its chain step: an expiry change, and a change applied on its date', async () => {
    const requests = async () =>
      (await ctx.http().get(`/v1/console/organizations/${orgId}/change-requests`).set(as('owner')).expect(200)).body
        .items as { id: string; command: { status: string } | null }[];
    const commandOf = async (id: string) => (await requests()).find((request) => request.id === id)?.command;

    // A longer expiry rotates at once. When the chain step fails, the Owner sees it failed.
    const longer = (await propose('UPDATE_POINT_EXPIRY', { expiryMonths: 36 }).expect(201)).body.id;
    expect(await commandOf(longer)).toMatchObject({ status: 'PENDING' });
    await ctx.db.update(schema.programs).set({ policyVersion: 5 }).where(eq(schema.programs.organizationId, orgId));
    await rotate();
    expect(await commandOf(longer)).toMatchObject({ status: 'FAILED' });
    await ctx.db.update(schema.programs).set({ policyVersion: 1 }).where(eq(schema.programs.organizationId, orgId));

    // A lower rate waits N days; on its date it is applied under its own request.
    const lower = (await propose('UPDATE_EARN_RATE', { earnBps: 200 }).expect(201)).body.id;
    expect(await commandOf(lower)).toBeNull();
    await programs().applyDueRuleChanges(new Date(Date.parse((await rules()).upcoming[0].effectiveAt)));
    expect(await commandOf(lower)).toMatchObject({ status: 'PENDING' });
    expect((await rotations()).map((op) => op.idempotencyKey)).toContain(`earn-rate-change-${lower}`);
    await rotate();
    expect(await commandOf(lower)).toMatchObject({ status: 'SUBMITTED' });
    expect((await eventsOfType(ctx.db, 'program.earn_rate.changed')).map((e) => e.payload)).toMatchObject([
      { changeRequestId: lower, earnBps: 200 },
    ]);

    // A shorter expiry, applied on its date, too.
    const shorter = (await propose('UPDATE_POINT_EXPIRY', { expiryMonths: 12 }).expect(201)).body.id;
    await programs().applyDueRuleChanges(new Date(Date.parse((await rules()).upcoming[0].effectiveAt)));
    await rotate();
    expect(await commandOf(shorter)).toMatchObject({ status: 'SUBMITTED' });
  });

  it('notice period: 30–90 days, longer at once, shorter after the current N, announced dates never move', async () => {
    for (const noticeDays of [29, 91, 30.5, '45']) await propose('UPDATE_NOTICE_PERIOD', { noticeDays }).expect(400);
    await propose('UPDATE_NOTICE_PERIOD', { noticeDays: 30 }).expect(400); // already in force
    await propose('UPDATE_NOTICE_PERIOD', { noticeDays: 60 }, 'developer').expect(403);
    await propose('UPDATE_NOTICE_PERIOD', { noticeDays: 60 }, 'owner', null).expect(400);

    // A decrease announced under N = 30 keeps its date when N is raised later.
    await propose('UPDATE_POINT_VALUE', { pointValueVnd: 5 }).expect(201);
    const announced = (await rules()).upcoming[0];
    await propose('UPDATE_NOTICE_PERIOD', { noticeDays: 90 }).expect(201);
    const raised = await rules();
    expect(raised.current).toMatchObject({ change: 'NOTICE_PERIOD', noticeDays: 90, favourable: true });
    expect(raised.upcoming).toMatchObject([{ change: 'POINT_VALUE', effectiveAt: announced.effectiveAt }]);
    expect(await program()).toMatchObject({ noticeDays: 90 });
    expect(await rotations()).toEqual([]);

    // Under N = 90 a new decrease waits 90 days.
    await propose('UPDATE_EARN_RATE', { earnBps: 200 }).expect(201);
    const rate = (await rules()).upcoming.find((v: { change: string }) => v.change === 'EARN_RATE');
    expect(Date.parse(rate.effectiveAt) - Date.parse(rate.announcedAt)).toBe(90 * DAY);

    // Lowering N is itself unfavourable: it waits the current 90 days.
    await propose('UPDATE_NOTICE_PERIOD', { noticeDays: 30 }).expect(201);
    const lower = (await rules()).upcoming.find((v: { change: string }) => v.change === 'NOTICE_PERIOD');
    expect(lower).toMatchObject({ noticeDays: 30, favourable: false });
    expect(Date.parse(lower.effectiveAt) - Date.parse(lower.announcedAt)).toBe(90 * DAY);
    expect((await rules()).current.noticeDays).toBe(90);
    // A decrease sent while the lower N waits still waits the N in force (90).
    await propose('UPDATE_POINT_EXPIRY', { expiryMonths: 12 }).expect(201);
    const expiry = (await rules()).upcoming.find((v: { change: string }) => v.change === 'POINT_EXPIRY');
    expect(Date.parse(expiry.effectiveAt) - Date.parse(expiry.announcedAt)).toBe(90 * DAY);

    // Once N = 30 applies, the changes already announced keep their dates.
    await programs().applyDueRuleChanges(new Date(Date.parse(lower.effectiveAt)));
    expect(await program()).toMatchObject({ noticeDays: 30 });
    const after = await rules();
    expect(after.current.noticeDays).toBe(30);
    expect(after.upcoming.find((v: { change: string }) => v.change === 'POINT_EXPIRY').effectiveAt).toBe(
      expiry.effectiveAt,
    );
  });

  it('versions of different kinds take effect on their own dates without undoing each other', async () => {
    await propose('UPDATE_NOTICE_PERIOD', { noticeDays: 60 }).expect(201);
    await propose('UPDATE_POINT_EXPIRY', { expiryMonths: 12 }).expect(201); // +60 days
    await propose('UPDATE_NOTICE_PERIOD', { noticeDays: 30 }).expect(201); // +60 days, after the expiry change
    await propose('UPDATE_EARN_RATE', { earnBps: 200 }).expect(201); // +60 days too: N is still 60
    const { upcoming } = await rules();
    expect(upcoming.map((v: { change: string }) => v.change)).toEqual(['POINT_EXPIRY', 'NOTICE_PERIOD', 'EARN_RATE']);
    // The last version shows every change, as members will have them then.
    expect(upcoming[2]).toMatchObject({ earnBps: 200, expiryMonths: 12, noticeDays: 30 });
    await programs().applyDueRuleChanges(new Date(Date.parse(upcoming[0].effectiveAt)));
    await rotate();
    await programs().applyDueRuleChanges(new Date(Date.parse(upcoming[2].effectiveAt)));
    expect(await rotate()).toHaveBeenCalledWith(expect.objectContaining({ earnBps: 200, expiryMs: 12 * MONTH_MS }));
    expect((await rules()).current).toMatchObject({ earnBps: 200, expiryMonths: 12, noticeDays: 30 });
  });
});
