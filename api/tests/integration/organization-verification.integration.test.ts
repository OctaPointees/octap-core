import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { and, desc, eq, inArray, sql } from 'drizzle-orm';
import {
  IDENTITY_CONSENT_VERSION,
  ORGANIZATIONS_PER_ACCOUNT,
  VERIFICATION_ATTEMPTS,
  VERIFICATION_EVIDENCE_RETENTION_DAYS,
  VERIFICATION_ROUNDS_PER_DAY,
  VERIFICATION_WAIT_MINUTES,
} from '@octap/contracts';
import type { Test } from 'supertest';
import { createTestApp } from './support/app.js';
import { resetDb, schema, seedCredential, seedLicensePlans, seedOrganization } from './support/db.js';
import { EkycClient, type EkycCardReading, type EkycVerification } from '#infra/clients/ekyc/ekyc.client.js';
import { VerificationEvidenceRetentionWorker } from '#domain/identity/verification-evidence-retention.worker.js';
import { CARD_CHECKS_PER_HOUR } from '#domain/identity/organization-verification.service.js';
import {
  OrganizationVerificationsRepository,
  packPhotos,
} from '#infra/db/repositories/organization-verifications.repository.js';
import { BusinessRegistryClient } from '#infra/clients/vietqr/business-registry.client.js';
import { IdentityFileStore, evidenceKey } from '#infra/clients/identity-files/identity-file-store.js';
import { OrganizationIdentityCipher } from '#infra/db/organization-identity.cipher.js';
import { rotateIdentityKey } from '#infra/db/identity-key-rotation.js';
import { IdentityAlertEmailWorker } from '#domain/identity/identity-alert-email.worker.js';
import { IdentityAlertsRepository } from '#infra/db/repositories/identity-alerts.repository.js';
import { OutboundEmailsService } from '#domain/mail/outbound-emails.service.js';
import { Mailer, type Email } from '#infra/clients/mail/mailer.js';

