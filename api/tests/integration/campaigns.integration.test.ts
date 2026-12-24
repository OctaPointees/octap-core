import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { UnauthorizedException } from '@nestjs/common';
import { desc, eq } from 'drizzle-orm';
import { createTestApp } from './support/app.js';
import {
  resetDb,
  schema,
  seedCredential,
  seedMember,
  seedOrganization,
  seedProgram,
  setOwnership,
} from './support/db.js';
import { CampaignsRepository } from '#infra/db/repositories/campaigns.repository.js';
import { ProgramAnalyticsRepository } from '#infra/db/repositories/program-analytics.repository.js';
import { RewardsRepository } from '#infra/db/repositories/rewards.repository.js';
import { CampaignCloseWorker } from '#domain/rewards/campaign-close.worker.js';

const ACTORS = ['owner', 'developer', 'outsider'] as const;
type Actor = (typeof ACTORS)[number];

const at = (hours: number) => new Date(Date.now() + hours * 3600_000).toISOString();
const voucher = (code: string, extra: Record<string, unknown> = {}) => ({
  code,
  title: `Reward ${code}`,
  discountType: 'PERCENTAGE',
  discountValue: '20',
  pointsCost: 100,
  ...extra,
});

/** OCT-340: campaigns boost the earns that name them, and group vouchers. */
describe('campaigns', () => {
  let ctx: Awaited<ReturnType<typeof createTestApp>>;
  let ids: Record<Actor, string>;
  let orgId: string;
  let otherOrgId: string;
  let key: { Authorization: string };
  let memberId: string;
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
  const path = (org = orgId) => `/v1/console/organizations/${org}/campaigns`;
  const create = (body: Record<string, unknown>, actor: Actor = 'owner', org = orgId) =>
    ctx.http().post(path(org)).set(as(actor)).send(body);
  const act = (id: string, action: string, actor: Actor = 'owner') =>
    ctx.http().post(`${path()}/${id}/${action}`).set(as(actor)).send({});
  const live = async (extra: Record<string, unknown> = {}) => {
    const campaign = (
      await create({ name: 'Weekend 2x', startsAt: at(0), endsAt: at(48), multiplierBps: 20_000, ...extra }).expect(201)
    ).body;
    await act(campaign.id, 'activate').expect(201);
    return campaign.id as string;
  };
  const earn = (body: Record<string, unknown>) =>
    ctx
      .http()
      .post('/v1/credits/earn')
      .set(key)
      .send({ organizationEndUserId: memberId, purchaseAmount: 100_000, ...body });

  beforeAll(async () => {
    ctx = await createTestApp(undefined, google);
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
    memberId = (await seedMember(ctx.db, orgId)).memberId;
  });

  describe('lifecycle', () => {
    it('validates a new campaign', async () => {
      const base = { name: 'Tết', startsAt: at(1), endsAt: at(24) };
      // Left out, it starts when Core creates it, and the campaign keeps that time.
      const before = Date.now();
      const now = (await create({ name: 'Now', endsAt: at(24) }).expect(201)).body;
      expect(Date.parse(now.startsAt)).toBeGreaterThanOrEqual(before);
      expect(Date.parse(now.startsAt)).toBeLessThanOrEqual(Date.now());
      for (const [body, message] of [
        [{ ...base, name: ' ' }, /name must be/],
        [{ ...base, endsAt: at(0) }, /endsAt must be after startsAt/],
        [{ ...base, startsAt: 'soon' }, /startsAt must be an ISO 8601/],
        [{ ...base, startsAt: at(-1) }, /startsAt cannot be in the past/],
        [{ ...base, startsAt: at(-48), endsAt: at(-1) }, /endsAt must be in the future/],
        [{ ...base, multiplierBps: 10_000 }, /above 10000/],
        [{ ...base, multiplierBps: 100_001 }, /at most 100000/],
        [{ ...base, multiplierBps: 1.5 }, /whole number/],
        [{ ...base, budget: 5 }, /unsupported fields/],
      ] as const) {
        expect((await create(body).expect(400)).body.message).toMatch(message);
      }
      // Vouchers-only (no multiplier) is fine.
      expect((await create(base).expect(201)).body).toMatchObject({ multiplierBps: null, status: 'DRAFT' });
    });

    it('lets a Business Developer draft and only the Owner approve and move it', async () => {
      const draft = (
        await create(
          { name: 'Weekend 2x', startsAt: at(0), endsAt: at(48), multiplierBps: 20_000 },
          'developer',
        ).expect(201)
      ).body;
      expect(draft).toMatchObject({ status: 'DRAFT', createdByUserId: ids.developer, earnBoostLive: false });
      await act(draft.id, 'activate', 'developer').expect(403);
      await create({ name: 'x', startsAt: at(1), endsAt: at(2) }, 'outsider').expect(403);

      const active = (await act(draft.id, 'activate').expect(201)).body;
      expect(active).toMatchObject({ status: 'ACTIVE', approvedByUserId: ids.owner, earnBoostLive: true });
      await act(draft.id, 'activate').expect(409);
      expect((await act(draft.id, 'pause').expect(201)).body.status).toBe('PAUSED');
      expect((await act(draft.id, 'resume').expect(201)).body).toMatchObject({
        status: 'ACTIVE',
        approvedAt: active.approvedAt,
      });
      expect((await act(draft.id, 'end').expect(201)).body.status).toBe('ENDED');
      await act(draft.id, 'resume').expect(409);
      expect((await act(draft.id, 'archive').expect(201)).body.status).toBe('ARCHIVED');

      const listed = (await ctx.http().get(path()).set(as('developer')).expect(200)).body;
      expect(listed).toEqual([]);
      const all = (await ctx.http().get(`${path()}?includeArchived=true`).set(as('developer')).expect(200)).body;
      expect(all.map((c: { id: string }) => c.id)).toEqual([draft.id]);
      // Another organization's campaign is not found.
      await ctx
        .http()
        .get(`${path(otherOrgId)}/${draft.id}`)
        .set(as('outsider'))
        .expect(404);

      const audit = await ctx.db.select().from(schema.auditLog).where(eq(schema.auditLog.targetId, draft.id));
      expect(audit.map((row) => row.action).sort()).toEqual(
        [
          'campaign.activated',
          'campaign.archived',
          'campaign.created',
          'campaign.ended',
          'campaign.paused',
          'campaign.resumed',
        ].sort(),
      );
      // The terms are in the audit log, so the sealed evidence (OCT-77) shows what was approved.
      expect(audit.find((row) => row.action === 'campaign.created')?.changes).toEqual({
        name: 'Weekend 2x',
        startsAt: draft.startsAt,
        endsAt: draft.endsAt,
        multiplierBps: 20_000,
        autoApply: false,
        metadata: {},
      });
    });

    it('refuses to activate a campaign whose window is already over', async () => {
      // A new campaign can't be set in the past, so its window is moved there, as time passing would.
      const over = (await create({ name: 'Last week', startsAt: at(1), endsAt: at(2) }).expect(201)).body;
      await ctx.db
        .update(schema.campaigns)
        .set({ startsAt: new Date(Date.now() - 48 * 3600_000), endsAt: new Date(Date.now() - 3600_000) })
        .where(eq(schema.campaigns.id, over.id));
      expect((await act(over.id, 'activate').expect(409)).body.message).toMatch(/already ended/);
    });
  });

  describe('earn', () => {
    it('boosts an earn that names a live campaign, and records it for the chain and for reporting', async () => {
      const campaignId = await live();
      const res = (await earn({ idempotencyKey: 'boosted', campaignId }).expect(201)).body;
      // 100000 at the seeded 100 bps is 1000 points; at 2x, 2000.
      expect(res).toMatchObject({ status: 'PENDING', estimatedPoints: 2000 });
      const [tx] = await ctx.db
        .select()
        .from(schema.loyaltyTransactions)
        .where(eq(schema.loyaltyTransactions.id, res.transactionId));
      expect(tx).toMatchObject({ campaignId, pointsAmount: 2000 });
      const [command] = await ctx.db
        .select()
        .from(schema.operations)
        .where(eq(schema.operations.idempotencyKey, 'boosted'));
      expect(command.payload).toMatchObject({ multiplierBps: 20_000, purchaseAmount: 100_000, campaignId });

      // An ordinary earn is unchanged.
      const plain = (await earn({ idempotencyKey: 'plain' }).expect(201)).body;
      expect(plain.estimatedPoints).toBe(1000);
      const [plainCommand] = await ctx.db
        .select()
        .from(schema.operations)
        .where(eq(schema.operations.idempotencyKey, 'plain'));
      expect(plainCommand.payload).toMatchObject({ multiplierBps: 10_000 });
      expect(plainCommand.payload).not.toHaveProperty('campaignId');

      // The campaign's earns, apart from the rest, on the organization's history.
      const boosted = (await ctx.http().get('/v1/credits/transactions').query({ campaignId }).set(key).expect(200)).body
        .items;
      expect(boosted.map((item: { id: string }) => item.id)).toEqual([res.transactionId]);
      const consoleRead = (
        await ctx
          .http()
          .get(`/v1/console/organizations/${orgId}/transactions`)
          .query({ campaignId })
          .set(as('owner'))
          .expect(200)
      ).body.items;
      expect(consoleRead).toHaveLength(1);
      await ctx.http().get('/v1/credits/transactions').query({ campaignId: 'weekend' }).set(key).expect(400);
    });

    it('refuses an earn naming a campaign that cannot boost it, never earning at the base rate', async () => {
      const otherCampaign = (
        await create(
          { name: 'Theirs', startsAt: at(0), endsAt: at(48), multiplierBps: 20_000 },
          'outsider',
          otherOrgId,
        ).expect(201)
      ).body.id;
      const draft = (
        await create({ name: 'Not yet', startsAt: at(0), endsAt: at(48), multiplierBps: 20_000 }).expect(201)
      ).body.id;
      const future = await live({ name: 'Next week', startsAt: at(100), endsAt: at(200) });
      const vouchersOnly = await live({ name: 'Vouchers', multiplierBps: null });
      const paused = await live({ name: 'Paused' });
      await act(paused, 'pause').expect(201);

      for (const [campaignId, message] of [
        [otherCampaign, /not found for this organization/],
        [draft, /is DRAFT/],
        [future, /starts at/],
        [vouchersOnly, /boosts no earn/],
        [paused, /is PAUSED/],
      ] as const) {
        expect((await earn({ idempotencyKey: `k-${campaignId}`, campaignId }).expect(422)).body.message).toMatch(
          message,
        );
      }
      await earn({ idempotencyKey: 'bad-id', campaignId: 'weekend' }).expect(400);
      expect(await ctx.db.select().from(schema.loyaltyTransactions)).toEqual([]);
    });

    it('answers a replay with the original earn, and rejects the same key with another campaign', async () => {
      const campaignId = await live();
      const first = (await earn({ idempotencyKey: 'replayed', campaignId }).expect(201)).body;
      const again = (await earn({ idempotencyKey: 'replayed', campaignId }).expect(201)).body;
      expect(again.transactionId).toBe(first.transactionId);
      await earn({ idempotencyKey: 'replayed' }).expect(409);

      // An accepted earn is reported even once its campaign has closed: the retry skips the gates.
      await act(campaignId, 'end').expect(201);
      expect((await earn({ idempotencyKey: 'replayed', campaignId }).expect(201)).body.transactionId).toBe(
        first.transactionId,
      );
    });

    it('answers a sandbox replay with the original earn once its campaign has closed, as live does', async () => {
      const sandbox = {
        Authorization: `Bearer ${(await seedCredential(ctx.db, orgId, { environment: 'SANDBOX' })).rawKey}`,
      };
      const sandboxEarn = (body: Record<string, unknown>) =>
        ctx
          .http()
          .post('/v1/credits/earn')
          .set(sandbox)
          .send({ organizationEndUserId: memberId, purchaseAmount: 100_000, idempotencyKey: 'sbx', ...body });
      const campaignId = await live();
      const first = (await sandboxEarn({ campaignId }).expect(201)).body;
      expect(first).toMatchObject({ isSandbox: true, pointsEarned: 2000 });

      await act(campaignId, 'end').expect(201);
      const again = (await sandboxEarn({ campaignId }).expect(201)).body;
      expect(again).toMatchObject({ transactionId: first.transactionId, pointsEarned: 2000 });
      // New work is still refused, and the same key without the campaign is still a conflict.
      await sandboxEarn({ idempotencyKey: 'sbx-new', campaignId }).expect(422);
      await sandboxEarn({}).expect(409);
    });

    it('records the campaign on a sandbox earn as live does, named or applied on its own', async () => {
      const sandbox = {
        Authorization: `Bearer ${(await seedCredential(ctx.db, orgId, { environment: 'SANDBOX' })).rawKey}`,
      };
      const sandboxEarn = (body: Record<string, unknown>) =>
        ctx
          .http()
          .post('/v1/credits/earn')
          .set(sandbox)
          .send({ organizationEndUserId: memberId, purchaseAmount: 100_000, ...body });
      const auto = await live({ name: '3x', multiplierBps: 30_000, autoApply: true });
      const named = await live();
      expect((await sandboxEarn({ idempotencyKey: 'sbx-auto' }).expect(201)).body.pointsEarned).toBe(3000);
      expect(
        (await sandboxEarn({ idempotencyKey: 'sbx-named', campaignId: named }).expect(201)).body.pointsEarned,
      ).toBe(2000);
      // A retry naming none still matches the earn the auto-applied campaign boosted.
      await sandboxEarn({ idempotencyKey: 'sbx-auto' }).expect(201);

      const history = (await ctx.http().get('/v1/credits/transactions').set(sandbox).expect(200)).body.items;
      expect(history).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ idempotencyKey: 'sbx-auto', campaignId: auto, campaignAutoApplied: true }),
          expect.objectContaining({ idempotencyKey: 'sbx-named', campaignId: named, campaignAutoApplied: false }),
        ]),
      );
      const boosted = (
        await ctx.http().get('/v1/credits/transactions').query({ campaignId: auto }).set(sandbox).expect(200)
      ).body.items;
      expect(boosted.map((row: { idempotencyKey: string }) => row.idempotencyKey)).toEqual(['sbx-auto']);
    });
  });

  describe('closing when the window ends (OCT-343)', () => {
    const sweep = () => new CampaignCloseWorker(ctx.app.get(CampaignsRepository, { strict: false })).sweepOnce();
    const statusOf = async (id: string) =>
      (await ctx.db.select().from(schema.campaigns).where(eq(schema.campaigns.id, id)))[0].status;
    /** Moves a campaign's window into the past, as time passing would. */
    const over = (id: string) =>
      ctx.db
        .update(schema.campaigns)
        .set({ startsAt: new Date(Date.now() - 3 * 3600_000), endsAt: new Date(Date.now() - 60_000) })
        .where(eq(schema.campaigns.id, id));
    const endedRows = async (id: string) =>
      (await ctx.db.select().from(schema.auditLog).where(eq(schema.auditLog.targetId, id))).filter(
        (row) => row.action === 'campaign.ended',
      );

    it('ends ACTIVE and PAUSED campaigns whose window is over, once, from the system', async () => {
      const active = await live();
      const paused = await live({ name: 'Paused' });
      await act(paused, 'pause').expect(201);
      const running = await live({ name: 'Still on' });
      const draft = (await create({ name: 'Draft', startsAt: at(0), endsAt: at(48) }).expect(201)).body.id;
      for (const id of [active, paused, draft]) await over(id);

      expect(await sweep()).toBe(2);
      expect(await statusOf(active)).toBe('ENDED');
      expect(await statusOf(paused)).toBe('ENDED');
      expect(await statusOf(running)).toBe('ACTIVE');
      // A DRAFT past its window can't be activated anyway; it stays a DRAFT, to be archived.
      expect(await statusOf(draft)).toBe('DRAFT');

      const [row] = await endedRows(active);
      expect(row).toMatchObject({
        actorType: 'SYSTEM',
        actorId: null,
        changes: { status: { from: 'ACTIVE', to: 'ENDED' }, reason: 'window_ended' },
      });
      expect((await endedRows(paused))[0].changes).toMatchObject({ status: { from: 'PAUSED', to: 'ENDED' } });

      // A second sweep finds nothing, and writes nothing twice.
      expect(await sweep()).toBe(0);
      expect(await endedRows(active)).toHaveLength(1);
    });

    it('shows a campaign that is over as ENDED on every read, before any sweep', async () => {
      const inConsole = await live({ name: 'Console' });
      const apiKey = await live({ name: 'API key' });
      await over(inConsole);
      await over(apiKey);

      const list = (await ctx.http().get(path()).set(as('developer')).expect(200)).body;
      expect(list.find((c: { id: string }) => c.id === inConsole)).toMatchObject({
        status: 'ENDED',
        earnBoostLive: false,
      });
      expect((await ctx.http().get(`/v1/campaigns/${apiKey}`).set(key).expect(200)).body.status).toBe('ENDED');
      // The read wrote the system's audit row, not the reader's.
      expect((await endedRows(inConsole))[0]).toMatchObject({ actorType: 'SYSTEM', actorId: null });
      expect(await sweep()).toBe(0);
    });

    it('keeps an ENDED campaign final but archivable, and refuses to pause one that is over', async () => {
      const due = await live();
      await over(due);
      // Not read or swept yet: still ACTIVE in the row, but its window is over.
      await act(due, 'pause').expect(409);
      await sweep();
      await act(due, 'resume').expect(409);
      await act(due, 'activate').expect(409);
      await act(due, 'archive').expect(201);
      expect(await statusOf(due)).toBe('ARCHIVED');
    });

    it('takes no new vouchers once over, and shows ENDED after a bulk action, before any sweep', async () => {
      const due = await live();
      await ctx
        .http()
        .post('/v1/rewards/vouchers')
        .set(key)
        .send({ ...voucher('IN-TIME'), status: 'DRAFT', campaignId: due })
        .expect(201);
      await over(due);
      expect(
        (
          await ctx
            .http()
            .post('/v1/rewards/vouchers')
            .set(key)
            .send({ ...voucher('TOO-LATE'), status: 'DRAFT', campaignId: due })
            .expect(409)
        ).body.message,
      ).toMatch(/ended at/);
      await ctx
        .http()
        .post('/v1/rewards/voucher-batches')
        .set(key)
        .send({ campaignId: due, items: [voucher('LATE-BATCH')] })
        .expect(409);

      // Activating its vouchers is refused the same way, before any sweep.
      await act(due, 'vouchers/activate').expect(409);
      expect(await statusOf(due)).toBe('ACTIVE');

      const archived = (await act(due, 'vouchers/archive').expect(201)).body;
      expect(archived.campaign).toMatchObject({ id: due, status: 'ENDED' });
      expect(archived.vouchers.map((v: { code: string }) => v.code)).toEqual(['IN-TIME']);
    });

    it('takes none of its vouchers live once over, alone, in a batch or through approval, before any sweep', async () => {
      const due = await live();
      const vouchersPath = `/v1/console/organizations/${orgId}/vouchers`;
      const draft = async (code: string) =>
        (
          await ctx
            .http()
            .post('/v1/rewards/vouchers')
            .set(key)
            .send({ ...voucher(code), status: 'DRAFT', campaignId: due })
            .expect(201)
        ).body.id as string;
      const single = await draft('SINGLE');
      const waiting = await draft('WAITING');
      const late = await draft('LATE');
      const batch = (
        await ctx
          .http()
          .post('/v1/rewards/voucher-batches')
          .set(key)
          .send({ campaignId: due, items: [voucher('BATCH-A')] })
          .expect(201)
      ).body.batch.id as string;
      await ctx
        .http()
        .patch(`/v1/console/organizations/${orgId}/settings`)
        .set(as('owner'))
        .send({ voucherApprovalRequired: true })
        .expect(200);
      await ctx.http().post(`${vouchersPath}/${waiting}/submit`).set(as('developer')).send({}).expect(201);
      const approvalRequestId = (await ctx.http().get(`${vouchersPath}/${waiting}`).set(as('owner')).expect(200)).body
        .approval.id;
      await over(due);

      const closed = /campaign is closed/;
      expect(
        (await ctx.http().patch(`/v1/rewards/vouchers/${single}`).set(key).send({ status: 'ACTIVE' }).expect(409)).body
          .message,
      ).toMatch(closed);
      const run = (await ctx.http().post(`/v1/rewards/voucher-batches/${batch}/activate`).set(key).send({}).expect(201))
        .body;
      expect(run.vouchers).toEqual([
        expect.objectContaining({ code: 'BATCH-A', outcome: 'failed', reason: expect.stringMatching(closed) }),
      ]);
      expect(
        (
          await ctx
            .http()
            .post(`${vouchersPath}/${waiting}/approve`)
            .set(as('owner'))
            .send({ approvalRequestId })
            .expect(409)
        ).body.message,
      ).toMatch(closed);
      await ctx.http().post(`${vouchersPath}/${late}/submit`).set(as('developer')).send({}).expect(409);

      const rows = await ctx.db.select().from(schema.vouchers).where(eq(schema.vouchers.campaignId, due));
      expect(rows.every((v) => v.publishStatus === 'NOT_PUBLISHED')).toBe(true);
      expect(await statusOf(due)).toBe('ACTIVE');
    });
  });

  describe('API key reads', () => {
    it('lists the live campaigns for a till, reads one, and never another organization’s', async () => {
      const weekend = await live();
      const paused = await live({ name: 'Paused' });
      await act(paused, 'pause').expect(201);
      const vouchersOnly = await live({ name: 'Vouchers', multiplierBps: null });
      const draft = (
        await create({ name: 'Draft', startsAt: at(0), endsAt: at(48), multiplierBps: 20_000 }).expect(201)
      ).body.id;
      const archived = await live({ name: 'Gone' });
      await act(archived, 'archive').expect(201);
      const theirs = (
        await create({ name: 'Theirs', startsAt: at(0), endsAt: at(48) }, 'outsider', otherOrgId).expect(201)
      ).body.id;

      const all = (await ctx.http().get('/v1/campaigns').set(key).expect(200)).body;
      expect(all.map((c: { id: string }) => c.id).sort()).toEqual([weekend, paused, vouchersOnly, draft].sort());
      const liveOnes = (await ctx.http().get('/v1/campaigns?live=true').set(key).expect(200)).body;
      expect(liveOnes).toEqual([expect.objectContaining({ id: weekend, multiplierBps: 20_000, earnBoostLive: true })]);
      await ctx.http().get('/v1/campaigns?live=yes').set(key).expect(400);

      expect((await ctx.http().get(`/v1/campaigns/${weekend}`).set(key).expect(200)).body.name).toBe('Weekend 2x');
      await ctx.http().get(`/v1/campaigns/${theirs}`).set(key).expect(404);

      // The store's own labels come back to its till, for it to pick the campaign an order gets.
      const tagged = (
        await create({
          name: 'Gold weekend',
          startsAt: at(0),
          endsAt: at(48),
          multiplierBps: 20_000,
          metadata: { segment: 'gold', min_order: '200000' },
        }).expect(201)
      ).body;
      expect(tagged.metadata).toEqual({ segment: 'gold', min_order: '200000' });
      expect((await ctx.http().get(`/v1/campaigns/${tagged.id}`).set(key).expect(200)).body.metadata).toEqual({
        segment: 'gold',
        min_order: '200000',
      });
      expect((await ctx.http().get(`/v1/campaigns/${weekend}`).set(key).expect(200)).body.metadata).toEqual({});

      // A sandbox key reads the same campaigns, to test the till's picker.
      const sandbox = {
        Authorization: `Bearer ${(await seedCredential(ctx.db, orgId, { environment: 'SANDBOX' })).rawKey}`,
      };
      expect((await ctx.http().get('/v1/campaigns?live=true').set(sandbox).expect(200)).body).toHaveLength(1);
    });
  });

  describe('vouchers', () => {
    it('stamps a batch, and a single voucher, with the campaign, keeping the batch as it is', async () => {
      const campaignId = (await create({ name: 'Tết', startsAt: at(1), endsAt: at(200) }).expect(201)).body.id;
      const batch = (
        await ctx
          .http()
          .post(`/v1/console/organizations/${orgId}/voucher-batches`)
          .set(as('developer'))
          .send({ campaignId, items: [voucher('TET-A'), voucher('TET-B')] })
          .expect(201)
      ).body;
      const single = (
        await ctx
          .http()
          .post('/v1/rewards/vouchers')
          .set(key)
          .send({ ...voucher('TET-C'), status: 'DRAFT', campaignId })
          .expect(201)
      ).body;
      expect(single.campaignId).toBe(campaignId);
      await ctx
        .http()
        .post('/v1/rewards/vouchers')
        .set(key)
        .send(voucher('PLAIN', { status: 'DRAFT' }))
        .expect(201);

      const rows = await ctx.db.select().from(schema.vouchers).where(eq(schema.vouchers.campaignId, campaignId));
      expect(rows.map((v) => v.code).sort()).toEqual(['TET-A', 'TET-B', 'TET-C']);
      expect(rows.filter((v) => v.importBatchId === batch.batch.id)).toHaveLength(2);

      const detail = (await ctx.http().get(`${path()}/${campaignId}`).set(as('developer')).expect(200)).body;
      expect(detail).toMatchObject({ id: campaignId, multiplierBps: null });
      expect(detail.vouchers.map((v: { code: string }) => v.code)).toEqual(['TET-A', 'TET-B', 'TET-C']);
      expect(detail.vouchers.every((v: { campaignId: string }) => v.campaignId === campaignId)).toBe(true);
    });

    it('refuses a campaign on a batch item, another organization’s campaign, and a closed one', async () => {
      const campaignId = (await create({ name: 'Tết', startsAt: at(1), endsAt: at(200) }).expect(201)).body.id;
      const res = (
        await ctx
          .http()
          .post('/v1/rewards/voucher-batches')
          .set(key)
          .send({ items: [voucher('ITEM', { campaignId })] })
          .expect(201)
      ).body;
      expect(res.items[0]).toMatchObject({ status: 'error', error: { field: 'campaignId' } });

      const theirs = (
        await create({ name: 'Theirs', startsAt: at(1), endsAt: at(2) }, 'outsider', otherOrgId).expect(201)
      ).body.id;
      await ctx
        .http()
        .post('/v1/rewards/vouchers')
        .set(key)
        .send({ ...voucher('X'), status: 'DRAFT', campaignId: theirs })
        .expect(404);

      await act(campaignId, 'archive').expect(201);
      await ctx
        .http()
        .post('/v1/rewards/voucher-batches')
        .set(key)
        .send({ campaignId, items: [voucher('LATE')] })
        .expect(409);
      // A voucher's campaign is set on create only.
      const plain = (
        await ctx
          .http()
          .post('/v1/rewards/vouchers')
          .set(key)
          .send(voucher('P', { status: 'DRAFT' }))
          .expect(201)
      ).body;
      await ctx.http().patch(`/v1/rewards/vouchers/${plain.id}`).set(key).send({ campaignId }).expect(400);
    });

    it('gives an archived code brought back by a batch that batch’s campaign, or none', async () => {
      const first = (await create({ name: 'Tết', startsAt: at(1), endsAt: at(200) }).expect(201)).body.id;
      const second = (await create({ name: 'Summer', startsAt: at(1), endsAt: at(200) }).expect(201)).body.id;
      const batch = (campaignId?: string) =>
        ctx
          .http()
          .post('/v1/rewards/voucher-batches')
          .set(key)
          .send({ ...(campaignId ? { campaignId } : {}), items: [voucher('TET10')] })
          .expect(201);
      const campaignOf = async () =>
        (await ctx.db.select().from(schema.vouchers).where(eq(schema.vouchers.code, 'TET10')))[0].campaignId;

      await batch(first);
      await act(first, 'vouchers/archive').expect(201);
      await batch();
      expect(await campaignOf()).toBeNull();
      expect((await ctx.http().get(`${path()}/${first}`).set(as('owner')).expect(200)).body.vouchers).toEqual([]);

      // Archived again, then brought back into another campaign.
      await ctx.db.update(schema.vouchers).set({ status: 'ARCHIVED' }).where(eq(schema.vouchers.code, 'TET10'));
      await batch(second);
      expect(await campaignOf()).toBe(second);
    });

    it('archives, and lets only the Owner pause, every voucher of the campaign at once', async () => {
      const campaignId = (await create({ name: 'Tết', startsAt: at(1), endsAt: at(200) }).expect(201)).body.id;
      await ctx
        .http()
        .post(`/v1/console/organizations/${orgId}/voucher-batches`)
        .set(as('owner'))
        .send({ campaignId, items: [voucher('TET-A'), voucher('TET-B')] })
        .expect(201);
      await ctx
        .http()
        .post('/v1/rewards/vouchers')
        .set(key)
        .send(voucher('OUTSIDE', { status: 'DRAFT' }))
        .expect(201);

      await act(campaignId, 'vouchers/pause', 'developer').expect(403);
      const paused = (await act(campaignId, 'vouchers/pause').expect(201)).body;
      // Drafts are not on-chain: nothing to pause.
      expect(paused.vouchers.map((v: { outcome: string }) => v.outcome)).toEqual(['skipped', 'skipped']);

      const archived = (await act(campaignId, 'vouchers/archive', 'developer').expect(201)).body;
      expect(archived.campaign).toMatchObject({ id: campaignId, status: 'DRAFT' });
      expect(archived.vouchers.map((v: { code: string; outcome: string }) => [v.code, v.outcome])).toEqual([
        ['TET-A', 'archived'],
        ['TET-B', 'archived'],
      ]);
      const outside = await ctx.db.select().from(schema.vouchers).where(eq(schema.vouchers.code, 'OUTSIDE'));
      expect(outside[0].status).toBe('DRAFT');
    });
  });

  describe('editing', () => {
    const edit = (id: string, body: Record<string, unknown>, actor: Actor = 'owner') =>
      ctx.http().patch(`${path()}/${id}`).set(as(actor)).send(body);

    it('lets either edit a DRAFT, checking each field and the result', async () => {
      const draft = (await create({ name: 'Tết', startsAt: at(1), endsAt: at(24) }, 'developer').expect(201)).body;
      for (const [body, message] of [
        [{}, /at least one field/],
        [{ budget: 5 }, /unsupported fields/],
        [{ name: '' }, /name must be/],
        [{ startsAt: at(-2) }, /startsAt cannot be in the past/],
        [{ endsAt: at(0.5) }, /endsAt must be after startsAt/],
        [{ multiplierBps: 10_000 }, /above 10000/],
        [{ autoApply: 'yes' }, /autoApply must be true or false/],
        [{ autoApply: true }, /Only a campaign with a multiplier/],
        [{ metadata: { tier: 2 } }, /metadata "tier" must be a string/],
        [{ metadata: { 'bad key': 'x' } }, /metadata key/],
      ] as const) {
        expect((await edit(draft.id, body, 'developer').expect(400)).body.message).toMatch(message);
      }
      const edited = (
        await edit(
          draft.id,
          {
            name: 'Tết 2027',
            description: 'Double points',
            startsAt: at(2),
            endsAt: at(48),
            multiplierBps: 30_000,
            autoApply: true,
          },
          'developer',
        ).expect(200)
      ).body;
      expect(edited).toMatchObject({
        name: 'Tết 2027',
        description: 'Double points',
        multiplierBps: 30_000,
        autoApply: true,
        status: 'DRAFT',
      });
      await edit(draft.id, { name: 'x' }, 'outsider').expect(403);
      // The same values again change nothing, and write nothing.
      await edit(draft.id, { name: 'Tết 2027' }, 'developer').expect(200);
      const audit = await ctx.db.select().from(schema.auditLog).where(eq(schema.auditLog.targetId, draft.id));
      const updates = audit.filter((row) => row.action === 'campaign.updated');
      expect(updates).toHaveLength(1);
      expect(updates[0].changes).toMatchObject({
        name: { from: 'Tết', to: 'Tết 2027' },
        multiplierBps: { from: null, to: 30_000 },
        autoApply: { from: false, to: true },
        endsAt: { from: draft.endsAt, to: edited.endsAt },
      });
    });

    it('keeps an approved campaign’s start and multiplier, lets only the Owner change the rest, and none once ended', async () => {
      const campaignId = await live();
      await edit(campaignId, { name: 'Weekend 3x' }, 'developer').expect(403);
      expect((await edit(campaignId, { multiplierBps: 30_000 }).expect(409)).body.message).toMatch(
        /keeps its multiplierBps/,
      );
      await edit(campaignId, { startsAt: at(1) }).expect(409);
      expect((await edit(campaignId, { endsAt: at(-1) }).expect(400)).body.message).toMatch(
        /endsAt must be|after startsAt/,
      );
      const longer = (await edit(campaignId, { name: 'Long weekend', endsAt: at(96), autoApply: true }).expect(200))
        .body;
      expect(longer).toMatchObject({ name: 'Long weekend', status: 'ACTIVE', autoApply: true, earnBoostLive: true });
      await act(campaignId, 'pause').expect(201);
      await edit(campaignId, { description: 'Paused for now' }).expect(200);
      // The store's own labels move too, replaced whole; the same labels in another order change nothing.
      expect((await edit(campaignId, { metadata: { segment: 'gold', b: '2' } }).expect(200)).body.metadata).toEqual({
        segment: 'gold',
        b: '2',
      });
      const before = await ctx.db.select().from(schema.auditLog).where(eq(schema.auditLog.targetId, campaignId));
      await edit(campaignId, { metadata: { b: '2', segment: 'gold' } }).expect(200);
      const after = await ctx.db.select().from(schema.auditLog).where(eq(schema.auditLog.targetId, campaignId));
      expect(after).toHaveLength(before.length);
      expect((await edit(campaignId, { metadata: {} }).expect(200)).body.metadata).toEqual({});
      await act(campaignId, 'end').expect(201);
      expect((await edit(campaignId, { name: 'Again' }).expect(409)).body.message).toMatch(/can no longer be changed/);
    });

    it('edits an approved campaign with no email code, and leaves a DRAFT free', async () => {
      const draft = (await create({ name: 'Tết', startsAt: at(1), endsAt: at(24) }).expect(201)).body;
      const campaignId = await live();
      await edit(draft.id, { name: 'Tết 2027', endsAt: at(48) }).expect(200);
      // No code asked since 2026-12-22 (Khánh): the edit is checked for what it is.
      await edit(campaignId, { multiplierBps: 30_000 }).expect(409);
      // A Business Developer gets the route's own refusal.
      expect((await edit(campaignId, { name: 'x' }, 'developer').expect(403)).body.message).toMatch(/Only an Owner/);
      // The store's own labels too: no code, and the Owner's alone.
      await edit(campaignId, { metadata: { a: 'b' } }, 'developer').expect(403);
      expect((await edit(campaignId, { metadata: { a: 'b' } }).expect(200)).body.metadata).toEqual({ a: 'b' });
      expect((await edit(campaignId, { autoApply: true }).expect(200)).body.autoApply).toBe(true);
    });

    it('refuses to edit an approved campaign whose window is over, before the sweep ends it', async () => {
      const campaignId = await live();
      await ctx.db
        .update(schema.campaigns)
        .set({ startsAt: new Date(Date.now() - 7_200_000), endsAt: new Date(Date.now() - 60_000) })
        .where(eq(schema.campaigns.id, campaignId));
      expect((await edit(campaignId, { endsAt: at(48) }).expect(409)).body.message).toMatch(/already ended/);
      const [stored] = await ctx.db.select().from(schema.campaigns).where(eq(schema.campaigns.id, campaignId));
      expect(stored.endsAt.getTime()).toBeLessThan(Date.now());
    });
  });

  describe('auto-apply', () => {
    const txOf = async (id: string) =>
      (await ctx.db.select().from(schema.loyaltyTransactions).where(eq(schema.loyaltyTransactions.id, id)))[0];

    it('boosts an earn that names no campaign with the best live auto-applied one, and replays it', async () => {
      // Not auto-applied, so an earn naming none is not boosted by it.
      await live();
      expect((await earn({ idempotencyKey: 'plain' }).expect(201)).body.estimatedPoints).toBe(1000);

      const best = await live({ name: '3x', multiplierBps: 30_000, autoApply: true });
      await live({ name: '1.5x', multiplierBps: 15_000, autoApply: true });
      const res = (await earn({ idempotencyKey: 'auto' }).expect(201)).body;
      expect(res.estimatedPoints).toBe(3000);
      expect(await txOf(res.transactionId)).toMatchObject({ campaignId: best, campaignAutoApplied: true });
      const [command] = await ctx.db
        .select()
        .from(schema.operations)
        .where(eq(schema.operations.idempotencyKey, 'auto'));
      expect(command.payload).toMatchObject({ multiplierBps: 30_000, campaignId: best });
      const [event] = await ctx.db
        .select()
        .from(schema.organizationEvents)
        .where(eq(schema.organizationEvents.type, 'credits.earned'))
        .orderBy(desc(schema.organizationEvents.sequence))
        .limit(1);
      expect(event.payload).toMatchObject({ campaignId: best, campaignAutoApplied: true });

      // A retry names no campaign either: the same earn, not a conflict.
      const again = (await earn({ idempotencyKey: 'auto' }).expect(201)).body;
      expect(again.transactionId).toBe(res.transactionId);
      // Naming one under the same key is another request.
      await earn({ idempotencyKey: 'auto', campaignId: best }).expect(409);

      // An earn that names a campaign gets that one, not the best auto-applied one.
      const named = await live({ name: '2x named' });
      const chosen = (await earn({ idempotencyKey: 'named', campaignId: named }).expect(201)).body;
      expect(chosen.estimatedPoints).toBe(2000);
      expect(await txOf(chosen.transactionId)).toMatchObject({ campaignId: named, campaignAutoApplied: false });

      const history = (
        await ctx.http().get('/v1/credits/transactions').query({ campaignId: best }).set(key).expect(200)
      ).body.items;
      expect(history).toEqual([expect.objectContaining({ id: res.transactionId, campaignAutoApplied: true })]);
    });

    it('stops once the Owner turns it off, pauses it or it ends', async () => {
      const campaignId = await live({ autoApply: true });
      expect((await earn({ idempotencyKey: 'on' }).expect(201)).body.estimatedPoints).toBe(2000);
      await ctx.http().patch(`${path()}/${campaignId}`).set(as('owner')).send({ autoApply: false }).expect(200);
      expect((await earn({ idempotencyKey: 'off' }).expect(201)).body.estimatedPoints).toBe(1000);
      await ctx.http().patch(`${path()}/${campaignId}`).set(as('owner')).send({ autoApply: true }).expect(200);
      await act(campaignId, 'pause').expect(201);
      expect((await earn({ idempotencyKey: 'paused' }).expect(201)).body.estimatedPoints).toBe(1000);
      // A DRAFT set to apply on its own boosts nothing until approved.
      await create({ name: 'Draft', startsAt: at(0), endsAt: at(48), multiplierBps: 50_000, autoApply: true }).expect(
        201,
      );
      expect((await earn({ idempotencyKey: 'draft' }).expect(201)).body.estimatedPoints).toBe(1000);
    });

    it('refuses auto-apply without a multiplier', async () => {
      expect(
        (await create({ name: 'Vouchers', startsAt: at(1), endsAt: at(24), autoApply: true }).expect(400)).body.message,
      ).toMatch(/Only a campaign with a multiplier/);
    });
  });

  describe('voucher links', () => {
    const vouchersPath = (id: string, action: 'add' | 'remove') => `${path()}/${id}/vouchers/${action}`;
    const link = (id: string, action: 'add' | 'remove', voucherIds: string[], actor: Actor = 'developer') =>
      ctx.http().post(vouchersPath(id, action)).set(as(actor)).send({ voucherIds });
    const draftVoucher = async (code: string, extra: Record<string, unknown> = {}) =>
      (
        await ctx
          .http()
          .post('/v1/rewards/vouchers')
          .set(key)
          .send({ ...voucher(code), status: 'DRAFT', ...extra })
          .expect(201)
      ).body.id as string;
    const campaignOf = async (id: string) =>
      (await ctx.db.select().from(schema.vouchers).where(eq(schema.vouchers.id, id)))[0].campaignId;

    it('adds existing vouchers, moves them to another campaign and takes them out, all audited', async () => {
      const first = (await create({ name: 'Tết', startsAt: at(1), endsAt: at(200) }).expect(201)).body.id;
      const second = (await create({ name: 'Summer', startsAt: at(1), endsAt: at(200) }).expect(201)).body.id;
      const a = await draftVoucher('A');
      const b = await draftVoucher('B');

      const added = (await link(first, 'add', [a, b]).expect(201)).body;
      expect(added.vouchers.map((v: { code: string }) => v.code)).toEqual(['A', 'B']);
      // Adding again changes nothing.
      await link(first, 'add', [a]).expect(201);

      const moved = (await link(second, 'add', [b]).expect(201)).body;
      expect(moved.vouchers.map((v: { code: string }) => v.code)).toEqual(['B']);
      expect(await campaignOf(a)).toBe(first);
      expect(await campaignOf(b)).toBe(second);

      expect((await link(first, 'remove', [a, b]).expect(409)).body.message).toMatch(/Not in this campaign: B/);
      expect(await campaignOf(a)).toBe(first);
      const removed = (await link(second, 'remove', [b]).expect(201)).body;
      expect(removed.vouchers).toEqual([]);
      expect(await campaignOf(b)).toBeNull();

      const audit = await ctx.db
        .select()
        .from(schema.auditLog)
        .where(eq(schema.auditLog.action, 'voucher.campaign_changed'));
      expect(audit.map((row) => [row.targetId, row.changes])).toEqual(
        expect.arrayContaining([
          [a, { campaignId: { from: null, to: first } }],
          [b, { campaignId: { from: null, to: first } }],
          [b, { campaignId: { from: first, to: second } }],
          [b, { campaignId: { from: second, to: null } }],
        ]),
      );
      expect(audit).toHaveLength(4);
    });

    it('refuses a closed campaign, an archived voucher, another organization’s, and bad input', async () => {
      const open = (await create({ name: 'Tết', startsAt: at(1), endsAt: at(200) }).expect(201)).body.id;
      const voucherId = await draftVoucher('A');
      for (const body of [{}, { voucherIds: [] }, { voucherIds: ['nope'] }, { voucherIds: [voucherId, voucherId] }]) {
        await ctx.http().post(vouchersPath(open, 'add')).set(as('developer')).send(body).expect(400);
      }
      await link(open, 'add', [voucherId], 'outsider').expect(403);
      await link(open, 'add', ['7c9e6679-7425-40de-944b-e07fc1f90ae7']).expect(404);
      await link('7c9e6679-7425-40de-944b-e07fc1f90ae7', 'add', [voucherId]).expect(404);

      const ended = await live();
      await act(ended, 'end').expect(201);
      expect((await link(ended, 'add', [voucherId]).expect(409)).body.message).toMatch(/takes no new vouchers/);

      await ctx.db.update(schema.vouchers).set({ status: 'ARCHIVED' }).where(eq(schema.vouchers.id, voucherId));
      expect((await link(open, 'add', [voucherId]).expect(409)).body.message).toMatch(/expired or archived voucher.*A/);
      expect(await campaignOf(voucherId)).toBeNull();
    });

    it('keeps a closed campaign’s vouchers: none taken out or moved away, so none can go live again', async () => {
      const open = (await create({ name: 'Summer', startsAt: at(1), endsAt: at(200) }).expect(201)).body.id;
      const ended = await live();
      const a = await draftVoucher('A', { campaignId: ended });
      const b = await draftVoucher('B');
      await act(ended, 'end').expect(201);
      expect((await link(ended, 'remove', [a]).expect(409)).body.message).toMatch(/closed campaign keeps its vouchers/);
      expect((await link(open, 'add', [b, a]).expect(409)).body.message).toMatch(/can't move: A/);
      expect(await campaignOf(a)).toBe(ended);
      expect(await campaignOf(b)).toBeNull();

      // Over but not yet swept is closed too.
      const over = await live({ name: 'Over' });
      const c = await draftVoucher('C', { campaignId: over });
      await ctx.db
        .update(schema.campaigns)
        .set({ startsAt: new Date(Date.now() - 7_200_000), endsAt: new Date(Date.now() - 60_000) })
        .where(eq(schema.campaigns.id, over));
      await link(over, 'remove', [c]).expect(409);
      await link(open, 'add', [c]).expect(409);
      expect(await campaignOf(c)).toBe(over);
    });

    it('keeps past campaign figures where the copies were claimed when a voucher moves', async () => {
      const rewards = ctx.app.get(RewardsRepository);
      const first = await live({ name: 'Tết' });
      const second = await live({ name: 'Summer' });
      await setOwnership(ctx.db, memberId, { suiCreditAccountId: '0xaccount' });
      const created = await rewards.createVoucher({
        organizationId: orgId,
        code: 'GIFT',
        title: 'Gift',
        discountType: 'FREE_ITEM',
        pointsCost: 0,
        campaignId: first,
      });
      await rewards.markVoucherPublished(created.id, `0xterms-${created.id}`);
      const claimed = await rewards.claimVoucher(orgId, created.id, memberId, 'gift-1', { grant: true });
      const [copy] = await ctx.db
        .select()
        .from(schema.voucherOwnerships)
        .where(eq(schema.voucherOwnerships.voucherId, created.id));
      expect(copy).toMatchObject({ id: claimed.voucherOwnershipId, campaignId: first });

      const figures = async () =>
        Object.fromEntries(
          (
            await ctx.app.get(ProgramAnalyticsRepository).campaignFigures(ctx.db, orgId, {
              from: new Date(Date.now() - 86_400_000),
              to: new Date(Date.now() + 86_400_000),
            })
          ).map((row) => [row.campaignId, row.vouchersClaimed]),
        );
      expect(await figures()).toMatchObject({ [first]: 1, [second]: 0 });
      await link(second, 'add', [created.id], 'owner').expect(201);
      // The copy stays counted in the campaign it was claimed in.
      expect(await figures()).toMatchObject({ [first]: 1, [second]: 0 });
    });
  });
});
