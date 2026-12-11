import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { desc, eq } from 'drizzle-orm';
import { ORGANIZATIONS_PER_ACCOUNT, VERIFICATION_ATTEMPTS } from '@octap/contracts';
import { createTestApp } from './support/app.js';
import { resetDb, schema, seedLicensePlans, seedOrganization } from './support/db.js';
import { EkycClient, type EkycVerification } from '#infra/clients/ekyc/ekyc.client.js';
import { VerificationEvidenceRetentionWorker } from '#domain/identity/verification-evidence-retention.worker.js';
import { OrganizationVerificationsRepository } from '#infra/db/repositories/organization-verifications.repository.js';

const ACTIONS = ['neutral', 'smile', 'turn_left', 'eyes_closed'];
/** A tiny "PNG": the eKYC service is faked, so only the bytes and the type matter. */
const png = (label: string) => Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47]), Buffer.from(label)]);
const OTP_KEY = Buffer.alloc(32, 9).toString('base64');

const answer = (
  status: EkycVerification['status'],
  reasons: string[] = [],
  nationalId = '079200001234',
): EkycVerification => ({
  status,
  reasons,
  challengeId: 'ignored',
  liveness: { passed: status !== 'failed', reasons: [], liveScore: 0.91, frames: [] },
  faceMatch: { score: 0.52, threshold: 0.363, matched: true },
  idCard: {
    nationalId,
    fullName: 'NGUYỄN VĂN AN',
    dateOfBirth: '1990-01-02',
    sex: 'M',
    expiryDate: '2035-01-02',
    issueDate: '2021-01-02',
    address: 'Somewhere private',
    sources: ['qr', 'mrz'],
    conflicts: [],
  },
});

