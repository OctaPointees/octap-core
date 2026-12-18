import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { and, eq } from 'drizzle-orm';
import { IssuanceBudgetService } from '#domain/credits/issuance-budget.service.js';
import { WebhookEndpointsService } from '#domain/webhooks/webhook-endpoints.service.js';
import { CreditsRepository } from '#infra/db/repositories/credits.repository.js';
import { OperationsRepository } from '#infra/db/repositories/operations.repository.js';
import { createTestApp } from './support/app.js';
import {
  deliveriesWithEvents,
  resetDb,
  schema,
  seedCredential,
  seedLicense,
  seedLicensePlans,
  seedMember,
  seedOrganization,
  seedProgram,
} from './support/db.js';

const HOUR = 60 * 60 * 1000;
const EARN = 'CREDIT_EARN_CHAIN_SUBMIT';

describe('budget alerts and earns waiting for budget', () => {
  let ctx: Awaited<ReturnType<typeof createTestApp>>;
  let orgId: string;
  let memberId: string;
  let auth: { authorization: string };
  const ids: Record<string, string> = {};
  const session = (actor: string) => `Bearer ${actor}`;
  const alertsRoute = () => `/v1/console/organizations/${orgId}/budget/alerts`;
  const remaining = (points: bigint) => ctx.adapters.suiBuilder.budgetShardRemaining.mockResolvedValue(points);
  const check = (now?: Date) => ctx.app.get(IssuanceBudgetService, { strict: false }).checkWarnings(now);
  const earn = (idempotencyKey: string, purchaseAmount = 100_000) =>
    ctx
      .http()
      .post('/v1/credits/earn')
      .set(auth)
      .send({ organizationEndUserId: memberId, purchaseAmount, idempotencyKey });
  const payloads = async (type: string) =>
    (await deliveriesWithEvents(ctx.db)).filter((d) => d.eventType === type).map((d) => d.payload);
  const setProgram = (values: Partial<typeof schema.programs.$inferInsert>) =>
    ctx.db.update(schema.programs).set(values).where(eq(schema.programs.organizationId, orgId));
  const tx = async (id: string) =>
    (await ctx.db.select().from(schema.loyaltyTransactions).where(eq(schema.loyaltyTransactions.id, id)))[0];
  const operationOf = async (idempotencyKey: string) =>
    (
      await ctx.db
        .select()
        .from(schema.operations)
        .where(and(eq(schema.operations.tenantId, orgId), eq(schema.operations.idempotencyKey, idempotencyKey)))
    )[0];
  const pendingEarn = async () =>
    Number(
      (
        await ctx.db
          .select()
          .from(schema.creditOwnerships)
          .where(eq(schema.creditOwnerships.organizationCustomerId, memberId))
      )[0]?.pendingEarn ?? 0,
    );
  const queuedEmails = () => ctx.db.select().from(schema.outboundEmails);
  const enableEmail = () => {
    vi.stubEnv('SMTP_HOST', 'smtp.example');
    vi.stubEnv('SMTP_PORT', '587');
    vi.stubEnv('SMTP_USER', 'octap@example.com');
    vi.stubEnv('SMTP_PASSWORD', 'app-password');
    vi.stubEnv('MAIL_FROM', 'OctaP <octap@example.com>');
    vi.stubEnv('OUTBOUND_EMAIL_KEY', Buffer.alloc(32, 3).toString('base64'));
  };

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
    vi.unstubAllEnvs();
    await resetDb(ctx.db);
    orgId = (await seedOrganization(ctx.db)).id;
    await seedProgram(ctx.db, orgId);
    for (const actor of ['owner', 'developer', 'outsider']) {
      ids[actor] = (await ctx.http().post('/v1/console/auth/google').send({ idToken: actor })).body.user.id;
      if (actor !== 'outsider')
        await ctx.db.insert(schema.organizationMemberships).values({
          organizationId: orgId,
          systemUserId: ids[actor],
          role: actor === 'owner' ? 'OWNER' : 'BUSINESS_DEVELOPER',
        });
    }
    await ctx.app.get(WebhookEndpointsService).register(orgId, 'https://merchant.test/hooks');
    memberId = (await seedMember(ctx.db, orgId)).memberId;
    auth = { authorization: `Bearer ${(await seedCredential(ctx.db, orgId)).rawKey}` };
    remaining(1_000_000n);
  });

  describe('settings', () => {
    const settings = { usedPercents: [95, 50], daysLeft: null, dailyPoints: 5000, quietHours: 24, email: false };

    it('has the defaults, which every member reads and only an Owner changes, audited', async () => {
      for (const actor of ['owner', 'developer'])
        expect((await ctx.http().get(alertsRoute()).set('Authorization', session(actor)).expect(200)).body).toEqual({
          organizationId: orgId,
          usedPercents: [80, 95],
          daysLeft: 14,
          dailyPoints: null,
          quietHours: null,
          email: true,
          updatedAt: null,
        });
      await ctx.http().get(alertsRoute()).set('Authorization', session('outsider')).expect(403);
      await ctx.http().put(alertsRoute()).set('Authorization', session('developer')).send(settings).expect(403);

      const saved = await ctx
        .http()
        .put(alertsRoute())
        .set('Authorization', session('owner'))
        .send(settings)
        .expect(200);
      expect(saved.body).toMatchObject({ ...settings, usedPercents: [50, 95], updatedAt: expect.any(String) });
      const [audit] = await ctx.db
        .select()
        .from(schema.auditLog)
        .where(eq(schema.auditLog.action, 'budget_alerts.updated'));
      expect(audit.changes).toEqual({
        before: { usedPercents: [80, 95], daysLeft: 14, dailyPoints: null, quietHours: null, email: true },
        after: { ...settings, usedPercents: [50, 95] },
      });
    });

    it('needs at least one percentage, each 1–99', async () => {
      for (const usedPercents of [[], [100], [0], [1, 2, 3, 4, 5, 6]])
        await ctx
          .http()
          .put(alertsRoute())
          .set('Authorization', session('owner'))
          .send({ ...settings, usedPercents })
          .expect(400);
    });

    it('alerts once when the Owner lowers a percentage below what is already used', async () => {
      await earn('first').expect(201);
      remaining(300_000n); // 70% used: under 80
      await check();
      expect(await payloads('budget.low')).toEqual([]);

      await ctx
        .http()
        .put(alertsRoute())
        .set('Authorization', session('owner'))
        .send({ ...settings, usedPercents: [60] })
        .expect(200);
      await check();
      await check();
      expect(await payloads('budget.low')).toEqual([
        expect.objectContaining({ trigger: 'USED_PERCENT', threshold: 60, remaining: 300_000 }),
      ]);
    });
  });

  describe('alerts', () => {
    it('sends nothing before the first earn', async () => {
      remaining(10_000n);
      await setProgram({ budgetAlertQuietHours: 1, budgetAlertDailyPoints: 1 });
      await check();
      expect(await payloads('budget.low')).toEqual([]);
      expect(await payloads('budget.issuance_unusual')).toEqual([]);
    });

    it('warns when the budget lasts the Owner’s days or fewer, once a day', async () => {
      await earn('a').expect(201); // 1000 points in the last 30 days: about 33 a day
      remaining(10_000n); // 300 days at that pace
      await setProgram({ budgetAlertDaysLeft: 365 });
      const daysLeft = async () =>
        (await payloads('budget.low')).filter((p) => (p as { trigger: string }).trigger === 'DAYS_LEFT');
      await check();
      await check();
      expect(await daysLeft()).toEqual([
        expect.objectContaining({ trigger: 'DAYS_LEFT', daysLeft: 300, daysLeftThreshold: 365, remaining: 10_000 }),
      ]);
      await check(new Date(Date.now() + 25 * HOUR));
      expect(await daysLeft()).toHaveLength(2);
    });

    it('warns of a busy day once, and of a quiet spell once per last earn', async () => {
      await earn('a').expect(201);
      await earn('b').expect(201);
      await setProgram({ budgetAlertDailyPoints: 1500, budgetAlertQuietHours: 2 });
      await check();
      await check();
      expect(await payloads('budget.issuance_unusual')).toEqual([
        expect.objectContaining({ trigger: 'DAILY_ABOVE', points: 2000, threshold: 1500 }),
      ]);

      const later = new Date(Date.now() + 3 * HOUR);
      await check(later);
      await check(later);
      const unusual = await payloads('budget.issuance_unusual');
      expect(unusual.filter((p) => (p as { trigger: string }).trigger === 'NO_EARNS')).toEqual([
        expect.objectContaining({ trigger: 'NO_EARNS', threshold: 2 }),
      ]);
    });

    it('emails every active Owner while email is on, and none once it is off', async () => {
      enableEmail();
      await earn('a').expect(201);
      remaining(150_000n);
      await check();
      const emails = await queuedEmails();
      expect(emails.map((e) => e.toAddress)).toEqual(['owner@example.com']);
      expect(emails[0].subject).toContain('80% of the points budget is used');

      await setProgram({ budgetAlertEmail: false });
      remaining(10_000n);
      await check();
      expect(await payloads('budget.low')).toHaveLength(2);
      expect(await queuedEmails()).toHaveLength(1);
    });

    it('stays silent for an organization that is suspended or closing', async () => {
      await earn('a').expect(201);
      await ctx.db.update(schema.organizations).set({ status: 'SUSPENDED' }).where(eq(schema.organizations.id, orgId));
      remaining(10_000n);
      await check();
      expect(await payloads('budget.low')).toEqual([]);
    });
  });

  describe('earns waiting for budget', () => {
    it('holds an earn the budget cannot cover, replays it under its key, and counts it pending', async () => {
      remaining(500n);
      const held = await earn('waits').expect(201);
      expect(held.body).toMatchObject({ status: 'AWAITING_BUDGET', estimatedPoints: 1000, pointsEarned: null });
      expect((await earn('waits').expect(201)).body).toMatchObject({
        transactionId: held.body.transactionId,
        status: 'AWAITING_BUDGET',
      });
      expect((await operationOf('waits')).status).toBe('AWAITING_BUDGET');
      expect(await pendingEarn()).toBe(1000);
      expect(await payloads('credits.earn.awaiting_budget')).toEqual([
        expect.objectContaining({ transactionId: held.body.transactionId, estimatedPoints: 1000 }),
      ]);
      expect(await payloads('credits.earned')).toEqual([]);
      // The chain-submit worker never takes it while it waits.
      expect(await new OperationsRepository(ctx.db).claimNextPending([EARN])).toEqual([]);

      const budget = await ctx
        .http()
        .get(`/v1/console/organizations/${orgId}/budget`)
        .set('Authorization', session('owner'))
        .expect(200);
      expect(budget.body.awaiting).toMatchObject({ earns: 1, points: 1000, topUpNeeded: 500, capRaiseNeeded: 0 });
    });

    it('sends waiting earns oldest first once a top-up covers them, as far as it goes', async () => {
      remaining(0n);
      const first = await earn('one').expect(201);
      const second = await earn('two').expect(201);
      remaining(1500n); // covers the first only
      await check();
      expect((await tx(first.body.transactionId)).status).toBe('PENDING');
      expect((await tx(second.body.transactionId)).status).toBe('AWAITING_BUDGET');
      expect((await operationOf('one')).status).toBe('PENDING');
      // Its points, fixed at acceptance, do not move when the rate changes meanwhile.
      await setProgram({ earnBps: 50 });
      remaining(1000n);
      await check();
      expect(await tx(second.body.transactionId)).toMatchObject({ status: 'PENDING', pointsAmount: 1000 });
    });

    it('never lets a new earn go ahead of one already waiting on its shard', async () => {
      remaining(500n);
      await earn('big').expect(201); // 1000 points: waits
      remaining(1200n);
      // 1200 would cover this one alone, but the waiting 1000 come first.
      const small = await earn('small', 50_000).expect(201); // 500 points
      expect(small.body.status).toBe('AWAITING_BUDGET');
    });

    it('fails an earn after 72 hours without a top-up, giving its points and license count back', async () => {
      const plans = await seedLicensePlans(ctx.db);
      await seedLicense(ctx.db, orgId, plans.GROWTH);
      remaining(0n);
      const held = await earn('late').expect(201);
      const usage = async () => (await ctx.db.select().from(schema.licenseUsage))[0]?.transactions;
      expect(await usage()).toBe(1);

      await check(new Date(Date.now() + 71 * HOUR));
      expect((await tx(held.body.transactionId)).status).toBe('AWAITING_BUDGET');
      await check(new Date(Date.now() + 73 * HOUR));
      expect(await tx(held.body.transactionId)).toMatchObject({ status: 'FAILED', failureCode: 'BUDGET_EXHAUSTED' });
      expect((await operationOf('late')).status).toBe('FAILED');
      expect(await pendingEarn()).toBe(0);
      expect(await usage()).toBe(0);
      expect(await payloads('credits.earn.failed')).toEqual([
        expect.objectContaining({ transactionId: held.body.transactionId, failureCode: 'BUDGET_EXHAUSTED' }),
      ]);
    });

    it('cancels a waiting earn the store reverses (an order cancelled), with nothing to take back', async () => {
      remaining(0n);
      const held = await earn('cancel-me').expect(201);
      const reversal = await ctx
        .http()
        .post(`/v1/credits/transactions/${held.body.transactionId}/reverse`)
        .set(auth)
        .send({ idempotencyKey: 'cancel-1', reason: 'Order cancelled' })
        .expect(201);
      expect(reversal.body).toMatchObject({ reversedTransactionId: held.body.transactionId, pointsAmount: 0 });
      expect(await tx(held.body.transactionId)).toMatchObject({ status: 'FAILED', failureCode: 'CANCELLED' });
      expect(await pendingEarn()).toBe(0);
      // A retry under the same key answers the same.
      const again = await ctx
        .http()
        .post(`/v1/credits/transactions/${held.body.transactionId}/reverse`)
        .set(auth)
        .send({ idempotencyKey: 'cancel-1', reason: 'Order cancelled' })
        .expect(201);
      expect(again.body.reversalTransactionId).toBe(reversal.body.reversalTransactionId);
    });

    it('fails waiting earns REJECTED once the organization stops accepting earns', async () => {
      remaining(0n);
      const held = await earn('stuck').expect(201);
      await ctx.db.update(schema.organizations).set({ status: 'SUSPENDED' }).where(eq(schema.organizations.id, orgId));
      await check();
      expect(await tx(held.body.transactionId)).toMatchObject({ status: 'FAILED', failureCode: 'REJECTED' });
    });

    it('fails waiting earns of a program that is no longer active', async () => {
      remaining(0n);
      const held = await earn('paused').expect(201);
      await setProgram({ status: 'PAUSED' });
      await check();
      expect(await tx(held.body.transactionId)).toMatchObject({ status: 'FAILED', failureCode: 'REJECTED' });
    });

    it('holds an earn the chain refused for budget, and emails the Owners once as earns start waiting', async () => {
      enableEmail();
      const accepted = await earn('dry-on-chain').expect(201);
      const operation = await operationOf('dry-on-chain');
      const credits = new CreditsRepository(ctx.db);
      await ctx.db
        .update(schema.operations)
        .set({ status: 'UNKNOWN', suiTxDigest: 'DIGEST' })
        .where(eq(schema.operations.id, operation.id));
      expect(
        await credits.holdEarnForBudget({
          loyaltyTransactionId: accepted.body.transactionId,
          operationId: operation.id,
        }),
      ).toEqual({ held: true, firstWaiting: true });
      expect(await operationOf('dry-on-chain')).toMatchObject({ status: 'AWAITING_BUDGET', suiTxDigest: null });

      // The repository holds it; the chain-submit worker emails (its unit test). Earns that start
      // waiting behind it email no one: only the first of a spell does.
      remaining(0n);
      await earn('second').expect(201);
      await earn('third').expect(201);
      expect(await queuedEmails()).toHaveLength(0);
      expect(await payloads('credits.earn.awaiting_budget')).toHaveLength(3);
    });

    it('emails the Owners when the first earn waits at acceptance', async () => {
      enableEmail();
      remaining(0n);
      await earn('first-wait').expect(201);
      await earn('second-wait').expect(201);
      const emails = await queuedEmails();
      expect(emails.map((e) => e.subject)).toEqual([expect.stringContaining('waiting for a budget top-up')]);
    });
  });
});
