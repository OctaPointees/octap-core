import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { createTestApp } from './support/app.js';
import { resetDb, schema, seedOrganization, seedMember, seedCredential, seedLicensePlans } from './support/db.js';

describe('platform organization governance', () => {
  let ctx: Awaited<ReturnType<typeof createTestApp>>;
  let orgId: string;
  let ids: Record<string, string>;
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
    await resetDb(ctx.db);
    // Approving an organization grants the trial, so the catalogue needs one (OCT-329).
    await seedLicensePlans(ctx.db);
    ids = {};
    orgId = (await seedOrganization(ctx.db)).id;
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
  const propose = (requestType: string, payload: object = {}, platform = false, actor = platform ? 'admin' : 'owner') =>
    ctx
      .http()
      .post(`/v1/${platform ? 'platform' : 'console'}/organizations/${orgId}/change-requests`)
      .set('Authorization', auth(actor))
      .send({ requestType, payload, reason: 'Business requested change' });
  const decide = (id: string, decision = 'approve', actor = 'admin') =>
    ctx
      .http()
      .post(`/v1/platform/change-requests/${id}/${decision}`)
      .set('Authorization', auth(actor))
      .send({ reason: 'Reviewed identity and request' });
  it('atomically transfers ownership and rejects replay and stale transfer requests', async () => {
    const request = await propose('TRANSFER_OWNERSHIP', { targetUserId: ids.developer }).expect(201);
    const stale = await propose('TRANSFER_OWNERSHIP', { targetUserId: ids.developer }).expect(201);
    await decide(request.body.id, 'approve', 'owner').expect(403);
    const results = await Promise.all([decide(request.body.id), decide(request.body.id)]);
    expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
    const rows = await ctx.db.select().from(schema.organizationMemberships);
    expect(rows.find((r) => r.systemUserId === ids.owner)?.role).toBe('BUSINESS_DEVELOPER');
    expect(rows.find((r) => r.systemUserId === ids.developer)?.role).toBe('OWNER');
    await decide(stale.body.id).expect(409);
    await decide(request.body.id, 'reject').expect(409);
    const record = await ctx.db.query.organizationChangeRequests.findFirst({
      where: eq(schema.organizationChangeRequests.id, request.body.id),
    });
    expect(record).toMatchObject({
      status: 'APPROVED',
      reviewedById: ids.admin,
      reason: 'Reviewed identity and request',
    });
    expect(record?.reviewedAt).not.toBeNull();
  });
  it('suspends and reinstates portal/API access without resurrecting revoked credentials', async () => {
    const { memberId } = await seedMember(ctx.db, orgId);
    const { rawKey } = await seedCredential(ctx.db, orgId);
    const revoked = await seedCredential(ctx.db, orgId, { status: 'REVOKED' });
    const balance = () =>
      ctx.http().get(`/v1/credits/members/${memberId}/balance`).set('Authorization', `Bearer ${rawKey}`);
    await balance().expect(200);
    const suspend = await propose('SUSPEND').expect(201);
    await decide(suspend.body.id).expect(201);
    await balance().expect(403);
    await ctx.http().get(`/v1/console/organizations/${orgId}`).set('Authorization', auth('owner')).expect(403);
    expect((await ctx.http().get('/v1/console/me').set('Authorization', auth('owner'))).body.organizations).toEqual([]);
    await propose('REINSTATE', {}, false).expect(403);
    const restore = await propose('REINSTATE', {}, true).expect(201);
    await decide(restore.body.id).expect(201);
    await balance().expect(200);
    await ctx
      .http()
      .get(`/v1/credits/members/${memberId}/balance`)
      .set('Authorization', `Bearer ${revoked.rawKey}`)
      .expect(401);
    const archive = await propose('DEACTIVATE', {}, true).expect(201);
    await decide(archive.body.id).expect(201);
    await balance().expect(403);
    await propose('REINSTATE', {}, true).expect(409);
  });
  it('lets OctaP suspend and reinstate at once, tells the team why, and keeps the internal reason to OctaP', async () => {
    const { memberId } = await seedMember(ctx.db, orgId);
    const { rawKey } = await seedCredential(ctx.db, orgId);
    const balance = () =>
      ctx.http().get(`/v1/credits/members/${memberId}/balance`).set('Authorization', `Bearer ${rawKey}`);
    const suspend = (body: object, actor = 'admin') =>
      ctx.http().post(`/v1/platform/organizations/${orgId}/suspend`).set('Authorization', auth(actor)).send(body);
    const reinstate = (body: object, actor = 'admin') =>
      ctx.http().post(`/v1/platform/organizations/${orgId}/reinstate`).set('Authorization', auth(actor)).send(body);
    const valid = {
      reasonCode: 'UNPAID_LICENSE',
      reason: 'Three invoices unpaid, checked with finance',
      notice: 'Your license is unpaid. Pay it under Plan & Billing or write to support@octap.biz.',
    };

    await suspend(valid, 'owner').expect(403);
    await suspend({ ...valid, reasonCode: 'BORED' }).expect(400);
    await suspend({ ...valid, reason: '' }).expect(400);
    await suspend({ ...valid, notice: 'x'.repeat(1001) }).expect(400);
    await reinstate({ reason: 'Not suspended yet' }).expect(409);

    const done = await suspend(valid).expect(201);
    expect(done.body).toMatchObject({ organizationId: orgId, status: 'SUSPENDED' });
    await suspend(valid).expect(409);

    const request = await ctx.db.query.organizationChangeRequests.findFirst({
      where: eq(schema.organizationChangeRequests.id, done.body.changeRequestId),
    });
    expect(request).toMatchObject({
      requestType: 'SUSPEND',
      status: 'APPROVED',
      requestedById: ids.admin,
      reviewedById: ids.admin,
      reason: valid.notice,
    });
    expect(request?.payload).toMatchObject({ reasonCode: 'UNPAID_LICENSE', internalReason: valid.reason });
    const audits = await ctx.db
      .select()
      .from(schema.auditLog)
      .where(eq(schema.auditLog.targetId, done.body.changeRequestId));
    expect(audits.map((row) => row.action).sort()).toEqual(['change_request.approved', 'change_request.proposed']);
    expect(JSON.stringify(audits)).not.toContain(valid.reason);

    const refused = await balance().expect(403);
    expect(refused.body.code).toBe('ORGANIZATION_SUSPENDED');
    await ctx.http().get(`/v1/console/organizations/${orgId}`).set('Authorization', auth('owner')).expect(403);
    for (const actor of ['owner', 'developer']) {
      const me = (await ctx.http().get('/v1/console/me').set('Authorization', auth(actor)).expect(200)).body;
      expect(me.organizations).toEqual([]);
      expect(me.suspendedOrganizations).toEqual([
        expect.objectContaining({
          organizationId: orgId,
          persona: actor === 'owner' ? 'BUSINESS_OWNER' : 'BUSINESS_DEVELOPER',
          reasonCode: 'UNPAID_LICENSE',
          notice: valid.notice,
        }),
      ]);
      expect(JSON.stringify(me)).not.toContain(valid.reason);
    }
    const outsider = (await ctx.http().get('/v1/console/me').set('Authorization', auth('outsider'))).body;
    expect(outsider.suspendedOrganizations).toEqual([]);

    await reinstate({ reason: 'Paid in full' }, 'owner').expect(403);
    await reinstate({ reason: 'Paid in full' }).expect(201);
    await balance().expect(200);
    const back = (await ctx.http().get('/v1/console/me').set('Authorization', auth('owner'))).body;
    expect(back.organizations.map((org: { organizationId: string }) => org.organizationId)).toEqual([orgId]);
    expect(back.suspendedOrganizations).toEqual([]);

    // Back in, the team reads its requests without OctaP's internal reasons.
    const own = await ctx
      .http()
      .get(`/v1/console/organizations/${orgId}/change-requests`)
      .set('Authorization', auth('owner'))
      .expect(200);
    expect(own.body.items.map((item: { requestType: string }) => item.requestType)).toEqual(['REINSTATE', 'SUSPEND']);
    expect(own.body.items[1]).toMatchObject({ reviewReason: valid.notice, requestReason: valid.notice });
    expect(own.body.items[0]).toMatchObject({ reviewReason: 'Reinstated by OctaP' });
    expect(JSON.stringify(own.body)).not.toContain(valid.reason);
    expect(JSON.stringify(own.body)).not.toContain('Paid in full');

    // Without a notice, the team reads a plain line instead.
    await suspend({ reasonCode: 'SUSPECTED_FRAUD', reason: 'Burst of earns from one device' }).expect(201);
    const plain = (await ctx.http().get('/v1/console/me').set('Authorization', auth('owner'))).body;
    expect(plain.suspendedOrganizations[0]).toMatchObject({ reasonCode: 'SUSPECTED_FRAUD', notice: null });
  });
  it('applies profile approval, rejects without effects, and lists with filters and pagination', async () => {
    const request = await propose('UPDATE_PROFILE', { name: 'Reviewed Name' }, true).expect(201);
    await decide(request.body.id, 'reject').expect(201);
    await decide(request.body.id).expect(409);
    expect((await ctx.db.query.organizations.findFirst({ where: eq(schema.organizations.id, orgId) }))?.name).not.toBe(
      'Reviewed Name',
    );
    const stale = await propose('UPDATE_PROFILE', { name: 'Old Proposal' }, true).expect(201);
    const second = await propose('UPDATE_PROFILE', { name: 'Approved Name' }, true).expect(201);
    await decide(second.body.id).expect(201);
    await decide(stale.body.id).expect(409);
    expect((await ctx.db.query.organizations.findFirst({ where: eq(schema.organizations.id, orgId) }))?.name).toBe(
      'Approved Name',
    );
    const list = await ctx.http().get('/v1/platform/change-requests?limit=1').set('Authorization', auth()).expect(200);
    expect(list.body.items).toHaveLength(1);
    expect(list.body.nextCursor).toBeTruthy();
    await ctx
      .http()
      .get(`/v1/platform/change-requests?cursor=${list.body.nextCursor}`)
      .set('Authorization', auth())
      .expect(200);
    const approved = await ctx
      .http()
      .get(`/v1/platform/change-requests?status=APPROVED&organizationId=${orgId}`)
      .set('Authorization', auth())
      .expect(200);
    expect(approved.body.items).toHaveLength(1);
    expect(approved.body.items[0]).toMatchObject({
      requesterEmail: 'admin@example.com',
      reviewerEmail: 'admin@example.com',
    });
  });
  it('validates proposals/decisions and rejects unauthorized actors and ineligible ownership targets', async () => {
    await propose('SUSPEND', {}, false, 'developer').expect(403);
    await propose('SUSPEND', {}, false, 'outsider').expect(403);
    await propose('SUSPEND', {}, true, 'owner').expect(403);
    await propose('TRANSFER_OWNERSHIP', { targetUserId: ids.outsider }).expect(409);
    await propose('TRANSFER_OWNERSHIP', { targetUserId: 'bad' }).expect(400);
    await propose('UPDATE_PROFILE', { name: 'x' }).expect(400);
    await propose('UPDATE_PROFILE', { name: 'Valid Name' }).expect(400);
    await propose('SUSPEND', { status: 'ACTIVE' }).expect(400);
    await propose('UNKNOWN').expect(400);
    await ctx.http().get('/v1/platform/change-requests').set('Authorization', auth('owner')).expect(403);
    for (const query of ['status=BAD', 'cursor=bad', 'limit=0'])
      await ctx.http().get(`/v1/platform/change-requests?${query}`).set('Authorization', auth()).expect(400);
    await decide('00000000-0000-4000-8000-000000000000').expect(404);
    const proposal = await propose('SUSPEND').expect(201);
    await ctx
      .http()
      .post(`/v1/platform/change-requests/${proposal.body.id}/approve`)
      .set('Authorization', auth())
      .send({})
      .expect(400);
  });
  describe('UPDATE_IDENTITY', () => {
    const company = { organizationType: 'COMPANY', legalName: 'Old Legal Co', taxId: '0123456789' } as const;
    const org = () => ctx.db.query.organizations.findFirst({ where: eq(schema.organizations.id, orgId) });
    beforeEach(async () => {
      await ctx.db.update(schema.organizations).set(company).where(eq(schema.organizations.id, orgId));
    });
    it('applies a company legal change only once a System Admin approves it', async () => {
      const request = await propose('UPDATE_IDENTITY', { legalName: 'New Legal Co', taxId: '0987654321' }).expect(201);
      expect(request.body.payload).toMatchObject({
        legalName: 'New Legal Co',
        taxId: '0987654321',
        expected: { legalName: 'Old Legal Co', taxId: '0123456789', organizationType: 'COMPANY' },
      });
      expect(await org()).toMatchObject({ legalName: 'Old Legal Co', taxId: '0123456789' });
      await decide(request.body.id, 'approve', 'owner').expect(403);
      await decide(request.body.id).expect(201);
      expect(await org()).toMatchObject({ legalName: 'New Legal Co', taxId: '0987654321' });
      await decide(request.body.id).expect(409);
    });
    it('allows one open request per organization and leaves a rejected one without effect', async () => {
      const request = await propose('UPDATE_IDENTITY', { legalName: 'Pending Co' }).expect(201);
      await propose('UPDATE_IDENTITY', { legalName: 'Second Co' }).expect(409);
      await propose('UPDATE_IDENTITY', { legalName: 'Admin Co' }, true).expect(409);
      await decide(request.body.id, 'reject').expect(201);
      expect((await org())?.legalName).toBe('Old Legal Co');
      await propose('UPDATE_IDENTITY', { legalName: 'Second Co' }).expect(201);
    });
    it('refuses an approval when the legal details moved after submission', async () => {
      const request = await propose('UPDATE_IDENTITY', { legalName: 'Proposed Co' }).expect(201);
      await ctx.db.update(schema.organizations).set({ taxId: '1111111111' }).where(eq(schema.organizations.id, orgId));
      await decide(request.body.id).expect(409);
      expect((await org())?.legalName).toBe('Old Legal Co');
    });
    it('validates the payload and the rules for the resulting details', async () => {
      for (const payload of [
        {},
        { name: 'Display Name' },
        { legalName: 'x'.repeat(161) },
        { taxId: 'bad format!' },
        { legalName: '' },
        { nationalId: '000000000001' }, // A company has no CCCD.
        { nationalId: '123' },
        { organizationType: 'INDIVIDUAL_HOUSEHOLD', representativeName: 'Owner' }, // Type is already set.
        { organizationType: 'ADMIN' },
      ])
        await propose('UPDATE_IDENTITY', payload).expect(400);
      await propose('UPDATE_IDENTITY', { legalName: 'Dev Co' }, false, 'developer').expect(403);
      await propose('UPDATE_IDENTITY', { legalName: 'Outsider Co' }, false, 'outsider').expect(403);
      expect(await ctx.db.select().from(schema.organizationChangeRequests)).toEqual([]);
    });
  });
  it('routes organization creation approvals through the existing atomic onboarding workflow', async () => {
    const request = await ctx
      .http()
      .post('/v1/console/organization-requests')
      .set('Authorization', auth('owner'))
      .send({
        name: 'New Tenant',
        slug: 'new-tenant',
        organizationType: 'INDIVIDUAL_HOUSEHOLD',
        representativeName: 'Owner Name',
      })
      .expect(201);
    await decide(request.body.id).expect(201);
    await decide(request.body.id).expect(409);
    const list = await ctx
      .http()
      .get('/v1/platform/change-requests?status=APPROVED')
      .set('Authorization', auth())
      .expect(200);
    expect(list.body.items[0].reviewedById).toBe(ids.admin);
  });
});