describe('organization onboarding: phone, limits and eKYC', () => {
  let ctx: Awaited<ReturnType<typeof createTestApp>>;
  let ids: Record<string, string>;
  let issued = 0;
  const answers: EkycVerification[] = [];
  const sent: { expectedNationalId?: string; expectedFullName?: string; frames: number }[] = [];
  const ekyc = {
    challenge: async () => {
      issued += 1;
      return {
        challengeId: `challenge-${issued}`,
        actions: ACTIONS,
        expiresAt: Math.floor(Date.now() / 1000) + 300,
        token: `token-${issued}`,
      };
    },
    verify: async (input: { expectedNationalId?: string; expectedFullName?: string; frames: unknown[] }) => {
      sent.push({
        expectedNationalId: input.expectedNationalId,
        expectedFullName: input.expectedFullName,
        frames: input.frames.length,
      });
      return answers.shift() ?? answer('passed');
    },
  };
  const google = {
    verify: async (subject: string) => ({
      subject,
      email: `${subject}@example.com`,
      fullName: subject,
      avatarUrl: null,
      expiresAt: Math.floor(Date.now() / 1000) + 3600,
    }),
  };
  const bearer = (actor: string) => `Bearer ${actor}`;

  beforeAll(async () => {
    ctx = await createTestApp(undefined, google, undefined, [{ provide: EkycClient, useValue: ekyc }]);
  });
  afterAll(async () => {
    await ctx?.close();
  });
  beforeEach(async () => {
    vi.stubEnv('ORGANIZATION_IDENTITY_ENCRYPTION_KEY', Buffer.alloc(32, 7).toString('base64'));
    vi.stubEnv('OTP_DELIVERY', 'mock');
    vi.stubEnv('OTP_CODE_KEY', OTP_KEY);
    await resetDb(ctx.db);
    await seedLicensePlans(ctx.db);
    answers.length = 0;
    sent.length = 0;
    ids = {};
    for (const actor of ['applicant', 'other', 'stranger', 'admin']) {
      ids[actor] = (await ctx.http().post('/v1/console/auth/google').send({ idToken: actor }).expect(201)).body.user.id;
    }
    await ctx.db
      .update(schema.systemUsers)
      .set({ systemRole: 'SYSTEM_ADMIN' })
      .where(eq(schema.systemUsers.id, ids.admin));
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  const household = (slug: string, nationalId = '079200001234') => ({
    name: `Shop ${slug}`,
    slug,
    organizationType: 'INDIVIDUAL_HOUSEHOLD',
    representativeName: 'Nguyen Van An',
    nationalId,
    termsUrl: 'https://shop.example/terms',
    description: 'Coffee and cakes',
  });
  const apply = (body: object, actor = 'applicant') =>
    ctx.http().post('/v1/console/organization-requests').set('Authorization', bearer(actor)).send(body);
  const organizationOf = async (requestId: string) =>
    (
      await ctx.db
        .select({ id: schema.organizationChangeRequests.organizationId })
        .from(schema.organizationChangeRequests)
        .where(eq(schema.organizationChangeRequests.id, requestId))
    )[0].id!;
  const organization = async (id: string) =>
    (await ctx.db.select().from(schema.organizations).where(eq(schema.organizations.id, id)))[0];
  const challenge = (orgId: string, actor = 'applicant') =>
    ctx.http().post(`/v1/console/organizations/${orgId}/verification/challenge`).set('Authorization', bearer(actor));
  const submit = (orgId: string, token: string, actor = 'applicant', extra: Record<string, string> = {}) => {
    let req = ctx
      .http()
      .post(`/v1/console/organizations/${orgId}/verification`)
      .set('Authorization', bearer(actor))
      .field('token', token)
      .attach('front', png('front'), { filename: 'front.png', contentType: 'image/png' })
      .attach('back', png('back'), { filename: 'back.png', contentType: 'image/png' });
    for (const [index] of ACTIONS.entries())
      req = req.attach('frames', png(`frame-${index}`), { filename: `f${index}.png`, contentType: 'image/png' });
    for (const [key, value] of Object.entries(extra)) req = req.field(key, value);
    return req;
  };
  const attempt = async (orgId: string, status = 201, extra: Record<string, string> = {}) => {
    const { token } = (await challenge(orgId).expect(201)).body as { token: string };
    return submit(orgId, token, 'applicant', extra).expect(status);
  };
  const lastCode = async (phoneNumber: string) => {
    const [row] = await ctx.db
      .select({ code: schema.testMessages.code })
      .from(schema.testMessages)
      .innerJoin(schema.oneTimeCodes, eq(schema.oneTimeCodes.id, schema.testMessages.oneTimeCodeId))
      .where(eq(schema.oneTimeCodes.destination, phoneNumber))
      .orderBy(desc(schema.testMessages.createdAt))
      .limit(1);
    return row!.code!;
  };

  describe('before applying', () => {
    it('needs a verified phone number, one account per number', async () => {
      await ctx.db.update(schema.systemUsers).set({ phoneVerifiedAt: null });
      expect(
        (await ctx.http().get('/v1/console/me/onboarding').set('Authorization', bearer('applicant')).expect(200)).body,
      ).toEqual({ phoneNumber: null, phoneVerifiedAt: null, organizationCount: 0, organizationLimit: 5 });
      expect((await apply(household('first')).expect(409)).body.message).toMatch(/Verify your phone number/);

      const code = (number: string, actor = 'applicant') =>
        ctx.http().post('/v1/console/me/phone/code').set('Authorization', bearer(actor)).send({ phoneNumber: number });
      const confirm = (number: string, value: string, actor = 'applicant') =>
        ctx
          .http()
          .post('/v1/console/me/phone')
          .set('Authorization', bearer(actor))
          .send({ phoneNumber: number, code: value });
      await code('12345').expect(400);
      expect((await code('0912 345 678').expect(201)).body.phoneNumber).toBe('+84912345678');
      await confirm('+84912345678', '000000').expect(400);
      // A wrong code takes one of five tries; the right one still works.
      await confirm('+84912345678', await lastCode('+84912345678')).expect(201);
      const me = await ctx.http().get('/v1/console/me/onboarding').set('Authorization', bearer('applicant'));
      expect(me.body).toMatchObject({ phoneNumber: '+84912345678', phoneVerifiedAt: expect.any(String) });
      await code('0912345678').expect(400); // Already theirs.

      // A number on another account gets a code too, and is refused only with the right one.
      await ctx.db
        .update(schema.systemUsers)
        .set({ phoneNumber: '+84987654321' })
        .where(eq(schema.systemUsers.id, ids.other));
      await code('0987 654 321').expect(201);
      await confirm('+84987654321', await lastCode('+84987654321')).expect(409);

      await apply(household('first')).expect(201);
    });

    it('requires the terms of use link and the description, and keeps them on the organization', async () => {
      await apply({ ...household('terms'), termsUrl: undefined }).expect(400);
      await apply({ ...household('terms'), termsUrl: 'http://shop.example/terms' }).expect(400);
      await apply({ ...household('terms'), description: 'x'.repeat(1001) }).expect(400);
      for (const description of [undefined, '', '   ', null])
        expect((await apply({ ...household('terms'), description }).expect(400)).body.message).toBe(
          'Describe what your business does',
        );
      const request = (await apply(household('terms')).expect(201)).body.id as string;
      const listed = await ctx
        .http()
        .get('/v1/platform/organization-requests')
        .set('Authorization', bearer('admin'))
        .expect(200);
      expect(listed.body.find((row: { id: string }) => row.id === request)).toMatchObject({
        termsUrl: 'https://shop.example/terms',
        description: 'Coffee and cakes',
        verificationStatus: 'NOT_VERIFIED',
      });

      await ctx
        .http()
        .post(`/v1/platform/organization-requests/${request}/approve`)
        .set('Authorization', bearer('admin'))
        .send({ reason: 'ok' })
        .expect(201);
      const orgId = await organizationOf(request);
      await ctx
        .http()
        .patch(`/v1/console/organizations/${orgId}/profile`)
        .set('Authorization', bearer('applicant'))
        .send({ description: '' })
        .expect(400);
      await ctx
        .http()
        .patch(`/v1/console/organizations/${orgId}/profile`)
        .set('Authorization', bearer('applicant'))
        .send({ termsUrl: 'https://shop.example/terms-v2', description: '  Coffee, cakes and tea  ' })
        .expect(200);
      const shown = await ctx
        .http()
        .get(`/v1/console/organizations/${orgId}`)
        .set('Authorization', bearer('applicant'))
        .expect(200);
      expect(shown.body).toMatchObject({
        termsUrl: 'https://shop.example/terms-v2',
        description: 'Coffee, cakes and tea',
      });
      const [audit] = await ctx.db
        .select()
        .from(schema.auditLog)
        .where(eq(schema.auditLog.action, 'organization.profile_updated'));
      expect(audit.changes).toEqual({
        termsUrl: { from: 'https://shop.example/terms', to: 'https://shop.example/terms-v2' },
        description: { from: 'Coffee and cakes', to: 'Coffee, cakes and tea' },
      });
    });

    it(`limits an account to ${ORGANIZATIONS_PER_ACCOUNT} organizations, counting the ones waiting`, async () => {
      for (let index = 0; index < ORGANIZATIONS_PER_ACCOUNT; index += 1)
        await apply({ ...household(`shop-${index}`), nationalId: undefined, representativeName: 'An' }).expect(201);
      const refused = await apply({ ...household('one-more'), nationalId: undefined }).expect(409);
      expect(refused.body.message).toMatch(/at most 5 organizations/);
      const me = await ctx.http().get('/v1/console/me/onboarding').set('Authorization', bearer('applicant'));
      expect(me.body.organizationCount).toBe(5);
    });

    it('keeps a CCCD and a tax ID to one account', async () => {
      await apply(household('mine')).expect(201);
      await apply(household('mine-too')).expect(201); // The same account may reuse its own.
      expect((await apply(household('theirs'), 'other').expect(409)).body.message).toMatch(/CCCD/);
      const company = {
        name: 'Company',
        slug: 'company',
        organizationType: 'COMPANY',
        legalName: 'An Co',
        taxId: '0312345678',
        termsUrl: 'https://co.example/terms',
        description: 'Imports',
      };
      await apply(company).expect(201);
      const copy = { ...company, slug: 'copy', taxId: '0312345678'.toLowerCase() };
      expect((await apply(copy, 'other').expect(409)).body.message).toMatch(/tax ID/);
    });
  });

  describe('eKYC', () => {
    it('approves the application when the check passes, with no System Admin', async () => {
      const request = (await apply(household('passes')).expect(201)).body.id as string;
      const orgId = await organizationOf(request);
      const ch = await challenge(orgId).expect(201);
      expect(ch.body).toMatchObject({ challengeId: expect.any(String), actions: ACTIONS, token: expect.any(String) });

      const result = await submit(orgId, ch.body.token).expect(201);
      expect(result.body).toMatchObject({
        organizationStatus: 'ACTIVE',
        verificationStatus: 'VERIFIED',
        attemptsLeft: VERIFICATION_ATTEMPTS,
        latest: { outcome: 'PASSED', idCard: { nationalIdLast4: '1234', fullName: 'NGUYỄN VĂN AN' } },
      });
      expect(JSON.stringify(result.body)).not.toContain('079200001234');
      expect(JSON.stringify(result.body)).not.toContain('Somewhere private');
      // The card is checked against the CCCD on file and the representative.
      expect(sent).toEqual([{ expectedNationalId: '079200001234', expectedFullName: 'Nguyen Van An', frames: 4 }]);

      const [membership] = await ctx.db
        .select()
        .from(schema.organizationMemberships)
        .where(eq(schema.organizationMemberships.organizationId, orgId));
      expect(membership).toMatchObject({ systemUserId: ids.applicant, role: 'OWNER', status: 'ACTIVE' });
      const [application] = await ctx.db
        .select()
        .from(schema.organizationChangeRequests)
        .where(eq(schema.organizationChangeRequests.id, request));
      expect(application).toMatchObject({ status: 'APPROVED', reviewedById: null });
      const audit = await ctx.db.select().from(schema.auditLog).where(eq(schema.auditLog.organizationId, orgId));
      expect(audit.find((row) => row.action === 'change_request.approved')).toMatchObject({
        actorType: 'SYSTEM',
        actorId: null,
      });
      expect(audit.find((row) => row.action === 'organization.verification_attempted')).toMatchObject({
        actorId: ids.applicant,
        changes: { outcome: 'PASSED', reasons: [], verificationStatus: 'VERIFIED' },
      });

      // A verified organization takes no more.
      await submit(orgId, ch.body.token).expect(409);
      await challenge(orgId).expect(409);
    });

    it('lets only the applicant, then the Owner, verify, with their own challenge', async () => {
      const orgId = await organizationOf((await apply(household('who')).expect(201)).body.id);
      await challenge(orgId, 'stranger').expect(403);
      await ctx
        .http()
        .get(`/v1/console/organizations/${orgId}/verification`)
        .set('Authorization', bearer('other'))
        .expect(403);
      expect(
        (
          await ctx
            .http()
            .get(`/v1/console/organizations/${orgId}/verification`)
            .set('Authorization', bearer('applicant'))
        ).body,
      ).toMatchObject({ verificationStatus: 'NOT_VERIFIED', latest: null, attemptsLeft: VERIFICATION_ATTEMPTS });
      const mine = (await challenge(orgId).expect(201)).body.token as string;
      // Someone else is refused before the token is looked at, so it isn't used up.
      await submit(orgId, mine, 'stranger').expect(403);
      await submit(orgId, 'made-up').expect(400);
      // A token issued for another organization doesn't work here either.
      const otherOrg = await organizationOf((await apply(household('who-else')).expect(201)).body.id);
      const elsewhere = (await challenge(otherOrg).expect(201)).body.token as string;
      await submit(orgId, elsewhere).expect(400);
      await submit(orgId, mine).expect(201);
    });

    it('sends an unsure check to a System Admin with its photos, encrypted, and approves on their word', async () => {
      const request = (await apply(household('unsure')).expect(201)).body.id as string;
      const orgId = await organizationOf(request);
      answers.push(answer('review', ['face_match_uncertain']));
      const result = await attempt(orgId);
      expect(result.body).toMatchObject({
        organizationStatus: 'PENDING_APPROVAL',
        verificationStatus: 'IN_REVIEW',
        latest: { outcome: 'REVIEW', reasons: ['face_match_uncertain'] },
      });
      await challenge(orgId).expect(409);

      const [evidence] = await ctx.db.select().from(schema.organizationVerificationEvidence);
      expect(evidence.organizationId).toBe(orgId);
      expect(evidence.encrypted.includes(Buffer.from('frame-0'))).toBe(false);

      const queue = await ctx
        .http()
        .get('/v1/platform/verifications')
        .set('Authorization', bearer('admin'))
        .expect(200);
      expect(queue.body).toEqual([
        expect.objectContaining({
          organizationId: orgId,
          applicantEmail: 'applicant@example.com',
          nationalIdLast4: '1234',
          photos: ['front', 'back', 'frame-0', 'frame-1', 'frame-2', 'frame-3'],
          actions: ACTIONS,
          attempts: 1,
        }),
      ]);
      await ctx.http().get('/v1/platform/verifications').set('Authorization', bearer('applicant')).expect(403);
      const photo = await ctx
        .http()
        .get(`/v1/platform/verifications/${orgId}/photos/frame-2`)
        .set('Authorization', bearer('admin'))
        .buffer(true)
        .parse((res, done) => {
          const chunks: Buffer[] = [];
          res.on('data', (chunk: Buffer) => chunks.push(chunk));
          res.on('end', () => done(null, Buffer.concat(chunks)));
        })
        .expect(200);
      expect(photo.headers['content-type']).toBe('image/png');
      expect(photo.body).toEqual(png('frame-2'));
      await ctx
        .http()
        .get(`/v1/platform/verifications/${orgId}/photos/selfie`)
        .set('Authorization', bearer('admin'))
        .expect(404);
      const looks = await ctx.db
        .select()
        .from(schema.auditLog)
        .where(eq(schema.auditLog.action, 'platform.verification_photo.read'));
      expect(looks).toHaveLength(1);
      expect(looks[0]).toMatchObject({ actorId: ids.admin, changes: { photo: 'frame-2' } });

      const review = (decision: string, body: object) =>
        ctx
          .http()
          .post(`/v1/platform/verifications/${orgId}/${decision}`)
          .set('Authorization', bearer('admin'))
          .send(body);
      await review('approve', {}).expect(400);
      await review('approve', { reason: 'Same person, checked the card' }).expect(201);
      expect(await organization(orgId)).toMatchObject({ status: 'ACTIVE', verificationStatus: 'VERIFIED' });
      expect(await ctx.db.select().from(schema.organizationVerificationEvidence)).toEqual([]);
      const state = await ctx
        .http()
        .get(`/v1/console/organizations/${orgId}/verification`)
        .set('Authorization', bearer('applicant'))
        .expect(200);
      expect(state.body.reviewReason).toBe('Same person, checked the card');
      await review('approve', { reason: 'again' }).expect(409);
    });

    it(`gives ${VERIFICATION_ATTEMPTS} tries, then sends the last to review; a rejection closes the application`, async () => {
      const request = (await apply(household('fails')).expect(201)).body.id as string;
      const orgId = await organizationOf(request);
      // A challenge works once.
      answers.push(answer('failed', ['action_not_performed']));
      const once = (await challenge(orgId).expect(201)).body.token as string;
      await submit(orgId, once).expect(201);
      await submit(orgId, once).expect(400);
      for (let index = 2; index < VERIFICATION_ATTEMPTS; index += 1) {
        answers.push(answer('failed', ['spoof_suspected']));
        const result = await attempt(orgId);
        expect(result.body).toMatchObject({
          verificationStatus: 'NOT_VERIFIED',
          attemptsLeft: VERIFICATION_ATTEMPTS - index,
        });
      }
      expect(await ctx.db.select().from(schema.organizationVerificationEvidence)).toEqual([]);
      answers.push(answer('failed', ['spoof_suspected']));
      expect((await attempt(orgId)).body).toMatchObject({
        verificationStatus: 'IN_REVIEW',
        attemptsLeft: 0,
      });
      expect(await ctx.db.select().from(schema.organizationVerificationEvidence)).toHaveLength(1);

      await ctx
        .http()
        .post(`/v1/platform/verifications/${orgId}/reject`)
        .set('Authorization', bearer('admin'))
        .send({ reason: 'A photo of a screen' })
        .expect(201);
      expect(await organization(orgId)).toMatchObject({ status: 'ARCHIVED', verificationStatus: 'REJECTED' });
      const [application] = await ctx.db
        .select()
        .from(schema.organizationChangeRequests)
        .where(eq(schema.organizationChangeRequests.id, request));
      expect(application).toMatchObject({ status: 'REJECTED', reviewedById: ids.admin, reason: 'A photo of a screen' });
      expect(await ctx.db.select().from(schema.organizationVerificationEvidence)).toEqual([]);
    });

    it('checks a company’s representative by the CCCD they type, and keeps Enterprise for verified companies', async () => {
      const org = await seedOrganization(ctx.db, {
        organizationType: 'COMPANY',
        legalName: 'An Co',
        taxId: '0312345678',
        representativeName: 'Nguyen Van An',
      });
      await ctx.db
        .insert(schema.organizationMemberships)
        .values({ organizationId: org.id, systemUserId: ids.applicant, role: 'OWNER' });
      vi.stubEnv('SEPAY_BANK_ACCOUNT', '0123456789');
      vi.stubEnv('SEPAY_BANK_CODE', 'MBBank');
      const [enterprise] = await ctx.db
        .update(schema.licensePlans)
        .set({ purchasable: true, termMonthsAllowed: [12], monthlyPriceVnd: 9_990_000 })
        .where(eq(schema.licensePlans.tier, 'ENTERPRISE'))
        .returning();
      const order = () =>
        ctx
          .http()
          .post(`/v1/console/organizations/${org.id}/license/orders`)
          .set('Authorization', bearer('applicant'))
          .send({ planId: enterprise.id, termMonths: 12 });
      expect((await order().expect(409)).body.message).toMatch(/verified companies/);

      await attempt(org.id, 400); // No CCCD typed.
      await attempt(org.id, 201, { nationalId: '079200009999' });
      expect(sent.at(-1)).toMatchObject({ expectedNationalId: '079200009999', expectedFullName: 'Nguyen Van An' });
      expect(await organization(org.id)).toMatchObject({ status: 'ACTIVE', verificationStatus: 'VERIFIED' });
      await order().expect(201);
    });

    it('asks for a new check once an approved change names another representative', async () => {
      const orgId = await organizationOf((await apply(household('changes')).expect(201)).body.id);
      await attempt(orgId);
      expect(await organization(orgId)).toMatchObject({ verificationStatus: 'VERIFIED' });
      const change = await ctx
        .http()
        .post(`/v1/console/organizations/${orgId}/change-requests`)
        .set('Authorization', bearer('applicant'))
        .send({ requestType: 'UPDATE_IDENTITY', reason: 'New owner', payload: { representativeName: 'Tran Thi Binh' } })
        .expect(201);
      await ctx
        .http()
        .post(`/v1/platform/change-requests/${change.body.id}/approve`)
        .set('Authorization', bearer('admin'))
        .send({ reason: 'Documents checked' })
        .expect(201);
      expect(await organization(orgId)).toMatchObject({
        representativeName: 'Tran Thi Binh',
        verificationStatus: 'NOT_VERIFIED',
        verifiedAt: null,
      });
      await attempt(orgId);
      expect(sent.at(-1)).toMatchObject({ expectedFullName: 'Tran Thi Binh' });
    });

    it('deletes photos past their retention, even with no decision', async () => {
      const orgId = await organizationOf((await apply(household('old')).expect(201)).body.id);
      answers.push(answer('review', ['id_unreadable']));
      await attempt(orgId);
      const worker = new VerificationEvidenceRetentionWorker(ctx.app.get(OrganizationVerificationsRepository));
      expect(await worker.sweepOnce(new Date())).toBe(0);
      expect(await worker.sweepOnce(new Date(Date.now() + 31 * 86_400_000))).toBe(1);
      expect(await ctx.db.select().from(schema.organizationVerificationEvidence)).toEqual([]);
      // Still in review: a System Admin decides from the reasons, or asks for a new check.
      expect(await organization(orgId)).toMatchObject({ verificationStatus: 'IN_REVIEW' });
    });
  });
});
