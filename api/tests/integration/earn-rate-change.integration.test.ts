import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { EarnRateChangeProcessor } from '#domain/organizations/earn-rate-change.processor.js';
import { ProgramsService } from '#domain/programs/programs.service.js';
import type { ProgramAdminClient } from '#infra/clients/sui/program-admin.client.js';
import { OperationsRepository } from '#infra/db/repositories/operations.repository.js';
import {
  ORGANIZATION_EARN_RATE_CHANGE_COMMAND,
  OrganizationsRepository,
} from '#infra/db/repositories/organizations.repository.js';
import { ProgramsRepository } from '#infra/db/repositories/programs.repository.js';
import { OWNER_CONFIRMED_REASON } from '#infra/db/repositories/governance.repository.js';
import { stub } from '../helpers/stub.js';
import { createTestApp } from './support/app.js';
import { eventsOfType, resetDb, schema, seedOrganization, seedProgram } from './support/db.js';

/**
 * OCT-341: the Owner asks and the worker rotates the policy. Since OCT-407 the Owner confirms by typing
 * the organization's slug and no System Admin decides.
 */
describe('earn-rate change requests', () => {
  let ctx: Awaited<ReturnType<typeof createTestApp>>;
  let orgId: string;
  let slug: string;
  let ids: Record<string, string>;
  const session = (actor: string) => `Bearer ${actor}`;
  const earnRateOperations = () =>
    ctx.db
      .select()
      .from(schema.operations)
      .where(eq(schema.operations.commandType, ORGANIZATION_EARN_RATE_CHANGE_COMMAND));
  const program = async () =>
    (await ctx.db.query.programs.findFirst({ where: eq(schema.programs.organizationId, orgId) }))!;
  /** `null` sends no confirmation at all. */
  const propose = (payload: unknown, actor = 'owner', confirmation: unknown = slug) =>
    ctx
      .http()
      .post(`/v1/console/organizations/${orgId}/change-requests`)
      .set('Authorization', session(actor))
      .send({
        requestType: 'UPDATE_EARN_RATE',
        payload,
        reason: 'Matching a competitor',
        confirmation: confirmation ?? undefined,
      });
  const decide = (id: string, decision = 'approve', actor = 'admin') =>
    ctx
      .http()
      .post(`/v1/platform/change-requests/${id}/${decision}`)
      .set('Authorization', session(actor))
      .send({ reason: 'Reviewed' });
  const processor = (rotatePolicy: ProgramAdminClient['rotatePolicy']) =>
    new EarnRateChangeProcessor(
      ctx.app.get(OrganizationsRepository, { strict: false }),
      new ProgramsService(new ProgramsRepository(ctx.db), stub<ProgramAdminClient>({ rotatePolicy })),
    );
  const claim = async () =>
    (await new OperationsRepository(ctx.db).claimNextPending([ORGANIZATION_EARN_RATE_CHANGE_COMMAND]))[0];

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
    await seedProgram(ctx.db, orgId);
    for (const actor of ['owner', 'developer', 'admin']) {
      ids[actor] = (await ctx.http().post('/v1/console/auth/google').send({ idToken: actor })).body.user.id;
      if (actor !== 'admin')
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

  it('validates the proposal: range, fields, Owner only, a real change, the typed slug', async () => {
    await propose({ earnBps: -1 }).expect(400);
    await propose({ earnBps: 10001 }).expect(400);
    await propose({ earnBps: 1.5 }).expect(400);
    await propose({ earnBps: 200, amount: 5 }).expect(400);
    await propose({ earnBps: 200 }, 'developer').expect(403);
    await ctx
      .http()
      .post(`/v1/platform/organizations/${orgId}/change-requests`)
      .set('Authorization', session('admin'))
      .send({ requestType: 'UPDATE_EARN_RATE', payload: { earnBps: 200 }, reason: 'On their behalf' })
      .expect(403);
    await propose({ earnBps: 100 }).expect(400); // the seeded rate already
    for (const confirmation of [null, '', slug.toUpperCase(), ` ${slug}`, 'another-org'])
      expect((await propose({ earnBps: 200 }, 'owner', confirmation).expect(400)).body.message).toContain('slug');
    await propose({ earnBps: 200 }, 'owner', 42).expect(400);
    expect(await earnRateOperations()).toEqual([]);
    expect(await ctx.db.select().from(schema.organizationChangeRequests)).toEqual([]);
  });

  it('refuses a proposal without an active program', async () => {
    await ctx.db.delete(schema.programs).where(eq(schema.programs.organizationId, orgId));
    await propose({ earnBps: 200 }).expect(409);
  });

  it('applies on submission once confirmed, then the worker rotates the policy in place', async () => {
    const request = await propose({ earnBps: 250 }).expect(201);
    expect(request.body).toMatchObject({
      requestType: 'UPDATE_EARN_RATE',
      status: 'APPROVED',
      reviewedById: null,
      reason: OWNER_CONFIRMED_REASON,
      payload: {
        earnBps: 250,
        expectedPolicyVersion: 1,
        previousEarnBps: 100,
        requestedReason: 'Matching a competitor',
      },
    });
    expect(request.body.payload).not.toHaveProperty('confirmation');
    // The Owner is the actor of both steps: no System Admin took part.
    expect(
      (await ctx.db.select().from(schema.auditLog).where(eq(schema.auditLog.targetId, request.body.id))).map(
        ({ action, actorId }) => ({ action, actorId }),
      ),
    ).toEqual([
      { action: 'change_request.proposed', actorId: ids.owner },
      { action: 'change_request.approved', actorId: ids.owner },
    ]);
    // Nobody decides it, so nothing is left for a System Admin.
    await decide(request.body.id).expect(409);
    const own = await ctx
      .http()
      .get(`/v1/console/organizations/${orgId}/change-requests`)
      .set('Authorization', session('owner'))
      .expect(200);
    expect(own.body.items).toMatchObject([
      { id: request.body.id, appliedWithoutReview: true, reviewReason: OWNER_CONFIRMED_REASON },
    ]);
    expect(await earnRateOperations()).toMatchObject([
      {
        tenantId: orgId,
        status: 'PENDING',
        payload: { earnBps: 250, fromPolicyVersion: 1, previousEarnBps: 100, changeRequestId: request.body.id },
      },
    ]);
    // Nothing changes before the worker runs: the effect is never applied inline.
    expect(await program()).toMatchObject({ earnBps: 100, policyVersion: 1 });

    const before = await program();
    const rotatePolicy = vi.fn(async () => ({ policyVersionId: '0xpolicy-v2' }));
    await processor(rotatePolicy).process(await claim());
    expect(rotatePolicy).toHaveBeenCalledWith({
      adminCapId: before.adminCapId,
      programId: before.programControlId,
      version: 2,
      earnBps: 250,
      expiryMs: Number(before.expiryMs),
    });
    expect(await earnRateOperations()).toMatchObject([{ status: 'SUBMITTED' }]);
    expect(await program()).toMatchObject({
      id: before.id,
      earnBps: 250,
      policyVersion: 2,
      policyVersionId: '0xpolicy-v2',
      issuerCapId: before.issuerCapId,
    });
    expect((await eventsOfType(ctx.db, 'program.earn_rate.changed')).map((event) => event.payload)).toEqual([
      { changeRequestId: request.body.id, earnBps: 250, previousEarnBps: 100, policyVersion: 2 },
    ]);
    // The next change starts from the rotated policy.
    await propose({ earnBps: 300 }).expect(201);
  });

  it('runs one at a time, never retries an unknown outcome, and records nothing when refused', async () => {
    await propose({ earnBps: 250 }).expect(201);
    // A second click while the first is queued.
    expect((await propose({ earnBps: 250 }).expect(409)).body.message).toContain('still being applied');
    await processor(async () => {
      throw new Error('connection lost');
    }).process(await claim());
    expect(await earnRateOperations()).toMatchObject([{ status: 'UNKNOWN' }]);
    expect((await eventsOfType(ctx.db, 'program.earn_rate.failed')).map((event) => event.payload)).toMatchObject([
      { changeRequestId: expect.any(String), earnBps: 250, outcome: 'UNKNOWN' },
    ]);
    expect(await claim()).toBeUndefined();
    expect(await program()).toMatchObject({ earnBps: 100, policyVersion: 1 });

    await propose({ earnBps: 300 }).expect(409);
    expect(await earnRateOperations()).toHaveLength(1);
    expect(await ctx.db.select().from(schema.organizationChangeRequests)).toHaveLength(1);
  });

  it('still lets a System Admin decide a change proposed before it applied without review', async () => {
    const [pending] = await ctx.db
      .insert(schema.organizationChangeRequests)
      .values({
        organizationId: orgId,
        requestedById: ids.owner,
        requestType: 'UPDATE_EARN_RATE',
        reason: 'Matching a competitor',
        payload: { earnBps: 250, expectedPolicyVersion: 1, previousEarnBps: 100, expectedStatus: 'ACTIVE' },
      })
      .returning();
    // It holds the next one, as any open earn-rate request did.
    expect((await propose({ earnBps: 300 }).expect(409)).body.message).toContain('waiting for review');
    await decide(pending.id, 'approve', 'owner').expect(403);
    await decide(pending.id).expect(201);
    const own = await ctx
      .http()
      .get(`/v1/console/organizations/${orgId}/change-requests`)
      .set('Authorization', session('owner'))
      .expect(200);
    expect(own.body.items).toMatchObject([{ id: pending.id, status: 'APPROVED', appliedWithoutReview: false }]);
    expect(await earnRateOperations()).toMatchObject([{ payload: { earnBps: 250, changeRequestId: pending.id } }]);
  });

  it('fails without touching the chain when the program is gone or the command is stale', async () => {
    const request = await propose({ earnBps: 250 }).expect(201);
    const job = await claim();
    await ctx.db.update(schema.programs).set({ policyVersion: 5 }).where(eq(schema.programs.organizationId, orgId));
    const rotatePolicy = vi.fn(async () => ({ policyVersionId: '0xnever' }));
    await processor(rotatePolicy).process(job);
    expect(rotatePolicy).not.toHaveBeenCalled();
    expect(await earnRateOperations()).toMatchObject([{ status: 'FAILED' }]);
    expect((await eventsOfType(ctx.db, 'program.earn_rate.failed')).map((event) => event.payload)).toMatchObject([
      { changeRequestId: request.body.id, earnBps: 250, outcome: 'FAILED', reason: expect.stringContaining('stale') },
    ]);

    await ctx.db.update(schema.programs).set({ policyVersion: 1 }).where(eq(schema.programs.organizationId, orgId));
    await propose({ earnBps: 400 }).expect(201);
    const gone = await claim();
    await ctx.db.delete(schema.programs).where(eq(schema.programs.organizationId, orgId));
    await processor(rotatePolicy).process(gone);
    expect(rotatePolicy).not.toHaveBeenCalled();
    expect((await earnRateOperations()).find((op) => op.id === gone.id)?.status).toBe('FAILED');
  });
});
