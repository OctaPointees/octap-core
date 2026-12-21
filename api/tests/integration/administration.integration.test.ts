import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { and, eq, sql } from 'drizzle-orm';
import { createTestApp } from './support/app.js';
import {
  resetDb,
  schema,
  seedOrganization,
  seedMember,
  seedCredential,
  seedLicensePlans,
  testNationalId,
  seedProgram,
  setOwnership,
} from './support/db.js';
import { OrganizationSuspensionWorker } from '#domain/administration/organization-suspension.worker.js';
import { OrganizationSuspensionsRepository } from '#infra/db/repositories/organization-suspensions.repository.js';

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
  it('no longer transfers ownership: new requests are refused and a past pending one can only be rejected', async () => {
    // An organization may have several Owners: an Owner invites or promotes another one instead.
    await propose('TRANSFER_OWNERSHIP', { targetUserId: ids.developer }).expect(400);
    const [past] = await ctx.db
      .insert(schema.organizationChangeRequests)
      .values({
        organizationId: orgId,
        requestedById: ids.owner,
        requestType: 'TRANSFER_OWNERSHIP',
        payload: { targetUserId: ids.developer, previousOwnerId: ids.owner, expectedStatus: 'ACTIVE' },
        reason: 'Requested before Owners could be several',
      })
      .returning();
    expect((await decide(past.id).expect(409)).body.message).toContain('no longer transferred');
    await decide(past.id, 'reject').expect(201);
    const rows = await ctx.db.select().from(schema.organizationMemberships);
    expect(rows.find((r) => r.systemUserId === ids.owner)?.role).toBe('OWNER');
    expect(rows.find((r) => r.systemUserId === ids.developer)?.role).toBe('BUSINESS_DEVELOPER');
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
    // OctaP reinstates in one step (OCT-439), never through a reviewed request.
    expect((await propose('REINSTATE', {}, true).expect(400)).body.message).toContain('/reinstate');
    await ctx
      .http()
      .post(`/v1/platform/organizations/${orgId}/reinstate`)
      .set('Authorization', auth())
      .send({ reason: 'Owner asked to come back' })
      .expect(201);
    await balance().expect(200);
    await ctx
      .http()
      .get(`/v1/credits/members/${memberId}/balance`)
      .set('Authorization', `Bearer ${revoked.rawKey}`)
      .expect(401);
    const archive = await propose('DEACTIVATE', { reasonCode: 'SECURITY_INCIDENT', immediate: true }, true).expect(201);
    await decide(archive.body.id).expect(201);
    // Archiving revokes the keys (#19): the key is unknown now, not refused.
    await balance().expect(401);
    await propose('REINSTATE', {}, true).expect(409);
  });
  it('lets OctaP suspend at once for fraud, tells the team, and keeps why to OctaP', async () => {
    vi.stubEnv('OCTAP_SUPPORT_EMAIL', 'support@octap.test');
    const { memberId } = await seedMember(ctx.db, orgId);
    const { rawKey } = await seedCredential(ctx.db, orgId);
    const balance = () =>
      ctx.http().get(`/v1/credits/members/${memberId}/balance`).set('Authorization', `Bearer ${rawKey}`);
    const suspend = (body: object, actor = 'admin') =>
      ctx.http().post(`/v1/platform/organizations/${orgId}/suspend`).set('Authorization', auth(actor)).send(body);
    const reinstate = (body: object, actor = 'admin') =>
      ctx.http().post(`/v1/platform/organizations/${orgId}/reinstate`).set('Authorization', auth(actor)).send(body);
    const valid = {
      reasonCode: 'SUSPECTED_FRAUD',
      reason: 'Burst of earns from one device, checked with risk',
      notice: 'We paused your program while we check unusual activity. Write to us to restore it.',
      noticeDays: 0,
    };

    await suspend(valid, 'owner').expect(403);
    await suspend({ ...valid, reasonCode: 'BORED' }).expect(400);
    await suspend({ ...valid, reason: '' }).expect(400);
    await suspend({ ...valid, notice: 'x'.repeat(1001) }).expect(400);
    for (const noticeDays of [-1, 31, 1.5, '7']) await suspend({ ...valid, noticeDays }).expect(400);
    // An unpaid license, a broken rule or "other" always gives notice first, of 5 days at least
    // (Law on E-commerce 122/2025/QH15, Art. 17.2.g), whatever the reason.
    for (const reasonCode of ['UNPAID_LICENSE', 'TERMS_VIOLATION', 'OTHER'])
      expect((await suspend({ ...valid, reasonCode }).expect(400)).body.message).toContain('at least 5 days of notice');
    for (const noticeDays of [1, 4])
      expect((await suspend({ ...valid, noticeDays }).expect(400)).body.message).toContain('0 (at once) or 5–30');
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
    expect(request?.payload).toMatchObject({ reasonCode: 'SUSPECTED_FRAUD', internalReason: valid.reason });
    const audits = await ctx.db
      .select()
      .from(schema.auditLog)
      .where(eq(schema.auditLog.targetId, done.body.changeRequestId));
    expect(audits.map((row) => row.action).sort()).toEqual([
      'change_request.approved',
      'change_request.proposed',
      'organization.suspended',
    ]);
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
          notice: valid.notice,
          contactEmail: 'support@octap.test',
        }),
      ]);
      expect(JSON.stringify(me)).not.toContain(valid.reason);
      expect(JSON.stringify(me)).not.toContain('SUSPECTED_FRAUD');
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
    expect(JSON.stringify(own.body)).not.toContain('SUSPECTED_FRAUD');

    // Without a notice, the team reads a plain line instead.
    await suspend({ reasonCode: 'LEGAL_REQUEST', reason: 'Court order 12/2026', noticeDays: 0 }).expect(201);
    const plain = (await ctx.http().get('/v1/console/me').set('Authorization', auth('owner'))).body;
    expect(plain.suspendedOrganizations[0]).toMatchObject({ notice: null });
    expect(plain.suspendedOrganizations[0]).not.toHaveProperty('reasonCode');
    const kinds = await ctx.db
      .select({ type: schema.organizationEvents.type })
      .from(schema.organizationEvents)
      .where(eq(schema.organizationEvents.organizationId, orgId));
    expect(kinds.map((row) => row.type).filter((type) => !type.endsWith('decided'))).toEqual([
      'organization.suspended',
      'organization.reinstated',
      'organization.suspended',
    ]);
  });

  describe('a suspension with notice (OCT-439)', () => {
    const suspend = (body: object, actor = 'admin') =>
      ctx.http().post(`/v1/platform/organizations/${orgId}/suspend`).set('Authorization', auth(actor)).send(body);
    const cancel = (actor = 'admin') =>
      ctx
        .http()
        .post(`/v1/platform/organizations/${orgId}/suspension/cancel`)
        .set('Authorization', auth(actor))
        .send({ reason: 'Paid after all' });
    const impact = (actor = 'admin') =>
      ctx.http().get(`/v1/platform/organizations/${orgId}/suspension-impact`).set('Authorization', auth(actor));
    const me = async () => (await ctx.http().get('/v1/console/me').set('Authorization', auth('owner'))).body;
    const status = async () =>
      (await ctx.db.query.organizations.findFirst({ where: eq(schema.organizations.id, orgId) }))!.status;
    const events = async () =>
      (
        await ctx.db
          .select({ type: schema.organizationEvents.type, payload: schema.organizationEvents.payload })
          .from(schema.organizationEvents)
          .where(eq(schema.organizationEvents.organizationId, orgId))
          .orderBy(schema.organizationEvents.sequence)
      ).filter((event) => event.type.startsWith('organization.suspen') || event.type === 'organization.reinstated');
    const unpaid = {
      reasonCode: 'UNPAID_LICENSE',
      reason: 'Three invoices unpaid, checked with finance',
      notice: 'Your license is unpaid. Pay it under Plan & Billing.',
    };
    beforeEach(() => {
      vi.stubEnv('OCTAP_SUPPORT_EMAIL', 'support@octap.test');
    });

    it('gives 7 days by default: the team keeps working and sees the date, the notice and whom to write', async () => {
      const { memberId } = await seedMember(ctx.db, orgId);
      const { rawKey } = await seedCredential(ctx.db, orgId);
      const before = Date.now();
      const scheduled = await suspend(unpaid).expect(201);
      expect(scheduled.body).toMatchObject({ organizationId: orgId, status: 'ACTIVE' });
      const effectiveAt = Date.parse(scheduled.body.effectiveAt);
      expect(effectiveAt - before).toBeGreaterThanOrEqual(7 * 86_400_000 - 1000);
      expect(effectiveAt - before).toBeLessThan(7 * 86_400_000 + 60_000);
      expect(await status()).toBe('ACTIVE');
      await ctx
        .http()
        .get(`/v1/credits/members/${memberId}/balance`)
        .set('Authorization', `Bearer ${rawKey}`)
        .expect(200);

      const team = await me();
      expect(team.organizations[0].scheduledSuspension).toEqual({
        effectiveAt: scheduled.body.effectiveAt,
        notice: unpaid.notice,
        contactEmail: 'support@octap.test',
      });
      expect(JSON.stringify(team)).not.toContain('UNPAID_LICENSE');
      expect(JSON.stringify(team)).not.toContain(unpaid.reason);
      const [event] = await events();
      expect(event).toMatchObject({
        type: 'organization.suspension_scheduled',
        payload: {
          changeRequestId: scheduled.body.changeRequestId,
          effectiveAt: scheduled.body.effectiveAt,
          notice: unpaid.notice,
          contactEmail: 'support@octap.test',
        },
      });
      expect(JSON.stringify(event)).not.toContain('UNPAID_LICENSE');
    });

    it('emails each active Owner when it is scheduled, applied, cancelled or lifted, never why', async () => {
      // Email set up: the queue's key and SMTP. Nothing is sent here, the rows are only queued.
      for (const [name, value] of Object.entries({
        SMTP_HOST: 'smtp.test',
        SMTP_PORT: '587',
        SMTP_USER: 'octap@test',
        SMTP_PASSWORD: 'x',
        MAIL_FROM: 'OctaP <octap@test>',
        OUTBOUND_EMAIL_KEY: Buffer.alloc(32, 7).toString('base64'),
      }))
        vi.stubEnv(name, value);
      const queued = async () =>
        (await ctx.db.select().from(schema.outboundEmails).orderBy(schema.outboundEmails.createdAt)).map((row) => ({
          to: row.toAddress,
          subject: row.subject,
          organizationId: row.organizationId,
        }));
      await suspend(unpaid).expect(201);
      await cancel().expect(201);
      await suspend({ ...unpaid, reasonCode: 'SUSPECTED_FRAUD', noticeDays: 0 }).expect(201);
      await ctx
        .http()
        .post(`/v1/platform/organizations/${orgId}/reinstate`)
        .set('Authorization', auth())
        .send({ reason: 'Checked, all fine' })
        .expect(201);
      const emails = await queued();
      // Only the Owner: not the Business Developer.
      expect(emails.map((email) => email.to)).toEqual(Array(4).fill('owner@example.com'));
      expect(emails.every((email) => email.organizationId === orgId)).toBe(true);
      expect(emails.map((email) => email.subject)).toEqual([
        expect.stringContaining('will be suspended on OctaP on'),
        expect.stringContaining('suspension of'),
        expect.stringContaining('is suspended on OctaP'),
        expect.stringContaining('is active again'),
      ]);
      const sealed = await ctx.db.select({ text: schema.outboundEmails.sealedText }).from(schema.outboundEmails);
      for (const { text } of sealed) expect(text).not.toContain('UNPAID');
    });

    it('replaces a scheduled suspension with a new one, and cancels it on request', async () => {
      const first = await suspend(unpaid).expect(201);
      const second = await suspend({ ...unpaid, noticeDays: 10 }).expect(201);
      const rows = await ctx.db
        .select({ id: schema.organizationChangeRequests.id, status: schema.organizationChangeRequests.status })
        .from(schema.organizationChangeRequests)
        .where(eq(schema.organizationChangeRequests.requestType, 'SUSPEND'));
      expect(rows).toEqual(
        expect.arrayContaining([
          { id: first.body.changeRequestId, status: 'CANCELLED' },
          { id: second.body.changeRequestId, status: 'APPROVED' },
        ]),
      );
      expect((await me()).organizations[0].scheduledSuspension.effectiveAt).toBe(second.body.effectiveAt);
      expect((await impact().expect(200)).body.scheduledSuspension).toEqual({
        changeRequestId: second.body.changeRequestId,
        effectiveAt: second.body.effectiveAt,
      });

      await cancel('owner').expect(403);
      await cancel().expect(201);
      await cancel().expect(409);
      expect((await me()).organizations[0]).not.toHaveProperty('scheduledSuspension');
      // The replaced schedule is cancelled with an event too, so nothing is dropped silently.
      expect((await events()).map((event) => event.type)).toEqual([
        'organization.suspension_scheduled',
        'organization.suspension_cancelled',
        'organization.suspension_scheduled',
        'organization.suspension_cancelled',
      ]);
      // Fraud found meanwhile: at once, replacing what was scheduled.
      await suspend(unpaid).expect(201);
      await suspend({ ...unpaid, reasonCode: 'SECURITY_INCIDENT', noticeDays: 0 }).expect(201);
      expect(await status()).toBe('SUSPENDED');
      await new OrganizationSuspensionWorker(ctx.app.get(OrganizationSuspensionsRepository)).pollOnce(
        new Date(Date.now() + 8 * 86_400_000),
      );
      expect((await events()).map((event) => event.type).slice(-3)).toEqual([
        'organization.suspension_scheduled',
        'organization.suspension_cancelled',
        'organization.suspended',
      ]);
    });

    it('suspends once the notice runs out, once, and drops one the organization outgrew', async () => {
      const { rawKey } = await seedCredential(ctx.db, orgId);
      const scheduled = await suspend({ ...unpaid, noticeDays: 5 }).expect(201);
      const worker = new OrganizationSuspensionWorker(ctx.app.get(OrganizationSuspensionsRepository));
      expect(await worker.pollOnce(new Date(Date.now() + 3_600_000))).toBe(0);
      expect(await status()).toBe('ACTIVE');

      const later = new Date(Date.now() + 6 * 86_400_000);
      expect(await worker.pollOnce(later)).toBe(1);
      expect(await worker.pollOnce(later)).toBe(0);
      expect(await status()).toBe('SUSPENDED');
      const refused = await ctx.http().get('/v1/credits/budget').set('Authorization', `Bearer ${rawKey}`).expect(403);
      expect(refused.body.code).toBe('ORGANIZATION_SUSPENDED');
      const team = await me();
      expect(team.suspendedOrganizations[0]).toMatchObject({
        suspendedAt: later.toISOString(),
        notice: unpaid.notice,
        contactEmail: 'support@octap.test',
      });
      expect((await events()).at(-1)).toMatchObject({
        type: 'organization.suspended',
        payload: { changeRequestId: scheduled.body.changeRequestId, suspendedAt: later.toISOString() },
      });
      const applied = await ctx.db.select().from(schema.auditLog).where(eq(schema.auditLog.organizationId, orgId));
      expect(applied).toContainEqual(
        expect.objectContaining({
          action: 'organization.suspended',
          actorType: 'SYSTEM',
          targetType: 'change_request',
          targetId: scheduled.body.changeRequestId,
        }),
      );

      // Reinstated, then a schedule outdated by a suspension made another way is cancelled, not applied.
      await ctx
        .http()
        .post(`/v1/platform/organizations/${orgId}/reinstate`)
        .set('Authorization', auth())
        .send({ reason: 'Paid' })
        .expect(201);
      const stale = await suspend({ ...unpaid, noticeDays: 5 }).expect(201);
      await ctx.db.update(schema.organizations).set({ status: 'ARCHIVED' }).where(eq(schema.organizations.id, orgId));
      expect(await ctx.app.get(OrganizationSuspensionsRepository).applyDue(later)).toBe(0);
      const [row] = await ctx.db
        .select({ status: schema.organizationChangeRequests.status })
        .from(schema.organizationChangeRequests)
        .where(eq(schema.organizationChangeRequests.id, stale.body.changeRequestId));
      expect(row.status).toBe('CANCELLED');
    });

    it('never lets a stale schedule suspend again: reinstating cancels it, and the old path is closed', async () => {
      const { rawKey } = await seedCredential(ctx.db, orgId);
      const scheduled = await suspend({ ...unpaid, noticeDays: 7 }).expect(201);
      // Day 1: fraud found, suspended at once (this replaces the schedule).
      await suspend({ ...unpaid, reasonCode: 'SUSPECTED_FRAUD', noticeDays: 0 }).expect(201);
      // Day 3: reinstated.
      await ctx
        .http()
        .post(`/v1/platform/organizations/${orgId}/reinstate`)
        .set('Authorization', auth())
        .send({ reason: 'Checked, all fine' })
        .expect(201);
      // Day 7: nothing left to apply, so the organization stays active.
      const worker = new OrganizationSuspensionWorker(ctx.app.get(OrganizationSuspensionsRepository));
      expect(await worker.pollOnce(new Date(Date.now() + 8 * 86_400_000))).toBe(0);
      expect(await status()).toBe('ACTIVE');
      // Its API key isn't refused as suspended (the 404: this test organization has no program).
      const keyAnswer = await ctx.http().get('/v1/credits/budget').set('Authorization', `Bearer ${rawKey}`);
      expect(keyAnswer.body.code).not.toBe('ORGANIZATION_SUSPENDED');
      expect(keyAnswer.status).not.toBe(403);
      const [first] = await ctx.db
        .select({ status: schema.organizationChangeRequests.status })
        .from(schema.organizationChangeRequests)
        .where(eq(schema.organizationChangeRequests.id, scheduled.body.changeRequestId));
      expect(first.status).toBe('CANCELLED');
      // A System Admin can't suspend through a reviewed request any more.
      expect((await propose('SUSPEND', {}, true).expect(400)).body.message).toContain('/suspend');

      // A schedule, then an Owner's own SUSPEND request approved the old way: the schedule goes too.
      await suspend({ ...unpaid, noticeDays: 5 }).expect(201);
      const own = await propose('SUSPEND').expect(201);
      await decide(own.body.id).expect(201);
      expect(await status()).toBe('SUSPENDED');
      const left = await ctx.db
        .select({ id: schema.organizationChangeRequests.id })
        .from(schema.organizationChangeRequests)
        .where(
          and(
            eq(schema.organizationChangeRequests.requestType, 'SUSPEND'),
            eq(schema.organizationChangeRequests.status, 'APPROVED'),
            sql`${schema.organizationChangeRequests.payload}->>'appliedAt' is null and ${schema.organizationChangeRequests.payload}->>'effectiveAt' is not null`,
          ),
        );
      expect(left).toEqual([]);
    });

    it('shows a System Admin what a suspension would stop, and nobody else', async () => {
      await seedProgram(ctx.db, orgId);
      await ctx.db.update(schema.programs).set({ pointValueVnd: 100 }).where(eq(schema.programs.organizationId, orgId));
      const { memberId } = await seedMember(ctx.db, orgId);
      await setOwnership(ctx.db, memberId, { confirmedBalance: 1200 });
      await seedMember(ctx.db, orgId);
      // A blocked customer and their points don't count: a suspension stops nothing for them.
      const blocked = (await seedMember(ctx.db, orgId)).memberId;
      await setOwnership(ctx.db, blocked, { confirmedBalance: 5000 });
      await ctx.db
        .update(schema.organizationCustomers)
        .set({ status: 'BLOCKED' })
        .where(eq(schema.organizationCustomers.id, blocked));
      await seedCredential(ctx.db, orgId);
      await ctx
        .http()
        .post(`/v1/console/organizations/${orgId}/webhooks/endpoints`)
        .set('Authorization', auth('owner'))
        .send({ url: 'https://merchant.example/hooks' })
        .expect(201);
      for (const actor of ['owner', 'developer', 'outsider']) await impact(actor).expect(403);
      const { body } = await impact().expect(200);
      expect(body).toMatchObject({
        organizationId: orgId,
        status: 'ACTIVE',
        customers: { total: 2, activeLast30Days: 0 },
        points: { held: 1200, valueVnd: 120_000 },
        vouchers: { live: 0, heldUnused: 0 },
        campaigns: { active: 0 },
        money: { openLicenseOrders: 0, openLicenseOrdersVnd: 0 },
        integrations: { activeApiKeys: 1, activeWebhookEndpoints: 1 },
        scheduledSuspension: null,
      });
      // OctaP looking at one organization's figures is in that organization's audit log.
      const reads = await ctx.db
        .select({ action: schema.auditLog.action, actorId: schema.auditLog.actorId })
        .from(schema.auditLog)
        .where(
          and(eq(schema.auditLog.organizationId, orgId), eq(schema.auditLog.action, 'platform.suspension_impact.read')),
        );
      expect(reads).toEqual([{ action: 'platform.suspension_impact.read', actorId: ids.admin }]);
      await ctx
        .http()
        .get(`/v1/platform/organizations/00000000-0000-4000-8000-000000000000/suspension-impact`)
        .set('Authorization', auth())
        .expect(404);
    });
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
  it('rejects with a reason from the list: the Owner reads its words and the note, never an internal one', async () => {
    const reject = (id: string, body: object) =>
      ctx.http().post(`/v1/platform/change-requests/${id}/reject`).set('Authorization', auth()).send(body);
    const ownerView = async (id: string) =>
      (
        await ctx
          .http()
          .get(`/v1/console/organizations/${orgId}/change-requests`)
          .set('Authorization', auth('owner'))
          .expect(200)
      ).body.items.find((item: { id: string }) => item.id === id);
    const shown = await propose('UPDATE_PROFILE', { name: 'Shown Name' }, true).expect(201);
    for (const body of [{ reasonCode: 'BORED' }, { reasonCode: 'OTHER' }, { reasonCode: 'INCOMPLETE', extra: 1 }])
      await reject(shown.body.id, body).expect(400);
    await reject(shown.body.id, { reasonCode: 'INCOMPLETE', note: 'Add the business licence' }).expect(201);
    expect(await ownerView(shown.body.id)).toMatchObject({
      status: 'REJECTED',
      reviewReasonCode: 'INCOMPLETE',
      reviewReason: 'Some details are missing: Add the business licence',
    });

    const hidden = await propose('UPDATE_PROFILE', { name: 'Hidden Name' }, true).expect(201);
    await reject(hidden.body.id, { reasonCode: 'SUSPECTED_FRAUD', note: 'same papers as another shop' }).expect(201);
    expect(await ownerView(hidden.body.id)).toMatchObject({
      reviewReasonCode: null,
      reviewReason: "The request doesn't meet OctaP's requirements",
    });
    // OctaP keeps the code and the note.
    const platform = (
      await ctx
        .http()
        .get(`/v1/platform/change-requests?status=REJECTED&organizationId=${orgId}`)
        .set('Authorization', auth())
        .expect(200)
    ).body.items.find((item: { id: string }) => item.id === hidden.body.id);
    expect(platform).toMatchObject({ reviewReasonCode: 'SUSPECTED_FRAUD', reviewNote: 'same papers as another shop' });
  });

  it('validates proposals/decisions and rejects unauthorized actors', async () => {
    await propose('SUSPEND', {}, false, 'developer').expect(403);
    await propose('SUSPEND', {}, false, 'outsider').expect(403);
    await propose('SUSPEND', {}, true, 'owner').expect(403);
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
        nationalId: testNationalId(),
        website: 'https://shop.example/',
        termsUrl: 'https://shop.example/terms',
        description: 'A shop that sells things',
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
