import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { and, eq } from 'drizzle-orm';
import {
  FOUNDER_CHANGE_MAX_DOCUMENT_BYTES,
  IDENTITY_CONSENT_VERSION,
  VERIFICATION_ATTEMPTS,
  type FounderChange,
} from '@octap/contracts';
import { createTestApp } from './support/app.js';
import { resetDb, schema, seedOrganization } from './support/db.js';
import { EkycClient, type EkycVerification } from '#infra/clients/ekyc/ekyc.client.js';
import { OrganizationIdentityCipher } from '#infra/db/organization-identity.cipher.js';

const ACTIONS = ['neutral', 'smile'];
/** A tiny "PNG" or "PDF": only the first bytes and the type matter. */
const png = (label: string) => Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47]), Buffer.from(label)]);
const pdf = (label: string) => Buffer.from(`%PDF-1.7 ${label}`);
const CCCD = '079200005678';

const answer = (status: EkycVerification['status'], reasons: string[] = []): EkycVerification => ({
  status,
  reasons,
  challengeId: 'ignored',
  liveness: { passed: status !== 'failed', reasons: [], liveScore: 0.9, frames: [] },
  faceMatch: { score: 0.6, threshold: 0.363, matched: status !== 'failed' },
  idCard: {
    nationalId: CCCD,
    fullName: 'TRẦN THỊ BÌNH',
    dateOfBirth: '1991-02-03',
    sex: 'F',
    expiryDate: '2036-02-03',
    issueDate: '2021-02-03',
    address: 'Somewhere private',
    sources: ['qr'],
    conflicts: [],
  },
});

