import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { desc, eq } from 'drizzle-orm';
import type { Redis } from 'ioredis';
import { REDIS_CLIENT } from '#infra/cache/redis.provider.js';
import { MONTH_MS } from '@octap/contracts';
import { createTestApp } from './support/app.js';
import { eventsOfType, resetDb, schema, seedOrganization, seedLicensePlans, testNationalId } from './support/db.js';
import {
  OrganizationsRepository,
  ORGANIZATION_PROVISION_COMMAND,
} from '#infra/db/repositories/organizations.repository.js';
import { OperationsRepository } from '#infra/db/repositories/operations.repository.js';
import { OWNER_CONFIRMED_REASON } from '#infra/db/repositories/governance.repository.js';
import { ProgramsRepository } from '#infra/db/repositories/programs.repository.js';
import { ProgramsService } from '#domain/programs/programs.service.js';
import { OrganizationProvisioningProcessor } from '#domain/organizations/provisioning.processor.js';
import { OrganizationProvisioningWorker } from '#domain/organizations/provisioning.worker.js';
import type { BudgetTopUpProcessor } from '#domain/organizations/budget-top-up.processor.js';
import type { EarnRateChangeProcessor } from '#domain/organizations/earn-rate-change.processor.js';
import { stub } from '../helpers/stub.js';
import type { ProgramAdminClient } from '#infra/clients/sui/program-admin.client.js';
import type { SuiClientService } from '#infra/clients/sui/sui.client.js';

