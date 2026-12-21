import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { UnauthorizedException } from '@nestjs/common';
import { eq } from 'drizzle-orm';
import { createTestApp } from './support/app.js';
import { resetDb, schema, seedCredential, seedMember, seedOrganization, seedProgram } from './support/db.js';
import { signMemberPortalToken } from '#domain/identity/member-portal-token.js';
import { ConsoleEmailCodeService } from '#domain/identity/console-email-code.service.js';
import { CampaignImageStore } from '#infra/clients/campaign-images/campaign-image-store.js';

const ACTORS = ['owner', 'developer', 'outsider'] as const;
type Actor = (typeof ACTORS)[number];

const at = (hours: number) => new Date(Date.now() + hours * 3600_000).toISOString();
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(32, 1)]);
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(32, 2)]);
const WEBP = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBP'), Buffer.alloc(32, 3)]);

describe('campaign pictures', () => {
  let ctx: Awaited<ReturnType<typeof createTestApp>>;
  let orgId: string;
  let otherOrgId: string;
  let key: { Authorization: string };
  let endUserId: string;
  let membershipId: string;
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
  /** The campaign-images bucket, in memory. */
  const objects = new Map<string, { body: Buffer; contentType: string }>();
  const bucket = {
    configured: true,
    put: async (k: string, body: Buffer, contentType: string) => void objects.set(k, { body, contentType }),
    get: async (k: string) => objects.get(k),
    delete: async (keys: string[]) => keys.forEach((k) => objects.delete(k)),
  };

  const as = (actor: Actor) => ({ Authorization: `Bearer ${actor}` });
  const path = (org = orgId) => `/v1/console/organizations/${org}/campaigns`;
  const draft = async (name = 'Tết') =>
    (
      await ctx
        .http()
        .post(path())
        .set(as('owner'))
        .send({ name, startsAt: at(0), endsAt: at(48), multiplierBps: 20_000 })
        .expect(201)
    ).body.id as string;
  const upload = (campaignId: string, kind: string, file: Buffer = PNG, actor: Actor = 'owner', org = orgId) =>
    ctx
      .http()
      .post(`${path(org)}/${campaignId}/images`)
      .set(as(actor))
      .field('kind', kind)
      .attach('file', file, 'picture.bin');
  const remove = (campaignId: string, imageId: string, actor: Actor = 'owner') =>
    ctx.http().delete(`${path()}/${campaignId}/images/${imageId}`).set(as(actor));
  const load = (url: string) => ctx.http().get(new URL(url, 'http://core.test').pathname);

  beforeAll(async () => {
    ctx = await createTestApp(undefined, google, undefined, [{ provide: CampaignImageStore, useValue: bucket }]);
  });
  afterAll(async () => {
    await ctx?.close();
  });
  beforeEach(async () => {
    await resetDb(ctx.db);
    objects.clear();
    bucket.configured = true;
    const ids = {} as Record<Actor, string>;
    for (const actor of ACTORS) {
      ids[actor] = (await ctx.http().post('/v1/console/auth/google').send({ idToken: actor }).expect(201)).body.user.id;
    }
    orgId = (await seedOrganization(ctx.db)).id;
    otherOrgId = (await seedOrganization(ctx.db)).id;
    await seedProgram(ctx.db, orgId);
    await ctx.db.insert(schema.organizationMemberships).values([
      { organizationId: orgId, systemUserId: ids.owner, role: 'OWNER' },
      { organizationId: orgId, systemUserId: ids.developer, role: 'BUSINESS_DEVELOPER' },
      { organizationId: otherOrgId, systemUserId: ids.outsider, role: 'OWNER' },
    ]);
    key = { Authorization: `Bearer ${(await seedCredential(ctx.db, orgId, { scopes: ['read'] })).rawKey}` };
    const member = await seedMember(ctx.db, orgId);
    endUserId = member.endUser.id;
    membershipId = member.memberId;
  });

  it('keeps one cover, replacing it, and details in order, served to anyone with the link', async () => {
    const id = await draft();
    const first = (await upload(id, 'COVER').expect(201)).body;
    expect(first.coverImage).toMatchObject({ kind: 'COVER', contentType: 'image/png', byteSize: PNG.length });
    const cover = (await upload(id, 'COVER', JPEG, 'developer').expect(201)).body.coverImage;
    expect(cover.contentType).toBe('image/jpeg');
    expect(cover.id).not.toBe(first.coverImage.id);
    // The old cover is gone, from the bucket too.
    expect(objects.size).toBe(1);
    await load(first.coverImage.url).expect(404);

    await upload(id, 'DETAIL', WEBP).expect(201);
    const after = (await upload(id, 'DETAIL', PNG).expect(201)).body;
    expect(after.images.map((i: { contentType: string; position: number }) => [i.contentType, i.position])).toEqual([
      ['image/webp', 0],
      ['image/png', 1],
    ]);

    const served = await load(cover.url).expect(200);
    expect(served.headers['content-type']).toBe('image/jpeg');
    expect(served.headers['cache-control']).toBe('public, max-age=31536000, immutable');
    expect(served.headers['x-content-type-options']).toBe('nosniff');
    expect(Buffer.from(served.body)).toEqual(JPEG);

    // The store's API and the console's list carry them too.
    const viaKey = (await ctx.http().get(`/v1/campaigns/${id}`).set(key).expect(200)).body;
    expect(viaKey.coverImage.id).toBe(cover.id);
    expect(viaKey.images).toHaveLength(2);
    const [listed] = (await ctx.http().get(path()).set(as('owner')).expect(200)).body;
    expect(listed.coverImage.url).toBe(cover.url);

    const audits = await ctx.db
      .select({ action: schema.auditLog.action })
      .from(schema.auditLog)
      .where(eq(schema.auditLog.targetId, id));
    expect(audits.filter((a) => a.action === 'campaign.image_added')).toHaveLength(4);
  });

  it('takes a picture off, and then never serves it', async () => {
    const id = await draft();
    const detail = (await upload(id, 'DETAIL').expect(201)).body.images[0];
    const after = (await remove(id, detail.id).expect(200)).body;
    expect(after.images).toEqual([]);
    expect(objects.size).toBe(0);
    await load(detail.url).expect(404);
    await remove(id, detail.id).expect(404);
  });

  it('takes only a JPEG, PNG or WebP of up to 5 MB, told by its content, and at most 8 details', async () => {
    const id = await draft();
    await upload(id, 'DETAIL', Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'))
      .expect(400)
      .expect(({ body }) => expect(body.message).toMatch(/JPEG, PNG or WebP/));
    await upload(id, 'BANNER').expect(400);
    await ctx.http().post(`${path()}/${id}/images`).set(as('owner')).field('kind', 'COVER').expect(400);
    await upload(id, 'DETAIL', Buffer.concat([PNG, Buffer.alloc(5 * 1024 * 1024)])).expect(413);
    for (let i = 0; i < 8; i++) await upload(id, 'DETAIL').expect(201);
    await upload(id, 'DETAIL')
      .expect(409)
      .expect(({ body }) => expect(body.message).toMatch(/at most 8 detail pictures/));
    // Refused pictures leave nothing in the bucket.
    expect(objects.size).toBe(8);
  });

  it('lets only the Owner change an approved campaign, nobody an ended one, and no other organization', async () => {
    const id = await draft();
    await ctx.http().post(`${path()}/${id}/activate`).set(as('owner')).send({}).expect(201);
    await upload(id, 'COVER', PNG, 'developer')
      .expect(403)
      .expect(({ body }) => expect(body.message).toMatch(/Only an Owner/));
    const cover = (await upload(id, 'COVER').expect(201)).body.coverImage;
    await remove(id, cover.id, 'developer').expect(403);
    await upload(id, 'COVER', PNG, 'outsider').expect(403);
    await upload(id, 'COVER', PNG, 'outsider', otherOrgId).expect(404);

    const emailCodes = ctx.app.get(ConsoleEmailCodeService);
    const isOpen = emailCodes.isOpen;
    emailCodes.isOpen = async () => true;
    try {
      await ctx.http().post(`${path()}/${id}/end`).set(as('owner')).send({}).expect(201);
    } finally {
      emailCodes.isOpen = isOpen;
    }
    await upload(id, 'DETAIL')
      .expect(409)
      .expect(({ body }) => expect(body.message).toMatch(/can no longer be changed/));
    expect(objects.size).toBe(1);
  });

  it('answers 503 to an upload while the server has no bucket', async () => {
    bucket.configured = false;
    const id = await draft();
    await upload(id, 'COVER').expect(503);
  });

  it('serves a picture only under its own campaign and organization', async () => {
    const id = await draft();
    const other = await draft('Hè');
    const cover = (await upload(id, 'COVER').expect(201)).body.coverImage;
    await ctx.http().get(`/v1/public/campaign-images/${orgId}/${other}/${cover.id}`).expect(404);
    await ctx.http().get(`/v1/public/campaign-images/${otherOrgId}/${id}/${cover.id}`).expect(404);
  });

  it('shows a member the shop campaigns running now, with their pictures, and nothing about who made them', async () => {
    const running = await draft('Running');
    await draft('Still a draft');
    await ctx.http().post(`${path()}/${running}/activate`).set(as('owner')).send({}).expect(201);
    await upload(running, 'COVER').expect(201);
    await upload(running, 'DETAIL', JPEG).expect(201);
    const token = signMemberPortalToken(Buffer.from(process.env.MEMBER_PORTAL_TOKEN_SIGNING_KEY!, 'base64'), endUserId);
    const { campaigns } = (
      await ctx
        .http()
        .get(`/v1/me/programs/${membershipId}/campaigns`)
        .set({ Authorization: `Bearer ${token}` })
        .expect(200)
    ).body;
    expect(campaigns).toHaveLength(1);
    expect(campaigns[0]).toMatchObject({ id: running, name: 'Running', multiplierBps: 20_000 });
    expect(campaigns[0].coverImage.contentType).toBe('image/png');
    expect(campaigns[0].images).toHaveLength(1);
    expect(Object.keys(campaigns[0])).not.toContain('createdByUserId');
  });
});
