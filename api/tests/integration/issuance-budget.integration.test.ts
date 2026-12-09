import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { and, desc, eq } from 'drizzle-orm';
import { IssuanceBudgetService } from '#domain/credits/issuance-budget.service.js';
import { BudgetTopUpProcessor } from '#domain/organizations/budget-top-up.processor.js';
import type { ProgramsService } from '#domain/programs/programs.service.js';
import { CreditsRepository } from '#infra/db/repositories/credits.repository.js';
import { OperationsRepository } from '#infra/db/repositories/operations.repository.js';
import {
  ORGANIZATION_BUDGET_TOP_UP_COMMAND,
  OrganizationsRepository,
} from '#infra/db/repositories/organizations.repository.js';
import {
  OWNER_CONFIRMED_REASON,
  OWNER_VERIFIED_REASON,
  WITHIN_CAP_REASON,
} from '#infra/db/repositories/governance.repository.js';
import type { Redis } from 'ioredis';
import { REDIS_CLIENT } from '#infra/cache/redis.provider.js';
import { NotFoundException } from '@nestjs/common';
import { stub } from '../helpers/stub.js';
import { createTestApp } from './support/app.js';
import { WebhookEndpointsService } from '#domain/webhooks/webhook-endpoints.service.js';
import {
  deliveriesWithEvents,
  eventsOfType,
  resetDb,
  schema,
  seedCredential,
  seedMember,
  seedOrganization,
  seedProgram,
} from './support/db.js';

