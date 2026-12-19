import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import type { LicenseEntitlements } from '@octap/contracts';
import { McpOAuthService } from '#domain/mcp-auth/mcp-oauth.service.js';
import { CreditsRepository } from '#infra/db/repositories/credits.repository.js';
import { IdentityRepository } from '#infra/db/repositories/identity.repository.js';
import { renewLicenseIn } from '#infra/db/repositories/licenses.repository.js';
import { createTestApp } from './support/app.js';
import {
  resetDb,
  schema,
  seedCredential,
  seedLicense,
  seedLicensePlans,
  seedMember,
  seedOrganization,
  seedProgram,
} from './support/db.js';

/** Every feature, and limits a test can reach. */
const ALL: LicenseEntitlements['features'] = [
  'voucher.batches',
  'voucher.approval',
  'webhooks',
  'mcp',
  'assistant',
  'sandbox',
  'membership.levels',
];

describe('license enforcement (OCT-329, part 2)', () => {
  let ctx: Awaited<ReturnType<typeof createTestApp>>;
  let orgId: string;
  let ids: Record<string, string>;
  let plans: Awaited<ReturnType<typeof seedLicensePlans>>;
  const bearer = (actor: string) => ({ Authorization: `Bearer ${actor}` });

  /** Grants a license with these entitlements, on the Growth plan's row. */
  const license = (entitlements: {
    features?: LicenseEntitlements['features'];
    limits?: Partial<LicenseEntitlements['limits']>;
  }) =>
    seedLicense(ctx.db, orgId, {
      ...plans.GROWTH,
      entitlements: {
        features: entitlements.features ?? ALL,
        limits: {
          transactionsMonthly: null,
          members: null,
          apiKeys: null,
          assistantTokensMonthly: null,
          teamMembers: null,
          ...entitlements.limits,
        },
      },
    });
  const usageRow = async () => (await ctx.db.select().from(schema.licenseUsage))[0];
  const thresholdEvents = async () =>
    (await ctx.db.select().from(schema.organizationEvents))
      .filter((event) => event.type === 'license.usage_threshold')
      .map((event) => (event.payload as { threshold: number }).threshold);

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
    plans = await seedLicensePlans(ctx.db);
    ids = {};
    orgId = (await seedOrganization(ctx.db)).id;
    await seedProgram(ctx.db, orgId);
    for (const actor of ['owner', 'developer', 'outsider', 'newdev']) {
      ids[actor] = (await ctx.http().post('/v1/console/auth/google').send({ idToken: actor })).body.user.id;
      if (actor === 'owner' || actor === 'developer')
        await ctx.db.insert(schema.organizationMemberships).values({
          organizationId: orgId,
          systemUserId: ids[actor],
          role: actor === 'owner' ? 'OWNER' : 'BUSINESS_DEVELOPER',
        });
    }
  });

  describe('transactions per license month', () => {
    let memberId: string;
    let auth: { authorization: string };
    const earn = (key: string) =>
      ctx
        .http()
        .post('/v1/credits/earn')
        .set(auth)
        .send({ organizationEndUserId: memberId, purchaseAmount: 10_000, idempotencyKey: key });

    beforeEach(async () => {
      memberId = (await seedMember(ctx.db, orgId)).memberId;
      auth = { authorization: `Bearer ${(await seedCredential(ctx.db, orgId)).rawKey}` };
    });

    it('takes 110% of the limit, then answers 402, warning at 80% and 100% once each', async () => {
      await license({ limits: { transactionsMonthly: 10 } });
      for (let i = 0; i < 11; i += 1) await earn(`earn-${i}`).expect(201);
      const refused = await earn('earn-11').expect(402);
      expect(refused.body).toMatchObject({
        statusCode: 402,
        code: 'LICENSE_LIMIT_REACHED',
        limit: 'transactionsMonthly',
        // `allowed` is the plan's limit, as the threshold event and the license read say; `used` is
        // past it by the extra 10%.
        used: 11,
        allowed: 10,
      });
      expect(refused.body.message).toMatch(/and the 10% beyond \(11\)/);
      expect(await ctx.db.select().from(schema.loyaltyTransactions)).toHaveLength(11);
      expect((await usageRow()).transactions).toBe(11);
      expect(await thresholdEvents()).toEqual([80, 100]);

      // The license read counts the same.
      const read = await ctx.http().get(`/v1/console/organizations/${orgId}/license`).set(bearer('owner')).expect(200);
      expect(read.body.usage.transactionsMonthly).toBe(11);
      expect(read.body.license.entitlements.limits.transactionsMonthly).toBe(10);
      const [threshold] = (await ctx.db.select().from(schema.organizationEvents)).filter(
        (event) => event.type === 'license.usage_threshold',
      );
      expect(threshold.payload).toMatchObject({ allowed: 10 });
    });

    it('never lets concurrent earns past the limit', async () => {
      await license({ limits: { transactionsMonthly: 10 } });
      const results = await Promise.all(Array.from({ length: 30 }, (_, i) => earn(`race-${i}`)));
      expect(results.filter((res) => res.status === 201)).toHaveLength(11);
      expect(results.filter((res) => res.status === 402)).toHaveLength(19);
      expect((await usageRow()).transactions).toBe(11);
      expect(await ctx.db.select().from(schema.loyaltyTransactions)).toHaveLength(11);
    });

    it('gives back the count of an earn that fails, once', async () => {
      await license({ limits: { transactionsMonthly: 10 } });
      const accepted = [];
      for (let i = 0; i < 11; i += 1) accepted.push((await earn(`earn-${i}`).expect(201)).body.transactionId);
      await earn('earn-full').expect(402);
      const credits = new CreditsRepository(ctx.db);
      const failure = {
        loyaltyTransactionId: accepted[0],
        organizationEndUserId: memberId,
        failureCode: 'BUDGET_EXHAUSTED' as const,
      };
      await credits.failEarnOnChain(failure);
      await credits.failEarnOnChain(failure);
      expect((await usageRow()).transactions).toBe(10);
      await earn('earn-after-failure').expect(201);
      await earn('earn-full-again').expect(402);
    });

    it("counts by the transaction's own created_at, the clock a failure gives it back by", async () => {
      await license({ limits: { transactionsMonthly: 10 } });
      await earn('clock').expect(201);
      const [transaction] = await ctx.db.select().from(schema.loyaltyTransactions);
      expect((await usageRow()).updatedAt).toEqual(transaction.createdAt);
    });

    it('lets a retry under the same key through without counting it twice', async () => {
      await license({ limits: { transactionsMonthly: 10 } });
      await earn('same').expect(201);
      await earn('same').expect(201);
      expect((await usageRow()).transactions).toBe(1);
    });

    it('enforces nothing for an organization without a license', async () => {
      for (let i = 0; i < 3; i += 1) await earn(`free-${i}`).expect(201);
      expect(await ctx.db.select().from(schema.licenseUsage)).toEqual([]);
    });
  });

  describe('resources', () => {
    it('caps active API keys at the license, before the platform cap', async () => {
      await license({ limits: { apiKeys: 2 } });
      const create = () =>
        ctx
          .http()
          .post(`/v1/console/organizations/${orgId}/api-credentials`)
          .set(bearer('owner'))
          .send({ name: 'server', scope: 'read' });
      await create().expect(201);
      await create().expect(201);
      const refused = await create().expect(402);
      expect(refused.body).toMatchObject({ code: 'LICENSE_LIMIT_REACHED', limit: 'apiKeys', used: 2, allowed: 2 });
    });

    it('checks against the new license when an upgrade lands while the check waits on the old one', async () => {
      // Two keys on a Starter that allows 3, then an upgrade to a plan that allows only 1, so the
      // outcome shows which license the waiting check read.
      await seedLicense(ctx.db, orgId, {
        ...plans.STARTER,
        entitlements: { ...plans.STARTER.entitlements, limits: { ...plans.STARTER.entitlements.limits, apiKeys: 3 } },
      });
      await seedCredential(ctx.db, orgId);
      await seedCredential(ctx.db, orgId);
      const [stricter] = await ctx.db
        .insert(schema.licensePlans)
        .values({
          ...plans.GROWTH,
          id: undefined,
          name: 'Growth, one key',
          entitlements: { ...plans.GROWTH.entitlements, limits: { ...plans.GROWTH.entitlements.limits, apiKeys: 1 } },
        })
        .returning();
      let release!: () => void;
      const gate = new Promise<void>((resolve) => (release = resolve));
      let held!: () => void;
      const holding = new Promise<void>((resolve) => (held = resolve));
      // The upgrade has replaced the Starter, not committed.
      const upgrade = ctx.db.transaction(async (tx) => {
        await renewLicenseIn(tx, { organizationId: orgId, plan: stricter, months: 1, source: 'ADMIN' });
        held();
        await gate;
      });
      await holding;
      const create = ctx
        .http()
        .post(`/v1/console/organizations/${orgId}/api-credentials`)
        .set(bearer('owner'))
        .send({ name: 'server', scope: 'read' })
        .then((res) => res);
      // Let the key creation reach the organization's row, which the upgrade holds, and wait on it.
      await new Promise((resolve) => setTimeout(resolve, 300));
      release();
      await upgrade;
      const refused = await create;
      expect(refused.status).toBe(402);
      expect(refused.body).toMatchObject({ code: 'LICENSE_LIMIT_REACHED', limit: 'apiKeys', allowed: 1 });
    });

    it('caps the team when inviting, accepting and restoring', async () => {
      await license({ limits: { teamMembers: 3 } });
      const invite = (email: string) =>
        ctx.http().post(`/v1/console/organizations/${orgId}/invitations`).set(bearer('owner')).send({ email });
      // Two of three places taken: an invitation goes out.
      const pending = (await invite('newdev@example.com').expect(201)).body.token as string;
      // A third member joins meanwhile: the team is full.
      const [third] = await ctx.db
        .insert(schema.systemUsers)
        .values({ email: 'third@example.com', fullName: 'Third' })
        .returning();
      await ctx.db
        .insert(schema.organizationMemberships)
        .values({ organizationId: orgId, systemUserId: third.id, role: 'BUSINESS_DEVELOPER' });
      expect((await invite('later@example.com').expect(402)).body).toMatchObject({
        code: 'LICENSE_LIMIT_REACHED',
        limit: 'teamMembers',
      });
      await ctx.http().post(`/v1/console/invitations/${pending}/accept`).set(bearer('newdev')).send({}).expect(402);

      // Suspending one frees a place; restoring takes it back only while one is free.
      const access = (target: string, status: string) =>
        ctx.http().patch(`/v1/console/organizations/${orgId}/staff/${target}`).set(bearer('owner')).send({ status });
      await access(third.id, 'SUSPENDED').expect(200);
      await ctx.http().post(`/v1/console/invitations/${pending}/accept`).set(bearer('newdev')).send({}).expect(201);
      await access(third.id, 'ACTIVE').expect(402);
    });

    it('caps new members, counting only active ones, and never refuses one already enrolled', async () => {
      await license({ limits: { members: 1 } });
      // A blocked customer doesn't take the place.
      const blocked = await seedMember(ctx.db, orgId);
      await ctx.db
        .update(schema.customers)
        .set({ status: 'BLOCKED' })
        .where(eq(schema.customers.id, blocked.endUser.id));
      const first = await seedMember(ctx.db, orgId);
      const [another] = await ctx.db.insert(schema.customers).values({}).returning();
      const identity = ctx.app.get(IdentityRepository);
      await expect(identity.enroll({ organizationId: orgId, customerId: another.id })).rejects.toMatchObject({
        status: 402,
      });
      await expect(identity.enroll({ organizationId: orgId, customerId: first.endUser.id })).resolves.toBeUndefined();
    });

    it('caps a member put back to ACTIVE, like a new one, and lets other edits through', async () => {
      await license({ limits: { members: 2 } });
      const patch = (memberId: string, body: object) =>
        ctx.http().patch(`/v1/console/organizations/${orgId}/members/${memberId}`).set(bearer('owner')).send(body);
      const first = await seedMember(ctx.db, orgId);
      const second = await seedMember(ctx.db, orgId);
      // Block one, fill its place with a new member, then try to bring the blocked one back.
      await patch(first.memberId, { status: 'BLOCKED' }).expect(200);
      await seedMember(ctx.db, orgId);
      const refused = await patch(first.memberId, { status: 'ACTIVE' }).expect(402);
      expect(refused.body).toMatchObject({ code: 'LICENSE_LIMIT_REACHED', limit: 'members', used: 2, allowed: 2 });
      // A member already active, or a change that leaves the status alone, takes no place.
      await patch(second.memberId, { status: 'ACTIVE', metadata: { note: 'still here' } }).expect(200);
      await patch(first.memberId, { metadata: { note: 'blocked one' } }).expect(200);
      // With a place free, it comes back.
      await patch(second.memberId, { status: 'BLOCKED' }).expect(200);
      await patch(first.memberId, { status: 'ACTIVE' }).expect(200);
    });
  });

  describe('features', () => {
    it('answers 402 for each feature the license lacks, and 403 first to an outsider', async () => {
      await license({ features: [] });
      const webhook = (actor: string) =>
        ctx
          .http()
          .post(`/v1/console/organizations/${orgId}/webhooks/endpoints`)
          .set(bearer(actor))
          .send({ url: 'https://merchant.test/hooks' });
      expect((await webhook('owner').expect(402)).body).toMatchObject({
        code: 'LICENSE_FEATURE_NOT_INCLUDED',
        feature: 'webhooks',
      });
      await webhook('outsider').expect(403);

      await ctx
        .http()
        .post(`/v1/console/organizations/${orgId}/voucher-batches`)
        .set(bearer('owner'))
        .send({ items: [] })
        .expect(402);
      const { rawKey } = await seedCredential(ctx.db, orgId);
      await ctx
        .http()
        .post('/v1/rewards/voucher-batches')
        .set('Authorization', `Bearer ${rawKey}`)
        .send({ items: [] })
        .expect(402);
      await ctx
        .http()
        .post(`/v1/console/organizations/${orgId}/assistant/messages`)
        .set(bearer('owner'))
        .send({ messages: [] })
        .expect(402);
    });

    it('lets the Owner turn approval on only with the feature, and off whatever the license', async () => {
      await license({ features: ['webhooks'] });
      const settings = (voucherApprovalRequired: boolean) =>
        ctx
          .http()
          .patch(`/v1/console/organizations/${orgId}/settings`)
          .set(bearer('owner'))
          .send({ voucherApprovalRequired });
      expect((await settings(true).expect(402)).body).toMatchObject({ feature: 'voucher.approval' });
      await settings(false).expect(200);
      const [org] = await ctx.db.select().from(schema.organizations).where(eq(schema.organizations.id, orgId));
      expect(org.voucherApprovalRequired).toBe(false);
    });

    it('refuses sandbox keys without the sandbox', async () => {
      await license({ features: ['webhooks'] });
      const { rawKey } = await seedCredential(ctx.db, orgId, { environment: 'SANDBOX', scopes: ['read'] });
      const res = await ctx.http().get('/v1/license').set('Authorization', `Bearer ${rawKey}`).expect(402);
      expect(res.body).toMatchObject({ feature: 'sandbox' });
    });

    it('refuses a sandbox earn or redeem from the console without the sandbox, but still reads and resets it', async () => {
      const { memberId } = await seedMember(ctx.db, orgId);
      await seedCredential(ctx.db, orgId, { environment: 'SANDBOX' });
      const sandbox = (suffix: string) => `/v1/console/organizations/${orgId}/sandbox${suffix}`;
      const earn = () =>
        ctx
          .http()
          .post(sandbox(`/members/${memberId}/earn`))
          .set(bearer('owner'))
          .send({ purchaseAmount: 50_000 });
      const redeem = () =>
        ctx
          .http()
          .post(sandbox(`/members/${memberId}/redeem`))
          .set(bearer('developer'))
          .send({ pointsAmount: 1, discountAmount: 1000, currency: 'VND' });

      // With the sandbox, the Owner earns; then the license loses it.
      await earn().expect(201);
      await license({ features: ALL.filter((feature) => feature !== 'sandbox') });
      expect((await earn().expect(402)).body).toMatchObject({
        code: 'LICENSE_FEATURE_NOT_INCLUDED',
        feature: 'sandbox',
      });
      expect((await redeem().expect(402)).body).toMatchObject({ feature: 'sandbox' });
      const rows = await ctx.db.select().from(schema.sandboxLoyaltyTransactions);
      expect(rows).toHaveLength(1);

      // What it left can still be read and cleared.
      const balance = await ctx
        .http()
        .get(sandbox(`/members/${memberId}/balance`))
        .set(bearer('developer'))
        .expect(200);
      expect(balance.body).toMatchObject({ confirmedBalance: 500, isSandbox: true });
      await ctx.http().get(sandbox('/transactions')).set(bearer('owner')).expect(200);
      expect((await ctx.http().delete(sandbox('')).set(bearer('owner')).expect(200)).body).toMatchObject({
        transactionsCleared: 1,
      });
      // Someone outside the organization still learns nothing about its license.
      await earn().set(bearer('outsider')).expect(403);
    });

    it('issues a sandbox key only with the sandbox; live keys whatever the license', async () => {
      await license({ features: ['webhooks'] });
      const issue = (actor: string, body: Record<string, unknown>) =>
        ctx.http().post(`/v1/console/organizations/${orgId}/api-credentials`).set(bearer(actor)).send(body);
      for (const actor of ['owner', 'developer'])
        expect(
          (await issue(actor, { name: 'test', scope: 'write', environment: 'SANDBOX' }).expect(402)).body,
        ).toMatchObject({ feature: 'sandbox' });
      await issue('owner', { name: 'live', scope: 'write' }).expect(201);
      await issue('developer', { name: 'reader', environment: 'LIVE' }).expect(201);
      const keys = await ctx.db.select().from(schema.apiCredentials);
      expect(keys.map((key) => key.environment).sort()).toEqual(['LIVE', 'LIVE']);

      await license({ features: ['sandbox'] });
      expect(
        (await issue('developer', { name: 'test', scope: 'write', environment: 'SANDBOX' }).expect(201)).body,
      ).toMatchObject({
        environment: 'SANDBOX',
      });
    });

    it("stops the assistant's token when the license loses the assistant", async () => {
      await license({ features: ALL.filter((feature) => feature !== 'assistant') });
      const token = await ctx.app.get(McpOAuthService).issueAssistantToken({
        userId: ids.owner,
        organizationId: orgId,
        persona: 'BUSINESS_OWNER',
        resource: 'http://localhost/mcp',
      });
      const res = await ctx
        .http()
        .get(`/v1/console/organizations/${orgId}/license`)
        .set('Authorization', `Bearer ${token}`)
        .expect(402);
      expect(res.body).toMatchObject({ feature: 'assistant' });
    });
  });
});
