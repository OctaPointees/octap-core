import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { UnauthorizedException } from '@nestjs/common';
import { eq } from 'drizzle-orm';
import type { Redis } from 'ioredis';
import { createTestApp } from './support/app.js';
import { resetDb, schema, seedLicensePlans, seedOrganization } from './support/db.js';
import { REDIS_CLIENT } from '#infra/cache/redis.provider.js';
import { Mailer, MailError, type Email } from '#infra/clients/mail/mailer.js';
import { OutboundEmailsService } from '#domain/mail/outbound-emails.service.js';

/** The SMTP server, faked: it takes the email, refuses it, or doesn't answer for a while. */
const smtp = {
  mode: 'ok' as 'ok' | 'fail' | 'slow',
  sent: [] as Email[],
  async send(email: Email) {
    if (this.mode === 'fail') throw new MailError('SMTP 535'); // as Mailer reports a refusal: the code only
    if (this.mode === 'slow') await new Promise((resolve) => setTimeout(resolve, 3500));
    this.sent.push(email);
  },
};

describe('email delivery: codes in the request, invitations through the queue', () => {
  let ctx: Awaited<ReturnType<typeof createTestApp>>;
  let ids: Record<string, string>;
  const google = {
    verify: async (token: string) => {
      if (!['owner', 'developer', 'admin'].includes(token)) throw new UnauthorizedException();
      return {
        subject: token,
        email: `${token}@example.com`,
        fullName: token,
        avatarUrl: null,
        expiresAt: Math.floor(Date.now() / 1000) + 3600,
      };
    },
  };
  const bearer = (actor: string) => `Bearer ${actor}`;

  beforeAll(async () => {
    ctx = await createTestApp(undefined, google, undefined, [{ provide: Mailer, useValue: smtp }]);
  });
  afterAll(async () => {
    vi.unstubAllEnvs();
    await ctx?.close();
  });
  beforeEach(async () => {
    vi.stubEnv('ORGANIZATION_IDENTITY_ENCRYPTION_KEY', Buffer.alloc(32, 7).toString('base64'));
    vi.stubEnv('OTP_DELIVERY', 'smtp');
    vi.stubEnv('OTP_CODE_KEY', Buffer.alloc(32, 3).toString('base64'));
    vi.stubEnv('SMTP_HOST', 'smtp.example.com');
    vi.stubEnv('SMTP_PORT', '587');
    vi.stubEnv('SMTP_USER', 'octap@example.com');
    vi.stubEnv('SMTP_PASSWORD', 'app-password');
    vi.stubEnv('MAIL_FROM', 'OctaP <octap@example.com>');
    vi.stubEnv('OUTBOUND_EMAIL_KEY', Buffer.alloc(32, 9).toString('base64'));
    vi.stubEnv('BUSINESS_CONSOLE_URL', 'https://business.example/');
    smtp.mode = 'ok';
    smtp.sent = [];
    const redis = ctx.app.get<Redis>(REDIS_CLIENT);
    if (redis.status !== 'ready') await new Promise((resolve) => redis.once('ready', resolve));
    const keys = await redis.keys('otp:*');
    if (keys.length) await redis.del(...keys);
    await resetDb(ctx.db);
    await seedLicensePlans(ctx.db);
    ids = {};
    for (const actor of ['owner', 'developer', 'admin'])
      ids[actor] = (await ctx.http().post('/v1/console/auth/google').send({ idToken: actor }).expect(201)).body.user.id;
    await ctx.db
      .update(schema.systemUsers)
      .set({ systemRole: 'SYSTEM_ADMIN' })
      .where(eq(schema.systemUsers.id, ids.admin));
  });

  describe('one-time codes by email (OTP_DELIVERY=smtp)', () => {
    const sendCode = () =>
      ctx
        .http()
        .post('/v1/platform/test-messages')
        .set('Authorization', bearer('admin'))
        .send({ channel: 'EMAIL', destination: 'Person@Example.com' });
    const verify = (code: string) =>
      ctx
        .http()
        .post('/v1/platform/test-messages/verify')
        .set('Authorization', bearer('admin'))
        .send({ channel: 'EMAIL', destination: 'person@example.com', code })
        .expect(200);

    it('emails the code within the request, and lists a copy on the test-message page off mainnet', async () => {
      await sendCode().expect(201);
      expect(smtp.sent).toHaveLength(1);
      // No Accept-Language: Vietnamese, the default.
      expect(smtp.sent[0]).toMatchObject({ to: 'person@example.com' });
      const code = /\b(\d{6})\b/.exec(smtp.sent[0].text)?.[1];
      expect(code).toBeDefined();
      // The code leads the subject, for Gmail's "Copy code".
      expect(smtp.sent[0].subject).toBe(`${code} - Mã xác minh thử nghiệm OctaP`);
      expect(smtp.sent[0].html).toContain(`<span>${code!.slice(0, 3)}</span>`);
      expect(smtp.sent[0].inlineImages?.map((image) => image.cid)).toEqual(['octap-logo']);
      const listed = await ctx
        .http()
        .get('/v1/platform/test-messages')
        .set('Authorization', bearer('admin'))
        .expect(200);
      expect(listed.body.items).toEqual([
        expect.objectContaining({ channel: 'EMAIL', destination: 'person@example.com', code, emailed: true }),
      ]);
      expect((await verify(code!)).body).toEqual({ valid: true });
    });

    it("writes the email in the reader's language", async () => {
      await sendCode().set('Accept-Language', 'en-GB,en;q=0.9').expect(201);
      expect(smtp.sent[0].subject).toMatch(/^\d{6} - OctaP test verification code$/);
      expect(smtp.sent[0].html).toContain('<html lang="en">');
    });

    it('drops a code it could not send and gives the limits back, so asking again works at once', async () => {
      smtp.mode = 'fail';
      const refused = await sendCode().expect(503);
      expect(refused.body.message).toBe('The code could not be sent. Try again.');
      expect(await ctx.db.select().from(schema.oneTimeCodes)).toEqual([]);

      smtp.mode = 'ok';
      await sendCode().expect(201);
      expect(smtp.sent).toHaveLength(1);
      // The code that did go out still has the usual resend wait.
      await sendCode().expect(429);
    });

    it('reports smtp delivery on the test-message page, which still lists SMS codes off mainnet', async () => {
      const status = await ctx
        .http()
        .get('/v1/platform/test-messages/status')
        .set('Authorization', bearer('admin'))
        .expect(200);
      expect(status.body).toEqual({ delivery: 'smtp' });
      await ctx
        .http()
        .post('/v1/platform/test-messages')
        .set('Authorization', bearer('admin'))
        .send({ channel: 'SMS', destination: '0912345678' })
        .expect(201);
      expect(smtp.sent).toEqual([]);
      expect(await ctx.db.select().from(schema.testMessages)).toHaveLength(1);
    });
  });

  describe('invitation emails', () => {
    /** An approved organization the Owner runs; applying has its own tests. */
    async function organization() {
      const org = await seedOrganization(ctx.db, { name: 'Thread & Co', slug: 'thread-co', status: 'ACTIVE' });
      await ctx.db
        .insert(schema.organizationMemberships)
        .values({ organizationId: org.id, systemUserId: ids.owner, role: 'OWNER' });
      return org.id;
    }
    const invite = (orgId: string) =>
      ctx
        .http()
        .post(`/v1/console/organizations/${orgId}/invitations`)
        .set('Authorization', bearer('owner'))
        .send({ email: 'developer@example.com' })
        .expect(201);
    const list = async (orgId: string) =>
      (
        await ctx
          .http()
          .get(`/v1/console/organizations/${orgId}/invitations`)
          .set('Authorization', bearer('owner'))
          .expect(200)
      ).body as Array<{ id: string; emailDelivery: string | null }>;
    const queued = () => ctx.db.select().from(schema.outboundEmails);
    /** Makes every queued email due now, as if its wait had passed. */
    const due = () => ctx.db.update(schema.outboundEmails).set({ nextAttemptAt: new Date(Date.now() - 1000) });
    const worker = () => ctx.app.get(OutboundEmailsService).sendDue();

    it('emails the invitation before answering when SMTP is quick, with a link that works', async () => {
      const orgId = await organization();
      const created = (await invite(orgId)).body;
      expect(created.emailDelivery).toBe('SENT');
      expect(smtp.sent).toHaveLength(1);
      const [email] = smtp.sent;
      expect(email.to).toBe('developer@example.com');
      // No Accept-Language from the inviter: Vietnamese, the default.
      expect(email.subject).toBe('owner mời bạn tham gia Thread & Co trên OctaP');
      expect(email.text).toContain(`https://business.example/?invitation=${created.token}`);
      expect(email.html).toContain(`href="https://business.example/?invitation=${created.token}"`);
      expect(email.inlineImages?.map((image) => image.cid)).toEqual(['octap-logo']);
      const [row] = await queued();
      expect(row).toMatchObject({
        status: 'SENT',
        sealedText: null,
        sealedHtml: null,
        attempts: 1,
        invitationId: created.id,
      });
      expect((await list(orgId))[0].emailDelivery).toBe('SENT');
      await ctx
        .http()
        .post(`/v1/console/invitations/${created.token}/accept`)
        .set('Authorization', bearer('developer'))
        .send({})
        .expect(201);
    });

    it("answers after 3 seconds when SMTP is slow, and doesn't send twice", async () => {
      const orgId = await organization();
      smtp.mode = 'slow';
      const started = Date.now();
      const created = (await invite(orgId)).body;
      expect(Date.now() - started).toBeLessThan(3400);
      expect(created.emailDelivery).toBe('SENDING');
      // The send still running finishes on its own; the worker leaves the claimed row alone.
      expect(await worker()).toBe(0);
      await vi.waitFor(async () => expect((await queued())[0].status).toBe('SENT'), { timeout: 2000 });
      expect(smtp.sent).toHaveLength(1);
    });

    it('keeps a refused invitation email queued, encrypted, and the worker sends it later', async () => {
      const orgId = await organization();
      smtp.mode = 'fail';
      const created = (await invite(orgId)).body;
      expect(created.emailDelivery).toBe('SENDING');
      const [row] = await queued();
      expect(row.status).toBe('PENDING');
      expect(row.attempts).toBe(1);
      // The SMTP code only: the server's text may quote the address.
      expect(row.lastError).toBe('SMTP 535');
      expect(row.toAddress).toBe('developer@example.com');
      expect(row.nextAttemptAt.getTime()).toBeGreaterThan(Date.now() + 50_000);
      expect(row.sealedText).not.toContain(created.token);
      expect(Buffer.from(row.sealedText!, 'base64').toString('latin1')).not.toContain(created.token);

      expect(await worker()).toBe(0); // not due yet
      smtp.mode = 'ok';
      await due();
      expect(await worker()).toBe(1);
      expect(smtp.sent[0].text).toContain(created.token);
      expect((await list(orgId))[0].emailDelivery).toBe('SENT');
      // Sent: only enough of the address is kept to tell which inbox it was for.
      expect((await queued())[0]).toMatchObject({ toAddress: 'd***@example.com', lastError: null });
    });

    it('gives up after 5 tries and says so', async () => {
      const orgId = await organization();
      smtp.mode = 'fail';
      await invite(orgId);
      for (let attempt = 2; attempt <= 5; attempt++) {
        await due();
        await worker();
      }
      const [row] = await queued();
      expect(row).toMatchObject({ status: 'FAILED', attempts: 5, sealedText: null, toAddress: 'd***@example.com' });
      expect((await list(orgId))[0].emailDelivery).toBe('FAILED');
      await due();
      expect(await worker()).toBe(0);
    });

    it('sends again with a new link; the old link and its unsent email are dropped', async () => {
      const orgId = await organization();
      smtp.mode = 'fail';
      const first = (await invite(orgId)).body;
      smtp.mode = 'ok';
      const resent = await ctx
        .http()
        .post(`/v1/console/organizations/${orgId}/invitations/${first.id}/resend`)
        .set('Authorization', bearer('owner'))
        .expect(201);
      expect(resent.body).toMatchObject({ id: first.id, emailDelivery: 'SENT', status: 'PENDING' });
      expect(resent.body.token).not.toBe(first.token);
      expect(await queued()).toHaveLength(1);
      expect(smtp.sent.map((email) => email.text.includes(resent.body.token))).toEqual([true]);
      await ctx
        .http()
        .post(`/v1/console/invitations/${first.token}/accept`)
        .set('Authorization', bearer('developer'))
        .send({})
        .expect(404);

      // Only the Owner can, and only while the invitation is pending.
      await ctx
        .http()
        .post(`/v1/console/organizations/${orgId}/invitations/${first.id}/resend`)
        .set('Authorization', bearer('developer'))
        .expect(403);
      await ctx
        .http()
        .post(`/v1/console/organizations/${orgId}/invitations/${first.id}/revoke`)
        .set('Authorization', bearer('owner'))
        .expect(201);
      await ctx
        .http()
        .post(`/v1/console/organizations/${orgId}/invitations/${first.id}/resend`)
        .set('Authorization', bearer('owner'))
        .expect(409);
    });

    it('drops the unsent email when the invitation is revoked', async () => {
      const orgId = await organization();
      smtp.mode = 'fail';
      const created = (await invite(orgId)).body;
      await ctx
        .http()
        .post(`/v1/console/organizations/${orgId}/invitations/${created.id}/revoke`)
        .set('Authorization', bearer('owner'))
        .expect(201);
      expect(await queued()).toEqual([]);
    });

    it('sends no email when email is not set up: the Owner shares the link', async () => {
      vi.stubEnv('SMTP_HOST', '');
      const orgId = await organization();
      const created = (await invite(orgId)).body;
      expect(created.emailDelivery).toBeNull();
      expect(created.token).toMatch(/^[a-f0-9]{64}$/);
      expect(await queued()).toEqual([]);
      expect((await list(orgId))[0].emailDelivery).toBeNull();
      const resend = await ctx
        .http()
        .post(`/v1/console/organizations/${orgId}/invitations/${created.id}/resend`)
        .set('Authorization', bearer('owner'))
        .expect(503);
      expect(resend.body.message).toContain('Share the link instead');
    });
  });
});