describe('issuance budget', () => {
  let ctx: Awaited<ReturnType<typeof createTestApp>>;
  let orgId: string;
  let ids: Record<string, string>;
  const session = (actor: string) => `Bearer ${actor}`;
  const topUpOperations = () =>
    ctx.db
      .select()
      .from(schema.operations)
      .where(eq(schema.operations.commandType, ORGANIZATION_BUDGET_TOP_UP_COMMAND));
  const propose = (amount: unknown, actor = 'owner', platform = false) =>
    ctx
      .http()
      .post(`/v1/${platform ? 'platform' : 'console'}/organizations/${orgId}/change-requests`)
      .set('Authorization', session(actor))
      .send({ requestType: 'BUDGET_TOP_UP', payload: { amount }, reason: 'Campaign next month' });
  /** Moves every top-up command still waiting to `status`, as the worker would. */
  const settleTopUps = (status: 'SUBMITTED' | 'PROCESSING' | 'UNKNOWN' | 'FAILED' = 'SUBMITTED') =>
    ctx.db
      .update(schema.operations)
      .set({ status })
      .where(
        and(
          eq(schema.operations.commandType, ORGANIZATION_BUDGET_TOP_UP_COMMAND),
          eq(schema.operations.status, 'PENDING'),
        ),
      );
  const decide = (id: string, decision = 'approve', actor = 'admin') =>
    ctx
      .http()
      .post(`/v1/platform/change-requests/${id}/${decision}`)
      .set('Authorization', session(actor))
      .send({ reason: 'Matches the forecast' });
  const processor = (topUpBudget: ProgramsService['topUpBudget']) =>
    new BudgetTopUpProcessor(
      ctx.app.get(OrganizationsRepository, { strict: false }),
      stub<ProgramsService>({ topUpBudget }),
    );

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
    orgId = (await seedOrganization(ctx.db)).id;
    await seedProgram(ctx.db, orgId);
    for (const actor of ['owner', 'developer', 'admin', 'outsider']) {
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

  describe('reading', () => {
    const consoleRoute = () => `/v1/console/organizations/${orgId}/budget`;
    const platformRoute = () => `/v1/platform/organizations/${orgId}/budget`;

    it('shows the live amount to members, System Admins and API keys, and no one else', async () => {
      const expected = {
        organizationId: orgId,
        remaining: 1_000_000,
        initialBudget: 1_000_000,
        shards: [{ shardId: `0xbudget0-${orgId}`, remaining: 1_000_000 }],
        recentTopUps: [],
      };
      for (const actor of ['owner', 'developer']) {
        const res = await ctx.http().get(consoleRoute()).set('Authorization', session(actor)).expect(200);
        expect(res.body).toMatchObject(expected);
      }
      await ctx.http().get(consoleRoute()).set('Authorization', session('outsider')).expect(403);
      await ctx.http().get(platformRoute()).set('Authorization', session('admin')).expect(200);
      await ctx.http().get(platformRoute()).set('Authorization', session('owner')).expect(403);

      const { rawKey } = await seedCredential(ctx.db, orgId, { scopes: ['read'] });
      const res = await ctx.http().get('/v1/credits/budget').set('Authorization', `Bearer ${rawKey}`).expect(200);
      expect(res.body).toMatchObject(expected);
      const writeOnly = await seedCredential(ctx.db, orgId, { scopes: ['write'] });
      await ctx.http().get('/v1/credits/budget').set('Authorization', `Bearer ${writeOnly.rawKey}`).expect(403);
    });

    it('answers 404 without a program and 503 when the chain cannot be read', async () => {
      ctx.adapters.suiBuilder.budgetShardRemaining.mockRejectedValueOnce(new Error('UNAVAILABLE'));
      await ctx.http().get(platformRoute()).set('Authorization', session('admin')).expect(503);

      await ctx.db.delete(schema.programs).where(eq(schema.programs.organizationId, orgId));
      await ctx.http().get(platformRoute()).set('Authorization', session('admin')).expect(404);
    });
  });

  describe('top-ups', () => {
    const outcomes = async () =>
      [
        ...(await eventsOfType(ctx.db, 'budget.topped_up')),
        ...(await eventsOfType(ctx.db, 'budget.top_up.failed')),
      ].map((event) => ({ type: event.type, ...(event.payload as object) }));
    const budget = async () =>
      (await ctx.http().get(`/v1/console/organizations/${orgId}/budget`).set('Authorization', session('owner'))).body;
    // The seeded program: 1,000,000 points at set-up, with a cap of 3,000,000.

    it('applies an Owner top-up within the cap at once, with no review', async () => {
      await propose(0).expect(400);
      await propose(1.5).expect(400);
      await propose(5000, 'developer').expect(403);
      // The merchant chooses its budget: a System Admin never proposes it.
      await propose(5000, 'admin', true).expect(403);
      const request = await propose(5000).expect(201);
      expect(request.body).toMatchObject({ status: 'APPROVED', reviewedById: null, reason: WITHIN_CAP_REASON });
      expect(request.body.payload).toMatchObject({ amount: 5000, requestedReason: 'Campaign next month' });
      expect(await topUpOperations()).toMatchObject([
        { tenantId: orgId, status: 'PENDING', payload: { amount: 5000, changeRequestId: request.body.id } },
      ]);
      // There is nothing left to decide.
      await decide(request.body.id).expect(409);
      // The next one waits for it to finish, then needs no review either.
      await propose(700).expect(409);
      await settleTopUps();
      await propose(700).expect(201);
      expect(await topUpOperations()).toHaveLength(2);
      expect(await budget()).toMatchObject({ budgetCap: 3_000_000, topUpHeadroom: 1_994_300 });
    });

    it('tops up once however often it is sent: one runs at a time, and an unknown outcome waits for an operator', async () => {
      const first = await propose(5000).expect(201);
      // A second click, or a retry after a lost response, while the first is queued or running.
      for (const status of [undefined, 'PROCESSING'] as const) {
        if (status) await settleTopUps(status);
        const again = await propose(5000).expect(409);
        expect(again.body.message).toContain('still being applied');
      }
      // The repeats left nothing behind: one request, one command.
      expect(await ctx.db.select().from(schema.organizationChangeRequests)).toMatchObject([{ id: first.body.id }]);
      expect(await topUpOperations()).toHaveLength(1);
      // An outcome nobody knows may have funded the program already: an operator settles it first.
      await ctx.db.update(schema.operations).set({ status: 'UNKNOWN' });
      expect((await propose(5000).expect(409)).body.message).toContain('operator reconciliation');
      // Settled either way, the next top-up applies at once.
      await ctx.db.update(schema.operations).set({ status: 'FAILED' });
      await propose(5000).expect(201);
      await settleTopUps();
      await propose(5000).expect(201);
      expect(await topUpOperations()).toHaveLength(3);
    });

    it('refuses a top-up past the cap, counting queued and unsettled top-ups but not failed ones', async () => {
      const refused = await propose(2_000_001).expect(409);
      expect(refused.body.message).toContain('at most 2000000 more fit');
      expect(refused.body.message).toContain('raise the cap');
      // A refused top-up leaves no request, command or audit row behind.
      expect(await ctx.db.select().from(schema.organizationChangeRequests)).toEqual([]);
      expect(await topUpOperations()).toEqual([]);
      expect(await ctx.db.select().from(schema.auditLog).where(eq(schema.auditLog.organizationId, orgId))).toEqual([]);

      await propose(1_500_000).expect(201);
      // Still being applied, it already counts.
      expect(await budget()).toMatchObject({ topUpHeadroom: 500_000 });
      await settleTopUps();
      expect((await propose(500_001).expect(409)).body.message).toContain('at most 500000 more fit');
      const last = await propose(500_000).expect(201);
      await settleTopUps();
      expect(await budget()).toMatchObject({ topUpHeadroom: 0 });
      await propose(1).expect(409);

      // Unsettled on the chain: it may have landed, so it keeps counting.
      await ctx.db
        .update(schema.operations)
        .set({ status: 'UNKNOWN' })
        .where(eq(schema.operations.idempotencyKey, `budget-top-up-${last.body.id}`));
      expect(await budget()).toMatchObject({ topUpHeadroom: 0 });
      // Known not to have reached the chain: its room comes back.
      await ctx.db
        .update(schema.operations)
        .set({ status: 'FAILED' })
        .where(eq(schema.operations.idempotencyKey, `budget-top-up-${last.body.id}`));
      expect(await budget()).toMatchObject({ topUpHeadroom: 500_000 });
      await propose(500_000).expect(201);
    });

    it('refuses a top-up without an active program', async () => {
      await ctx.db.delete(schema.programs).where(eq(schema.programs.organizationId, orgId));
      await propose(5000).expect(409);
      expect(await topUpOperations()).toEqual([]);
    });

    it('executes a top-up and shows it, and never retries an unknown outcome', async () => {
      const request = await propose(5000).expect(201);
      const operations = new OperationsRepository(ctx.db);
      const [job] = await operations.claimNextPending([ORGANIZATION_BUDGET_TOP_UP_COMMAND]);
      const topUpBudget = vi.fn(async () => ({ digest: 'TopUpDigest', shards: [] }));
      await processor(topUpBudget).process(job);
      expect(topUpBudget).toHaveBeenCalledWith({ organizationId: orgId, amount: 5000 });
      expect(await topUpOperations()).toMatchObject([{ status: 'SUBMITTED', suiTxDigest: 'TopUpDigest' }]);
      // The top-up carries its ledger evidence (OCT-328).
      expect((await budget()).recentTopUps).toMatchObject([
        {
          operationId: job.id,
          amount: 5000,
          status: 'SUBMITTED',
          ledger: { status: 'CONFIRMED', digest: 'TopUpDigest', confirmedAt: expect.any(String) },
        },
      ]);
      expect(await outcomes()).toEqual([{ type: 'budget.topped_up', changeRequestId: request.body.id, amount: 5000 }]);
      // The result is also in the organization's audit trail, as the system, about the request (OCT-352).
      const trail = await ctx.db
        .select()
        .from(schema.auditLog)
        .where(eq(schema.auditLog.organizationId, orgId))
        .orderBy(schema.auditLog.sequence);
      expect(trail.map((row) => [row.action, row.actorType, row.targetId])).toEqual([
        ['change_request.proposed', 'USER', request.body.id],
        ['change_request.approved', 'USER', request.body.id],
        ['budget.topped_up', 'SYSTEM', request.body.id],
      ]);

      const second = await propose(700).expect(201);
      const [unknown] = await operations.claimNextPending([ORGANIZATION_BUDGET_TOP_UP_COMMAND]);
      await processor(async () => {
        throw new Error('connection lost');
      }).process(unknown);
      expect((await topUpOperations()).find((op) => op.id === unknown.id)?.status).toBe('UNKNOWN');
      expect(await operations.claimNextPending([ORGANIZATION_BUDGET_TOP_UP_COMMAND])).toEqual([]);
      expect((await outcomes()).at(-1)).toMatchObject({
        type: 'budget.top_up.failed',
        changeRequestId: second.body.id,
        amount: 700,
        outcome: 'UNKNOWN',
      });
      // Until an operator settles it, no other top-up runs.
      await propose(700).expect(409);
    });

    it('fails a top-up without touching the chain when the program is gone', async () => {
      const request = await propose(5000).expect(201);
      const [job] = await new OperationsRepository(ctx.db).claimNextPending([ORGANIZATION_BUDGET_TOP_UP_COMMAND]);
      await processor(async () => {
        throw new NotFoundException('gone');
      }).process(job);
      expect(await topUpOperations()).toMatchObject([{ status: 'FAILED' }]);
      expect(await outcomes()).toMatchObject([
        { type: 'budget.top_up.failed', changeRequestId: request.body.id, amount: 5000, outcome: 'FAILED' },
      ]);
    });
  });

  describe('budget cap changes', () => {
    const proposeCap = (budgetCap: unknown, actor = 'owner', platform = false, confirmation?: string) =>
      ctx
        .http()
        .post(`/v1/${platform ? 'platform' : 'console'}/organizations/${orgId}/change-requests`)
        .set('Authorization', session(actor))
        .send({ requestType: 'PROGRAM_CAP_CHANGE', payload: { budgetCap }, reason: 'Season plan', confirmation });
    /** A decrease, which the Owner confirms by typing the organization's slug (OCT-407). */
    const lowerCap = (budgetCap: number) => proposeCap(budgetCap, 'owner', false, slug);
    let slug: string;
    beforeEach(async () => {
      slug = (await ctx.db.query.organizations.findFirst({ where: eq(schema.organizations.id, orgId) }))!.slug;
    });
    const cap = async () =>
      (await ctx.db.query.programs.findFirst({ where: eq(schema.programs.organizationId, orgId) }))!.budgetCap;

    it('lets the Owner propose a new cap and only a System Admin approve it', async () => {
      for (const bad of [0, 1.5, '5000000', undefined]) await proposeCap(bad).expect(400);
      await proposeCap(5_000_000, 'developer').expect(403);
      await proposeCap(5_000_000, 'admin', true).expect(403);
      expect((await proposeCap(3_000_000).expect(400)).body.message).toContain('already this value');

      const request = await proposeCap(5_000_000).expect(201);
      expect(request.body).toMatchObject({
        status: 'PENDING',
        payload: { budgetCap: 5_000_000, expectedBudgetCap: 3_000_000 },
      });
      expect((await proposeCap(6_000_000).expect(409)).body.message).toContain('waiting for review');
      // Waiting for review changes nothing yet: the old cap still bounds top-ups.
      await propose(2_000_001).expect(409);

      await decide(request.body.id, 'approve', 'owner').expect(403);
      await decide(request.body.id).expect(201);
      expect(await cap()).toBe(5_000_000);
      await propose(4_000_000).expect(201);
      // Nothing for the chain to do: the cap is Core's alone.
      expect(await topUpOperations()).toMatchObject([{ payload: { amount: 4_000_000 } }]);
    });

    it('lowers the cap at once once the Owner types the slug, never below what is funded', async () => {
      await propose(500_000).expect(201);
      // Funded with 1,500,000: the initial budget plus a queued top-up.
      for (const confirmation of [undefined, 'wrong-slug'])
        expect((await proposeCap(2_000_000, 'owner', false, confirmation).expect(400)).body.message).toContain('slug');
      expect((await lowerCap(1_499_999).expect(400)).body.message).toContain('1500000 points');
      expect(await cap()).toBe(3_000_000);

      const lower = await lowerCap(2_000_000).expect(201);
      expect(lower.body).toMatchObject({
        status: 'APPROVED',
        reviewedById: null,
        reason: OWNER_CONFIRMED_REASON,
        payload: { budgetCap: 2_000_000, expectedBudgetCap: 3_000_000 },
      });
      expect(await cap()).toBe(2_000_000);
      await decide(lower.body.id).expect(409);
      await settleTopUps();
      expect((await propose(500_001).expect(409)).body.message).toContain('at most 500000 more fit');

      // Down to exactly what is funded: nothing more fits.
      await propose(400_000).expect(201);
      await lowerCap(1_900_000).expect(201);
      expect(await cap()).toBe(1_900_000);
      await settleTopUps();
      expect((await propose(1).expect(409)).body.message).toContain('at most 0 more fit');
    });

    it('keeps an increase for review, and lowers nothing while one waits', async () => {
      // A typed slug does not let an increase skip review.
      const raise = await proposeCap(4_000_000, 'owner', false, slug).expect(201);
      expect(raise.body).toMatchObject({ status: 'PENDING' });
      expect(await cap()).toBe(3_000_000);
      // Both were proposed against the same cap: the Owner withdraws or waits for the decision.
      expect((await lowerCap(2_000_000).expect(409)).body.message).toContain('waiting for review');
      await decide(raise.body.id, 'reject').expect(201);
      await lowerCap(2_000_000).expect(201);
      expect(await cap()).toBe(2_000_000);
    });

    it('accepts confirmation only on the requests it confirms', async () => {
      const body = await ctx
        .http()
        .post(`/v1/console/organizations/${orgId}/change-requests`)
        .set('Authorization', session('owner'))
        .send({ requestType: 'BUDGET_TOP_UP', payload: { amount: 1 }, reason: 'x', confirmation: slug })
        .expect(400);
      expect(body.body.message).toContain('only for');
      expect(await topUpOperations()).toEqual([]);
    });

    describe('raised by the Owner after email verification', () => {
      const saved = { delivery: process.env.OTP_DELIVERY, key: process.env.OTP_CODE_KEY };
      const askCode = (actor = 'owner') =>
        ctx
          .http()
          .post(`/v1/console/organizations/${orgId}/change-requests/cap-raise-code`)
          .set('Authorization', session(actor));
      /** The code mock delivery kept for the last one sent, with the resend wait cleared for the next. */
      const sentCode = async () => {
        const [message] = await ctx.db
          .select({ code: schema.testMessages.code })
          .from(schema.testMessages)
          .orderBy(desc(schema.testMessages.createdAt))
          .limit(1);
        const redis = ctx.app.get<Redis>(REDIS_CLIENT);
        const keys = await redis.keys('otp:*');
        if (keys.length) await redis.del(...keys);
        return message.code;
      };
      const raise = (budgetCap: number, verificationCode: string, requestType = 'PROGRAM_CAP_CHANGE') =>
        ctx
          .http()
          .post(`/v1/console/organizations/${orgId}/change-requests`)
          .set('Authorization', session('owner'))
          .send({ requestType, payload: { budgetCap }, reason: 'Tết campaign', verificationCode });
      beforeEach(async () => {
        process.env.OTP_DELIVERY = 'mock';
        process.env.OTP_CODE_KEY = Buffer.alloc(32, 7).toString('base64');
        const redis = ctx.app.get<Redis>(REDIS_CLIENT);
        const keys = await redis.keys('otp:*');
        if (keys.length) await redis.del(...keys);
      });
      afterEach(() => {
        for (const [name, value] of [
          ['OTP_DELIVERY', saved.delivery],
          ['OTP_CODE_KEY', saved.key],
        ] as const)
          if (value === undefined) delete process.env[name];
          else process.env[name] = value;
      });

      it('sends the code to the Owner only, at their own sign-in email', async () => {
        await askCode('developer').expect(403);
        await askCode('outsider').expect(403);
        const sent = await askCode().expect(201);
        expect(sent.body).toMatchObject({ sentTo: 'o***@example.com' });
        const [target] = await ctx.db.select().from(schema.oneTimeCodes);
        expect(target).toMatchObject({ channel: 'EMAIL', destination: 'owner@example.com', purpose: 'CAP_RAISE' });
      });

      it('raises the cap at once with the right code, which works once', async () => {
        await askCode().expect(201);
        const code = await sentCode();
        const wrong = code === '000000' ? '111111' : '000000';
        expect((await raise(5_000_000, wrong).expect(400)).body.message).toContain('wrong or has expired');
        expect(await cap()).toBe(3_000_000);

        const raised = await raise(5_000_000, code).expect(201);
        expect(raised.body).toMatchObject({
          status: 'APPROVED',
          reviewedById: null,
          reason: OWNER_VERIFIED_REASON,
          payload: { budgetCap: 5_000_000, expectedBudgetCap: 3_000_000 },
        });
        expect(await cap()).toBe(5_000_000);
        await propose(4_000_000).expect(201);
        // Used: the same code raises nothing more.
        await raise(6_000_000, code).expect(400);
        expect(await cap()).toBe(5_000_000);
      });

      it('bounds a raise without review: twice the cap at most, once a day', async () => {
        await askCode().expect(201);
        expect((await raise(6_000_001, await sentCode()).expect(400)).body.message).toContain('at most 6000000');
        await askCode().expect(201);
        await raise(6_000_000, await sentCode()).expect(201);
        await askCode().expect(201);
        expect((await raise(7_000_000, await sentCode()).expect(409)).body.message).toContain('last 24 hours');
        expect(await cap()).toBe(6_000_000);
        // A larger raise still goes to a System Admin, without a code.
        expect((await proposeCap(20_000_000).expect(201)).body).toMatchObject({ status: 'PENDING' });
      });

      it('accepts a code only on a cap increase, never with the slug', async () => {
        await askCode().expect(201);
        const code = await sentCode();
        expect((await raise(2_000_000, code).expect(400)).body.message).toContain('only for raising');
        expect((await raise(1, code, 'BUDGET_TOP_UP').expect(400)).body.message).toContain('only for an Owner');
        await ctx
          .http()
          .post(`/v1/console/organizations/${orgId}/change-requests`)
          .set('Authorization', session('owner'))
          .send({
            requestType: 'PROGRAM_CAP_CHANGE',
            payload: { budgetCap: 4_000_000 },
            reason: 'x',
            confirmation: slug,
            verificationCode: code,
          })
          .expect(400);
        expect(await cap()).toBe(3_000_000);
      });
    });

    it('refuses an approval when the cap moved since the proposal, or the program is gone', async () => {
      const request = await proposeCap(4_000_000).expect(201);
      await ctx.db
        .update(schema.programs)
        .set({ budgetCap: 3_500_000 })
        .where(eq(schema.programs.organizationId, orgId));
      expect((await decide(request.body.id).expect(409)).body.message).toContain('changed since');
      await ctx.db.delete(schema.programs).where(eq(schema.programs.organizationId, orgId));
      await decide(request.body.id).expect(409);
      await proposeCap(4_000_000).expect(409);
    });
  });

  describe('warnings', () => {
    const remaining = (points: bigint) => ctx.adapters.suiBuilder.budgetShardRemaining.mockResolvedValue(points);
    const check = () => ctx.app.get(IssuanceBudgetService, { strict: false }).checkWarnings();
    const warnings = async () =>
      (await deliveriesWithEvents(ctx.db))
        .filter((delivery) => delivery.eventType === 'budget.low')
        .map((delivery) => delivery.payload);

    beforeEach(async () => {
      // What the Owner does in the console; covered in console-webhooks-refund-policy.
      await ctx.app.get(WebhookEndpointsService).register(orgId, 'https://merchant.test/hooks');
    });
    afterEach(() => {
      remaining(1_000_000n);
    });

    it('warns once per crossing, and again after a top-up lowers usage', async () => {
      await check();
      expect(await warnings()).toEqual([]);

      remaining(200_000n);
      await check();
      await check();
      expect(await warnings()).toEqual([{ threshold: 80, remaining: 200_000, capacity: 1_000_000 }]);

      remaining(50_000n);
      await check();
      expect((await warnings()).at(-1)).toEqual({ threshold: 95, remaining: 50_000, capacity: 1_000_000 });
      expect(await warnings()).toHaveLength(2);

      await propose(1_000_000).expect(201);
      const [job] = await new OperationsRepository(ctx.db).claimNextPending([ORGANIZATION_BUDGET_TOP_UP_COMMAND]);
      await processor(vi.fn(async () => ({ digest: 'D', shards: [] }))).process(job);
      remaining(1_050_000n);
      await check();
      expect(await warnings()).toHaveLength(2);

      remaining(400_000n);
      await check();
      expect((await warnings()).at(-1)).toEqual({ threshold: 80, remaining: 400_000, capacity: 2_000_000 });
      const budget = await ctx
        .http()
        .get(`/v1/platform/organizations/${orgId}/budget`)
        .set('Authorization', session('admin'));
      expect(budget.body).toMatchObject({ capacity: 2_000_000, warningThreshold: 80 });
    });

    it('judges the fullest shard, and one unreadable program does not stop the others', async () => {
      await ctx.db
        .update(schema.programs)
        .set({ shardCount: 2, budgetShardIds: ['0xfull', '0xempty'] })
        .where(eq(schema.programs.organizationId, orgId));
      const other = await seedOrganization(ctx.db);
      await seedProgram(ctx.db, other.id, { budgetShardIds: ['0xbroken'] });
      ctx.adapters.suiBuilder.budgetShardRemaining.mockImplementation(async (shardId: string) => {
        if (shardId === '0xbroken') throw new Error('UNAVAILABLE');
        return shardId === '0xfull' ? 500_000n : 10_000n;
      });
      await check();
      expect(await warnings()).toEqual([{ threshold: 95, remaining: 510_000, capacity: 1_000_000 }]);
    });
  });

  describe('earn', () => {
    let memberId: string;
    let auth: { authorization: string };
    const earn = (idempotencyKey: string) =>
      ctx
        .http()
        .post('/v1/credits/earn')
        .set(auth)
        .send({ organizationEndUserId: memberId, purchaseAmount: 100_000, idempotencyKey });

    beforeEach(async () => {
      memberId = (await seedMember(ctx.db, orgId)).memberId;
      auth = { authorization: `Bearer ${(await seedCredential(ctx.db, orgId)).rawKey}` };
    });

    it('refuses what the shard cannot cover, and still accepts when the chain cannot be read', async () => {
      ctx.adapters.suiBuilder.budgetShardRemaining.mockResolvedValueOnce(999n);
      await earn('too-big').expect(422);
      expect(await ctx.db.select().from(schema.loyaltyTransactions)).toEqual([]);

      ctx.adapters.suiBuilder.budgetShardRemaining.mockResolvedValueOnce(1000n);
      await earn('exact-fit').expect(201);

      ctx.adapters.suiBuilder.budgetShardRemaining.mockRejectedValueOnce(new Error('UNAVAILABLE'));
      await earn('chain-down').expect(201);
    });

    it('sends one failure webhook, and a retry under the failed key reports the failure', async () => {
      // What the Owner does in the console; covered in console-webhooks-refund-policy.
      await ctx.app.get(WebhookEndpointsService).register(orgId, 'https://merchant.test/hooks');
      const accepted = await earn('will-fail').expect(201);
      const credits = new CreditsRepository(ctx.db);
      const failure = {
        loyaltyTransactionId: accepted.body.transactionId,
        organizationEndUserId: memberId,
        failureCode: 'BUDGET_EXHAUSTED' as const,
      };
      await credits.failEarnOnChain(failure);
      await credits.failEarnOnChain(failure);

      const failed = (await deliveriesWithEvents(ctx.db)).filter(
        (delivery) => delivery.eventType === 'credits.earn.failed',
      );
      expect(failed).toHaveLength(1);
      expect(failed[0].payload).toEqual({
        transactionId: accepted.body.transactionId,
        organizationEndUserId: memberId,
        purchaseAmount: 100_000,
        estimatedPoints: 1000,
        failureCode: 'BUDGET_EXHAUSTED',
      });
      expect((await earn('will-fail').expect(201)).body).toMatchObject({ status: 'FAILED', pointsEarned: null });
      expect((await earn('new-key').expect(201)).body.status).toBe('PENDING');
    });
  });
});