const ALL_CONSENTS = { BIOMETRIC_CHECK: true, REVIEW_PHOTOS: true, CERTIFICATE: true };
const ACTIONS = ['neutral', 'smile', 'turn_left', 'eyes_closed'];
/** A tiny "PNG": the eKYC service is faked, so only the bytes and the type matter. */
const png = (label: string) => Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47]), Buffer.from(label)]);
const OTP_KEY = Buffer.alloc(32, 9).toString('base64');
/** The SMTP server, faked: it keeps what it was sent. */
const smtp = { sent: [] as Email[], send: async (email: Email) => void smtp.sent.push(email) };
/** Turns on queued email (SMTP and the queue's key), as staging has it. */
const withEmail = () => {
  vi.stubEnv('SMTP_HOST', 'smtp.example');
  vi.stubEnv('SMTP_PORT', '587');
  vi.stubEnv('SMTP_USER', 'octap@example.com');
  vi.stubEnv('SMTP_PASSWORD', 'app-password');
  vi.stubEnv('MAIL_FROM', 'OctaP <octap@example.com>');
  vi.stubEnv('OUTBOUND_EMAIL_KEY', Buffer.alloc(32, 3).toString('base64'));
};
/** Turns on the eKYC service's settings, which gate approving and listing applications. */
const withEkyc = () => {
  vi.stubEnv('EKYC_URL', 'http://ekyc.internal:8080');
  vi.stubEnv('EKYC_SERVICE_KEY', 'test-key');
};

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
  /** Runs once while the eKYC service is checking the next submission (between Core's checks and its answer). */
  let duringVerify: (() => Promise<unknown>) | null = null;
  const sent: { expectedNationalId?: string; expectedFullName?: string; frames: number }[] = [];
  /** Calls to the eKYC service's certificate OCR, which Core no longer makes (2026-12-21). */
  let certificateReads = 0;
  /** What the eKYC service says of the next CCCD photos checked alone; readable unless a test sets it. */
  let nextCard: EkycCardReading | null = null;
  let cardReads = 0;
  const ekyc = {
    readCard: async () => {
      cardReads += 1;
      return nextCard ?? { readable: true, issues: [] };
    },
    readCertificate: async () => {
      certificateReads += 1;
      return null;
    },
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
      const hook = duringVerify;
      duringVerify = null;
      if (hook) await hook();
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
  /** The tax register: one known company, `0100109106`; anything else is unknown. `down` unreachable. */
  const register = { down: false };
  const registry = {
    lookup: async (taxId: string) =>
      register.down
        ? null
        : taxId === '0100109106'
          ? {
              found: true as const,
              business: {
                taxId,
                name: 'CÔNG TY TNHH AN',
                internationalName: null,
                shortName: null,
                address: '1 Lê Lợi, Hà Nội',
                status: 'NNT đang hoạt động',
              },
            }
          : { found: false as const },
  };

  /** The identity-files bucket, in memory: off (files in Postgres) unless a test turns it on. */
  const objects = new Map<string, { body: Buffer; at: Date }>();
  const bucket = {
    configured: false,
    put: async (key: string, body: Buffer) => void objects.set(key, { body, at: new Date() }),
    get: async (key: string) => {
      const object = objects.get(key);
      if (!object) throw new Error(`no ${key}`);
      return object.body;
    },
    delete: async (keys: string[]) => keys.forEach((key) => objects.delete(key)),
    list: async (prefix: string, before: Date) =>
      [...objects.entries()].filter(([key, o]) => key.startsWith(prefix) && o.at < before).map(([key]) => key),
  };

  beforeAll(async () => {
    ctx = await createTestApp(undefined, google, undefined, [
      { provide: EkycClient, useValue: ekyc },
      { provide: BusinessRegistryClient, useValue: registry },
      { provide: IdentityFileStore, useValue: bucket },
      { provide: Mailer, useValue: smtp },
    ]);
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
    duringVerify = null;
    sent.length = 0;
    certificateReads = 0;
    nextCard = null;
    cardReads = 0;
    objects.clear();
    bucket.configured = false;
    smtp.sent.length = 0;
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
    website: 'https://shop.example/',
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
  /** A System Admin approves an application through the request routes (no eKYC). */
  const approveRequestFor = (requestId: string) =>
    ctx
      .http()
      .post(`/v1/platform/organization-requests/${requestId}/approve`)
      .set('Authorization', bearer('admin'))
      .send({ reason: 'ok' });
  const consents = (orgId: string, actor = 'applicant', given: Record<string, boolean> = ALL_CONSENTS) =>
    ctx
      .http()
      .put(`/v1/console/organizations/${orgId}/verification/consents`)
      .set('Authorization', bearer(actor))
      .send({ version: IDENTITY_CONSENT_VERSION, ...given });
  /** Sends `request` once `actor` agreed to everything, as the console asks before each step. */
  const consenting = (orgId: string, actor: string, request: () => Test) => ({
    expect: async (status: number) => {
      await consents(orgId, actor);
      return request().expect(status);
    },
  });
  const challenge = (orgId: string, actor = 'applicant') =>
    consenting(orgId, actor, () =>
      ctx.http().post(`/v1/console/organizations/${orgId}/verification/challenge`).set('Authorization', bearer(actor)),
    );
  const submit = (orgId: string, token: string, actor = 'applicant', extra: Record<string, string> = {}) => {
    let req = ctx
      .http()
      .post(`/v1/console/organizations/${orgId}/verification/attempts`)
      .set('Authorization', bearer(actor))
      .field('token', token)
      .attach('front', png('front'), { filename: 'front.png', contentType: 'image/png' })
      .attach('back', png('back'), { filename: 'back.png', contentType: 'image/png' });
    for (const [index] of ACTIONS.entries())
      req = req.attach('frames', png(`frame-${index}`), { filename: `f${index}.png`, contentType: 'image/png' });
    for (const [key, value] of Object.entries(extra)) req = req.field(key, value);
    return req;
  };
  /** A certificate: a tiny "PDF", since only the type and the first bytes matter here. */
  const pdf = Buffer.from('%PDF-1.7 certificate');
  /** Uploads a certificate, which Core keeps for a System Admin without reading it. */
  const uploadCertificate = (orgId: string, actor = 'applicant', file = pdf, contentType = 'application/pdf') =>
    consenting(orgId, actor, () => {
      return ctx
        .http()
        .post(`/v1/console/organizations/${orgId}/verification/certificate`)
        .set('Authorization', bearer(actor))
        .attach('file', file, { filename: 'certificate.pdf', contentType });
    });
  /**
   * `actor`'s identity, as a passing eKYC leaves it on their account (the CCCD and the card's name), and
   * that pass's photos, kept until `photosUntil` (past: gone, so the identity no longer stands in for
   * a new eKYC).
   */
  const provenIdentity = async (
    actor: string,
    nationalId: string,
    fullName = 'NGUYỄN VĂN AN',
    photosUntil = new Date(Date.now() + 365 * 86_400_000), // Past every sweep these tests run.
  ) => {
    const cipher = ctx.app.get(OrganizationIdentityCipher);
    const where = await seedOrganization(ctx.db, { organizationType: 'INDIVIDUAL_HOUSEHOLD', status: 'ARCHIVED' });
    const [pass] = await ctx.db
      .insert(schema.organizationVerifications)
      .values({
        organizationId: where.id,
        userId: ids[actor],
        challengeId: `proven-${randomUUID()}`,
        outcome: 'PASSED',
        reasons: [],
        actions: [],
        frameCount: 0,
      })
      .returning();
    await ctx.db.insert(schema.organizationVerificationEvidence).values({
      verificationId: pass.id,
      organizationId: where.id,
      encrypted: cipher.sealEvidence(Buffer.from('photos'), pass.id),
      expiresAt: photosUntil,
    });
    await ctx.db
      .update(schema.systemUsers)
      .set({
        identityVerifiedAt: new Date(),
        identityFullName: fullName,
        identityNationalIdEncrypted: cipher.encrypt(nationalId, ids[actor]),
        identityNationalIdLast4: nationalId.slice(-4),
        identityNationalIdLookup: cipher.lookup(nationalId),
      })
      .where(eq(schema.systemUsers.id, ids[actor]));
  };
  const attempt = async (orgId: string, status = 201, extra: Record<string, string> = {}) => {
    const { token } = (await challenge(orgId).expect(201)).body as { token: string };
    return submit(orgId, token, 'applicant', extra).expect(status);
  };
  /**
   * A check sent to a System Admin before 2026-12-19, when an unsure eKYC answer still went to review:
   * an unsure try, then the organization `IN_REVIEW` with that try's photos kept, sealed, as Core kept
   * them then (inline, or in the identity-files bucket when one is set up). Nothing makes one now, but
   * such checks stay in the queue, with their photos, until decided or past their retention.
   */
  const leftInReview = async (
    orgId: string,
    reasons = ['face_match_uncertain'],
    extra: Record<string, string> = {},
  ) => {
    answers.push(answer('review', reasons));
    await attempt(orgId, 201, extra);
    const [row] = await ctx.db
      .select({ id: schema.organizationVerifications.id })
      .from(schema.organizationVerifications)
      .where(eq(schema.organizationVerifications.organizationId, orgId))
      .orderBy(desc(schema.organizationVerifications.createdAt))
      .limit(1);
    const photos = [
      { name: 'front', mimetype: 'image/png', data: png('front') },
      { name: 'back', mimetype: 'image/png', data: png('back') },
      ...ACTIONS.map((_, index) => ({ name: `frame-${index}`, mimetype: 'image/png', data: png(`frame-${index}`) })),
    ];
    const sealed = ctx.app.get(OrganizationIdentityCipher).sealEvidence(packPhotos(photos), row.id);
    if (bucket.configured) await bucket.put(evidenceKey(row.id), sealed);
    await ctx.db.insert(schema.organizationVerificationEvidence).values({
      verificationId: row.id,
      organizationId: orgId,
      encrypted: bucket.configured ? null : sealed,
      objectKey: bucket.configured ? evidenceKey(row.id) : null,
      expiresAt: new Date(Date.now() + VERIFICATION_EVIDENCE_RETENTION_DAYS * 86_400_000),
    });
    await ctx.db
      .update(schema.organizations)
      .set({ verificationStatus: 'IN_REVIEW', verifiedAt: null })
      .where(eq(schema.organizations.id, orgId));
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
      ).toEqual({
        firstName: 'Test',
        lastName: 'User',
        phoneNumber: null,
        phoneVerifiedAt: null,
        verifiedIdentity: null,
        organizationCount: 0,
        organizationLimit: ORGANIZATIONS_PER_ACCOUNT,
      });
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
        website: 'https://shop.example/',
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
        await apply({ ...household(`shop-${index}`), representativeName: 'An' }).expect(201);
      const refused = await apply(household('one-more')).expect(409);
      expect(refused.body.message).toMatch(new RegExp(`at most ${ORGANIZATIONS_PER_ACCOUNT} organizations`));
      const me = await ctx.http().get('/v1/console/me/onboarding').set('Authorization', bearer('applicant'));
      expect(me.body.organizationCount).toBe(ORGANIZATIONS_PER_ACCOUNT);
    });

    it('frees a place once a System Admin archives one of the account’s organizations, not before', async () => {
      vi.stubEnv('ORGANIZATIONS_PER_ACCOUNT', '1');
      const org = await seedOrganization(ctx.db, { status: 'ACTIVE' });
      await ctx.db
        .insert(schema.organizationMemberships)
        .values({ organizationId: org.id, systemUserId: ids.applicant, role: 'OWNER' });
      expect((await apply(household('second')).expect(409)).body.message).toMatch(/at most 1 organization/);
      const archive = await ctx
        .http()
        .post(`/v1/platform/organizations/${org.id}/change-requests`)
        .set('Authorization', bearer('admin'))
        .send({
          requestType: 'DEACTIVATE',
          reason: 'Closed',
          payload: { reasonCode: 'LEGAL_REQUEST', immediate: true },
        })
        .expect(201);
      // Asked for, not decided: it still counts.
      await apply(household('second')).expect(409);
      await ctx
        .http()
        .post(`/v1/platform/change-requests/${archive.body.id}/approve`)
        .set('Authorization', bearer('admin'))
        .send({ reason: 'Owner asked' })
        .expect(201);
      expect(await organization(org.id)).toMatchObject({ status: 'ARCHIVED' });
      const me = await ctx.http().get('/v1/console/me/onboarding').set('Authorization', bearer('applicant'));
      expect(me.body).toMatchObject({ organizationCount: 0, organizationLimit: 1 });
      await apply(household('second')).expect(201);
    });

    it('lets a System Admin give one account its own organization limit, and the setting change every account’s', async () => {
      // The numbers below assume a default of 5, whatever the shipped default is.
      vi.stubEnv('ORGANIZATIONS_PER_ACCOUNT', '5');
      for (let index = 0; index < 5; index += 1)
        await apply({ ...household(`limit-${index}`), representativeName: 'An' }).expect(201);
      await apply(household('limit-6')).expect(409);
      const find = (actor = 'admin', email = 'Applicant@Example.com') =>
        ctx.http().get('/v1/platform/users').query({ email }).set('Authorization', bearer(actor));
      const set = (body: object, actor = 'admin') =>
        ctx
          .http()
          .put(`/v1/platform/users/${ids.applicant}/organization-limit`)
          .set('Authorization', bearer(actor))
          .send(body);
      await find('applicant').expect(403);
      await set({ limit: 6, reason: 'mine' }, 'applicant').expect(403);
      await find('admin', 'nobody@example.com').expect(404);
      expect((await find().expect(200)).body).toMatchObject({
        userId: ids.applicant,
        organizationCount: 5,
        organizationLimit: 5,
        customLimit: null,
        defaultLimit: 5,
        history: [],
      });
      await set({ limit: 6 }).expect(400);
      await set({ limit: 0, reason: 'x' }).expect(400);
      await set({ limit: 51, reason: 'x' }).expect(400);
      await set({ limit: 2.5, reason: 'x' }).expect(400);
      expect((await set({ limit: 4, reason: 'fewer' }).expect(400)).body.message).toMatch(/holds 5 organizations/);
      expect((await set({ limit: 6, reason: 'A chain with six shops' }).expect(200)).body).toMatchObject({
        organizationLimit: 6,
        customLimit: 6,
        history: [{ from: null, to: 6, reason: 'A chain with six shops', changedBy: 'admin@example.com' }],
      });
      const me = () => ctx.http().get('/v1/console/me/onboarding').set('Authorization', bearer('applicant'));
      expect((await me().expect(200)).body.organizationLimit).toBe(6);
      await apply(household('limit-6')).expect(201);
      expect((await apply(household('limit-7')).expect(409)).body.message).toMatch(/at most 6 organizations/);

      // Back to the default: holding 6, it can't apply again, and nothing it holds is taken away.
      expect((await set({ limit: null, reason: 'Back to the default' }).expect(200)).body).toMatchObject({
        organizationLimit: 5,
        customLimit: null,
        history: [
          { from: 6, to: null },
          { from: null, to: 6 },
        ],
      });
      await apply(household('limit-7')).expect(409);

      // The setting: every account without its own limit.
      const previous = process.env.ORGANIZATIONS_PER_ACCOUNT;
      process.env.ORGANIZATIONS_PER_ACCOUNT = '8';
      try {
        expect((await me().expect(200)).body.organizationLimit).toBe(8);
        expect((await find().expect(200)).body).toMatchObject({ defaultLimit: 8, organizationLimit: 8 });
        await apply(household('limit-7')).expect(201);
      } finally {
        if (previous === undefined) delete process.env.ORGANIZATIONS_PER_ACCOUNT;
        else process.env.ORGANIZATIONS_PER_ACCOUNT = previous;
      }
    });

    it('needs the person’s own first and last name, and keeps them as their full name', async () => {
      await ctx.db.update(schema.systemUsers).set({ firstName: null, lastName: null });
      expect((await apply(household('first')).expect(409)).body.message).toMatch(/first and last name/);
      const profile = (body: object) =>
        ctx.http().put('/v1/console/me/profile').set('Authorization', bearer('applicant')).send(body);
      await profile({ firstName: ' ', lastName: 'Nguyễn' }).expect(400);
      expect((await profile({ firstName: ' Văn  An ', lastName: 'Nguyễn' }).expect(200)).body).toEqual({
        firstName: 'Văn An',
        lastName: 'Nguyễn',
        fullName: 'Nguyễn Văn An',
      });
      const me = await ctx.http().get('/v1/console/me').set('Authorization', bearer('applicant')).expect(200);
      expect(me.body.user.fullName).toBe('Nguyễn Văn An');
      // Signing in again keeps the typed name, not Google's.
      await ctx.http().post('/v1/console/auth/google').send({ idToken: 'applicant' }).expect(201);
      expect(
        (await ctx.db.select().from(schema.systemUsers).where(eq(schema.systemUsers.id, ids.applicant)))[0],
      ).toMatchObject({ fullName: 'Nguyễn Văn An', firstName: 'Văn An' });
      await apply(household('first')).expect(201);
    });

    it('requires the household owner’s CCCD, and takes no Google name as a company’s legal representative', async () => {
      expect((await apply({ ...household('no-cccd'), nationalId: undefined }).expect(400)).body.message).toMatch(
        /CCCD is required/,
      );
      const company = {
        name: 'An Co',
        slug: 'an-co',
        organizationType: 'COMPANY',
        legalName: 'An Co',
        taxId: '0100109106',
        representativeName: 'Someone Else',
        website: 'https://co.example/',
        termsUrl: 'https://co.example/terms',
        description: 'Imports',
      };
      const created = (await apply(company).expect(201)).body as { organizationId: string; verificationStatus: string };
      expect(created.verificationStatus).toBe('NOT_VERIFIED');
      // Its certificate names the representative; until then there is none, not the Google name.
      expect((await organization(created.organizationId)).representativeName).toBeNull();
    });

    it('remembers the person after a pass, and verifies their next organizations without a new check', async () => {
      const first = (await apply(household('first')).expect(201)).body as { organizationId: string };
      await attempt(first.organizationId);
      const me = (
        await ctx.http().get('/v1/console/me/onboarding').set('Authorization', bearer('applicant')).expect(200)
      ).body;
      expect(me.verifiedIdentity).toEqual({ fullName: 'NGUYỄN VĂN AN', nationalIdLast4: '1234' });
      // The account takes the card's name, not Google's or a typed one, and keeps it.
      expect(me).toMatchObject({ firstName: 'Văn An', lastName: 'Nguyễn' });
      const [account] = await ctx.db
        .select({ fullName: schema.systemUsers.fullName })
        .from(schema.systemUsers)
        .where(eq(schema.systemUsers.id, ids.applicant));
      expect(account.fullName).toBe('Nguyễn Văn An');
      expect(
        (
          await ctx
            .http()
            .put('/v1/console/me/profile')
            .set('Authorization', bearer('applicant'))
            .send({ firstName: 'Other', lastName: 'Name' })
            .expect(409)
        ).body.message,
      ).toMatch(/verified CCCD/);
      // A household of theirs needs no CCCD typed: it is theirs, and it is verified at once. Its
      // application still waits for a System Admin (2026-12-21).
      const second = (await apply({ ...household('second'), nationalId: undefined }).expect(201)).body as {
        organizationId: string;
        verificationStatus: string;
      };
      expect(second.verificationStatus).toBe('VERIFIED');
      expect(await organization(second.organizationId)).toMatchObject({
        status: 'PENDING_APPROVAL',
        verificationStatus: 'VERIFIED',
        representativeName: 'NGUYỄN VĂN AN',
      });
      // Its notifications say it was verified, with nothing to open yet: no Owner before approval.
      const verified = (
        (await ctx.http().get('/v1/console/me/notifications').set('Authorization', bearer('applicant')).expect(200))
          .body as {
          items: { kind: string; organizationId: string; organizationSlug: string | null; reason: string | null }[];
        }
      ).items.find((item) => item.kind === 'ORGANIZATION_VERIFIED' && item.organizationId === second.organizationId);
      expect(verified).toMatchObject({ organizationSlug: null });
      expect((await apply(household('third', '079200009999')).expect(409)).body.message).toMatch(/your own CCCD/);
      // A company: verified by its certificate, which must name them; no new eKYC.
      const company = (
        await apply({
          name: 'An Co',
          slug: 'an-co',
          organizationType: 'COMPANY',
          legalName: 'An Co',
          taxId: '0100109106',
          website: 'https://co.example/',
          termsUrl: 'https://co.example/terms',
          description: 'Imports',
        }).expect(201)
      ).body as { organizationId: string; verificationStatus: string };
      expect(company.verificationStatus).toBe('NOT_VERIFIED');
      // No eKYC again: the certificate is next, kept unread for a System Admin, with them as the
      // representative, as their card names them.
      expect((await challenge(company.organizationId).expect(409)).body.message).toMatch(/identity is verified/);
      const checks = sent.length;
      expect((await uploadCertificate(company.organizationId).expect(201)).body).toMatchObject({
        verificationStatus: 'IN_REVIEW',
        organizationStatus: 'PENDING_APPROVAL',
        retryAt: null,
        certificate: { status: 'PENDING', representativeName: 'NGUYỄN VĂN AN', nationalIdLast4: '1234' },
      });
      expect(sent).toHaveLength(checks);
      expect(certificateReads).toBe(0);
      // The System Admin sees the face behind it, from the check that proved them, and their full CCCD.
      const check = (
        await ctx
          .http()
          .get(`/v1/platform/verifications/${company.organizationId}`)
          .set('Authorization', bearer('admin'))
          .expect(200)
      ).body.check;
      expect(check).toMatchObject({
        attempt: null,
        photos: ['front', 'back', 'frame-0', 'frame-1', 'frame-2', 'frame-3'],
        certificate: { status: 'PENDING', taxId: '0100109106' },
      });
      await ctx
        .http()
        .get(`/v1/platform/verifications/${company.organizationId}/photos/front`)
        .set('Authorization', bearer('admin'))
        .expect(200);
      expect(
        (
          await ctx
            .http()
            .get(`/v1/platform/verifications/${company.organizationId}/national-id`)
            .set('Authorization', bearer('admin'))
            .expect(200)
        ).body,
      ).toEqual({ nationalId: '079200001234' });
      // Approved with its application: verified, the representative filed, and the applicant its Owner.
      const companyRequest = (
        await ctx.db
          .select({ id: schema.organizationChangeRequests.id })
          .from(schema.organizationChangeRequests)
          .where(eq(schema.organizationChangeRequests.organizationId, company.organizationId))
      )[0].id;
      await approveRequestFor(companyRequest).expect(201);
      expect(await organization(company.organizationId)).toMatchObject({
        status: 'ACTIVE',
        verificationStatus: 'VERIFIED',
        representativeName: 'NGUYỄN VĂN AN',
      });
      const owners = await ctx.db
        .select({ organizationId: schema.organizationMemberships.organizationId })
        .from(schema.organizationMemberships)
        .where(eq(schema.organizationMemberships.systemUserId, ids.applicant));
      expect(owners.map((row) => row.organizationId)).toEqual([company.organizationId]);
      // Their CCCD is no one else's.
      expect((await apply(household('theirs'), 'other').expect(409)).body.message).toMatch(/another account/);
    });

    it('verifies an organization made before the pass with the person’s identity, when it fits', async () => {
      const first = (await apply(household('first')).expect(201)).body as { organizationId: string };
      const same = (await apply(household('same')).expect(201)).body as { organizationId: string };
      const other = (await apply(household('other', '079200009999')).expect(201)).body as { organizationId: string };
      const state = (id: string) =>
        ctx.http().get(`/v1/console/organizations/${id}/verification`).set('Authorization', bearer('applicant'));
      const reuse = (id: string, actor = 'applicant') =>
        ctx.http().post(`/v1/console/organizations/${id}/verification/identity`).set('Authorization', bearer(actor));
      expect((await state(same.organizationId).expect(200)).body.verifiedIdentity).toBeNull();
      expect((await reuse(same.organizationId).expect(409)).body.message).toMatch(/not verified yet/);
      await attempt(first.organizationId);
      expect((await state(same.organizationId).expect(200)).body.verifiedIdentity).toEqual({
        fullName: 'NGUYỄN VĂN AN',
        nationalIdLast4: '1234',
      });
      expect((await state(other.organizationId).expect(200)).body.verifiedIdentity).toBeNull();
      await reuse(same.organizationId, 'stranger').expect(403);
      expect((await reuse(same.organizationId).expect(200)).body).toMatchObject({
        verificationStatus: 'VERIFIED',
        organizationStatus: 'PENDING_APPROVAL',
      });
      expect((await reuse(same.organizationId).expect(409)).body.message).toMatch(/already verified/);
      expect((await reuse(other.organizationId).expect(409)).body.message).toMatch(/another CCCD/);
    });

    it('asks for eKYC again once the photos of the pass are gone, with the same CCCD', async () => {
      const first = (await apply(household('first')).expect(201)).body as { organizationId: string };
      await attempt(first.organizationId);
      // Past their retention the sweep deletes the photos: no face left for a System Admin to compare.
      await ctx.db.delete(schema.organizationVerificationEvidence);
      const second = (await apply({ ...household('second'), nationalId: undefined }).expect(201)).body as {
        organizationId: string;
        verificationStatus: string;
      };
      expect(second.verificationStatus).toBe('NOT_VERIFIED');
      expect(
        (
          await ctx
            .http()
            .get(`/v1/console/organizations/${second.organizationId}/verification`)
            .set('Authorization', bearer('applicant'))
            .expect(200)
        ).body.verifiedIdentity,
      ).toBeNull();
      expect(
        (
          await ctx
            .http()
            .post(`/v1/console/organizations/${second.organizationId}/verification/identity`)
            .set('Authorization', bearer('applicant'))
            .expect(409)
        ).body.message,
      ).toMatch(/photos of your last check are gone/);
      // A company asks for eKYC again too, with the person's own CCCD only: one person, one CCCD.
      const company = await seedOrganization(ctx.db, {
        organizationType: 'COMPANY',
        legalName: 'An Co',
        taxId: '0312345678',
      });
      await ctx.db
        .insert(schema.organizationMemberships)
        .values({ organizationId: company.id, systemUserId: ids.applicant, role: 'OWNER' });
      const { token } = (await challenge(company.id).expect(201)).body as { token: string };
      expect(
        (await submit(company.id, token, 'applicant', { nationalId: '079200009999' }).expect(400)).body.message,
      ).toMatch(/your own CCCD/);
      // A new pass: its photos stand in for the next organization again.
      await attempt(second.organizationId);
      expect(
        (
          (await apply({ ...household('third'), nationalId: undefined }).expect(201)).body as {
            verificationStatus: string;
          }
        ).verificationStatus,
      ).toBe('VERIFIED');
    });

    it('fills a company’s name and address from the tax register, and refuses an unknown tax ID', async () => {
      const lookup = (taxId: string) =>
        ctx.http().get(`/v1/console/tax-ids/${taxId}`).set('Authorization', bearer('applicant'));
      expect((await lookup('0100109106').expect(200)).body).toMatchObject({
        name: 'CÔNG TY TNHH AN',
        address: '1 Lê Lợi, Hà Nội',
      });
      await lookup('0312345678').expect(404);
      await ctx.http().get('/v1/console/tax-ids/0100109106').expect(401);
      const company = {
        name: 'An Co',
        slug: 'an-co',
        organizationType: 'COMPANY',
        legalName: 'Typed Name',
        taxId: '0100109106',
        website: 'https://an.example',
        termsUrl: 'https://an.example/terms',
        description: 'Imports',
      };
      const created = (await apply(company).expect(201)).body as { id: string; organizationId: string };
      expect(created.organizationId).toBe(await organizationOf(created.id));
      expect(await organization(created.organizationId)).toMatchObject({
        legalName: 'CÔNG TY TNHH AN',
        address: '1 Lê Lợi, Hà Nội',
        website: 'https://an.example/',
      });
      expect((await apply({ ...company, slug: 'other', taxId: '0312345678' }).expect(400)).body.message).toMatch(
        /not in the national business register/,
      );
    });

    it('takes an application while the register is down, approved only once filled in from it', async () => {
      register.down = true;
      try {
        const company = {
          name: 'An Co',
          slug: 'an-down',
          organizationType: 'COMPANY',
          legalName: 'Typed Name',
          address: 'Typed Street',
          taxId: '0100109106',
          website: 'https://an.example',
          termsUrl: 'https://an.example/terms',
          description: 'Imports',
        };
        await ctx
          .http()
          .post('/v1/console/organization-requests/check')
          .set('Authorization', bearer('applicant'))
          .send(company)
          .expect(200);
        const created = (await apply(company).expect(201)).body as { id: string; organizationId: string };
        // Nothing typed stands in for the register.
        expect(await organization(created.organizationId)).toMatchObject({ legalName: null, address: null });
        const decide = () =>
          ctx
            .http()
            .post(`/v1/platform/organization-requests/${created.id}/approve`)
            .set('Authorization', bearer('admin'))
            .send({ reason: 'ok' });
        expect((await decide().expect(409)).body.message).toMatch(/not filled in from the national business register/);
        const fill = (actor = 'admin') =>
          ctx
            .http()
            .post(`/v1/platform/organizations/${created.organizationId}/register`)
            .set('Authorization', bearer(actor));
        await fill('applicant').expect(403);
        await fill().expect(503);
        register.down = false;
        expect((await fill().expect(200)).body).toEqual({
          legalName: 'CÔNG TY TNHH AN',
          address: '1 Lê Lợi, Hà Nội',
        });
        const [audit] = await ctx.db
          .select()
          .from(schema.auditLog)
          .where(eq(schema.auditLog.action, 'organization.register_filled'));
        expect(audit).toMatchObject({ organizationId: created.organizationId });
        await decide().expect(201);
        // Approved: nothing is left to fill in here.
        await fill().expect(409);
      } finally {
        register.down = false;
      }
    });

    /** A System Admin approves an application (no eKYC). */
    const approveRequest = (requestId: string) =>
      ctx
        .http()
        .post(`/v1/platform/organization-requests/${requestId}/approve`)
        .set('Authorization', bearer('admin'))
        .send({ reason: 'ok' });
    const companyApplication = (slug: string, taxId = '0100109106') => ({
      name: `Company ${slug}`,
      slug,
      organizationType: 'COMPANY',
      representativeName: 'Legal Representative',
      legalName: 'An Co',
      taxId,
      website: 'https://co.example/',
      termsUrl: 'https://co.example/terms',
      description: 'Imports',
    });

    it('keeps a CCCD and a tax ID to one account once approved, while a waiting application holds neither', async () => {
      const mine = (await apply(household('mine')).expect(201)).body.id as string;
      await apply(household('mine-too')).expect(201); // The same account may reuse its own.
      // Waiting and not verified, the applicant's holds nothing: no one squats a CCCD by applying.
      const squat = (await apply(household('theirs'), 'other').expect(201)).body.id as string;
      await approveRequest(mine).expect(201);
      expect((await apply(household('theirs-again'), 'other').expect(409)).body.message).toMatch(/CCCD/);
      // The waiting one can't be approved now: a System Admin rejects it.
      expect((await approveRequest(squat).expect(409)).body.message).toBe('This CCCD is registered to another account');

      const company = (await apply(companyApplication('company')).expect(201)).body.id as string;
      const copy = (await apply(companyApplication('copy', '0100109106'.toLowerCase()), 'other').expect(201)).body
        .id as string;
      await approveRequest(company).expect(201);
      expect((await apply(companyApplication('copy-two'), 'other').expect(409)).body.message).toMatch(/tax ID/);
      expect((await approveRequest(copy).expect(409)).body.message).toBe(
        'This tax ID is registered to another account',
      );
      await apply(companyApplication('company-two')).expect(201); // The same account may reuse its own.
    });

    it('checks the details step before the last one: an approved organization’s CCCD or tax ID is refused', async () => {
      const check = (body: object, actor = 'other') =>
        ctx.http().post('/v1/console/organization-requests/check').set('Authorization', bearer(actor)).send(body);
      const links = { website: 'https://shop.example/', termsUrl: 'https://shop.example/terms' };
      const mine = (await apply(household('mine')).expect(201)).body.id as string;
      await check({ ...links, nationalId: '079200001234' }).expect(200); // Waiting: it holds nothing yet.
      await approveRequest(mine).expect(201);
      expect((await check({ ...links, nationalId: '079200001234' }).expect(409)).body.message).toMatch(
        /another account/,
      );
      await check({ ...links, nationalId: '079200001234' }, 'applicant').expect(200); // Their own.
      await check({ ...links, nationalId: '079200005678' }).expect(200);
      await check(links).expect(200);
      await ctx.http().post('/v1/console/organization-requests/check').send(links).expect(401);
    });

    it('checks the account has room before any lookup, asks the phone only to apply, and limits lookups', async () => {
      const check = (body: object) =>
        ctx.http().post('/v1/console/organization-requests/check').set('Authorization', bearer('other')).send(body);
      const links = { website: 'https://shop.example/', termsUrl: 'https://shop.example/terms' };
      const account = (values: Partial<typeof schema.systemUsers.$inferInsert>) =>
        ctx.db.update(schema.systemUsers).set(values).where(eq(schema.systemUsers.id, ids.other));
      // The form asks the phone and the name after the details step: the check doesn't need them yet.
      await account({ phoneVerifiedAt: null, firstName: null });
      await check({ ...links, nationalId: '079200005678' }).expect(200);
      // Applying does.
      expect((await apply(household('no-phone', '079200005678'), 'other').expect(409)).body.message).toMatch(
        /Verify your phone number/,
      );
      // An account with no room left can't check at all.
      await account({ organizationLimit: 0 });
      expect((await check({ ...links, nationalId: '079200005678' }).expect(409)).body.message).toMatch(/at most/);
      await account({ phoneVerifiedAt: new Date(), firstName: 'Other', organizationLimit: null });
      const lookup = () => ctx.http().get('/v1/console/tax-ids/0100109106').set('Authorization', bearer('other'));
      const answers = [];
      for (let i = 0; i < 21; i++) answers.push((await lookup()).status);
      expect(answers.filter((status) => status === 429).length).toBeGreaterThan(0);
    });

    it('lets only one of two accounts be approved for a tax ID, even at the same time', async () => {
      const first = (await apply(companyApplication('first'), 'applicant').expect(201)).body.id as string;
      const second = (await apply(companyApplication('second'), 'other').expect(201)).body.id as string;
      const answers = await Promise.all([approveRequest(first), approveRequest(second)]);
      expect(answers.map((answer) => answer.status).sort()).toEqual([201, 409]);
    });

    it('moves an organization to another tax ID only if no other account has it', async () => {
      const owned = async (owner: string, taxId: string) => {
        const org = await seedOrganization(ctx.db, { organizationType: 'COMPANY', legalName: 'Co', taxId });
        await ctx.db
          .insert(schema.organizationMemberships)
          .values({ organizationId: org.id, systemUserId: ids[owner], role: 'OWNER' });
        return org.id;
      };
      const mine = await owned('applicant', '0312345678');
      await owned('applicant', '0311111111');
      await owned('other', '0322222222');
      const move = async (taxId: string) => {
        const proposal = await ctx
          .http()
          .post(`/v1/console/organizations/${mine}/change-requests`)
          .set('Authorization', bearer('applicant'))
          .send({ requestType: 'UPDATE_IDENTITY', reason: 'New tax ID', payload: { taxId } })
          .expect(201);
        const decide = (decision: 'approve' | 'reject') =>
          ctx
            .http()
            .post(`/v1/platform/change-requests/${proposal.body.id}/${decision}`)
            .set('Authorization', bearer('admin'))
            .send({ reason: 'Checked' });
        return { approval: await decide('approve'), reject: () => decide('reject').expect(201) };
      };
      const taken = await move('0322222222');
      expect([taken.approval.status, taken.approval.body.message]).toEqual([
        409,
        'This tax ID is registered to another account',
      ]);
      await taken.reject();
      expect((await move('0311111111')).approval.status).toBe(201);
      expect((await organization(mine)).taxId).toBe('0311111111');
    });
  });

  describe('eKYC', () => {
    it('files a typed CCCD another account took during eKYC, so the queue flags it and approving is refused', async () => {
      // An active household of 'other' with no CCCD on file: it types one for the check.
      const org = await seedOrganization(ctx.db, { representativeName: 'Nguyen Van An' });
      await ctx.db
        .insert(schema.organizationMemberships)
        .values({ organizationId: org.id, systemUserId: ids.other, role: 'OWNER' });
      const mine = (await apply(household('mine')).expect(201)).body.id as string;
      const { token } = (await challenge(org.id, 'other').expect(201)).body as { token: string };
      duringVerify = () => approveRequestFor(mine).expect(201);
      answers.push(answer('passed', []));
      const result = (await submit(org.id, token, 'other', { nationalId: '079200001234' }).expect(201)).body;
      expect(result).toMatchObject({
        verificationStatus: 'IN_REVIEW',
        latest: { outcome: 'PASSED', reasons: ['claim_conflict'] },
      });
      const queue = (
        await ctx.http().get('/v1/platform/verifications').set('Authorization', bearer('admin')).expect(200)
      ).body as { organizationId: string; claimConflict: string | null }[];
      expect(queue.find((item) => item.organizationId === org.id)).toMatchObject({ claimConflict: 'NATIONAL_ID' });
      await ctx
        .http()
        .post(`/v1/platform/verifications/${org.id}/approve`)
        .set('Authorization', bearer('admin'))
        .send({ reason: 'ok' })
        .expect(409);
    });

    it('keeps a passing try whose CCCD another account took meanwhile, and sends it to review with the reason', async () => {
      const theirs = await organizationOf((await apply(household('theirs'), 'other').expect(201)).body.id as string);
      const mine = (await apply(household('mine')).expect(201)).body.id as string;
      // Core's checks pass while nobody holds the CCCD; the other application is approved while eKYC runs.
      const { token } = (await challenge(theirs, 'other').expect(201)).body as { token: string };
      duringVerify = () => approveRequestFor(mine).expect(201);
      answers.push(answer('passed', []));
      const result = (await submit(theirs, token, 'other').expect(201)).body;
      expect(result).toMatchObject({
        verificationStatus: 'IN_REVIEW',
        latest: { outcome: 'PASSED', reasons: ['claim_conflict'] },
      });
      expect(await organization(theirs)).toMatchObject({ status: 'PENDING_APPROVAL', verificationStatus: 'IN_REVIEW' });
      // Reviewed with its application in Requests, not as a second item in Identity checks.
      const queue = (
        await ctx.http().get('/v1/platform/verifications').set('Authorization', bearer('admin')).expect(200)
      ).body as { organizationId: string }[];
      expect(queue.map((item) => item.organizationId)).not.toContain(theirs);
      const check = await ctx
        .http()
        .get(`/v1/platform/verifications/${theirs}`)
        .set('Authorization', bearer('admin'))
        .expect(200);
      expect(check.body.check).toMatchObject({ claimConflict: 'NATIONAL_ID' });
    });

    it('verifies on a passing check, keeps its photos, and leaves the application to a System Admin, who emails the decision', async () => {
      const request = (await apply(household('passes')).expect(201)).body.id as string;
      const orgId = await organizationOf(request);
      const ch = await challenge(orgId).expect(201);
      expect(ch.body).toMatchObject({ challengeId: expect.any(String), actions: ACTIONS, token: expect.any(String) });

      const result = await submit(orgId, ch.body.token).expect(201);
      expect(result.body).toMatchObject({
        organizationStatus: 'PENDING_APPROVAL',
        verificationStatus: 'VERIFIED',
        retryAt: null,
        latest: { outcome: 'PASSED', idCard: { nationalIdLast4: '1234', fullName: 'NGUYỄN VĂN AN' } },
      });
      expect(result.body).not.toHaveProperty('attemptsLeft');
      expect(JSON.stringify(result.body)).not.toContain('079200001234');
      expect(JSON.stringify(result.body)).not.toContain('Somewhere private');
      // The card is checked against the CCCD on file and the representative.
      expect(sent).toEqual([{ expectedNationalId: '079200001234', expectedFullName: 'Nguyen Van An', frames: 4 }]);
      const audit = await ctx.db.select().from(schema.auditLog).where(eq(schema.auditLog.organizationId, orgId));
      expect(audit.find((row) => row.action === 'organization.verification_attempted')).toMatchObject({
        actorId: ids.applicant,
        changes: { outcome: 'PASSED', reasons: [], verificationStatus: 'VERIFIED' },
      });
      expect(audit.find((row) => row.action === 'change_request.approved')).toBeUndefined();

      // The passing check's photos are kept, sealed, for the System Admin: 30 days, whatever the decision.
      const [evidence] = await ctx.db.select().from(schema.organizationVerificationEvidence);
      expect(evidence).toMatchObject({ organizationId: orgId, objectKey: null });
      expect(evidence.encrypted!.includes(Buffer.from('frame-0'))).toBe(false);
      const days = (evidence.expiresAt.getTime() - Date.now()) / 86_400_000;
      expect(days).toBeGreaterThan(VERIFICATION_EVIDENCE_RETENTION_DAYS - 1);
      expect(days).toBeLessThanOrEqual(VERIFICATION_EVIDENCE_RETENTION_DAYS);
      const check = (
        await ctx.http().get(`/v1/platform/verifications/${orgId}`).set('Authorization', bearer('admin')).expect(200)
      ).body;
      expect(check.check.photos).toEqual(['front', 'back', 'frame-0', 'frame-1', 'frame-2', 'frame-3']);
      const photo = await ctx
        .http()
        .get(`/v1/platform/verifications/${orgId}/photos/frame-2`)
        .set('Authorization', bearer('admin'))
        .expect(200);
      expect(Buffer.from(photo.body).equals(png('frame-2'))).toBe(true);

      // No Owner until a System Admin approves; the application is listed for them and counted.
      expect(
        await ctx.db
          .select()
          .from(schema.organizationMemberships)
          .where(eq(schema.organizationMemberships.organizationId, orgId)),
      ).toEqual([]);
      withEkyc();
      const listed = (
        await ctx.http().get('/v1/platform/organization-requests').set('Authorization', bearer('admin')).expect(200)
      ).body as { id: string }[];
      expect(listed.map((item) => item.id)).toEqual([request]);

      // Approved: the applicant becomes its Owner and is emailed, in English and Vietnamese.
      withEmail();
      vi.stubEnv('BUSINESS_CONSOLE_URL', 'https://business.example/');
      await approveRequestFor(request).expect(201);
      const [membership] = await ctx.db
        .select()
        .from(schema.organizationMemberships)
        .where(eq(schema.organizationMemberships.organizationId, orgId));
      expect(membership).toMatchObject({ systemUserId: ids.applicant, role: 'OWNER', status: 'ACTIVE' });
      const [application] = await ctx.db
        .select()
        .from(schema.organizationChangeRequests)
        .where(eq(schema.organizationChangeRequests.id, request));
      expect(application).toMatchObject({ status: 'APPROVED', reviewedById: ids.admin });
      expect(await organization(orgId)).toMatchObject({ status: 'ACTIVE', verificationStatus: 'VERIFIED' });
      expect(smtp.sent).toHaveLength(1);
      expect(smtp.sent[0]).toMatchObject({
        to: 'applicant@example.com',
        subject: 'Shop passes is approved on OctaP / Shop passes đã được OctaP duyệt',
      });
      expect(smtp.sent[0].text).toContain('https://business.example');
      // The photos stay after the decision, until their 30 days are up.
      expect(await ctx.db.select().from(schema.organizationVerificationEvidence)).toHaveLength(1);
      // The approval is in the applicant's notifications, and opens the organization they now own.
      const approved = (
        (await ctx.http().get('/v1/console/me/notifications').set('Authorization', bearer('applicant')).expect(200))
          .body as {
          items: { kind: string; organizationId: string; organizationSlug: string | null; reason: string | null }[];
        }
      ).items.find((item) => item.kind === 'APPLICATION_APPROVED');
      expect(approved).toMatchObject({ organizationId: orgId, organizationSlug: expect.any(String) });

      // A verified organization takes no more.
      await submit(orgId, ch.body.token).expect(409);
      await challenge(orgId).expect(409);
    });

    it('tells the applicant in their own notifications, and shows a System Admin each applicant’s history', async () => {
      withEkyc();
      const notifications = () =>
        ctx.http().get('/v1/console/me/notifications').set('Authorization', bearer('applicant')).expect(200);
      expect((await notifications()).body).toEqual({ items: [], unreadCount: 0, readAt: null });

      const first = (await apply(household('noted')).expect(201)).body.id as string;
      const firstOrg = await organizationOf(first);
      await attempt(firstOrg);
      await ctx
        .http()
        .post(`/v1/platform/organization-requests/${first}/reject`)
        .set('Authorization', bearer('admin'))
        .send({ reason: 'Not a real shop' })
        .expect(201);
      const feed = (await notifications()).body as {
        items: { kind: string; organizationId: string; organizationSlug: string | null; reason: string | null }[];
        unreadCount: number;
      };
      expect(feed.items.map((item) => item.kind)).toEqual([
        'APPLICATION_REJECTED',
        'IDENTITY_PASSED',
        'APPLICATION_SENT',
      ]);
      expect(feed.items[0]).toMatchObject({ organizationId: firstOrg, organizationSlug: null, reason: null });
      expect(feed.unreadCount).toBe(3);
      // Nobody else's.
      expect(
        (await ctx.http().get('/v1/console/me/notifications').set('Authorization', bearer('other')).expect(200)).body
          .items,
      ).toEqual([]);

      const read = await ctx
        .http()
        .post('/v1/console/me/notifications/read')
        .set('Authorization', bearer('applicant'))
        .expect(200);
      expect((await notifications()).body).toMatchObject({ unreadCount: 0, readAt: read.body.readAt });

      // A System Admin sees, on a later application with the same CCCD or tax ID, the earlier ones
      // they rejected (and why); a first application carries none.
      // Rejected at once, whatever its identity check.
      const second = (await apply(household('noted-again')).expect(201)).body.id as string;
      await ctx
        .http()
        .post(`/v1/platform/organization-requests/${second}/reject`)
        .set('Authorization', bearer('admin'))
        .send({ reason: 'Again' })
        .expect(201);
      expect((await notifications()).body.unreadCount).toBe(3);
      const waiting = (await apply(household('noted-third')).expect(201)).body.id as string;
      const fresh = (await apply(household('noted-fresh', '079200005678'), 'other').expect(201)).body.id as string;
      // One account's list shows its waiting applications too, before eKYC passed.
      type Listed = {
        id: string;
        priorRejections: { requestId: string; reason: string | null; matchedBy: string[] }[];
      };
      const priorOf = async (id: string, applicant: string) =>
        (
          (
            await ctx
              .http()
              .get('/v1/platform/organization-requests')
              .query({ applicant })
              .set('Authorization', bearer('admin'))
              .expect(200)
          ).body as Listed[]
        ).find((item) => item.id === id)!.priorRejections;
      expect(await priorOf(first, 'applicant@example.com')).toEqual([]);
      expect(await priorOf(fresh, 'other@example.com')).toEqual([]);
      expect(await priorOf(waiting, 'applicant@example.com')).toEqual([
        expect.objectContaining({ requestId: second, reason: 'Again', matchedBy: ['NATIONAL_ID'] }),
        expect.objectContaining({ requestId: first, reason: 'Not a real shop', matchedBy: ['NATIONAL_ID'] }),
      ]);
      // A tax ID matches too.
      await ctx.db
        .update(schema.organizations)
        .set({ taxId: '0312345678' })
        .where(inArray(schema.organizations.id, [firstOrg, await organizationOf(fresh)]));
      expect(await priorOf(fresh, 'other@example.com')).toEqual([
        expect.objectContaining({ requestId: first, organizationId: firstOrg, matchedBy: ['TAX_ID'] }),
      ]);
      // The applicant never reads them, nor a rejection's reason.
      const own = (
        await ctx.http().get('/v1/console/organization-requests').set('Authorization', bearer('applicant')).expect(200)
      ).body as Record<string, unknown>[];
      expect(own.every((item) => !('priorRejections' in item))).toBe(true);
      // One account's applications, every one, waiting ones too (before eKYC passed).
      const mine = await ctx
        .http()
        .get('/v1/platform/organization-requests')
        .query({ applicant: 'APPLICANT@example.com' })
        .set('Authorization', bearer('admin'))
        .expect(200);
      expect((mine.body as { id: string }[]).map((item) => item.id).sort()).toEqual([first, second, waiting].sort());
      expect(
        (
          await ctx
            .http()
            .get('/v1/platform/organization-requests')
            .query({ applicant: 'nobody@example.com' })
            .set('Authorization', bearer('admin'))
            .expect(200)
        ).body,
      ).toEqual([]);
      await ctx
        .http()
        .get('/v1/platform/organization-requests')
        .query({ applicant: 'applicant@example.com' })
        .set('Authorization', bearer('applicant'))
        .expect(403);
    });

    it('flags an applicant rejected before by their own CCCD, behind another tax ID', async () => {
      await provenIdentity('applicant', '079200001234');
      const companyApplication = (slug: string) => ({
        name: `Co ${slug}`,
        slug,
        organizationType: 'COMPANY',
        legalName: 'An Co',
        taxId: '0100109106',
        website: 'https://co.example/',
        termsUrl: 'https://co.example/terms',
        description: 'Imports',
      });
      const first = (await apply(companyApplication('co-first')).expect(201)).body.id as string;
      await ctx
        .http()
        .post(`/v1/platform/organization-requests/${first}/reject`)
        .set('Authorization', bearer('admin'))
        .send({ reason: 'Not a real company' })
        .expect(201);
      const second = (await apply(companyApplication('co-second')).expect(201)).body.id as string;
      await ctx.db
        .update(schema.organizations)
        .set({ taxId: '0312345678' })
        .where(eq(schema.organizations.id, await organizationOf(second)));
      // A company holds no CCCD: the applicant's own verified one finds them.
      const listed = (
        await ctx
          .http()
          .get('/v1/platform/organization-requests')
          .query({ applicant: 'applicant@example.com' })
          .set('Authorization', bearer('admin'))
          .expect(200)
      ).body as { id: string; priorRejections: { requestId: string; matchedBy: string[] }[] }[];
      expect(listed.find((item) => item.id === second)!.priorRejections).toEqual([
        expect.objectContaining({ requestId: first, reason: 'Not a real company', matchedBy: ['NATIONAL_ID'] }),
      ]);
      // The request itself carries them in Requests, once it is there (its papers in review).
      await ctx.db
        .update(schema.organizations)
        .set({ verificationStatus: 'IN_REVIEW' })
        .where(eq(schema.organizations.id, await organizationOf(second)));
      const requests = (
        await ctx.http().get('/v1/platform/change-requests').set('Authorization', bearer('admin')).expect(200)
      ).body.items as { id: string; priorRejections?: { requestId: string }[] }[];
      expect(requests.find((item) => item.id === second)!.priorRejections).toEqual([
        expect.objectContaining({ requestId: first, matchedBy: ['NATIONAL_ID'] }),
      ]);
      expect(requests.find((item) => item.id === first)!.priorRejections).toEqual([]);
    });

    it('emails a rejected applicant in general words, and lists no application whose eKYC has not passed', async () => {
      withEkyc();
      withEmail();
      const waiting = (await apply(household('waiting')).expect(201)).body.id as string;
      const passed = (await apply(household('passed')).expect(201)).body.id as string;
      await attempt(await organizationOf(passed));
      const listed = async () =>
        (
          (await ctx.http().get('/v1/platform/organization-requests').set('Authorization', bearer('admin')).expect(200))
            .body as { id: string }[]
        ).map((item) => item.id);
      expect(await listed()).toEqual([passed]);
      // The System Admin's notifications count only the one they can decide.
      const items = (
        await ctx.http().get('/v1/platform/notifications/open-items').set('Authorization', bearer('admin')).expect(200)
      ).body.groups as { items: { kind: string; id?: string }[] }[];
      expect(items.flatMap((group) => group.items).filter((item) => item.kind === 'organizationApplication')).toEqual([
        expect.objectContaining({ id: passed }),
      ]);
      // So does the governance list, which says how the check stands.
      const governance = (
        await ctx.http().get('/v1/platform/change-requests').set('Authorization', bearer('admin')).expect(200)
      ).body.items as { id: string; verificationStatus: string | null }[];
      expect(governance).toEqual([expect.objectContaining({ id: passed, verificationStatus: 'VERIFIED' })]);
      // Nor can it be approved, by either route: the person must pass first.
      await ctx
        .http()
        .post(`/v1/platform/change-requests/${waiting}/approve`)
        .set('Authorization', bearer('admin'))
        .send({ reason: 'ok' })
        .expect(409);
      expect((await approveRequestFor(waiting).expect(409)).body.message).toMatch(/identity check/);
      expect(smtp.sent).toEqual([]);

      await ctx
        .http()
        .post(`/v1/platform/organization-requests/${passed}/reject`)
        .set('Authorization', bearer('admin'))
        .send({ reason: 'The website is not the business’s' })
        .expect(201);
      expect(smtp.sent).toHaveLength(1);
      expect(smtp.sent[0].subject).toBe('Shop passed was not approved on OctaP / Shop passed chưa được OctaP duyệt');
      // The reason stays with System Admins: the email, the applicant's list and their verification
      // say it was rejected in general words.
      expect(smtp.sent[0].text).toContain("did not meet OctaP's verification requirements");
      expect(smtp.sent[0].text).not.toContain('The website is not the business’s');
      const own = await ctx
        .http()
        .get('/v1/console/organization-requests')
        .set('Authorization', bearer('applicant'))
        .expect(200);
      expect(own.body.find((item: { id: string }) => item.id === passed)).toMatchObject({
        status: 'REJECTED',
        reason: null,
      });
      const platform = await ctx
        .http()
        .get('/v1/platform/organization-requests')
        .set('Authorization', bearer('admin'))
        .expect(200);
      expect(platform.body.find((item: { id: string }) => item.id === passed)).toMatchObject({
        reason: 'The website is not the business’s',
      });
      expect(await listed()).toEqual([passed]);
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
      ).toMatchObject({ verificationStatus: 'NOT_VERIFIED', latest: null, retryAt: null });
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

    it('checks the CCCD photos alone before the liveness check, using no try, a few times an hour', async () => {
      const orgId = await organizationOf((await apply(household('card')).expect(201)).body.id);
      const check = (actor = 'applicant', back = true) => {
        const req = ctx
          .http()
          .post(`/v1/console/organizations/${orgId}/verification/card-check`)
          .set('Authorization', bearer(actor))
          .attach('front', png('front'), { filename: 'front.png', contentType: 'image/png' });
        return back ? req.attach('back', png('back'), { filename: 'back.png', contentType: 'image/png' }) : req;
      };
      // Only once the person agreed to the check, like the challenge, and only the person who may verify.
      await check().expect(409);
      await consents(orgId);
      await check('stranger').expect(403);
      await check('applicant', false).expect(400);
      expect(cardReads).toBe(0);

      expect((await check().expect(200)).body).toEqual({ readable: true, issues: [] });
      nextCard = { readable: false, issues: ['id_unreadable', 'blurry', 'rotated'] };
      expect((await check().expect(200)).body).toEqual(nextCard);
      const state = await ctx
        .http()
        .get(`/v1/console/organizations/${orgId}/verification`)
        .set('Authorization', bearer('applicant'))
        .expect(200);
      expect(state.body).toMatchObject({ retryAt: null, latest: null });

      for (let done = 2; done < CARD_CHECKS_PER_HOUR; done += 1) await check().expect(200);
      await check().expect(429);
      expect(cardReads).toBe(CARD_CHECKS_PER_HOUR);
    });

    it('counts an unsure check as a failed try: no photo kept, nothing for a System Admin', async () => {
      const request = (await apply(household('unsure')).expect(201)).body.id as string;
      const orgId = await organizationOf(request);
      answers.push(answer('review', ['face_match_uncertain']));
      const result = await attempt(orgId);
      expect(result.body).toMatchObject({
        organizationStatus: 'PENDING_APPROVAL',
        verificationStatus: 'NOT_VERIFIED',
        latest: { outcome: 'REVIEW', reasons: ['face_match_uncertain'] },
        retryAt: null,
      });
      expect(await ctx.db.select().from(schema.organizationVerificationEvidence)).toEqual([]);
      const queue = await ctx
        .http()
        .get('/v1/platform/verifications')
        .set('Authorization', bearer('admin'))
        .expect(200);
      expect(queue.body).toEqual([]);
      // The person tries again.
      expect((await attempt(orgId)).body).toMatchObject({ verificationStatus: 'VERIFIED' });
    });

    it('shows a check left in review with its photos, encrypted, and approves on a System Admin’s word', async () => {
      const request = (await apply(household('unsure')).expect(201)).body.id as string;
      const orgId = await organizationOf(request);
      await leftInReview(orgId);
      await challenge(orgId).expect(409);

      const [evidence] = await ctx.db.select().from(schema.organizationVerificationEvidence);
      expect(evidence.organizationId).toBe(orgId);
      expect(evidence.encrypted!.includes(Buffer.from('frame-0'))).toBe(false);

      // A new organization's check is reviewed with its application (Requests), not queued apart.
      const queue = await ctx
        .http()
        .get('/v1/platform/verifications')
        .set('Authorization', bearer('admin'))
        .expect(200);
      expect(queue.body).toEqual([]);
      const check = await ctx
        .http()
        .get(`/v1/platform/verifications/${orgId}`)
        .set('Authorization', bearer('admin'))
        .expect(200);
      expect(check.body.check).toEqual(
        expect.objectContaining({
          organizationId: orgId,
          applicantEmail: 'applicant@example.com',
          nationalIdLast4: '1234',
          photos: ['front', 'back', 'frame-0', 'frame-1', 'frame-2', 'frame-3'],
          actions: ACTIONS,
          attempts: 1,
        }),
      );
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

      // The full CCCD, for a System Admin only, each reveal audited and never cached.
      const nationalId = (actor = 'admin') =>
        ctx.http().get(`/v1/platform/verifications/${orgId}/national-id`).set('Authorization', bearer(actor));
      await nationalId('applicant').expect(403);
      const revealed = await nationalId().expect(200);
      expect(revealed.body).toEqual({ nationalId: '079200001234' });
      expect(revealed.headers['cache-control']).toBe('no-store');
      const reveals = await ctx.db
        .select()
        .from(schema.auditLog)
        .where(eq(schema.auditLog.action, 'platform.national_id.read'));
      expect(reveals).toEqual([expect.objectContaining({ actorId: ids.admin, organizationId: orgId })]);
      expect(JSON.stringify(reveals[0].changes ?? {})).not.toContain('079200001234');
      // In review: looking is the job, no alert.
      expect(await ctx.db.select().from(schema.identityDataAlerts)).toEqual([]);

      const review = (decision: string, body: object) =>
        ctx
          .http()
          .post(`/v1/platform/verifications/${orgId}/${decision}`)
          .set('Authorization', bearer('admin'))
          .send(body);
      await review('approve', {}).expect(400);
      await review('approve', { reason: 'Same person, checked the card' }).expect(201);
      expect(await organization(orgId)).toMatchObject({ status: 'ACTIVE', verificationStatus: 'VERIFIED' });
      // Its photos stay until their retention ends, whatever the decision (2026-12-21).
      expect(await ctx.db.select().from(schema.organizationVerificationEvidence)).toHaveLength(1);
      const state = await ctx
        .http()
        .get(`/v1/console/organizations/${orgId}/verification`)
        .set('Authorization', bearer('applicant'))
        .expect(200);
      expect(state.body.reviewReason).toBe('Same person, checked the card');
      await review('approve', { reason: 'again' }).expect(409);
    });

    it(`waits ${VERIFICATION_WAIT_MINUTES} minutes after ${VERIFICATION_ATTEMPTS} failed tries, ${VERIFICATION_ROUNDS_PER_DAY} rounds a day; a System Admin never decides a failed check`, async () => {
      withEkyc();
      const decide = (orgId: string, decision: 'approve' | 'reject', reason: string) =>
        ctx
          .http()
          .post(`/v1/platform/verifications/${orgId}/${decision}`)
          .set('Authorization', bearer('admin'))
          .send({ reason });
      const state = async (orgId: string) =>
        (
          await ctx
            .http()
            .get(`/v1/console/organizations/${orgId}/verification`)
            .set('Authorization', bearer('applicant'))
            .expect(200)
        ).body;
      /** Moves every try of `orgId` back `minutes`, as if that much time went by. */
      const later = (orgId: string, minutes: number) =>
        ctx.db
          .update(schema.organizationVerifications)
          .set({ createdAt: sql`${schema.organizationVerifications.createdAt} - make_interval(mins => ${minutes})` })
          .where(eq(schema.organizationVerifications.organizationId, orgId));
      const failRound = async (orgId: string) => {
        for (let index = 1; index <= VERIFICATION_ATTEMPTS; index += 1) {
          answers.push(answer(index % 2 ? 'failed' : 'review', ['spoof_suspected']));
          const body = (await attempt(orgId)).body;
          expect(body).toMatchObject({ verificationStatus: 'NOT_VERIFIED' });
          // The person is told when they may try again, never how many tries are left.
          expect(body).not.toHaveProperty('attemptsLeft');
          expect(body.retryAt === null).toBe(index < VERIFICATION_ATTEMPTS);
        }
      };
      const request = (await apply(household('fails')).expect(201)).body.id as string;
      const orgId = await organizationOf(request);
      // A challenge works once.
      answers.push(answer('failed', ['action_not_performed']));
      const once = (await challenge(orgId).expect(201)).body.token as string;
      expect((await submit(orgId, once).expect(201)).body.latest).toMatchObject({
        outcome: 'FAILED',
        reasons: ['action_not_performed'],
      });
      await submit(orgId, once).expect(400);
      await later(orgId, 24 * 60);

      await failRound(orgId);
      // Failed: nothing in the queue, nothing in Requests, no photo kept, and a wait.
      expect(await organization(orgId)).toMatchObject({
        status: 'PENDING_APPROVAL',
        verificationStatus: 'NOT_VERIFIED',
      });
      expect(await ctx.db.select().from(schema.organizationVerificationEvidence)).toEqual([]);
      expect(
        (await ctx.http().get('/v1/platform/verifications').set('Authorization', bearer('admin')).expect(200)).body,
      ).toEqual([]);
      expect(
        (await ctx.http().get('/v1/platform/organization-requests').set('Authorization', bearer('admin')).expect(200))
          .body,
      ).toEqual([]);
      const waiting = await state(orgId);
      const wait = Date.parse(waiting.retryAt) - Date.now();
      expect(wait).toBeGreaterThan((VERIFICATION_WAIT_MINUTES - 1) * 60_000);
      expect(wait).toBeLessThanOrEqual(VERIFICATION_WAIT_MINUTES * 60_000);
      expect((await challenge(orgId).expect(409)).body.message).toMatch(/try again in 30 minute\(s\)/);
      // A System Admin decides nothing that failed: the person tries again.
      expect((await decide(orgId, 'approve', 'Looks fine')).status).toBe(409);
      expect((await decide(orgId, 'reject', 'A photo of a screen').expect(409)).body.message).toMatch(/has not passed/);
      expect((await approveRequestFor(request).expect(409)).body.message).toMatch(/identity check/);

      // Past the wait, another round; after the third in a day, the wait runs to a day from the first.
      await later(orgId, VERIFICATION_WAIT_MINUTES);
      expect((await state(orgId)).retryAt).toBeNull();
      for (let round = 2; round <= VERIFICATION_ROUNDS_PER_DAY; round += 1) {
        await failRound(orgId);
        if (round < VERIFICATION_ROUNDS_PER_DAY) await later(orgId, VERIFICATION_WAIT_MINUTES);
      }
      const dayWait = Date.parse((await state(orgId)).retryAt) - Date.now();
      expect(dayWait).toBeGreaterThan(22 * 3600_000);
      expect((await challenge(orgId).expect(409)).body.message).toMatch(/try again in \d+ hour\(s\)/);
      await later(orgId, 24 * 60);
      expect((await state(orgId)).retryAt).toBeNull();
      expect((await attempt(orgId)).body).toMatchObject({ verificationStatus: 'VERIFIED', retryAt: null });
    });

    it('verifies a company once eKYC proved the person and a System Admin checked its certificate', async () => {
      const org = await seedOrganization(ctx.db, {
        organizationType: 'COMPANY',
        legalName: 'An Co',
        taxId: '0312345678',
        representativeName: 'Someone Typed',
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

      // The person first: nothing is read before their identity is proven.
      expect((await uploadCertificate(org.id).expect(409)).body.message).toMatch(/eKYC first/);
      expect(certificateReads).toBe(0);
      // Their own card, against the CCCD they type, with no name to match: it proves them, not the company.
      answers.push(answer('passed', [], '079200009999'));
      expect((await attempt(org.id, 201, { nationalId: '079200009999' })).body).toMatchObject({
        verificationStatus: 'NOT_VERIFIED',
        latest: { outcome: 'PASSED' },
        verifiedIdentity: { fullName: 'NGUYỄN VĂN AN', nationalIdLast4: '9999' },
      });
      expect(sent.at(-1)).toMatchObject({ expectedNationalId: '079200009999', expectedFullName: undefined });
      expect(await organization(org.id)).toMatchObject({
        verificationStatus: 'NOT_VERIFIED',
        representativeName: 'Someone Typed',
      });
      expect(await ctx.db.select().from(schema.organizationIdentityDetails)).toEqual([]);
      expect((await challenge(org.id).expect(409)).body.message).toMatch(/identity is verified already/);

      await uploadCertificate(org.id, 'applicant', Buffer.from('not a pdf')).expect(400);
      await uploadCertificate(org.id, 'stranger').expect(403);
      // Kept unread, with them as the representative as eKYC read their card, for a System Admin.
      expect((await uploadCertificate(org.id).expect(201)).body).toMatchObject({
        verificationStatus: 'IN_REVIEW',
        retryAt: null,
        certificate: {
          status: 'PENDING',
          taxId: '0312345678',
          representativeName: 'NGUYỄN VĂN AN',
          nationalIdLast4: '9999',
        },
        authorization: null,
      });
      expect(certificateReads).toBe(0);
      expect(await ctx.db.select().from(schema.organizationIdentityDetails)).toEqual([]);
      const [sentAudit] = await ctx.db
        .select({ changes: schema.auditLog.changes })
        .from(schema.auditLog)
        .where(
          and(eq(schema.auditLog.organizationId, org.id), eq(schema.auditLog.action, 'organization.certificate_sent')),
        );
      expect(sentAudit.changes).toMatchObject({ verificationStatus: 'IN_REVIEW', nationalIdLast4: '9999' });
      // Not an application: it is in the queue, with the face that proved the person.
      expect(
        (await ctx.http().get('/v1/platform/verifications').set('Authorization', bearer('admin')).expect(200)).body,
      ).toMatchObject([{ organizationId: org.id, certificate: { status: 'PENDING' }, photos: expect.any(Array) }]);
      const file = await ctx
        .http()
        .get(`/v1/platform/verifications/${org.id}/certificate`)
        .set('Authorization', bearer('admin'))
        .buffer(true)
        .parse((res, done) => {
          const chunks: Buffer[] = [];
          res.on('data', (chunk: Buffer) => chunks.push(chunk));
          res.on('end', () => done(null, Buffer.concat(chunks)));
        })
        .expect(200);
      expect(file.headers['content-type']).toBe('application/pdf');
      expect((file.body as Buffer).equals(pdf)).toBe(true);
      await ctx
        .http()
        .get(`/v1/platform/verifications/${org.id}/certificate`)
        .set('Authorization', bearer('applicant'))
        .expect(403);
      await uploadCertificate(org.id).expect(409); // Waiting: nothing more to send.
      // Approved: verified, the representative on file.
      await ctx
        .http()
        .post(`/v1/platform/verifications/${org.id}/approve`)
        .set('Authorization', bearer('admin'))
        .send({ reason: 'The register and the certificate name them' })
        .expect(201);
      expect(await organization(org.id)).toMatchObject({
        verificationStatus: 'VERIFIED',
        representativeName: 'NGUYỄN VĂN AN',
      });
      const [details] = await ctx.db
        .select()
        .from(schema.organizationIdentityDetails)
        .where(eq(schema.organizationIdentityDetails.organizationId, org.id));
      // A company holds no CCCD (rule 7): the representative's stays with the certificate, and is
      // still theirs on their own account, so no one else can apply with it.
      expect(details).toBeUndefined();
      expect((await apply(household('copied', '079200009999'), 'other').expect(409)).body.message).toMatch(/CCCD/);
      await order().expect(201);
      await uploadCertificate(org.id).expect(409); // Verified: nothing to upload.
    });

    it('sends a certificate back to be corrected, emailing why, and verifies the company on approval', async () => {
      const org = await seedOrganization(ctx.db, { organizationType: 'COMPANY', taxId: '0312345678' });
      await ctx.db
        .insert(schema.organizationMemberships)
        .values({ organizationId: org.id, systemUserId: ids.applicant, role: 'OWNER' });
      await provenIdentity('applicant', '079200009999');
      const decide = (decision: 'approve' | 'reject', reason: string) =>
        ctx
          .http()
          .post(`/v1/platform/verifications/${org.id}/${decision}`)
          .set('Authorization', bearer('admin'))
          .send({ reason });
      const queue = async () =>
        (await ctx.http().get('/v1/platform/verifications').set('Authorization', bearer('admin')).expect(200)).body;
      const waits = async () =>
        expect((await uploadCertificate(org.id).expect(201)).body).toMatchObject({
          verificationStatus: 'IN_REVIEW',
          retryAt: null,
          certificate: { status: 'PENDING', representativeName: 'NGUYỄN VĂN AN' },
          authorization: null,
        });

      await waits();
      expect(await queue()).toMatchObject([{ organizationId: org.id, certificate: { status: 'PENDING' } }]);
      await uploadCertificate(org.id).expect(409); // Waiting: nothing more to send.

      // Withdrawing the consent takes it back.
      await consents(org.id, 'applicant', { CERTIFICATE: false }).expect(200);
      expect(await organization(org.id)).toMatchObject({ verificationStatus: 'NOT_VERIFIED' });
      expect(await queue()).toEqual([]);

      // Sent back: not final, with the reason, emailed to the person who sent it.
      await waits();
      withEmail();
      await decide('reject', 'Send every page').expect(201);
      expect(smtp.sent).toHaveLength(1);
      expect(smtp.sent[0]).toMatchObject({ to: 'applicant@example.com' });
      expect(smtp.sent[0].text).toContain('Reason: Send every page');
      const state = await ctx
        .http()
        .get(`/v1/console/organizations/${org.id}/verification`)
        .set('Authorization', bearer('applicant'))
        .expect(200);
      expect(state.body).toMatchObject({
        verificationStatus: 'NOT_VERIFIED',
        certificate: { status: 'REJECTED', reason: 'Send every page' },
      });

      await waits();
      await decide('approve', 'The register lists them').expect(201);
      expect(await organization(org.id)).toMatchObject({
        verificationStatus: 'VERIFIED',
        representativeName: 'NGUYỄN VĂN AN',
      });
      // Not an application: no decision email.
      expect(smtp.sent).toHaveLength(1);
      // The company holds no CCCD (rule 7).
      expect(await ctx.db.select().from(schema.organizationIdentityDetails)).toEqual([]);
    });

    it('takes a photo of a waiting company’s certificate for its application, and none for a household', async () => {
      const { organizationId } = (await apply(household('home')).expect(201)).body as { organizationId: string };
      expect((await uploadCertificate(organizationId).expect(409)).body.message).toMatch(/Only a company/);
      const application = (
        await apply({
          name: 'An Co',
          slug: 'an-co',
          organizationType: 'COMPANY',
          legalName: 'An Co',
          taxId: '0100109106',
          website: 'https://co.example/',
          termsUrl: 'https://co.example/terms',
          description: 'Imports',
        }).expect(201)
      ).body as { id: string; organizationId: string };
      await attempt(application.organizationId, 201, { nationalId: '079200001234' });
      expect(await organization(application.organizationId)).toMatchObject({ status: 'PENDING_APPROVAL' });
      await uploadCertificate(
        application.organizationId,
        'applicant',
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 1]),
        'image/png',
      ).expect(201);
      // Waits for a System Admin, who decides the certificate with the application.
      expect(await organization(application.organizationId)).toMatchObject({
        status: 'PENDING_APPROVAL',
        verificationStatus: 'IN_REVIEW',
      });
      const [request] = await ctx.db
        .select()
        .from(schema.organizationChangeRequests)
        .where(eq(schema.organizationChangeRequests.id, application.id));
      expect(request).toMatchObject({ status: 'PENDING', reviewedById: null });
    });

    it('treats a System Admin’s rejection as final, and drops a review whose application was rejected', async () => {
      const org = await seedOrganization(ctx.db, { representativeName: 'Nguyen Van An' });
      await ctx.db
        .insert(schema.organizationMemberships)
        .values({ organizationId: org.id, systemUserId: ids.applicant, role: 'OWNER' });
      await leftInReview(org.id, ['face_match_uncertain'], { nationalId: '079200001234' });
      await ctx
        .http()
        .post(`/v1/platform/verifications/${org.id}/reject`)
        .set('Authorization', bearer('admin'))
        .send({ reason: 'Not the owner' })
        .expect(201);
      expect((await challenge(org.id).expect(409)).body.message).toMatch(/did not accept/);

      // An application rejected through the request routes while its check waits leaves the queue.
      const request = (await apply(household('waiting')).expect(201)).body.id as string;
      const waiting = await organizationOf(request);
      await leftInReview(waiting);
      await ctx
        .http()
        .post(`/v1/platform/organization-requests/${request}/reject`)
        .set('Authorization', bearer('admin'))
        .send({ reason: 'Duplicate business' })
        .expect(201);
      expect(await organization(waiting)).toMatchObject({ status: 'ARCHIVED', verificationStatus: 'REJECTED' });
      const queue = await ctx
        .http()
        .get('/v1/platform/verifications')
        .set('Authorization', bearer('admin'))
        .expect(200);
      expect(queue.body).toEqual([]);
    });

    it('asks for a new check once an approved change names another representative', async () => {
      const request = (await apply(household('changes')).expect(201)).body.id as string;
      const orgId = await organizationOf(request);
      await attempt(orgId);
      await approveRequestFor(request).expect(201);
      expect(await organization(orgId)).toMatchObject({ status: 'ACTIVE', verificationStatus: 'VERIFIED' });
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
      await leftInReview(orgId, ['id_unreadable']);
      const worker = new VerificationEvidenceRetentionWorker(ctx.app.get(OrganizationVerificationsRepository));
      expect(await worker.sweepOnce(new Date())).toBe(0);
      expect(await worker.sweepOnce(new Date(Date.now() + 31 * 86_400_000))).toBe(1);
      expect(await ctx.db.select().from(schema.organizationVerificationEvidence)).toEqual([]);
      // Still in review: a System Admin decides from the reasons, or asks for a new check.
      expect(await organization(orgId)).toMatchObject({ verificationStatus: 'IN_REVIEW' });
    });
  });

  describe('the System Admin’s onboarding monitor', () => {
    const metrics = (actor = 'admin', days = '30') =>
      ctx.http().get(`/v1/platform/onboarding/metrics?days=${days}`).set('Authorization', bearer(actor));
    const step = (body: object, actor = 'applicant') =>
      ctx.http().post('/v1/console/me/onboarding/steps').set('Authorization', bearer(actor)).send(body);
    const check = (body: object, actor = 'applicant') =>
      ctx.http().post('/v1/console/organization-requests/check').set('Authorization', bearer(actor)).send(body);
    const links = { website: 'https://shop.example/', termsUrl: 'https://shop.example/terms' };

    it('shows where people stop, why the details step refused them, and how eKYC did', async () => {
      // The applicant goes all the way; "other" stops after a refused details step; "stranger"
      // only signs in (the test accounts start with a verified phone).
      await ctx.db
        .update(schema.systemUsers)
        .set({ phoneVerifiedAt: null })
        .where(eq(schema.systemUsers.id, ids.stranger));
      await ctx
        .http()
        .post('/v1/console/me/phone/code')
        .set('Authorization', bearer('applicant'))
        .send({ phoneNumber: '0912345001' })
        .expect(201);
      for (const page of ['TYPE', 'DETAILS', 'REVIEW']) await step({ step: page }).expect(200);
      await step({ step: 'TYPE' }).expect(200); // a reload: counted once
      await check({ ...links, taxId: '0100109106' }).expect(200);
      const created = (await apply(household('shop-a')).expect(201)).body;
      const orgId = await organizationOf(created.id);
      await step({ step: 'VERIFY', organizationId: orgId }).expect(200);
      answers.push(answer('failed', ['face_mismatch']), answer('passed'));
      await attempt(orgId);
      await attempt(orgId);

      await step({ step: 'TYPE' }, 'other').expect(200);
      await step({ step: 'DETAILS' }, 'other').expect(200);
      await check({ ...links, taxId: '9999999999' }, 'other').expect(400);
      await check({ ...links, taxId: '9999999999' }, 'other').expect(400);

      const body = (await metrics().expect(200)).body;
      const funnel = Object.fromEntries(
        (body.funnel as { step: string; accounts: number }[]).map((row) => [row.step, row.accounts]),
      );
      // Three accounts signed in (System Admins are not counted); the applicant reached every step,
      // to a verified organization (a household passing eKYC is verified at once).
      expect(funnel).toMatchObject({
        SIGNED_IN: 3,
        PHONE_CODE_SENT: 2,
        PHONE_VERIFIED: 2,
        WIZARD_TYPE: 2,
        WIZARD_DETAILS: 2,
        DETAILS_PASSED: 1,
        APPLIED: 1,
        EKYC_STARTED: 1,
        EKYC_ATTEMPTED: 1,
        EKYC_PASSED: 1,
        VERIFIED: 1,
      });
      expect(body.detailsRefusals).toEqual([{ reason: 'tax_id_not_registered', count: 2 }]);
      expect(body.ekyc).toMatchObject({
        started: 2,
        attempts: 2,
        passed: 1,
        failed: 1,
        firstTryPassRate: 0,
        averageAttemptsToPass: 2,
        reasons: [{ reason: 'face_mismatch', count: 1 }],
      });
      // Two challenges and two checks, none failing.
      expect(body.ekyc.service).toMatchObject({ calls: 4, errors: 0 });
      expect(body.ekyc.scores).toEqual(
        expect.arrayContaining([{ outcome: 'PASSED', faceMatch: 0.52, liveness: 0.91 }]),
      );
      expect(body.reviews).toMatchObject({ waiting: 0, approved: 0, rejected: 0 });
      expect(body.daily.length).toBeGreaterThanOrEqual(30);
      expect(body.daily.at(-1)).toMatchObject({ signedIn: 3, applied: 1, ekycPassed: 1, ekycFailed: 1 });
      // Who stopped, and where: never the one who finished.
      const stuck = Object.fromEntries(
        (body.stuck as { userId: string; lastStep: string }[]).map((row) => [row.userId, row.lastStep]),
      );
      expect(stuck).toEqual({ [ids.other]: 'WIZARD_DETAILS', [ids.stranger]: 'SIGNED_IN' });
    });

    it('is for System Admins only, and refuses a bad period or page', async () => {
      await metrics('applicant').expect(403);
      await metrics('admin', '0').expect(400);
      await metrics('admin', '91').expect(400);
      await metrics('admin', 'week').expect(400);
      await step({ step: 'PAY' }).expect(400);
      await step({ step: 'toString' }).expect(400);
      await step({}).expect(400);
    });

    it('counts a failing eKYC service as an error, without losing the person’s request', async () => {
      const created = (await apply(household('shop-b')).expect(201)).body;
      const orgId = await organizationOf(created.id);
      const original = ekyc.challenge;
      ekyc.challenge = async () => {
        throw new (await import('@nestjs/common')).ServiceUnavailableException('down');
      };
      try {
        await challenge(orgId).expect(503);
      } finally {
        ekyc.challenge = original;
      }
      expect((await metrics().expect(200)).body.ekyc.service).toMatchObject({ calls: 1, errors: 1 });
    });
  });

  it('shows a System Admin what an organization applied with, and only the CCCD’s last 4 digits', async () => {
    const created = (await apply(household('shop-detail', '079200005678')).expect(201)).body;
    const orgId = await organizationOf(created.id);
    const detail = (
      await ctx.http().get(`/v1/platform/organizations/${orgId}`).set('Authorization', bearer('admin')).expect(200)
    ).body;
    expect(detail).toMatchObject({
      status: 'PENDING_APPROVAL',
      website: 'https://shop.example/',
      termsUrl: 'https://shop.example/terms',
      description: 'Coffee and cakes',
      address: null,
      nationalIdLast4: '5678',
      verificationStatus: 'NOT_VERIFIED',
      verifiedAt: null,
    });
    expect(JSON.stringify(detail)).not.toContain('079200005678');
    await ctx.http().get(`/v1/platform/organizations/${orgId}`).set('Authorization', bearer('applicant')).expect(403);
  });

  it('gives a System Admin one organization’s whole identity check: every attempt and decision', async () => {
    const created = (await apply(household('shop-history')).expect(201)).body;
    const orgId = await organizationOf(created.id);
    const detail = async () =>
      (await ctx.http().get(`/v1/platform/verifications/${orgId}`).set('Authorization', bearer('admin')).expect(200))
        .body;
    expect(await detail()).toMatchObject({
      verificationStatus: 'NOT_VERIFIED',
      check: null,
      history: [],
      reviews: [],
    });
    answers.push(answer('failed', ['face_mismatch']));
    await attempt(orgId);
    await leftInReview(orgId, ['id_unreadable']);
    await ctx
      .http()
      .post(`/v1/platform/verifications/${orgId}/approve`)
      .set('Authorization', bearer('admin'))
      .send({ reason: 'The card is readable in the photos' })
      .expect(201);
    const after = await detail();
    expect(after).toMatchObject({
      verificationStatus: 'VERIFIED',
      check: {
        organizationId: orgId,
        attempts: 2,
        attempt: { outcome: 'REVIEW' },
        applicantEmail: 'applicant@example.com',
      },
      reviews: [{ approved: true, reason: 'The card is readable in the photos', reviewerEmail: 'admin@example.com' }],
    });
    expect(after.verifiedAt).toEqual(expect.any(String));
    expect(after.history.map((item: { outcome: string }) => item.outcome)).toEqual(['REVIEW', 'FAILED']);
    // Each look is in the organization's audit log: OctaP looked (OCT-352).
    const looks = await ctx.db
      .select({ actorId: schema.auditLog.actorId })
      .from(schema.auditLog)
      .where(and(eq(schema.auditLog.organizationId, orgId), eq(schema.auditLog.action, 'platform.verification.read')));
    expect(looks).toEqual([{ actorId: ids.admin }, { actorId: ids.admin }]);
    await ctx.http().get(`/v1/platform/verifications/${orgId}`).set('Authorization', bearer('applicant')).expect(403);
    await ctx
      .http()
      .get('/v1/platform/verifications/00000000-0000-4000-8000-000000000000')
      .set('Authorization', bearer('admin'))
      .expect(404);
  });
  describe('protecting identity data', () => {
    const state = (orgId: string) =>
      ctx.http().get(`/v1/console/organizations/${orgId}/verification`).set('Authorization', bearer('applicant'));
    const photo = (orgId: string, actor = 'admin') =>
      ctx.http().get(`/v1/platform/verifications/${orgId}/photos/front`).set('Authorization', bearer(actor));
    const certificateFile = (orgId: string) =>
      ctx.http().get(`/v1/platform/verifications/${orgId}/certificate`).set('Authorization', bearer('admin'));
    const decide = (orgId: string, decision: 'approve' | 'reject', reason = 'Checked') =>
      ctx
        .http()
        .post(`/v1/platform/verifications/${orgId}/${decision}`)
        .set('Authorization', bearer('admin'))
        .send({ reason });
    const company = async () => {
      const org = await seedOrganization(ctx.db, {
        organizationType: 'COMPANY',
        legalName: 'An Co',
        taxId: '0312345678',
        representativeName: 'Someone Typed',
      });
      await ctx.db
        .insert(schema.organizationMemberships)
        .values({ organizationId: org.id, systemUserId: ids.applicant, role: 'OWNER' });
      // eKYC proved who they are: their certificate is next.
      await provenIdentity('applicant', '079200009999');
      return org.id;
    };
    const certificates = () => ctx.db.select().from(schema.organizationRegistrationCertificates);
    const platformItems = async () =>
      (await ctx.http().get('/v1/platform/notifications/open-items').set('Authorization', bearer('admin')).expect(200))
        .body.groups as { items: { kind: string; alertKind?: string; photos?: number }[] }[];

    it('asks for consent to each purpose, records it, and refuses a check or a certificate without it', async () => {
      const orgId = await organizationOf((await apply(household('consent')).expect(201)).body.id);
      expect((await state(orgId).expect(200)).body.consents).toEqual({
        BIOMETRIC_CHECK: null,
        REVIEW_PHOTOS: null,
        CERTIFICATE: null,
      });
      const bare = () =>
        ctx
          .http()
          .post(`/v1/console/organizations/${orgId}/verification/challenge`)
          .set('Authorization', bearer('applicant'));
      expect((await bare().expect(409)).body.message).toMatch(/face and liveness check/);
      await consents(orgId, 'applicant', {}).expect(400);
      await ctx
        .http()
        .put(`/v1/console/organizations/${orgId}/verification/consents`)
        .set('Authorization', bearer('applicant'))
        .send({ version: 'old', BIOMETRIC_CHECK: true })
        .expect(400);
      await consents(orgId, 'applicant', { BIOMETRIC_CHECK: 'yes' as unknown as boolean }).expect(400);
      await consents(orgId, 'stranger', { BIOMETRIC_CHECK: true }).expect(403);
      const given = await consents(orgId, 'applicant', { BIOMETRIC_CHECK: true }).expect(200);
      expect(given.body.consents).toMatchObject({
        BIOMETRIC_CHECK: { version: IDENTITY_CONSENT_VERSION, givenAt: expect.any(String) },
        REVIEW_PHOTOS: null,
      });
      // Keeping a passed check's photos for the System Admin is needed too (2026-12-21).
      expect((await bare().expect(409)).body.message).toMatch(/keeping the photos of a passed check/);
      await consents(orgId, 'applicant', { REVIEW_PHOTOS: true }).expect(200);
      await bare().expect(201);
      // Giving it again records nothing new.
      await consents(orgId, 'applicant', { BIOMETRIC_CHECK: true }).expect(200);
      expect(await ctx.db.select().from(schema.identityConsents)).toEqual([
        expect.objectContaining({ userId: ids.applicant, purpose: 'BIOMETRIC_CHECK', granted: true }),
        expect.objectContaining({ userId: ids.applicant, purpose: 'REVIEW_PHOTOS', granted: true }),
      ]);
      const audit = await ctx.db
        .select()
        .from(schema.auditLog)
        .where(eq(schema.auditLog.action, 'organization.identity_consent'));
      expect(audit).toEqual([
        expect.objectContaining({ changes: { version: IDENTITY_CONSENT_VERSION, BIOMETRIC_CHECK: true } }),
        expect.objectContaining({ changes: { version: IDENTITY_CONSENT_VERSION, REVIEW_PHOTOS: true } }),
      ]);

      const companyId = await company();
      const upload = ctx
        .http()
        .post(`/v1/console/organizations/${companyId}/verification/certificate`)
        .set('Authorization', bearer('applicant'))
        .attach('file', pdf, { filename: 'certificate.pdf', contentType: 'application/pdf' });
      expect((await upload.expect(409)).body.message).toMatch(/keeping the certificate/);
      expect(certificateReads).toBe(0);
    });

    it('keeps no photos of a try that did not pass, and deletes kept photos when consent is withdrawn', async () => {
      const orgId = await organizationOf((await apply(household('nophotos')).expect(201)).body.id);
      for (const outcome of ['review', 'failed'] as const) {
        answers.push(answer(outcome, ['face_match_uncertain']));
        expect((await attempt(orgId)).body).toMatchObject({ verificationStatus: 'NOT_VERIFIED' });
      }
      expect(await ctx.db.select().from(schema.organizationVerificationEvidence)).toEqual([]);
      await photo(orgId).expect(404);
      // A passed check's photos are kept, and go with the consent.
      await attempt(orgId);
      expect(await ctx.db.select().from(schema.organizationVerificationEvidence)).toHaveLength(1);
      await consents(orgId, 'applicant', { REVIEW_PHOTOS: false }).expect(200);
      expect(await ctx.db.select().from(schema.organizationVerificationEvidence)).toEqual([]);
      expect(await organization(orgId)).toMatchObject({ verificationStatus: 'VERIFIED' });
    });

    /** A certificate sent for a System Admin's review before 2026-12-19, still waiting. */
    const legacyCertificate = (organizationId: string, userId: string, createdAt = new Date()) =>
      ctx.db
        .insert(schema.organizationRegistrationCertificates)
        .values({
          organizationId,
          userId,
          taxId: '0312345678',
          representativeName: 'Nguyễn Văn An',
          representativeNationalIdEncrypted: 'sealed',
          representativeNationalIdLast4: '9999',
          representativeNationalIdLookup: `lookup-${organizationId}`,
          mimetype: 'application/pdf',
          fileEncrypted: pdf,
          createdAt,
        })
        .returning();

    /** A System Admin approves the certificate waiting for `orgId`. */
    const approveCertificate = (orgId: string) =>
      ctx
        .http()
        .post(`/v1/platform/verifications/${orgId}/approve`)
        .set('Authorization', bearer('admin'))
        .send({ reason: 'The certificate names them' })
        .expect(201);

    it('deletes a replaced certificate’s file at once, a decided one’s after its retention, and on withdrawal', async () => {
      const orgId = await company();
      const [waiting] = await legacyCertificate(orgId, ids.applicant);
      await uploadCertificate(orgId).expect(201);
      const [first, second] = (await certificates()).sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
      expect(first).toMatchObject({
        id: waiting.id,
        status: 'REPLACED',
        fileEncrypted: null,
        fileDeletedAt: expect.any(Date),
      });
      expect(second).toMatchObject({ status: 'PENDING', decidedAt: null });
      expect(second.fileEncrypted).not.toBeNull();
      await approveCertificate(orgId);
      await certificateFile(orgId).expect(200);
      const detail = await ctx
        .http()
        .get(`/v1/platform/verifications/${orgId}`)
        .set('Authorization', bearer('admin'))
        .expect(200);
      expect(detail.body.check.certificate).toMatchObject({ fileExpiresAt: expect.any(String), fileDeletedAt: null });

      const worker = new VerificationEvidenceRetentionWorker(ctx.app.get(OrganizationVerificationsRepository));
      expect(await worker.sweepOnce(new Date())).toBe(0);
      expect(await worker.sweepOnce(new Date(Date.now() + 31 * 86_400_000))).toBe(1);
      expect((await certificateFile(orgId).expect(404)).body.message).toMatch(/deleted/);
      const [kept] = (await certificates()).filter((row) => row.status === 'ACCEPTED');
      expect(kept).toMatchObject({ fileEncrypted: null, representativeNationalIdLast4: '9999' });

      // Withdrawing the consent: the file goes; the company stays verified on what was read.
      const other = await company();
      await uploadCertificate(other).expect(201);
      await approveCertificate(other);
      await consents(other, 'applicant', { CERTIFICATE: false }).expect(200);
      const withdrawn = (await certificates()).find((row) => row.organizationId === other)!;
      expect(withdrawn).toMatchObject({ status: 'ACCEPTED', fileEncrypted: null, fileDeletedAt: expect.any(Date) });
      expect(await organization(other)).toMatchObject({ verificationStatus: 'VERIFIED' });
      await certificateFile(other).expect(404);
    });

    it('decides a waiting certificate with its rejected application, and deletes an abandoned one’s file in time', async () => {
      const application = (
        await apply({
          name: 'Company rejected',
          slug: 'rejected',
          organizationType: 'COMPANY',
          legalName: 'An Co',
          taxId: '0100109106',
          website: 'https://co.example/',
          termsUrl: 'https://co.example/terms',
          description: 'Imports',
        }).expect(201)
      ).body as { id: string; organizationId: string };
      await legacyCertificate(application.organizationId, ids.applicant);
      const abandoned = await seedOrganization(ctx.db, { organizationType: 'COMPANY', taxId: '0312345679' });
      await legacyCertificate(abandoned.id, ids.other, new Date(Date.now() - 31 * 86_400_000));
      await ctx
        .http()
        .post(`/v1/platform/organization-requests/${application.id}/reject`)
        .set('Authorization', bearer('admin'))
        .send({ reason: 'Not a real business' })
        .expect(201);
      const of = async (orgId: string) => (await certificates()).find((row) => row.organizationId === orgId)!;
      expect(await of(application.organizationId)).toMatchObject({ status: 'REJECTED', decidedAt: expect.any(Date) });
      expect(await of(abandoned.id)).toMatchObject({ status: 'PENDING' });

      const worker = new VerificationEvidenceRetentionWorker(ctx.app.get(OrganizationVerificationsRepository));
      await worker.sweepOnce(new Date());
      expect(await of(abandoned.id)).toMatchObject({
        status: 'REJECTED',
        fileEncrypted: null,
        fileDeletedAt: expect.any(Date),
      });
      await worker.sweepOnce(new Date(Date.now() + 31 * 86_400_000));
      expect(await of(application.organizationId)).toMatchObject({
        fileEncrypted: null,
        fileDeletedAt: expect.any(Date),
      });
    });

    it('removes the date of birth from attempts past their retention, but not while in review', async () => {
      const orgId = await organizationOf((await apply(household('dob')).expect(201)).body.id);
      answers.push(answer('failed', ['id_unreadable']));
      await attempt(orgId);
      const later = new Date(Date.now() + 31 * 86_400_000);
      const repo = ctx.app.get(OrganizationVerificationsRepository);
      const [before] = await ctx.db.select().from(schema.organizationVerifications);
      expect(before.idCard).toHaveProperty('dateOfBirth');
      expect(await repo.stripExpiredDetails(new Date())).toBe(0);
      await ctx.db
        .update(schema.organizations)
        .set({ verificationStatus: 'IN_REVIEW' })
        .where(eq(schema.organizations.id, orgId));
      expect(await repo.stripExpiredDetails(later)).toBe(0);
      await ctx.db
        .update(schema.organizations)
        .set({ verificationStatus: 'NOT_VERIFIED' })
        .where(eq(schema.organizations.id, orgId));
      expect(await repo.stripExpiredDetails(later)).toBe(1);
      const [after] = await ctx.db.select().from(schema.organizationVerifications);
      expect(after.idCard).not.toHaveProperty('dateOfBirth');
      expect(after.idCard).toHaveProperty('fullName');
    });

    it('keeps files in the identity-files bucket when one is set up, sealed, and deletes them there', async () => {
      bucket.configured = true;
      const orgId = await organizationOf((await apply(household('bucket')).expect(201)).body.id);
      await leftInReview(orgId);
      const [evidence] = await ctx.db.select().from(schema.organizationVerificationEvidence);
      expect(evidence).toMatchObject({ encrypted: null, objectKey: `evidence/${evidence.verificationId}` });
      expect(objects.get(evidence.objectKey!)!.body.includes(Buffer.from('front'))).toBe(false);
      const front = await photo(orgId)
        .buffer(true)
        .parse((res, done) => {
          const chunks: Buffer[] = [];
          res.on('data', (chunk: Buffer) => chunks.push(chunk));
          res.on('end', () => done(null, Buffer.concat(chunks)));
        })
        .expect(200);
      expect(front.body).toEqual(png('front'));
      await decide(orgId, 'approve').expect(201);
      // Kept after the decision; withdrawing the consent deletes them from the bucket.
      expect(objects.size).toBe(1);
      await consents(orgId, 'applicant', { REVIEW_PHOTOS: false }).expect(200);
      expect(objects.size).toBe(0);

      const companyId = await company();
      await uploadCertificate(companyId).expect(201);
      const [certificate] = await certificates();
      expect(certificate).toMatchObject({ fileEncrypted: null, fileKey: `certificates/${certificate.id}` });
      expect(objects.has(certificate.fileKey!)).toBe(true);
      await certificateFile(companyId).expect(200);
      await consents(companyId, 'applicant', { CERTIFICATE: false }).expect(200);
      expect(objects.has(certificate.fileKey!)).toBe(false);
    });

    it('raises alerts for looks outside a review and for many looks, for another System Admin to resolve', async () => {
      vi.stubEnv('IDENTITY_READS_ALERT_PER_HOUR', '3');
      const orgId = await organizationOf((await apply(household('looks')).expect(201)).body.id);
      await leftInReview(orgId);
      // In review: looking is the job, until there are many looks.
      await photo(orgId).expect(200);
      await photo(orgId).expect(200);
      expect(await ctx.db.select().from(schema.identityDataAlerts)).toEqual([]);
      await photo(orgId).expect(200);
      await photo(orgId).expect(200);
      const many = await ctx.db.select().from(schema.identityDataAlerts);
      expect(many).toEqual([
        expect.objectContaining({ kind: 'MANY_READS', actorId: ids.admin, detail: { reads: 3, minutes: 60 } }),
      ]);

      // Not in review any more (and no application waiting): a look raises its own alert.
      await ctx.db
        .update(schema.organizations)
        .set({ verificationStatus: 'NOT_VERIFIED', status: 'ACTIVE' })
        .where(eq(schema.organizations.id, orgId));
      await photo(orgId).expect(200);
      await photo(orgId).expect(200);
      const outside = (await ctx.db.select().from(schema.identityDataAlerts)).filter(
        (alert) => alert.kind === 'READ_OUTSIDE_REVIEW',
      );
      expect(outside).toEqual([expect.objectContaining({ organizationId: orgId, detail: { file: 'photo' } })]);

      const items = (await platformItems()).flatMap((group) => group.items);
      expect(
        items
          .filter((item) => item.kind === 'identityDataAlert')
          .map((item) => item.alertKind)
          .sort(),
      ).toEqual(['MANY_READS', 'READ_OUTSIDE_REVIEW']);

      const report = await ctx
        .http()
        .get('/v1/platform/identity-access?days=7')
        .set('Authorization', bearer('admin'))
        .expect(200);
      expect(report.body).toMatchObject({
        byActor: [{ actorEmail: 'admin@example.com', photos: 6, certificates: 0, organizations: 1 }],
        overdue: { photos: 0, certificates: 0 },
      });
      expect(report.body.reads[0]).toMatchObject({ file: 'photo', name: 'front', organizationId: orgId });
      expect(report.body.openAlerts).toHaveLength(2);
      await ctx.http().get('/v1/platform/identity-access?days=0').set('Authorization', bearer('admin')).expect(400);
      await ctx.http().get('/v1/platform/identity-access').set('Authorization', bearer('applicant')).expect(403);

      const resolve = (id: string, body: object) =>
        ctx.http().post(`/v1/platform/identity-alerts/${id}/resolve`).set('Authorization', bearer('admin')).send(body);
      await resolve(many[0].id, {}).expect(400);
      expect((await resolve(many[0].id, { resolution: 'Reviewing a hard case' }).expect(200)).body).toMatchObject({
        resolvedByEmail: 'admin@example.com',
        resolution: 'Reviewing a hard case',
      });
      await resolve(many[0].id, { resolution: 'again' }).expect(409);
      await resolve('00000000-0000-4000-8000-000000000000', { resolution: 'x' }).expect(404);

      // Emailed through the outbound queue, each alert once, once email and a recipient are set up.
      const mailer = new IdentityAlertEmailWorker(
        ctx.app.get(IdentityAlertsRepository),
        ctx.app.get(OutboundEmailsService),
      );
      expect(await mailer.pollOnce()).toBe(0);
      vi.stubEnv('IDENTITY_ALERT_EMAIL', 'security@octap.example');
      vi.stubEnv('SMTP_HOST', 'smtp.example');
      vi.stubEnv('SMTP_PORT', '587');
      vi.stubEnv('SMTP_USER', 'octap@example.com');
      vi.stubEnv('SMTP_PASSWORD', 'app-password');
      vi.stubEnv('MAIL_FROM', 'OctaP <octap@example.com>');
      vi.stubEnv('OUTBOUND_EMAIL_KEY', Buffer.alloc(32, 3).toString('base64'));
      expect(await mailer.pollOnce()).toBe(2);
      expect(await mailer.pollOnce()).toBe(0);
      const queued = await ctx.db.select().from(schema.outboundEmails);
      expect(queued.map((row) => row.subject).sort()).toEqual([
        '[OctaP] Identity alert: a look outside a review',
        '[OctaP] Identity alert: many looks at identity files',
      ]);
      expect(queued.every((row) => row.toAddress === 'security@octap.example')).toBe(true);
      expect((await ctx.db.select().from(schema.identityDataAlerts)).every((row) => row.emailedAt)).toBe(true);
    });

    it('rotates the key: rewrites every CCCD and file under the new one, lookups unchanged', async () => {
      const oldKey = Buffer.alloc(32, 7).toString('base64');
      vi.stubEnv('ORGANIZATION_IDENTITY_LOOKUP_KEY', oldKey);
      bucket.configured = true;
      const orgId = await organizationOf((await apply(household('rotate')).expect(201)).body.id);
      await leftInReview(orgId);
      const companyId = await company();
      await uploadCertificate(companyId).expect(201);
      const lookupsBefore = (await ctx.db.select().from(schema.organizationIdentityDetails)).map(
        (row) => row.nationalIdLookup,
      );

      vi.stubEnv('ORGANIZATION_IDENTITY_ENCRYPTION_KEY', Buffer.alloc(32, 9).toString('base64'));
      vi.stubEnv('ORGANIZATION_IDENTITY_PREVIOUS_KEYS', oldKey);
      const cipher = new OrganizationIdentityCipher();
      const count = await rotateIdentityKey(ctx.db, cipher, ctx.app.get(IdentityFileStore));
      // The household's photos, the certificate, and the photos of the pass that proved the applicant.
      expect(count).toMatchObject({ files: 3, lookups: 0 });
      expect(count.nationalIds).toBeGreaterThanOrEqual(2);
      expect(await rotateIdentityKey(ctx.db, cipher, ctx.app.get(IdentityFileStore))).toEqual({
        nationalIds: 0,
        files: 0,
        lookups: 0,
      });

      // Without the old key, everything still reads.
      vi.stubEnv('ORGANIZATION_IDENTITY_PREVIOUS_KEYS', '');
      const details = await ctx.db.select().from(schema.organizationIdentityDetails);
      expect(details.map((row) => row.nationalIdLookup)).toEqual(lookupsBefore);
      for (const row of details) expect(cipher.isCurrent(row.nationalIdEncrypted!)).toBe(true);
      await photo(orgId).expect(200);
      await certificateFile(companyId).expect(200);
    });

    it('shows System Admins identity files the sweep left past their retention', async () => {
      const orgId = await organizationOf((await apply(household('overdue')).expect(201)).body.id);
      await leftInReview(orgId);
      expect((await platformItems()).flatMap((group) => group.items).map((item) => item.kind)).not.toContain(
        'identityRetentionOverdue',
      );
      await ctx.db
        .update(schema.organizationVerificationEvidence)
        .set({ expiresAt: new Date(Date.now() - 3 * 3_600_000) });
      const overdue = (await platformItems())
        .flatMap((group) => group.items)
        .find((item) => item.kind === 'identityRetentionOverdue');
      expect(overdue).toMatchObject({ photos: 1, certificates: 0 });
    });
  });

  describe('an active organization that is not verified yet', () => {
    const activeUnverified = async (role: 'OWNER' | 'BUSINESS_DEVELOPER' = 'OWNER') => {
      const org = await seedOrganization(ctx.db, { status: 'ACTIVE', verificationStatus: 'NOT_VERIFIED' });
      await ctx.db
        .insert(schema.organizationMemberships)
        .values({ organizationId: org.id, systemUserId: ids.applicant, role });
      return org.id;
    };
    const eKycOn = () => {
      vi.stubEnv('EKYC_URL', 'http://ekyc.internal:8080');
      vi.stubEnv('EKYC_SERVICE_KEY', 'test-key');
    };

    it('opens only its verification from the console, for an Owner and a Business Developer alike', async () => {
      eKycOn();
      for (const role of ['OWNER', 'BUSINESS_DEVELOPER'] as const) {
        const orgId = await activeUnverified(role);
        const refused = await ctx
          .http()
          .get(`/v1/console/organizations/${orgId}/members`)
          .set('Authorization', bearer('applicant'))
          .expect(403);
        expect(refused.body).toMatchObject({ code: 'VERIFICATION_REQUIRED', verificationStatus: 'NOT_VERIFIED' });
        await ctx
          .http()
          .get(`/v1/console/organizations/${orgId}`)
          .set('Authorization', bearer('applicant'))
          .expect(200);
        const state = await ctx
          .http()
          .get(`/v1/console/organizations/${orgId}/verification`)
          .set('Authorization', bearer('applicant'));
        expect(state.body.code).not.toBe('VERIFICATION_REQUIRED');
      }
      const required = async () =>
        (
          (await ctx.http().get('/v1/console/me').set('Authorization', bearer('applicant')).expect(200)).body
            .organizations as { verificationStatus: string; verificationRequired: boolean }[]
        ).map((org) => [org.verificationStatus, org.verificationRequired]);
      expect(await required()).toEqual([
        ['NOT_VERIFIED', true],
        ['NOT_VERIFIED', true],
      ]);
      // Without eKYC nothing is blocked, and /me says so.
      vi.unstubAllEnvs();
      expect(await required()).toEqual([
        ['NOT_VERIFIED', false],
        ['NOT_VERIFIED', false],
      ]);
    });

    it('still reaches closing the organization and changing its founder', async () => {
      eKycOn();
      const orgId = await activeUnverified();
      const get = (path: string) =>
        ctx.http().get(`/v1/console/organizations/${orgId}${path}`).set('Authorization', bearer('applicant'));
      for (const path of ['/closure', '/founder-change', '/staff'])
        expect((await get(path)).body?.code, path).not.toBe('VERIFICATION_REQUIRED');
      const propose = (requestType: string) =>
        ctx
          .http()
          .post(`/v1/console/organizations/${orgId}/change-requests`)
          .set('Authorization', bearer('applicant'))
          .send({ requestType });
      expect((await propose('DEACTIVATE')).body.code).not.toBe('VERIFICATION_REQUIRED');
      expect((await propose('PROVISION_PROGRAM')).body.code).toBe('VERIFICATION_REQUIRED');
    });

    it('still lets an Owner close it, or change its founder, without verifying', async () => {
      eKycOn();
      const orgId = await activeUnverified();
      const console = (method: 'get' | 'post', path: string, body?: object) => {
        const url = `/v1/console/organizations/${orgId}${path}`;
        const req = method === 'get' ? ctx.http().get(url) : ctx.http().post(url).send(body);
        return req.set('Authorization', bearer('applicant'));
      };
      for (const [method, path, body] of [
        ['get', '/closure'],
        ['post', '/change-requests', { requestType: 'DEACTIVATE', confirmation: 'x' }],
        ['get', '/founder-change'],
      ] as const)
        expect((await console(method, path, body)).body.code, `${method} ${path}`).not.toBe('VERIFICATION_REQUIRED');
      // Any other change still waits for verification.
      const other = await console('post', '/change-requests', { requestType: 'UPDATE_IDENTITY', payload: {} });
      expect(other.body.code).toBe('VERIFICATION_REQUIRED');
    });

    it("keeps the business's API keys working, so its customers aren't affected", async () => {
      eKycOn();
      const orgId = await activeUnverified();
      const { rawKey } = await seedCredential(ctx.db, orgId);
      const answer = await ctx.http().get('/v1/credits/budget').set('Authorization', `Bearer ${rawKey}`);
      expect(answer.status).not.toBe(401);
      expect(answer.body.code).not.toBe('VERIFICATION_REQUIRED');
    });

    it('opens as usual once verified, and blocks nothing where eKYC is not set up', async () => {
      const orgId = await activeUnverified();
      const members = () =>
        ctx.http().get(`/v1/console/organizations/${orgId}/members`).set('Authorization', bearer('applicant'));
      expect((await members()).body.code).not.toBe('VERIFICATION_REQUIRED');
      const required = async () =>
        (
          (await ctx.http().get('/v1/console/me').set('Authorization', bearer('applicant')).expect(200)).body
            .organizations as { organizationId: string; verificationRequired: boolean }[]
        ).find((org) => org.organizationId === orgId)!.verificationRequired;
      // `/me` says the same: not blocked where eKYC isn't set up, whatever the status.
      expect(await required()).toBe(false);
      eKycOn();
      expect((await members()).body.code).toBe('VERIFICATION_REQUIRED');
      expect(await required()).toBe(true);
      await ctx.db
        .update(schema.organizations)
        .set({ verificationStatus: 'VERIFIED' })
        .where(eq(schema.organizations.id, orgId));
      expect((await members()).body.code).not.toBe('VERIFICATION_REQUIRED');
    });
  });

  describe('papers from someone a legal representative authorized', () => {
    const REPRESENTATIVE = { name: 'Trần Thị Bình', nationalId: '079200007777' };
    /** A company the applicant owns, with the applicant's own identity proven by eKYC. */
    const company = async (proven = true) => {
      const org = await seedOrganization(ctx.db, {
        organizationType: 'COMPANY',
        legalName: 'Binh Co',
        taxId: '0312345678',
        representativeName: 'Someone Typed',
      });
      await ctx.db
        .insert(schema.organizationMemberships)
        .values({ organizationId: org.id, systemUserId: ids.applicant, role: 'OWNER' });
      if (proven) await provenIdentity('applicant', '079200001234');
      return org.id;
    };
    const paper = (label: string) => Buffer.from(`%PDF-1.7 ${label}`);
    /** Sends the four papers and the representative as typed; `skip` leaves one file out. */
    const sendPapers = (
      orgId: string,
      fields: Partial<{ representativeName: string; representativeNationalId: string }> = {},
      { actor = 'applicant', skip = '' }: { actor?: string; skip?: string } = {},
    ) =>
      consenting(orgId, actor, () => {
        let req = ctx
          .http()
          .post(`/v1/console/organizations/${orgId}/verification/authorization`)
          .set('Authorization', bearer(actor))
          .field('representativeName', fields.representativeName ?? REPRESENTATIVE.name)
          .field('representativeNationalId', fields.representativeNationalId ?? REPRESENTATIVE.nationalId);
        for (const [field, label] of [
          ['certificate', 'certificate'],
          ['letter', 'letter'],
          ['representativeFront', 'front'],
          ['representativeBack', 'back'],
        ])
          if (field !== skip)
            req = req.attach(field, paper(label), { filename: `${label}.pdf`, contentType: 'application/pdf' });
        return req;
      });
    const state = async (orgId: string) =>
      (
        await ctx
          .http()
          .get(`/v1/console/organizations/${orgId}/verification`)
          .set('Authorization', bearer('applicant'))
          .expect(200)
      ).body;
    const detail = async (orgId: string) =>
      (await ctx.http().get(`/v1/platform/verifications/${orgId}`).set('Authorization', bearer('admin')).expect(200))
        .body;
    const file = (orgId: string, name: string, actor = 'admin') =>
      ctx.http().get(`/v1/platform/verifications/${orgId}/papers/${name}`).set('Authorization', bearer(actor));
    const decide = (orgId: string, decision: 'approve' | 'reject', reason: string) =>
      ctx
        .http()
        .post(`/v1/platform/verifications/${orgId}/${decision}`)
        .set('Authorization', bearer('admin'))
        .send({ reason });

    it('takes the papers once the person is verified, for a System Admin, with no try used', async () => {
      const orgId = await company(false);
      expect((await sendPapers(orgId).expect(409)).body.message).toMatch(/own identity with eKYC first/);
      await provenIdentity('applicant', '079200001234');
      await sendPapers(orgId, {}, { actor: 'stranger' }).expect(403);
      await sendPapers(orgId, { representativeNationalId: '123' }).expect(400);
      await sendPapers(orgId, { representativeName: '' }).expect(400);
      expect((await sendPapers(orgId, {}, { skip: 'letter' }).expect(400)).body.message).toMatch(
        /authorization letter/,
      );
      // The person's own CCCD: they are the representative, and upload the certificate themselves.
      expect((await sendPapers(orgId, { representativeNationalId: '079200001234' }).expect(409)).body.message).toMatch(
        /your own CCCD/,
      );
      // Without consent to keeping them, nothing is read.
      await consents(orgId, 'applicant', { CERTIFICATE: false });
      await ctx
        .http()
        .post(`/v1/console/organizations/${orgId}/verification/authorization`)
        .set('Authorization', bearer('applicant'))
        .field('representativeName', REPRESENTATIVE.name)
        .field('representativeNationalId', REPRESENTATIVE.nationalId)
        .attach('certificate', paper('c'), { filename: 'c.pdf', contentType: 'application/pdf' })
        .attach('letter', paper('l'), { filename: 'l.pdf', contentType: 'application/pdf' })
        .attach('representativeFront', paper('f'), { filename: 'f.pdf', contentType: 'application/pdf' })
        .attach('representativeBack', paper('b'), { filename: 'b.pdf', contentType: 'application/pdf' })
        .expect(409);
      expect(certificateReads).toBe(0);

      const sent = (await sendPapers(orgId).expect(201)).body;
      expect(sent).toMatchObject({
        verificationStatus: 'IN_REVIEW',
        certificate: null,
        retryAt: null,
        authorization: {
          status: 'PENDING',
          representativeName: REPRESENTATIVE.name,
          representativeNationalIdLast4: '7777',
          reason: null,
        },
      });
      // Nothing reads them: a System Admin does.
      expect(certificateReads).toBe(0);
      // Waiting: nothing else can be sent.
      expect((await sendPapers(orgId).expect(409)).body.message).toMatch(/reviewing/);

      const queue = await ctx
        .http()
        .get('/v1/platform/verifications')
        .set('Authorization', bearer('admin'))
        .expect(200);
      expect(queue.body.map((item: { organizationId: string }) => item.organizationId)).toEqual([orgId]);
      expect((await detail(orgId)).check).toMatchObject({
        certificate: { status: 'PENDING', representativeName: REPRESENTATIVE.name, nationalIdLast4: '7777' },
        authorization: {
          status: 'PENDING',
          files: [
            { name: 'letter', mimetype: 'application/pdf' },
            { name: 'representative-front', mimetype: 'application/pdf' },
            { name: 'representative-back', mimetype: 'application/pdf' },
          ],
          filesDeletedAt: null,
          authorizedPerson: { fullName: 'NGUYỄN VĂN AN', nationalIdLast4: '1234' },
          // Nothing reads the certificate: the System Admin does.
          certificateRead: null,
        },
      });
      // Every file, sealed at rest, as it was sent; each look is audited.
      expect((await file(orgId, 'letter').expect(200)).body.toString()).toBe('%PDF-1.7 letter');
      expect((await file(orgId, 'representative-back').expect(200)).body.toString()).toBe('%PDF-1.7 back');
      await file(orgId, 'nope').expect(404);
      await file(orgId, 'letter', 'applicant').expect(403);
      const certificate = await ctx
        .http()
        .get(`/v1/platform/verifications/${orgId}/certificate`)
        .set('Authorization', bearer('admin'))
        .expect(200);
      expect(certificate.body.toString()).toBe('%PDF-1.7 certificate');
      const [stored] = await ctx.db.select().from(schema.organizationAuthorizationPapers);
      expect(stored.fileEncrypted!.includes(Buffer.from('letter'))).toBe(false);
      const reads = await ctx.db
        .select()
        .from(schema.auditLog)
        .where(eq(schema.auditLog.action, 'platform.authorization_paper.read'));
      expect(reads.map((row) => (row.changes as { paper: string }).paper)).toEqual(['letter', 'representative-back']);
    });

    it('sends rejected papers back to be corrected, and an approval verifies the company with its representative', async () => {
      const orgId = await company();
      await sendPapers(orgId).expect(201);
      await decide(orgId, 'reject', '').expect(400);
      await decide(orgId, 'reject', 'The letter is not signed').expect(201);
      expect(await state(orgId)).toMatchObject({
        verificationStatus: 'NOT_VERIFIED',
        authorization: { status: 'REJECTED', reason: 'The letter is not signed' },
      });
      expect((await organization(orgId)).verificationStatus).toBe('NOT_VERIFIED');

      // Corrected papers replace the rejected ones, whose files go at once.
      await sendPapers(orgId, { representativeName: 'Trần Thị Bình B' }).expect(201);
      const rows = await ctx.db
        .select()
        .from(schema.organizationAuthorizationPapers)
        .orderBy(schema.organizationAuthorizationPapers.createdAt);
      expect(rows.map((row) => row.fileDeletedAt === null)).toEqual([false, true]);

      await decide(orgId, 'approve', 'Letter, seal and CCCD match the certificate').expect(201);
      expect(await state(orgId)).toMatchObject({
        verificationStatus: 'VERIFIED',
        authorization: { status: 'ACCEPTED', representativeName: 'Trần Thị Bình B' },
      });
      expect(await organization(orgId)).toMatchObject({
        verificationStatus: 'VERIFIED',
        representativeName: 'Trần Thị Bình B',
      });
      // The representative's CCCD stays with the papers: the company holds none (rule 7).
      expect(await ctx.db.select().from(schema.organizationIdentityDetails)).toEqual([]);
      await decide(orgId, 'reject', 'again').expect(409);

      // The Owner's notifications follow it: papers sent, sent back with the reason, then verified.
      const feed = (
        (await ctx.http().get('/v1/console/me/notifications').set('Authorization', bearer('applicant')).expect(200))
          .body as {
          items: { kind: string; organizationId: string; organizationSlug: string | null; reason: string | null }[];
        }
      ).items;
      expect(feed.map((item) => item.kind)).toEqual(
        expect.arrayContaining(['AUTHORIZATION_SENT', 'DOCUMENTS_RETURNED', 'ORGANIZATION_VERIFIED']),
      );
      expect(feed.find((item) => item.kind === 'DOCUMENTS_RETURNED')?.reason).toBe('The letter is not signed');
      // A member's organization opens from its notifications.
      expect(feed.filter((item) => item.organizationId === orgId).every((item) => item.organizationSlug)).toBe(true);
    });

    it('keeps the representative’s CCCD with the papers, not the company: their own verified account is unaffected', async () => {
      const orgId = await company();
      // The legal representative has an OctaP account of their own, verified with their CCCD.
      await provenIdentity('other', REPRESENTATIVE.nationalId, 'TRẦN THỊ BÌNH');
      await sendPapers(orgId).expect(201);
      await decide(orgId, 'approve', 'Letter, seal and CCCD match the certificate').expect(201);
      expect((await organization(orgId)).verificationStatus).toBe('VERIFIED');
      expect(await ctx.db.select().from(schema.organizationIdentityDetails)).toEqual([]);
      // Their own household, with their own CCCD, is still theirs to apply for and verify.
      await apply(household('binh-shop', REPRESENTATIVE.nationalId), 'other').expect(201);
    });

    it('reviews a new organization’s papers with its application, in Requests: one item, one decision', async () => {
      await provenIdentity('applicant', '079200001234');
      // The register's one known company; the same account may apply with it twice.
      const application = (slug: string, taxId = '0100109106') => ({
        name: `Company ${slug}`,
        slug,
        organizationType: 'COMPANY',
        representativeName: 'Legal Representative',
        legalName: 'An Co',
        taxId,
        website: 'https://co.example/',
        termsUrl: 'https://co.example/terms',
        description: 'Imports',
      });
      for (const [slug, route] of [
        ['by-change-request', 'change-requests'],
        ['by-application', 'organization-requests'],
      ]) {
        const requestId = (await apply(application(slug)).expect(201)).body.id as string;
        const orgId = await organizationOf(requestId);
        await sendPapers(orgId).expect(201);
        expect((await organization(orgId)).verificationStatus).toBe('IN_REVIEW');
        // Not a second item in Identity checks: the application carries it.
        const waiting = await ctx.http().get('/v1/platform/verifications').set('Authorization', bearer('admin'));
        expect(waiting.body.map((item: { organizationId: string }) => item.organizationId)).not.toContain(orgId);
        expect((await detail(orgId)).check).toMatchObject({ authorization: { status: 'PENDING' } });

        await ctx
          .http()
          .post(`/v1/platform/${route}/${requestId}/approve`)
          .set('Authorization', bearer('admin'))
          .send({ reason: 'Letter and seal checked' })
          .expect(201);
        expect(await organization(orgId)).toMatchObject({
          status: 'ACTIVE',
          verificationStatus: 'VERIFIED',
          representativeName: REPRESENTATIVE.name,
        });
        expect(await state(orgId)).toMatchObject({ authorization: { status: 'ACCEPTED' } });
      }
    });

    it('drops the papers when consent is withdrawn, and with the certificate’s file after the retention', async () => {
      const orgId = await company();
      await sendPapers(orgId).expect(201);
      await consents(orgId, 'applicant', { CERTIFICATE: false }).expect(200);
      expect(await state(orgId)).toMatchObject({ verificationStatus: 'NOT_VERIFIED', authorization: null });
      const [withdrawn] = await ctx.db.select().from(schema.organizationAuthorizationPapers);
      expect(withdrawn).toMatchObject({ fileEncrypted: null, fileKey: null });
      expect(withdrawn.fileDeletedAt).not.toBeNull();

      // In the bucket, when one is set up; gone with the certificate's file once decided and past retention.
      bucket.configured = true;
      await sendPapers(orgId).expect(201);
      expect([...objects.keys()].filter((key) => key.startsWith('certificates/papers-'))).toHaveLength(1);
      await decide(orgId, 'approve', 'ok').expect(201);
      const repository = ctx.app.get(OrganizationVerificationsRepository);
      const later = new Date(Date.now() + 31 * 86_400_000);
      expect(await repository.deleteExpiredCertificateFiles(later, 50)).toBeGreaterThan(0);
      expect([...objects.keys()].filter((key) => key.startsWith('certificates/'))).toEqual([]);
      const papers = await ctx.db.select().from(schema.organizationAuthorizationPapers);
      expect(papers.every((row) => row.fileDeletedAt !== null)).toBe(true);
      await file(orgId, 'letter').expect(404);
    });

    it('re-seals the papers when the identity key rotates', async () => {
      const oldKey = Buffer.alloc(32, 7).toString('base64');
      vi.stubEnv('ORGANIZATION_IDENTITY_LOOKUP_KEY', oldKey);
      const orgId = await company();
      await sendPapers(orgId).expect(201);
      vi.stubEnv('ORGANIZATION_IDENTITY_ENCRYPTION_KEY', Buffer.alloc(32, 8).toString('base64'));
      vi.stubEnv('ORGANIZATION_IDENTITY_PREVIOUS_KEYS', oldKey);
      const cipher = new OrganizationIdentityCipher();
      const count = await rotateIdentityKey(ctx.db, cipher, bucket as unknown as IdentityFileStore);
      expect(count.files).toBeGreaterThanOrEqual(2);
      vi.stubEnv('ORGANIZATION_IDENTITY_PREVIOUS_KEYS', '');
      expect((await file(orgId, 'letter').expect(200)).body.toString()).toBe('%PDF-1.7 letter');
    });
  });

  describe('changing or withdrawing a waiting application', () => {
    const edit = (requestId: string, body: object, actor = 'applicant') =>
      ctx.http().put(`/v1/console/organization-requests/${requestId}`).set('Authorization', bearer(actor)).send(body);
    const withdraw = (requestId: string, actor = 'applicant') =>
      ctx.http().post(`/v1/console/organization-requests/${requestId}/withdraw`).set('Authorization', bearer(actor));
    const ownList = async (actor = 'applicant') =>
      (await ctx.http().get('/v1/console/organization-requests').set('Authorization', bearer(actor)).expect(200))
        .body as {
        id: string;
        slug: string;
        name: string;
        status: string;
        editable?: boolean;
        nationalIdLast4: string | null;
      }[];

    it('changes the application in place until eKYC passes, keeping a CCCD not sent again, never its type', async () => {
      withEkyc();
      const request = (await apply(household('first-try')).expect(201)).body.id as string;
      const orgId = await organizationOf(request);
      expect((await ownList()).find((item) => item.id === request)).toMatchObject({ editable: true });

      const changed = await edit(request, {
        ...household('second-try', '079200005678'),
        name: 'Shop renamed',
        representativeName: 'Nguyen Van Binh',
      }).expect(200);
      expect(changed.body).toEqual({ id: request, organizationId: orgId, verificationStatus: 'NOT_VERIFIED' });
      expect(await organization(orgId)).toMatchObject({
        name: 'Shop renamed',
        slug: 'second-try',
        representativeName: 'Nguyen Van Binh',
        status: 'PENDING_APPROVAL',
      });
      expect((await ownList()).find((item) => item.id === request)).toMatchObject({
        slug: 'second-try',
        nationalIdLast4: '5678',
        editable: true,
      });
      // One application still: the old slug is free, and no other organization was made.
      const requests = await ctx.db.select().from(schema.organizationChangeRequests);
      expect(requests.filter((row) => row.requestType === 'CREATE_ORGANIZATION')).toHaveLength(1);
      // Not audited (decided 2026-12-21): only the application being sent.
      const audit = await ctx.db.select().from(schema.auditLog).where(eq(schema.auditLog.organizationId, orgId));
      expect(audit.map((row) => row.action)).toEqual(['change_request.proposed']);

      // A CCCD not sent again stays; the type never changes.
      const withoutCccd: Record<string, string> = { ...household('second-try') };
      delete withoutCccd.nationalId;
      await edit(request, withoutCccd).expect(200);
      expect((await ownList()).find((item) => item.id === request)).toMatchObject({ nationalIdLast4: '5678' });
      await edit(request, { ...withoutCccd, organizationType: 'COMPANY', taxId: '0101234567' }).expect(400);
      // Only the applicant's own.
      await edit(request, household('stolen'), 'other').expect(404);

      // Once eKYC passed, what was verified stays.
      answers.push(answer('passed', [], '079200005678'));
      await attempt(orgId);
      expect((await ownList()).find((item) => item.id === request)).toMatchObject({ editable: false });
      await edit(request, household('too-late', '079200005678')).expect(409);
      expect(await organization(orgId)).toMatchObject({ slug: 'second-try' });
    });

    it('withdraws a waiting application: its slug and place free again, its failed tries still counted', async () => {
      withEkyc();
      const request = (await apply(household('withdrawn')).expect(201)).body.id as string;
      const orgId = await organizationOf(request);
      for (let index = 1; index <= VERIFICATION_ATTEMPTS; index += 1) {
        answers.push(answer('failed', ['face_mismatch']));
        await attempt(orgId);
      }
      await withdraw(request, 'other').expect(404);
      expect((await withdraw(request).expect(200)).body).toEqual({
        id: request,
        organizationId: orgId,
        status: 'CANCELLED',
      });
      await withdraw(request).expect(409);
      await edit(request, household('withdrawn')).expect(409);
      const archived = await organization(orgId);
      expect(archived.status).toBe('ARCHIVED');
      expect(archived.slug).toMatch(/^withdrawn-/);
      expect((await ownList()).find((item) => item.id === request)).toMatchObject({
        status: 'CANCELLED',
        slug: 'withdrawn',
        editable: false,
      });
      const audit = await ctx.db.select().from(schema.auditLog).where(eq(schema.auditLog.organizationId, orgId));
      expect(audit.map((row) => row.action)).toContain('change_request.withdrawn');
      const feed = (
        await ctx.http().get('/v1/console/me/notifications').set('Authorization', bearer('applicant')).expect(200)
      ).body as { items: { kind: string }[] };
      expect(feed.items.map((item) => item.kind)).toContain('APPLICATION_CANCELLED');

      // Applying again with the same slug works, but the tries don't start over.
      const again = await organizationOf((await apply(household('withdrawn')).expect(201)).body.id as string);
      const state = (
        await ctx
          .http()
          .get(`/v1/console/organizations/${again}/verification`)
          .set('Authorization', bearer('applicant'))
          .expect(200)
      ).body as { retryAt: string | null };
      expect(state.retryAt).not.toBeNull();
      await challenge(again).expect(409);
    });
  });
});
