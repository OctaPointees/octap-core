import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { ORGANIZATION_CLOSURE_NOTICE_DAYS } from '@octap/contracts';
import { createTestApp } from './support/app.js';
import { resetDb, schema, seedCredential, seedLicensePlans, seedMember, seedOrganization } from './support/db.js';
import { OrganizationClosureWorker } from '#domain/administration/organization-closure.worker.js';
import { OrganizationClosuresRepository } from '#infra/db/repositories/organization-closures.repository.js';

const DAY_MS = 86_400_000;

/** #19: a business closes itself, its founder asking, OctaP approving, its customers given notice. */
describe('an organization closing itself', () => {
  let ctx: Awaited<ReturnType<typeof createTestApp>>;
  let orgId: string;
  let slug: string;
  let ids: Record<string, string>;
  const auth = (actor: string) => `Bearer ${actor}`;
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
    await seedLicensePlans(ctx.db);
    ids = {};
    const org = await seedOrganization(ctx.db);
    orgId = org.id;
    slug = org.slug;
    for (const actor of ['founder', 'coowner', 'developer', 'admin']) {
      ids[actor] = (await ctx.http().post('/v1/console/auth/google').send({ idToken: actor })).body.user.id;
      if (actor !== 'admin')
        await ctx.db.insert(schema.organizationMemberships).values({
          organizationId: orgId,
          systemUserId: ids[actor],
          role: actor === 'developer' ? 'BUSINESS_DEVELOPER' : 'OWNER',
        });
    }
    await ctx.db
      .update(schema.organizations)
      .set({ foundingOwnerId: ids.founder })
      .where(eq(schema.organizations.id, orgId));
    await ctx.db
      .update(schema.systemUsers)
      .set({ systemRole: 'SYSTEM_ADMIN' })
      .where(eq(schema.systemUsers.id, ids.admin));
  });
  const ask = (actor = 'founder', confirmation: string | undefined = slug) =>
    ctx
      .http()
      .post(`/v1/console/organizations/${orgId}/change-requests`)
      .set('Authorization', auth(actor))
      .send({ requestType: 'DEACTIVATE', reason: 'We are closing the shop', confirmation });
  const closure = (actor = 'founder') =>
    ctx.http().get(`/v1/console/organizations/${orgId}/closure`).set('Authorization', auth(actor));
  const cancel = (actor = 'founder') =>
    ctx.http().post(`/v1/console/organizations/${orgId}/closure/cancel`).set('Authorization', auth(actor));
  const approve = (id: string) =>
    ctx
      .http()
      .post(`/v1/platform/change-requests/${id}/approve`)
      .set('Authorization', auth('admin'))
      .send({ reason: 'Balances settled with customers' });
  const organization = async () =>
    (await ctx.db.select().from(schema.organizations).where(eq(schema.organizations.id, orgId)))[0];
  const newVoucher = (rawKey: string, code: string) =>
    ctx
      .http()
      .post('/v1/rewards/vouchers')
      .set('Authorization', `Bearer ${rawKey}`)
      .send({
        code,
        title: `Reward ${code}`,
        discountType: 'PERCENTAGE',
        discountValue: '20',
        pointsCost: 100,
        status: 'DRAFT',
      });

  it('lets only the founder ask, with the slug typed, once at a time; every Owner reads where it stands', async () => {
    await ask('developer').expect(403);
    expect((await ask('coowner').expect(403)).body.message).toContain('created the organization');
    expect((await ask('founder', 'wrong').expect(400)).body.message).toContain('slug');
    const asked = (await ask().expect(201)).body as { id: string; status: string };
    expect(asked.status).toBe('PENDING');
    await ask().expect(409);
    expect((await closure('coowner').expect(200)).body).toMatchObject({
      state: 'PENDING',
      changeRequestId: asked.id,
      closesAt: null,
      canRequest: false,
      noticeDays: ORGANIZATION_CLOSURE_NOTICE_DAYS,
      impact: { organizationId: orgId, customers: { total: 0 } },
    });
    expect((await closure().expect(200)).body.canRequest).toBe(true);
    await closure('developer').expect(403);
    // Withdrawn before review: back to nothing, and the request is cancelled.
    await cancel('coowner').expect(403);
    expect((await cancel().expect(201)).body.state).toBe('NONE');
    const [row] = await ctx.db
      .select()
      .from(schema.organizationChangeRequests)
      .where(eq(schema.organizationChangeRequests.id, asked.id));
    expect(row.status).toBe('CANCELLED');
    await cancel().expect(409);
  });

  it('gives customers notice once approved: nothing new, what they hold still works, and the founder can cancel', async () => {
    const { memberId } = await seedMember(ctx.db, orgId);
    const { rawKey } = await seedCredential(ctx.db, orgId);
    const asked = (await ask().expect(201)).body as { id: string };
    const before = Date.now();
    await approve(asked.id).expect(201);
    const org = await organization();
    expect(org.status).toBe('ACTIVE');
    expect(org.closesAt!.getTime()).toBeGreaterThanOrEqual(before + ORGANIZATION_CLOSURE_NOTICE_DAYS * DAY_MS - 1000);
    const view = (await closure('coowner').expect(200)).body;
    expect(view).toMatchObject({ state: 'SCHEDULED', closesAt: org.closesAt!.toISOString() });
    const me = (await ctx.http().get('/v1/console/me').set('Authorization', auth('developer')).expect(200)).body;
    expect(me.organizations[0].scheduledClosure).toEqual({ closesAt: org.closesAt!.toISOString() });
    const refused = (await newVoucher(rawKey, 'LATE').expect(409)).body;
    expect(refused).toMatchObject({ code: 'ORGANIZATION_CLOSING', closesAt: org.closesAt!.toISOString() });
    await ctx
      .http()
      .get(`/v1/credits/members/${memberId}/balance`)
      .set('Authorization', `Bearer ${rawKey}`)
      .expect(200);
    const events = await ctx.db
      .select({ type: schema.organizationEvents.type })
      .from(schema.organizationEvents)
      .where(eq(schema.organizationEvents.organizationId, orgId));
    expect(events.map((event) => event.type)).toContain('organization.closure_scheduled');
    // Cancelled before the date: everything works again.
    expect((await cancel().expect(201)).body).toMatchObject({ state: 'NONE', closesAt: null });
    expect((await organization()).closesAt).toBeNull();
    await newVoucher(rawKey, 'AGAIN').expect(201);
    const after = await ctx.db
      .select({ type: schema.organizationEvents.type })
      .from(schema.organizationEvents)
      .where(eq(schema.organizationEvents.organizationId, orgId));
    expect(after.map((event) => event.type)).toContain('organization.closure_cancelled');
  });

  it('archives the organization when its notice runs out, revoking keys, webhooks and invitations', async () => {
    const { rawKey } = await seedCredential(ctx.db, orgId);
    const [endpoint] = await ctx.db
      .insert(schema.webhookEndpoints)
      .values({ organizationId: orgId, url: 'https://shop.example/hooks', secret: 'whsec_test' })
      .returning();
    const [invitation] = await ctx.db
      .insert(schema.invitations)
      .values({
        organizationId: orgId,
        invitedById: ids.founder,
        email: 'late@example.com',
        role: 'BUSINESS_DEVELOPER',
        token: 'closing-invitation-token',
        expiresAt: new Date(Date.now() + 7 * DAY_MS),
      })
      .returning();
    const asked = (await ask().expect(201)).body as { id: string };
    await approve(asked.id).expect(201);
    const worker = new OrganizationClosureWorker(ctx.app.get(OrganizationClosuresRepository));
    expect(await worker.pollOnce(new Date())).toBe(0);
    expect(await worker.pollOnce(new Date(Date.now() + (ORGANIZATION_CLOSURE_NOTICE_DAYS + 1) * DAY_MS))).toBe(1);
    const org = await organization();
    expect(org).toMatchObject({ status: 'ARCHIVED', closesAt: null });
    await ctx.http().get('/v1/credits/budget').set('Authorization', `Bearer ${rawKey}`).expect(401);
    const [disabled] = await ctx.db
      .select()
      .from(schema.webhookEndpoints)
      .where(eq(schema.webhookEndpoints.id, endpoint.id));
    expect(disabled.status).toBe('DISABLED');
    const [revoked] = await ctx.db.select().from(schema.invitations).where(eq(schema.invitations.id, invitation.id));
    expect(revoked.status).toBe('REVOKED');
    const audit = await ctx.db
      .select({ action: schema.auditLog.action, changes: schema.auditLog.changes })
      .from(schema.auditLog)
      .where(eq(schema.auditLog.organizationId, orgId));
    expect(audit.find((row) => row.action === 'organization.archived')?.changes).toMatchObject({
      changeRequestId: asked.id,
      revokedApiKeys: 1,
      disabledWebhookEndpoints: 1,
      revokedInvitations: 1,
    });
    // Only once: a second pass finds nothing due.
    expect(await worker.pollOnce(new Date(Date.now() + 60 * DAY_MS))).toBe(0);
    expect((await ctx.http().get('/v1/console/me').set('Authorization', auth('founder'))).body.organizations).toEqual(
      [],
    );
  });
});