describe('changing an organization’s founder', () => {
  let ctx: Awaited<ReturnType<typeof createTestApp>>;
  let orgId: string;
  let ids: Record<string, string>;
  let issued = 0;
  const answers: EkycVerification[] = [];
  const ekyc = {
    challenge: async () => {
      issued += 1;
      return {
        challengeId: `person-challenge-${issued}`,
        actions: ACTIONS,
        expiresAt: Math.floor(Date.now() / 1000) + 300,
        token: `person-token-${issued}`,
      };
    },
    verify: async () => answers.shift() ?? answer('passed'),
  };
  const auth = (actor: string) => `Bearer ${actor}`;
  const route = (path = '') => `/v1/console/organizations/${orgId}/founder-change${path}`;

  const ask = (actor: string, targetUserId: string, files: Buffer[] = [pdf('registration')]) => {
    let call = ctx
      .http()
      .post(route())
      .set('Authorization', auth(actor))
      .field('targetUserId', targetUserId)
      .field('reason', 'The company was sold; the new legal representative takes over');
    files.forEach((file, index) => {
      call = call.attach('documents', file, {
        filename: `document-${index}`,
        contentType: file[0] === 0x89 ? 'image/png' : 'application/pdf',
      });
    });
    return call;
  };
  const decide = (requestId: string, decision: 'approve' | 'reject', body: object = {}) =>
    ctx
      .http()
      .post(`/v1/platform/change-requests/${requestId}/${decision}`)
      .set('Authorization', auth('admin'))
      .send({ reason: 'Checked the registration against the register', ...body });
  const verifySelf = async (actor: string, status: number, nationalId = CCCD) => {
    const challenge = await ctx
      .http()
      .post('/v1/console/me/verification/challenge')
      .set('Authorization', auth(actor))
      .send({ consentVersion: IDENTITY_CONSENT_VERSION })
      .expect(201);
    let call = ctx
      .http()
      .post('/v1/console/me/verification/attempts')
      .set('Authorization', auth(actor))
      .field('token', challenge.body.token)
      .field('nationalId', nationalId)
      .field('fullName', 'Trần Thị Bình')
      .attach('front', png('front'), { filename: 'front.png', contentType: 'image/png' })
      .attach('back', png('back'), { filename: 'back.png', contentType: 'image/png' });
    for (const action of ACTIONS)
      call = call.attach('frames', png(action), { filename: `${action}.png`, contentType: 'image/png' });
    return call.expect(status);
  };
  const founder = async () =>
    (await ctx.db.select().from(schema.organizations).where(eq(schema.organizations.id, orgId)))[0].foundingOwnerId;
  const audit = async (action: string) =>
    ctx.db
      .select()
      .from(schema.auditLog)
      .where(and(eq(schema.auditLog.organizationId, orgId), eq(schema.auditLog.action, action)));

  beforeAll(async () => {
    ctx = await createTestApp(
      undefined,
      {
        verify: async (subject: string) => ({
          subject,
          email: `${subject}@example.com`,
          fullName: subject,
          avatarUrl: null,
          expiresAt: Math.floor(Date.now() / 1000) + 3600,
        }),
      },
      undefined,
      [{ provide: EkycClient, useValue: ekyc }],
    );
  });
  afterAll(async () => {
    await ctx?.close();
  });
  beforeEach(async () => {
    await resetDb(ctx.db);
    answers.length = 0;
    ids = {};
    orgId = (await seedOrganization(ctx.db)).id;
    for (const actor of ['founder', 'owner', 'developer', 'admin']) {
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

  it('applies once a System Admin approved and the new founder passed eKYC, and drops the documents', async () => {
    const asked = (await ask('founder', ids.owner, [pdf('registration'), png('cccd')]).expect(201))
      .body as FounderChange;
    expect(asked).toMatchObject({ state: 'PENDING', requestedByFounder: true, newFounderVerified: false });
    expect(asked.newFounder.id).toBe(ids.owner);
    expect(asked.documents).toHaveLength(2);

    // The System Admin sees the files, each look audited; the team never does.
    const file = await ctx
      .http()
      .get(`/v1/platform/change-requests/${asked.id}/documents/${asked.documents[0].id}`)
      .set('Authorization', auth('admin'))
      .expect(200);
    expect(file.headers['content-type']).toContain('application/pdf');
    expect(Buffer.from(file.body).toString('latin1')).toContain('registration');
    await ctx
      .http()
      .get(`/v1/platform/change-requests/${asked.id}/documents/${asked.documents[0].id}`)
      .set('Authorization', auth('founder'))
      .expect(403);
    expect(await audit('platform.founder_change_document.read')).toHaveLength(1);

    await decide(asked.id, 'approve').expect(201);
    const waiting = await ctx.http().get(route()).set('Authorization', auth('founder')).expect(200);
    expect(waiting.body.state).toBe('AWAITING_VERIFICATION');
    expect(await founder()).toBe(ids.founder);

    const passed = await verifySelf('owner', 201);
    expect(passed.body).toMatchObject({ verified: true, nationalIdLast4: '5678' });
    expect(await founder()).toBe(ids.owner);
    const applied = await ctx.http().get(route()).set('Authorization', auth('owner')).expect(200);
    expect(applied.body.state).toBe('APPLIED');
    expect(applied.body.documents.every((document: { available: boolean }) => !document.available)).toBe(true);
    expect(await audit('organization.founder_changed')).toHaveLength(1);
    await ctx
      .http()
      .get(`/v1/platform/change-requests/${asked.id}/documents/${asked.documents[0].id}`)
      .set('Authorization', auth('admin'))
      .expect(404);

    // The old founder is an Owner like any other now; the new one manages them.
    const staff = await ctx.http().get(`/v1/console/organizations/${orgId}/staff`).set('Authorization', auth('owner'));
    const byId = Object.fromEntries(staff.body.map((row: { id: string }) => [row.id, row]));
    expect(byId[ids.owner].founder).toBe(true);
    expect(byId[ids.founder]).toMatchObject({ founder: false, persona: 'BUSINESS_OWNER' });
  });

  it('applies at approval when the new founder is verified already; another Owner may ask and the founder object', async () => {
    await ctx.db
      .update(schema.systemUsers)
      .set({ identityVerifiedAt: new Date(), identityFullName: 'OWNER', identityNationalIdLast4: '1111' })
      .where(eq(schema.systemUsers.id, ids.owner));
    const asked = (await ask('owner', ids.owner).expect(201)).body as FounderChange;
    expect(asked).toMatchObject({ requestedByFounder: false, newFounderVerified: true });

    // Only the founder objects, and only to a change someone else asked for.
    await ctx.http().post(route('/objection')).set('Authorization', auth('owner')).send({ reason: 'x' }).expect(403);
    const objected = await ctx
      .http()
      .post(route('/objection'))
      .set('Authorization', auth('founder'))
      .send({ reason: 'I did not sell the company' })
      .expect(200);
    expect(objected.body.objection.reason).toBe('I did not sell the company');
    const queued = await ctx
      .http()
      .get('/v1/platform/change-requests?status=PENDING')
      .set('Authorization', auth('admin'))
      .expect(200);
    expect(queued.body.items[0].payload.objection.reason).toBe('I did not sell the company');

    await decide(asked.id, 'approve').expect(201);
    expect(await founder()).toBe(ids.owner);
    expect((await ctx.http().get(route()).set('Authorization', auth('owner'))).body.state).toBe('APPLIED');
  });

  describe('of a company verified through the old founder’s authorization letter', () => {
    const day = (offset: number) =>
      new Date(Date.now() + 7 * 3_600_000 + offset * 86_400_000).toISOString().slice(0, 10);
    const oldUntil = new Date(Date.now() + 20 * 86_400_000);
    const organization = async () =>
      (await ctx.db.select().from(schema.organizations).where(eq(schema.organizations.id, orgId)))[0];
    const certificate = async (status: 'PENDING' | 'ACCEPTED') => {
      const [row] = await ctx.db
        .insert(schema.organizationRegistrationCertificates)
        .values({
          organizationId: orgId,
          userId: ids.founder,
          taxId: '0312345678',
          representativeName: 'Le Van Dai',
          representativeNationalIdEncrypted: 'sealed',
          representativeNationalIdLast4: '0001',
          representativeNationalIdLookup: 'representative-lookup',
          mimetype: 'application/pdf',
          fileEncrypted: Buffer.from('sealed'),
          authorizationMimetype: 'application/pdf',
          authorizationFileEncrypted: Buffer.from('sealed'),
          authorizationSignedOn: day(-10),
          authorizationExpiresOn: day(20),
          status,
        })
        .returning();
      return row.id;
    };
    const certificates = async () =>
      (await ctx.db.select().from(schema.organizationRegistrationCertificates)).map((row) => ({
        status: row.status,
        files: !!(row.fileEncrypted ?? row.authorizationFileEncrypted),
      }));
    const verifiedOwner = () =>
      ctx.db
        .update(schema.systemUsers)
        .set({ identityVerifiedAt: new Date(), identityFullName: 'TRẦN THỊ BÌNH' })
        .where(eq(schema.systemUsers.id, ids.owner));
    const company = (verificationStatus: 'VERIFIED' | 'IN_REVIEW', authorizedUntil: Date) =>
      ctx.db
        .update(schema.organizations)
        .set({ organizationType: 'COMPANY', taxId: '0312345678', verificationStatus, authorizedUntil })
        .where(eq(schema.organizations.id, orgId));

    it('counts the new founder’s letter instead, after the System Admin says its dates', async () => {
      await company('VERIFIED', oldUntil);
      await certificate('ACCEPTED');
      await certificate('PENDING');
      await verifiedOwner();
      const asked = (await ask('owner', ids.owner).expect(201)).body as FounderChange;
      await decide(asked.id, 'approve').expect(400);
      await decide(asked.id, 'approve', { authorization: { signedOn: day(-1) } }).expect(400);
      await decide(asked.id, 'approve', { authorization: { signedOn: day(-1), expiresOn: day(500) } }).expect(400);
      expect(await founder()).toBe(ids.founder);

      await decide(asked.id, 'approve', { authorization: { signedOn: day(-1), expiresOn: day(200) } }).expect(201);
      expect(await founder()).toBe(ids.owner);
      const org = await organization();
      expect(org.verificationStatus).toBe('VERIFIED');
      expect(org.authorizedUntil!.toISOString()).toBe(new Date(`${day(200)}T23:59:59.999+07:00`).toISOString());
      expect(await certificates()).toEqual([
        { status: 'REPLACED', files: false },
        { status: 'REPLACED', files: false },
      ]);
    });

    it('ends the authorization when the new founder is the representative, also when eKYC comes later', async () => {
      await company('VERIFIED', oldUntil);
      await certificate('ACCEPTED');
      const asked = (await ask('founder', ids.owner).expect(201)).body as FounderChange;
      await decide(asked.id, 'approve', { authorization: null }).expect(201);
      // Approved and waiting for eKYC: the old founder's letter still counts.
      expect((await organization()).authorizedUntil!.getTime()).toBe(oldUntil.getTime());

      await verifySelf('owner', 201);
      expect(await organization()).toMatchObject({
        foundingOwnerId: ids.owner,
        verificationStatus: 'VERIFIED',
        authorizedUntil: null,
      });
      expect(await certificates()).toEqual([{ status: 'REPLACED', files: false }]);
    });

    it('asks the new founder to verify when the old founder’s next letter was still in review', async () => {
      await company('IN_REVIEW', new Date(Date.now() - 86_400_000));
      await certificate('PENDING');
      await verifiedOwner();
      const asked = (await ask('owner', ids.owner).expect(201)).body as FounderChange;
      await decide(asked.id, 'approve', { authorization: { signedOn: day(-1), expiresOn: day(200) } }).expect(201);
      expect(await organization()).toMatchObject({ verificationStatus: 'NOT_VERIFIED', authorizedUntil: null });
    });
  });

  it('refuses what it can’t do, keeps one at a time, and drops the files on rejection or cancelling', async () => {
    await ask('founder', ids.developer).expect(400); // not an Owner
    await ask('founder', ids.founder).expect(400); // the founder already
    await ask('developer', ids.owner).expect(403); // only Owners ask
    await ask('founder', ids.owner, []).expect(400);
    await ask('founder', ids.owner, [Buffer.from('not a document')]).expect(400);

    const first = (await ask('founder', ids.owner).expect(201)).body as FounderChange;
    await ask('owner', ids.owner).expect(409);
    await decide(first.id, 'reject').expect(201);
    const rejected = await ctx.http().get(route()).set('Authorization', auth('founder')).expect(200);
    expect(rejected.body).toMatchObject({ state: 'REJECTED', reviewReason: expect.any(String) });
    expect(rejected.body.documents[0].available).toBe(false);

    const second = (await ask('owner', ids.owner).expect(201)).body as FounderChange;
    // The developer can't see or cancel it; the Owner who asked can.
    await ctx.http().get(route()).set('Authorization', auth('developer')).expect(403);
    await ctx.http().post(route('/cancel')).set('Authorization', auth('developer')).expect(403);
    const cancelled = await ctx.http().post(route('/cancel')).set('Authorization', auth('owner')).expect(200);
    expect(cancelled.body).toMatchObject({ id: second.id, state: 'CANCELLED' });
    await ctx.http().post(route('/cancel')).set('Authorization', auth('owner')).expect(404);
    expect(await founder()).toBe(ids.founder);

    // A new founder who stopped being an Owner can't be approved.
    const third = (await ask('founder', ids.owner).expect(201)).body as FounderChange;
    await ctx.db
      .update(schema.organizationMemberships)
      .set({ role: 'BUSINESS_DEVELOPER' })
      .where(eq(schema.organizationMemberships.systemUserId, ids.owner));
    expect((await decide(third.id, 'approve').expect(409)).body.message).toContain('no longer an active Owner');
  });

  it('checks the person’s own eKYC: consent first, attempts counted, one CCCD per account', async () => {
    await ctx
      .http()
      .post('/v1/console/me/verification/challenge')
      .set('Authorization', auth('owner'))
      .send({ consentVersion: 'old' })
      .expect(400);

    answers.push(answer('failed', ['face_mismatch']));
    const failed = await verifySelf('owner', 201);
    expect(failed.body).toMatchObject({ verified: false, attemptsLeft: VERIFICATION_ATTEMPTS - 1 });
    expect(failed.body.lastAttempt).toMatchObject({ outcome: 'FAILED', reasons: ['face_mismatch'] });

    // The founder holds this CCCD already: nobody else verifies with it.
    await ctx.db
      .update(schema.systemUsers)
      .set({
        identityVerifiedAt: new Date(),
        identityNationalIdLookup: ctx.app.get(OrganizationIdentityCipher).lookup(CCCD),
      })
      .where(eq(schema.systemUsers.id, ids.founder));
    await verifySelf('owner', 409);

    const state = await ctx.http().get('/v1/console/me/verification').set('Authorization', auth('owner')).expect(200);
    expect(state.body).toMatchObject({ verified: false, attemptsLeft: VERIFICATION_ATTEMPTS - 1 });
    // Nothing of the photos is kept: only the outcome and the CCCD's last four digits.
    const rows = await ctx.db
      .select()
      .from(schema.personVerifications)
      .where(eq(schema.personVerifications.userId, ids.owner));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ nationalIdLast4: '5678', consentVersion: IDENTITY_CONSENT_VERSION });
  });

  it('refuses a malformed request, an objection out of turn, a missing file, and eKYC once done or out of tries', async () => {
    const raw = (fields: Record<string, string>) => {
      let call = ctx.http().post(route()).set('Authorization', auth('founder'));
      for (const [key, value] of Object.entries(fields)) call = call.field(key, value);
      return call.attach('documents', pdf('registration'), { filename: 'r.pdf', contentType: 'application/pdf' });
    };
    await raw({ targetUserId: 'not-a-uuid', reason: 'Sold' }).expect(400);
    await raw({ targetUserId: ids.owner, reason: '   ' }).expect(400);
    await raw({ targetUserId: ids.owner, reason: 'x'.repeat(1001) }).expect(400);
    await ask('founder', ids.owner, [
      Buffer.concat([pdf('big'), Buffer.alloc(FOUNDER_CHANGE_MAX_DOCUMENT_BYTES)]),
    ]).expect(413);
    // Nothing is waiting: nothing to object to or cancel, and no change shows.
    await ctx.http().post(route('/objection')).set('Authorization', auth('founder')).send({ reason: 'No' }).expect(404);
    expect((await ctx.http().get(route()).set('Authorization', auth('owner')).expect(200)).body).toEqual({});

    // The founder can't object to their own request, nor once OctaP decided; a third Owner can't cancel.
    const own = (await ask('founder', ids.owner).expect(201)).body as FounderChange;
    await ctx.http().post(route('/objection')).set('Authorization', auth('founder')).send({ reason: 'No' }).expect(409);
    await ctx
      .http()
      .get(`/v1/platform/change-requests/${own.id}/documents/00000000-0000-4000-8000-000000000000`)
      .set('Authorization', auth('admin'))
      .expect(404);
    await ctx.db.insert(schema.organizationMemberships).values({
      organizationId: orgId,
      systemUserId: ids.admin,
      role: 'OWNER',
    });
    await ctx.http().post(route('/cancel')).set('Authorization', auth('admin')).expect(403);
    await ctx.http().post(route('/cancel')).set('Authorization', auth('founder')).expect(200);
    const other = (await ask('owner', ids.owner).expect(201)).body as FounderChange;
    await decide(other.id, 'approve').expect(201);
    await ctx.http().post(route('/objection')).set('Authorization', auth('founder')).send({ reason: 'No' }).expect(409);

    // A malformed attempt is refused before it counts.
    const challenge = async () =>
      (
        await ctx
          .http()
          .post('/v1/console/me/verification/challenge')
          .set('Authorization', auth('owner'))
          .send({ consentVersion: IDENTITY_CONSENT_VERSION })
          .expect(201)
      ).body.token as string;
    const attempt = (fields: Record<string, string>, frames = ACTIONS.length) => {
      let call = ctx.http().post('/v1/console/me/verification/attempts').set('Authorization', auth('owner'));
      for (const [key, value] of Object.entries(fields)) call = call.field(key, value);
      call = call
        .attach('front', png('front'), { filename: 'front.png', contentType: 'image/png' })
        .attach('back', png('back'), { filename: 'back.png', contentType: 'image/png' });
      for (let index = 0; index < frames; index += 1)
        call = call.attach('frames', png(`frame-${index}`), { filename: `f${index}.png`, contentType: 'image/png' });
      return call;
    };
    const token = await challenge();
    const good = { token, nationalId: CCCD, fullName: 'Trần Thị Bình' };
    await attempt({ nationalId: CCCD, fullName: 'Trần Thị Bình' }).expect(400);
    await attempt({ ...good, nationalId: '123' }).expect(400);
    await attempt({ ...good, fullName: 'B' }).expect(400);
    await attempt(good, 0).expect(400);
    await attempt(good, 1).expect(400);
    await attempt({ ...good, token: 'someone-else' }).expect(400);
    expect(
      (await ctx.http().get('/v1/console/me/verification').set('Authorization', auth('owner'))).body,
    ).toMatchObject({
      attemptsLeft: VERIFICATION_ATTEMPTS,
    });

    // Out of tries: no new challenge. Verified: none needed.
    for (let index = 0; index < VERIFICATION_ATTEMPTS; index += 1) {
      answers.push(answer('failed', ['face_mismatch']));
      await verifySelf('owner', 201);
    }
    await ctx
      .http()
      .post('/v1/console/me/verification/challenge')
      .set('Authorization', auth('owner'))
      .send({ consentVersion: IDENTITY_CONSENT_VERSION })
      .expect(409);
    await verifySelf('developer', 201);
    expect(await founder()).toBe(ids.founder);
    await ctx
      .http()
      .post('/v1/console/me/verification/challenge')
      .set('Authorization', auth('developer'))
      .send({ consentVersion: IDENTITY_CONSENT_VERSION })
      .expect(409);
  });
});
