import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { UnauthorizedException } from '@nestjs/common';
import { and, eq } from 'drizzle-orm';
import { createTestApp } from '../support/app.js';
import { resetDb, schema, seedCredential, seedOrganization } from '../support/db.js';

const ACTORS = ['admin', 'owner', 'developer'] as const;
type Actor = (typeof ACTORS)[number];

/** Role gaps (2026-12-21): a System Admin blocks or unblocks one API key, with a reason. */
describe('a System Admin blocks one API key', () => {
  let ctx: Awaited<ReturnType<typeof createTestApp>>;
  let ids: Record<Actor, string>;
  let orgId: string;
  let key: { id: string; raw: string };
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
  const platform = (path = '') => `/v1/platform/organizations/${orgId}/api-credentials${path}`;
  const call = () => ctx.http().get('/v1/credits/transactions').set('Authorization', `Bearer ${key.raw}`);
  const block = (body: object, actor: Actor = 'admin', id = key.id) =>
    ctx
      .http()
      .post(platform(`/${id}/block`))
      .set(as(actor))
      .send(body);
  const unblock = (body: object = {}, actor: Actor = 'admin', id = key.id) =>
    ctx
      .http()
      .post(platform(`/${id}/unblock`))
      .set(as(actor))
      .send(body);
  const orgAudit = (action: string) =>
    ctx.db
      .select()
      .from(schema.auditLog)
      .where(and(eq(schema.auditLog.organizationId, orgId), eq(schema.auditLog.action, action)));
  const platformAudit = (action: string) =>
    ctx.db.select().from(schema.platformAuditLog).where(eq(schema.platformAuditLog.action, action));
  const emailsTo = async (address: string) =>
    (await ctx.db.select().from(schema.outboundEmails)).filter((email) => email.toAddress === address);

  beforeAll(async () => {
    ctx = await createTestApp(undefined, google);
  });
  afterAll(async () => {
    await ctx?.close();
  });
  beforeEach(async () => {
    vi.stubEnv('SMTP_HOST', 'smtp.example');
    vi.stubEnv('SMTP_PORT', '587');
    vi.stubEnv('SMTP_USER', 'octap@example.com');
    vi.stubEnv('SMTP_PASSWORD', 'app-password');
    vi.stubEnv('MAIL_FROM', 'OctaP <octap@example.com>');
    vi.stubEnv('OUTBOUND_EMAIL_KEY', Buffer.alloc(32, 5).toString('base64'));
    await resetDb(ctx.db);
    ids = {} as Record<Actor, string>;
    for (const actor of ACTORS)
      ids[actor] = (await ctx.http().post('/v1/console/auth/google').send({ idToken: actor }).expect(201)).body.user.id;
    await ctx.db
      .update(schema.systemUsers)
      .set({ systemRole: 'SYSTEM_ADMIN' })
      .where(eq(schema.systemUsers.id, ids.admin));
    orgId = (await seedOrganization(ctx.db, { name: 'Alpha Cafe' })).id;
    await ctx.db.insert(schema.organizationMemberships).values([
      { organizationId: orgId, systemUserId: ids.owner, role: 'OWNER' },
      { organizationId: orgId, systemUserId: ids.developer, role: 'BUSINESS_DEVELOPER' },
    ]);
    const seeded = await seedCredential(ctx.db, orgId);
    key = { id: seeded.credential.id, raw: seeded.rawKey };
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('refuses every call with the key until it is unblocked, and tells the Owners each time', async () => {
    await call().expect(200);
    const blocked = (await block({ reasonCode: 'UNUSUAL_TRAFFIC', note: 'spikes at 3am' }).expect(200)).body;
    expect(blocked).toMatchObject({
      id: key.id,
      blocked: { reasonCode: 'UNUSUAL_TRAFFIC', note: 'spikes at 3am', at: expect.any(String) },
    });
    const refused = await call().expect(403);
    expect(refused.body.code).toBe('API_KEY_BLOCKED');
    expect(JSON.stringify(refused.body)).not.toContain('UNUSUAL_TRAFFIC');

    // The organization sees that the key is blocked, not the internal reason, nor the note.
    const listed = (
      await ctx.http().get(`/v1/console/organizations/${orgId}/api-credentials`).set(as('owner')).expect(200)
    ).body as { id: string; blocked: unknown }[];
    expect(listed.find((row) => row.id === key.id)?.blocked).toEqual({ at: expect.any(String), reasonCode: null });
    expect(await orgAudit('api_key.blocked')).toMatchObject([
      { actorType: 'USER', actorId: ids.admin, targetType: 'api_key', targetId: key.id, changes: { reasonCode: null } },
    ]);
    expect(JSON.stringify(await orgAudit('api_key.blocked'))).not.toContain('spikes');
    // OctaP keeps the whole reason.
    expect(await platformAudit('api_key.blocked')).toMatchObject([
      {
        actorId: ids.admin,
        targetId: key.id,
        changes: { organizationId: orgId, reasonCode: 'UNUSUAL_TRAFFIC', note: 'spikes at 3am' },
      },
    ]);
    expect(await emailsTo('owner@example.com')).toHaveLength(1);
    expect(await emailsTo('developer@example.com')).toEqual([]);

    // Blocking again for the same reason is a retry; for another, a 409 says the new one wasn't kept.
    expect((await block({ reasonCode: 'UNUSUAL_TRAFFIC' }).expect(200)).body.blocked.reasonCode).toBe(
      'UNUSUAL_TRAFFIC',
    );
    await block({ reasonCode: 'KEY_EXPOSED' }).expect(409);
    expect(await orgAudit('api_key.blocked')).toHaveLength(1);

    expect((await unblock({ note: 'Owner rotated their server' }).expect(200)).body.blocked).toBeNull();
    await call().expect(200);
    expect(await orgAudit('api_key.unblocked')).toHaveLength(1);
    expect(await platformAudit('api_key.unblocked')).toMatchObject([
      { changes: { reasonCode: 'UNUSUAL_TRAFFIC', note: 'Owner rotated their server' } },
    ]);
    expect(await emailsTo('owner@example.com')).toHaveLength(2);
    // Unblocking a key that is not blocked changes nothing.
    await unblock().expect(200);
    expect(await orgAudit('api_key.unblocked')).toHaveLength(1);
  });

  it('shows the organization a reason it can act on: a leaked key', async () => {
    await block({ reasonCode: 'KEY_EXPOSED' }).expect(200);
    const listed = (
      await ctx.http().get(`/v1/console/organizations/${orgId}/api-credentials`).set(as('owner')).expect(200)
    ).body as { id: string; blocked: { reasonCode: string | null } | null }[];
    expect(listed.find((row) => row.id === key.id)?.blocked?.reasonCode).toBe('KEY_EXPOSED');
    expect((await orgAudit('api_key.blocked'))[0].changes).toEqual({ reasonCode: 'KEY_EXPOSED' });
    // The Owner can still revoke it, never unblock it.
    await ctx
      .http()
      .delete(`/v1/console/organizations/${orgId}/api-credentials/${key.id}`)
      .set(as('owner'))
      .expect(200);
  });

  it('lists the keys with their block for a System Admin only, recording the read', async () => {
    await block({ reasonCode: 'OTHER', note: 'asked by the bank' }).expect(200);
    const listed = (await ctx.http().get(platform()).set(as('admin')).expect(200)).body;
    expect(listed).toMatchObject([{ id: key.id, blocked: { reasonCode: 'OTHER', note: 'asked by the bank' } }]);
    expect(await orgAudit('platform.api_keys.read')).toHaveLength(1);
    for (const actor of ['owner', 'developer'] as const) {
      await ctx.http().get(platform()).set(as(actor)).expect(403);
      await block({ reasonCode: 'KEY_EXPOSED' }, actor).expect(403);
      await unblock({}, actor).expect(403);
    }
  });

  it('refuses a reason not on the list, OTHER without a note, a revoked key and an unknown one', async () => {
    for (const body of [
      {},
      { reasonCode: 'BORED' },
      { reasonCode: 'OTHER' },
      { reasonCode: 'KEY_EXPOSED', reason: 'x' },
    ])
      await block(body).expect(400);
    await unblock({ reasonCode: 'KEY_EXPOSED' }).expect(400);
    const revoked = await seedCredential(ctx.db, orgId, { status: 'REVOKED' });
    await block({ reasonCode: 'KEY_EXPOSED' }, 'admin', revoked.credential.id).expect(409);
    await block({ reasonCode: 'KEY_EXPOSED' }, 'admin', randomUUID()).expect(404);
    const other = await seedOrganization(ctx.db);
    const theirs = await seedCredential(ctx.db, other.id);
    await block({ reasonCode: 'KEY_EXPOSED' }, 'admin', theirs.credential.id).expect(404);
    expect(await orgAudit('api_key.blocked')).toEqual([]);
    expect(await platformAudit('api_key.blocked')).toEqual([]);
  });
});