describe('organization management and program set-up through change requests', () => {
  let ctx: Awaited<ReturnType<typeof createTestApp>>;
  let ids: Record<string, string>;
  let orgId: string;
  const terms = { earnBps: 100, expiryDays: 365, totalBudget: 10000 };
  const auth = (actor = 'admin') => `Bearer ${actor}`;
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
    vi.stubEnv('ORG_SLUG_ENTRY_ENABLED', 'true');
    await resetDb(ctx.db);
    // Approving an organization grants the trial, so the catalogue needs one (OCT-329).
    await seedLicensePlans(ctx.db);
    ids = {};
    for (const actor of ['owner', 'developer', 'admin', 'admin2'])
      ids[actor] = (await ctx.http().post('/v1/console/auth/google').send({ idToken: actor })).body.user.id;
    await ctx.db
      .update(schema.systemUsers)
      .set({ systemRole: 'SYSTEM_ADMIN' })
      .where(eq(schema.systemUsers.id, ids.admin));
    await ctx.db
      .update(schema.systemUsers)
      .set({ systemRole: 'SYSTEM_ADMIN' })
      .where(eq(schema.systemUsers.id, ids.admin2));
    orgId = (await seedOrganization(ctx.db, { name: 'Existing Tenant', slug: 'existing-tenant' })).id;
    await ctx.db.insert(schema.organizationMemberships).values([
      { organizationId: orgId, systemUserId: ids.owner, role: 'OWNER' },
      { organizationId: orgId, systemUserId: ids.developer, role: 'BUSINESS_DEVELOPER' },
    ]);
  });
  /** Slugs of the organizations made in a test, for the Owner's confirmation; the default one's is fixed. */
  const slugs = new Map<string, string>();
  /** The Owner sets the program up, typing the organization's slug: it applies without review. */
  const propose = (
    payload: object = terms,
    actor = 'owner',
    org = orgId,
    confirmation: string | null = slugs.get(org) ?? 'existing-tenant',
  ) =>
    ctx
      .http()
      .post(`/v1/console/organizations/${org}/change-requests`)
      .set('Authorization', auth(actor))
      .send({
        requestType: 'PROVISION_PROGRAM',
        payload,
        reason: 'Launching our loyalty program',
        ...(confirmation === null ? {} : { confirmation }),
      });
  /** A set-up sent before set-ups applied at once: it still waits for a System Admin. */
  const pending = async (payload: object = terms, org = orgId) =>
    (
      await ctx.db
        .insert(schema.organizationChangeRequests)
        .values({
          organizationId: org,
          requestedById: ids.owner,
          requestType: 'PROVISION_PROGRAM',
          payload: { ...payload, expectedStatus: 'ACTIVE', requestedReason: 'Launching our loyalty program' },
          reason: 'Launching our loyalty program',
        })
        .returning()
    )[0].id;
  const decide = (id: string, decision = 'approve', actor = 'admin') =>
    ctx
      .http()
      .post(`/v1/platform/change-requests/${id}/${decision}`)
      .set('Authorization', auth(actor))
      .send({ reason: 'Terms reviewed' });
  /** The Owner sets up `terms`: it applies at once, and one provisioning command is queued. */
  const approved = async (org = orgId) => {
    const request = await propose(terms, 'owner', org).expect(201);
    return request.body.id as string;
  };
  const claim = () => new OperationsRepository(ctx.db).claimNextPending([ORGANIZATION_PROVISION_COMMAND]);
  const operation = async (id: string) =>
    (await ctx.db.query.operations.findFirst({ where: eq(schema.operations.id, id) }))!;
  const payloads = async (type: string) => (await eventsOfType(ctx.db, type)).map((event) => event.payload);
  const create = (overrides = {}) =>
    ctx
      .http()
      .post('/v1/platform/organizations')
      .set('Authorization', auth())
      .send({
        ownerUserId: ids.owner,
        name: 'Second Tenant',
        slug: 'second-tenant',
        organizationType: 'INDIVIDUAL_HOUSEHOLD',
        nationalId: testNationalId(),
        website: 'https://shop.example/',
        termsUrl: 'https://shop.example/terms',
        description: 'A shop that sells things',
        representativeName: 'Owner Person',
        ...overrides,
      });
  function processor(
    provision = vi.fn(async () => ({
      programId: '0xprogram',
      adminCapId: '0xadmin',
      policyVersionId: '0xpolicy',
      issuerCapId: '0xissuer',
      operationShardIds: ['0xop'],
      budgetShardIds: ['0xbudget'],
    })),
    issuer = vi.fn(async () => '0xrecipient'),
  ) {
    return {
      provision,
      issuer,
      service: new OrganizationProvisioningProcessor(
        new OrganizationsRepository(ctx.db),
        new ProgramsService(new ProgramsRepository(ctx.db), {
          provisionProgram: provision,
        } as unknown as ProgramAdminClient),
        new ProgramsRepository(ctx.db),
        { issuerAddress: issuer } as unknown as SuiClientService,
      ),
    };
  }
  it('creates an admin-attributed application and approves the explicitly selected initial Owner', async () => {
    const request = await create().expect(201);
    const pending = await ctx
      .http()
      .get('/v1/platform/organizations?status=PENDING_APPROVAL&q=Second')
      .set('Authorization', auth())
      .expect(200);
    expect(pending.body.items).toHaveLength(1);
    const id = pending.body.items[0].id;
    await ctx.http().get('/v1/organizations/resolve/second-tenant').expect(404);
    await ctx
      .http()
      .post(`/v1/platform/change-requests/${request.body.id}/approve`)
      .set('Authorization', auth())
      .send({ reason: 'Verified application' })
      .expect(201);
    const owner = await ctx.http().get('/v1/console/me').set('Authorization', auth('owner')).expect(200);
    expect(owner.body.organizations.map((org: { organizationId: string }) => org.organizationId)).toContain(id);
    expect((await ctx.http().get('/v1/console/me').set('Authorization', auth())).body.organizations).toEqual([]);
    const record = await ctx.db.query.organizationChangeRequests.findFirst({
      where: eq(schema.organizationChangeRequests.id, request.body.id),
    });
    expect(record?.requestedById).toBe(ids.admin);
    for (const path of ['/v1/platform/organization-requests', '/v1/platform/change-requests']) {
      const response = await ctx.http().get(path).set('Authorization', auth()).expect(200);
      const items = Array.isArray(response.body) ? response.body : response.body.items;
      expect(items.find((row: { id: string }) => row.id === request.body.id)).toMatchObject({
        initialOwnerName: 'owner',
        initialOwnerEmail: 'owner@example.com',
      });
    }
    const resolution = await ctx.http().get('/v1/organizations/resolve/second-tenant').expect(200);
    expect(Object.keys(resolution.body).sort()).toEqual(['name', 'organizationId', 'slug']);
    await create().expect(409);
    const page = await ctx.http().get('/v1/platform/organizations?limit=1').set('Authorization', auth()).expect(200);
    expect(page.body.items).toHaveLength(1);
    expect(page.body.nextCursor).toBeTruthy();
    await ctx
      .http()
      .get(`/v1/platform/organizations?cursor=${page.body.nextCursor}`)
      .set('Authorization', auth())
      .expect(200);
    const detail = await ctx.http().get(`/v1/platform/organizations/${id}`).set('Authorization', auth()).expect(200);
    expect(detail.body).toMatchObject({ program: null, provisioning: null });
  });
  it('sets up two independent organizations entirely through requests and the worker', async () => {
    const newIds: string[] = [];
    for (const slug of ['tenant-first', 'tenant-second']) {
      const request = await create({ slug, name: slug }).expect(201);
      await decide(request.body.id).expect(201);
      const resolved = await ctx.http().get(`/v1/organizations/resolve/${slug}`).expect(200);
      newIds.push(resolved.body.organizationId);
      slugs.set(resolved.body.organizationId, slug);
      await approved(resolved.body.organizationId);
    }
    let sequence = 0;
    const worker = processor(
      vi.fn(async () => {
        sequence++;
        return {
          programId: `0xprogram${sequence}`,
          adminCapId: `0xadmin${sequence}`,
          policyVersionId: `0xpolicy${sequence}`,
          issuerCapId: `0xissuer${sequence}`,
          operationShardIds: [`0xop${sequence}`],
          budgetShardIds: [`0xbudget${sequence}`],
        };
      }),
    );
    for (const job of await claim()) await worker.service.process(job);
    const [first, second] = await Promise.all(
      newIds.map((id) => ctx.http().get(`/v1/platform/organizations/${id}`).set('Authorization', auth()).expect(200)),
    );
    expect(first.body.programStatus).toBe('ACTIVE');
    expect(second.body.programStatus).toBe('ACTIVE');
    expect(first.body.programControlId).not.toBe(second.body.programControlId);
  });
  it('lets only the Owner propose program terms, and validates them', async () => {
    // The direct System Admin route is gone: the merchant chooses its terms.
    await ctx
      .http()
      .post(`/v1/platform/organizations/${orgId}/provision`)
      .set('Authorization', auth())
      .send({ ...terms, shardCount: 1, idempotencyKey: 'provision-first' })
      .expect(404);
    await ctx
      .http()
      .post(`/v1/platform/organizations/${orgId}/change-requests`)
      .set('Authorization', auth())
      .send({ requestType: 'PROVISION_PROGRAM', payload: terms, reason: 'On their behalf' })
      .expect(403);
    await propose(terms, 'developer').expect(403);
    await propose(terms, 'admin').expect(403);
    for (const bad of [
      { ...terms, shardCount: 2 },
      { ...terms, issuerRecipient: '0xattacker' },
      { ...terms, earnBps: 10001 },
      { ...terms, earnBps: -1 },
      // 0% gives members nothing; above 50% is a discount, most likely a typo.
      { ...terms, earnBps: 0 },
      { ...terms, earnBps: 5001 },
      { ...terms, expiryDays: 0 },
      { ...terms, expiryDays: 29 },
      { ...terms, expiryDays: 3651 },
      // Older consoles' days count as the nearest whole months, through the same bands: 30 days is
      // 1 month (refused), 180 days is 6 months (needs a reason), 1200 days is 39 months (refused).
      { ...terms, expiryDays: 30 },
      { ...terms, expiryDays: 180 },
      { ...terms, expiryDays: 1200 },
      { ...terms, expiryDays: 365.5 },
      { ...terms, expiryDays: undefined, expiryMonths: 5 },
      { ...terms, expiryDays: undefined, expiryMonths: 37 },
      { ...terms, noticeDays: 29 },
      { ...terms, noticeDays: 91 },
      { ...terms, noticeDays: 30.5 },
      { ...terms, expiryMonths: 12 },
      { ...terms, pointValueVnd: 0 },
      { ...terms, pointValueVnd: 1.5 },
      { ...terms, expectedMonthlySales: 0 },
      // Above 10% needs the Owner's reason for that flag, and only for a flag the numbers raise.
      { ...terms, earnBps: 2000 },
      { ...terms, earnBps: 2000, flagReasons: { EARN_RATE_HIGH: '' } },
      { ...terms, flagReasons: { EARN_RATE_HIGH: 'Launch promotion' } },
      { ...terms, totalBudget: 0 },
      { ...terms, totalBudget: 1.5 },
      { ...terms, budgetCap: 0 },
      { ...terms, budgetCap: 1.5 },
      // A cap below the initial budget would be broken from the start.
      { ...terms, budgetCap: 9999 },
      { earnBps: 100, expiryDays: 365 },
    ])
      await propose(bad).expect(400);
    expect(await ctx.db.select().from(schema.organizationChangeRequests)).toEqual([]);
  });
  it("counts an older console's expiryDays as whole months, through the same bands", async () => {
    await propose({ ...terms, expiryDays: 180, flagReasons: { POINT_EXPIRY_SHORT: 'Seasonal shop' } }).expect(201);
    const [request] = await ctx.db.select().from(schema.organizationChangeRequests);
    expect(request.payload).toMatchObject({ expiryDays: 180 });
  });
  it('enforces platform permissions and exposes only Google-bound owner choices', async () => {
    await ctx.http().get('/v1/platform/organizations').set('Authorization', auth('owner')).expect(403);
    await ctx.http().get('/v1/platform/owner-candidates?q=owner').set('Authorization', auth('owner')).expect(403);
    const owners = await ctx
      .http()
      .get('/v1/platform/owner-candidates?q=owner')
      .set('Authorization', auth())
      .expect(200);
    expect(owners.body[0]).toEqual({ id: ids.owner, email: 'owner@example.com', fullName: 'owner' });
    await ctx.http().get('/v1/platform/owner-candidates?q=x').set('Authorization', auth()).expect(400);
    const [legacy] = await ctx.db
      .insert(schema.systemUsers)
      .values({ email: 'legacy@example.com', fullName: 'Legacy' })
      .returning();
    await create({ ownerUserId: legacy.id }).expect(400);
    await create({ ownerUserId: 'bad' }).expect(400);
    for (const query of ['limit=0', 'status=BAD', 'cursor=bad', `q=${'x'.repeat(161)}`])
      await ctx.http().get(`/v1/platform/organizations?${query}`).set('Authorization', auth()).expect(400);
    await ctx
      .http()
      .get('/v1/platform/organizations/00000000-0000-4000-8000-000000000000')
      .set('Authorization', auth())
      .expect(404);
    // Normalized first (OCT-367): an uppercase slug is looked up, an impossible one refused.
    await ctx.http().get('/v1/organizations/resolve/BAD').expect(404);
    await ctx.http().get('/v1/organizations/resolve/a--b').expect(400);
  });
  it("applies the Owner's set-up at once once they type the slug, queues one command, and refuses a second", async () => {
    // It applies without review, so the Owner confirms it by typing the organization's slug.
    for (const confirmation of [null, 'existing', 'Existing-Tenant'])
      expect((await propose(terms, 'owner', orgId, confirmation).expect(400)).body.message).toContain('slug');
    expect(await ctx.db.select().from(schema.operations)).toEqual([]);

    const request = await propose().expect(201);
    expect(request.body).toMatchObject({
      requestType: 'PROVISION_PROGRAM',
      status: 'APPROVED',
      reason: OWNER_CONFIRMED_REASON,
      requestedById: ids.owner,
      reviewedById: null,
      payload: { ...terms, requestedReason: 'Launching our loyalty program' },
    });
    const [queued] = await ctx.db.select().from(schema.operations);
    expect(queued).toMatchObject({
      tenantId: orgId,
      commandType: ORGANIZATION_PROVISION_COMMAND,
      status: 'PENDING',
      idempotencyKey: `program-provision-${request.body.id}`,
      payload: { ...terms, changeRequestId: request.body.id },
    });
    const detail = await ctx.http().get(`/v1/platform/organizations/${orgId}`).set('Authorization', auth()).expect(200);
    expect(detail.body).toMatchObject({ program: null, provisioning: { status: 'PENDING', operationId: queued.id } });
    // A set-up still running blocks another, and there is nothing for a System Admin to decide.
    await propose({ ...terms, earnBps: 200 }).expect(409);
    await decide(request.body.id).expect(409);
  });
  it('still lets a System Admin decide a set-up sent before set-ups applied at once', async () => {
    const waiting = await pending();
    // It blocks another set-up until it is decided.
    expect((await propose().expect(409)).body.message).toContain('waiting');
    await decide(waiting, 'approve', 'owner').expect(403);
    // A rejection queues nothing; an approval queues one command.
    await decide(waiting, 'reject').expect(201);
    expect(await ctx.db.select().from(schema.operations)).toEqual([]);
    const accepted = await pending();
    await decide(accepted).expect(201);
    await decide(accepted).expect(409);
    expect(await ctx.db.select().from(schema.operations)).toMatchObject([
      { idempotencyKey: `program-provision-${accepted}`, status: 'PENDING' },
    ]);

    // A suspended organization's waiting set-up can't be approved.
    await ctx.db.delete(schema.operations);
    const stranded = await pending();
    await ctx.db.update(schema.organizations).set({ status: 'SUSPENDED' }).where(eq(schema.organizations.id, orgId));
    await decide(stranded).expect(409);
    expect(await ctx.db.select().from(schema.operations)).toEqual([]);
    await ctx.http().get('/v1/organizations/resolve/existing-tenant').expect(404);
  });
  it('refuses a set-up or an approval once a program exists, so nothing mints twice', async () => {
    const first = await pending();
    await ctx.db.insert(schema.programs).values({
      organizationId: orgId,
      policyVersion: 1,
      earnBps: 1,
      expiryMs: 86400000,
      shardCount: 1,
      totalBudget: 1,
      budgetCap: 1,
    });
    await decide(first).expect(409);
    await propose().expect(409);
    expect(await ctx.db.select().from(schema.operations)).toEqual([]);
  });
  it('provisions through the worker, shows the terms, and tells the Owner it is live', async () => {
    vi.stubEnv('PROGRAM_SHARD_COUNT', '2');
    const requestId = await approved();
    const worker = processor();
    const [job] = await claim();
    await worker.service.process(job);
    expect(worker.provision).toHaveBeenCalledOnce();
    expect(worker.provision).toHaveBeenCalledWith({
      earnBps: 100,
      // 365 days from an older console are 12 months.
      expiryMs: 12 * MONTH_MS,
      totalBudget: 10000,
      shardCount: 2,
      issuerRecipient: '0xrecipient',
    });
    // No cap asked for: it defaults to the initial budget, so every top-up first needs a cap raise.
    const program = {
      status: 'ACTIVE',
      earnBps: 100,
      pointValueVnd: 1,
      pendingPointValue: null,
      noticeDays: 30,
      expiryMonths: 12,
      expiryDays: null,
      initialBudget: 10000,
      budgetCap: 10000,
      policyVersion: 1,
    };
    const detail = await ctx.http().get(`/v1/platform/organizations/${orgId}`).set('Authorization', auth()).expect(200);
    expect(detail.body).toMatchObject({
      programStatus: 'ACTIVE',
      programControlId: '0xprogram',
      program,
      provisioning: { status: 'SUBMITTED' },
    });
    const list = await ctx.http().get('/v1/platform/organizations').set('Authorization', auth()).expect(200);
    expect(list.body.items.find((org: { id: string }) => org.id === orgId).program).toEqual(program);
    for (const actor of ['owner', 'developer']) {
      const own = await ctx
        .http()
        .get(`/v1/console/organizations/${orgId}`)
        .set('Authorization', auth(actor))
        .expect(200);
      expect(own.body.program).toEqual(program);
    }
    expect(await payloads('program.provisioned')).toEqual([
      {
        changeRequestId: requestId,
        earnBps: 100,
        pointValueVnd: 1,
        expiryMonths: 12,
        expiryDays: null,
        initialBudget: 10000,
      },
    ]);
    await propose().expect(409);
  });
  it('sets up a program in months (or never), at a point value, keeping the estimate on the request only', async () => {
    const request = await propose({
      earnBps: 1500,
      pointValueVnd: 1000,
      expiryMonths: 12,
      totalBudget: 10000,
      budgetCap: 100000,
      expectedMonthlySales: 100_000_000,
      // 15,000 points a month at this estimate: the budget lasts ≈ 20 days and the cap ≈ 200, no flag.
      flagReasons: { EARN_RATE_HIGH: 'Opening month: we give 15% back' },
    }).expect(201);
    expect(request.body.payload).toMatchObject({
      expectedMonthlySales: 100_000_000,
      flagReasons: { EARN_RATE_HIGH: 'Opening month: we give 15% back' },
    });
    const [job] = await claim();
    // The command carries the terms the chain and the program need, not the estimate or the reasons.
    expect(job.payload).not.toHaveProperty('expectedMonthlySales');
    expect(job.payload).not.toHaveProperty('flagReasons');
    const worker = processor();
    await worker.service.process(job);
    expect(worker.provision).toHaveBeenCalledWith(
      expect.objectContaining({ earnBps: 1500, expiryMs: 12 * 2_629_800_000 }),
    );
    // The point value is Core's alone: the chain is sent purchases in whole point-values instead.
    expect(worker.provision).toHaveBeenCalledWith(expect.not.objectContaining({ pointValueVnd: expect.anything() }));
    const own = await ctx.http().get(`/v1/console/organizations/${orgId}`).set('Authorization', auth('owner'));
    expect(own.body.program).toMatchObject({
      earnBps: 1500,
      pointValueVnd: 1000,
      expiryMonths: 12,
      expiryDays: null,
      noticeDays: 30, // the default
    });
  });
  it('sets up with the notice period the Owner chose, as version 1 of the rules', async () => {
    await propose({ ...terms, noticeDays: 90 }).expect(201);
    const [job] = await claim();
    expect(job.payload).toMatchObject({ noticeDays: 90 });
    await processor().service.process(job);
    const own = await ctx.http().get(`/v1/console/organizations/${orgId}`).set('Authorization', auth('owner'));
    expect(own.body.program).toMatchObject({ noticeDays: 90 });
    const rules = await ctx
      .http()
      .get(`/v1/console/organizations/${orgId}/program/rules`)
      .set('Authorization', auth('owner'))
      .expect(200);
    expect(rules.body.current).toMatchObject({ version: 1, change: 'SET_UP', noticeDays: 90 });
  });
  it('sets up points that never expire', async () => {
    await propose({ earnBps: 100, expiryMonths: null, totalBudget: 10000 }).expect(201);
    const [job] = await claim();
    expect(job.payload).toMatchObject({ expiryMonths: null });
    await processor().service.process(job);
    const own = await ctx.http().get(`/v1/console/organizations/${orgId}`).set('Authorization', auth('owner'));
    expect(own.body.program).toMatchObject({ expiryMonths: null, expiryDays: null });
  });
  it('keeps the budget cap the Owner chose at set-up, approved in the same decision', async () => {
    await propose({ ...terms, budgetCap: 50000 }).expect(201);
    const [job] = await claim();
    expect(job.payload).toMatchObject({ totalBudget: 10000, budgetCap: 50000 });
    await processor().service.process(job);
    const own = await ctx.http().get(`/v1/console/organizations/${orgId}`).set('Authorization', auth('owner'));
    expect(own.body.program).toMatchObject({ initialBudget: 10000, budgetCap: 50000 });
  });
  it('allows a new request after a pre-chain failure, but never retries an unknown chain outcome', async () => {
    const firstId = await approved();
    const [job] = await claim();
    const unavailable = processor(
      undefined,
      vi.fn(async () => {
        throw new Error('Missing signer');
      }),
    );
    await unavailable.service.process(job);
    expect(unavailable.provision).not.toHaveBeenCalled();
    expect((await operation(job.id)).status).toBe('FAILED');

    const secondId = await approved();
    const [retry] = await claim();
    const partial = processor(
      vi.fn(async () => {
        throw new Error('Network lost after a possible first chain stage');
      }),
    );
    await partial.service.process(retry);
    expect((await operation(retry.id)).status).toBe('UNKNOWN');
    expect(await payloads('program.provision.failed')).toMatchObject([
      { changeRequestId: firstId, outcome: 'FAILED', reason: expect.stringContaining('No chain provisioning') },
      { changeRequestId: secondId, outcome: 'UNKNOWN', reason: expect.stringContaining('reconciliation') },
    ]);
    await propose().expect(409);
    expect(await claim()).toEqual([]);
    expect(await ctx.db.select().from(schema.programs)).toEqual([]);
  });
  it('recovers abandoned worker claims as UNKNOWN, tells the Owner, and refuses to mint them again', async () => {
    const requestId = await approved();
    const ops = new OperationsRepository(ctx.db);
    const [job] = await claim();
    await ctx.db
      .update(schema.operations)
      .set({ updatedAt: new Date(Date.now() - 31 * 60000) })
      .where(eq(schema.operations.id, job.id));
    const process = processor();
    const worker = new OrganizationProvisioningWorker(
      ops,
      new OrganizationsRepository(ctx.db),
      process.service,
      stub<BudgetTopUpProcessor>(),
      stub<EarnRateChangeProcessor>(),
      new ProgramsRepository(ctx.db),
    );
    await worker.pollOnce();
    expect(process.provision).not.toHaveBeenCalled();
    expect((await operation(job.id)).status).toBe('UNKNOWN');
    expect(await payloads('program.provision.failed')).toMatchObject([
      { changeRequestId: requestId, outcome: 'UNKNOWN' },
    ]);
    await worker.pollOnce();
    expect(await payloads('program.provision.failed')).toHaveLength(1);
  });
  it("lists the organization's own requests to its Owner and Business Developers, with the command outcome", async () => {
    const list = (query = '', actor = 'owner') =>
      ctx.http().get(`/v1/console/organizations/${orgId}/change-requests${query}`).set('Authorization', auth(actor));
    const rejected = await pending();
    await decide(rejected, 'reject').expect(201);
    const approvedId = await approved();
    const [job] = await claim();
    await processor(vi.fn(async () => Promise.reject(new Error('Network lost')))).service.process(job);
    // Another organization's request never shows.
    const other = (await seedOrganization(ctx.db, { name: 'Other', slug: 'other-tenant' })).id;
    slugs.set(other, 'other-tenant');
    await ctx.db
      .insert(schema.organizationMemberships)
      .values({ organizationId: other, systemUserId: ids.owner, role: 'OWNER' });
    const waitingId = await pending(terms, other);

    for (const actor of ['owner', 'developer']) {
      const page = await list('', actor).expect(200);
      expect(page.body).toMatchObject({ nextCursor: null });
      expect(page.body.items).toMatchObject([
        {
          id: approvedId,
          requestType: 'PROVISION_PROGRAM',
          status: 'APPROVED',
          payload: terms,
          requestedById: ids.owner,
          requestReason: 'Launching our loyalty program',
          reviewReason: OWNER_CONFIRMED_REASON,
          reviewedAt: expect.any(String),
          appliedWithoutReview: true,
          command: { operationId: job.id, status: 'UNKNOWN', errorMessage: expect.stringContaining('reconciliation') },
        },
        {
          id: rejected,
          status: 'REJECTED',
          requestReason: 'Launching our loyalty program',
          reviewReason: 'Terms reviewed',
          command: null,
        },
      ]);
    }
    const waiting = await propose(terms, 'owner', other).expect(409);
    expect(waiting.body.message).toContain('waiting for review');
    const waitingList = await ctx
      .http()
      .get(`/v1/console/organizations/${other}/change-requests?status=PENDING&requestType=PROVISION_PROGRAM`)
      .set('Authorization', auth('owner'))
      .expect(200);
    expect(waitingList.body.items).toMatchObject([
      {
        id: waitingId,
        status: 'PENDING',
        requestReason: 'Launching our loyalty program',
        reviewReason: null,
        reviewedAt: null,
        command: null,
      },
    ]);

    const first = await list('?limit=1').expect(200);
    expect(first.body.items.map((item: { id: string }) => item.id)).toEqual([approvedId]);
    const second = await list(`?limit=1&cursor=${first.body.nextCursor}`).expect(200);
    expect(second.body).toEqual({ items: [expect.objectContaining({ id: rejected })], nextCursor: null });
    expect((await list('?status=REJECTED').expect(200)).body.items).toHaveLength(1);
    expect((await list('?requestType=BUDGET_TOP_UP').expect(200)).body.items).toEqual([]);

    for (const query of ['?limit=0', '?limit=101', '?status=BAD', '?requestType=BAD', '?cursor=bad'])
      await list(query).expect(400);
    // A cursor from another organization is not a position here.
    const foreign = (
      await ctx.db
        .select()
        .from(schema.organizationChangeRequests)
        .where(eq(schema.organizationChangeRequests.organizationId, other))
    )[0];
    await list(`?cursor=${foreign.id}`).expect(400);
    await list('', 'admin').expect(403);
  });

  // Last in the file: once on, the email code check stays on for the tests after it.
  describe('setting the program up needs a code from the Owner’s own email', () => {
    const saved = { delivery: process.env.OTP_DELIVERY, key: process.env.OTP_CODE_KEY };
    const clear = async (pattern: string) => {
      const redis = ctx.app.get<Redis>(REDIS_CLIENT);
      const keys = await redis.keys(pattern);
      if (keys.length) await redis.del(...keys);
    };
    /** Asks for a code at the actor's sign-in email, reads it back from mock delivery and sends it. */
    const unlock = async (actor: string) => {
      await ctx
        .http()
        .post(`/v1/console/organizations/${orgId}/verification-code`)
        .set('Authorization', auth(actor))
        .expect(201);
      const [message] = await ctx.db
        .select({ code: schema.testMessages.code, destination: schema.oneTimeCodes.destination })
        .from(schema.testMessages)
        .innerJoin(schema.oneTimeCodes, eq(schema.oneTimeCodes.id, schema.testMessages.oneTimeCodeId))
        .orderBy(desc(schema.testMessages.createdAt))
        .limit(1);
      expect(message.destination).toBe(`${actor}@example.com`);
      await clear('otp:*');
      await ctx
        .http()
        .post(`/v1/console/organizations/${orgId}/verification`)
        .set('Authorization', auth(actor))
        .send({ code: message.code })
        .expect(200);
    };
    beforeAll(() => ctx.requireEmailCodes());
    beforeEach(async () => {
      process.env.OTP_DELIVERY = 'mock';
      process.env.OTP_CODE_KEY = Buffer.alloc(32, 7).toString('base64');
      await clear('otp:*');
      await clear('email-code:*');
    });
    afterAll(() => {
      for (const [name, value] of [
        ['OTP_DELIVERY', saved.delivery],
        ['OTP_CODE_KEY', saved.key],
      ] as const)
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
    });

    it('lets any Owner set it up, each with a code from their own sign-in email', async () => {
      const second = (await ctx.http().post('/v1/console/auth/google').send({ idToken: 'owner2' })).body.user.id;
      await ctx.db
        .insert(schema.organizationMemberships)
        .values({ organizationId: orgId, systemUserId: second, role: 'OWNER' });
      const refused = await propose(terms, 'owner2').expect(403);
      expect(refused.body).toMatchObject({ code: 'EMAIL_CODE_REQUIRED' });
      expect(refused.body.message).toContain('Setting up the loyalty program needs a code from your sign-in email');
      // Another Owner's code is theirs alone.
      await unlock('owner');
      await propose(terms, 'owner2').expect(403);
      await unlock('owner2');
      const request = await propose(terms, 'owner2').expect(201);
      expect(request.body).toMatchObject({ requestType: 'PROVISION_PROGRAM', status: 'APPROVED' });
      // A Business Developer gets the route's refusal, never asked for a code.
      expect((await propose(terms, 'developer').expect(403)).body.code).not.toBe('EMAIL_CODE_REQUIRED');
    });
  });
});
