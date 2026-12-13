import { createHash } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { UnauthorizedException } from '@nestjs/common';
import { and, eq } from 'drizzle-orm';
import { ExportJobWorker } from '#domain/exports/export-job.worker.js';
import { ExportsService } from '#domain/exports/exports.service.js';
import { ExportStorage, type ExportUpload } from '#infra/clients/exports/export-storage.js';
import { ExportJobsRepository } from '#infra/db/repositories/export-jobs.repository.js';
import { createTestApp } from '../support/app.js';
import { resetDb, schema, seedMember, seedOrganization } from '../support/db.js';

const ACTORS = ['owner', 'developer', 'stranger', 'otherOwner'] as const;
type Actor = (typeof ACTORS)[number];
const DAY_MS = 24 * 60 * 60 * 1000;

/** The exports bucket, in memory: what was completed, what was aborted, and a switch to fail writes. */
class MemoryStorage extends ExportStorage {
  configured = true;
  failWrites = false;
  readonly objects = new Map<string, Buffer>();
  readonly aborted: string[] = [];

  async startUpload(key: string): Promise<ExportUpload> {
    const parts: Buffer[] = [];
    return {
      write: async (chunk) => {
        if (this.failWrites) throw new Error('storage unavailable');
        parts.push(chunk);
      },
      complete: async () => {
        this.objects.set(key, Buffer.concat(parts));
      },
      abort: async () => {
        this.aborted.push(key);
      },
    };
  }

  async downloadUrl(key: string, filename: string, ttlSeconds: number): Promise<string> {
    return `https://storage.test/${key}?filename=${filename}&ttl=${ttlSeconds}`;
  }
}

/** OCT-402: exports over the streaming limit, written in the background and kept for a day. */
describe('background export jobs', () => {
  let ctx: Awaited<ReturnType<typeof createTestApp>>;
  let storage: MemoryStorage;
  let worker: ExportJobWorker;
  let orgId: string;
  let otherOrgId: string;
  let ids: Record<Actor, string>;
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
  const jobsPath = (org = orgId) => `/v1/console/organizations/${org}/export-jobs`;
  const start = (actor: Actor, body: Record<string, unknown>, org = orgId) =>
    ctx.http().post(jobsPath(org)).set(as(actor)).send(body);
  const audits = (action: string) =>
    ctx.db
      .select()
      .from(schema.auditLog)
      .where(and(eq(schema.auditLog.organizationId, orgId), eq(schema.auditLog.action, action)));

  beforeAll(async () => {
    storage = new MemoryStorage();
    ctx = await createTestApp(undefined, google, undefined, [{ provide: ExportStorage, useValue: storage }]);
    worker = new ExportJobWorker(ctx.app.get(ExportJobsRepository), ctx.app.get(ExportsService), storage);
  });
  afterAll(async () => {
    await ctx?.close();
  });
  afterEach(() => {
    delete process.env.PUBLIC_API_URL;
  });
  beforeEach(async () => {
    storage.configured = true;
    storage.failWrites = false;
    storage.objects.clear();
    storage.aborted.length = 0;
    await resetDb(ctx.db);
    orgId = (await seedOrganization(ctx.db, { timeZone: 'Asia/Ho_Chi_Minh' })).id;
    otherOrgId = (await seedOrganization(ctx.db)).id;
    const { memberId } = await seedMember(ctx.db, orgId);
    const at = new Date(Date.now() - DAY_MS);
    await ctx.db.insert(schema.loyaltyTransactions).values(
      Array.from({ length: 5 }, (_, i) => ({
        organizationId: orgId,
        organizationCustomerId: memberId,
        transactionType: 'EARN' as const,
        pointsAmount: 10 + i,
        idempotencyKey: `job-${i}`,
        status: 'CONFIRMED' as const,
        createdAt: at,
      })),
    );
    ids = {} as Record<Actor, string>;
    for (const actor of ACTORS)
      ids[actor] = (await ctx.http().post('/v1/console/auth/google').send({ idToken: actor }).expect(201)).body.user.id;
    await ctx.db.insert(schema.organizationMemberships).values([
      { organizationId: orgId, systemUserId: ids.owner, role: 'OWNER' },
      { organizationId: orgId, systemUserId: ids.developer, role: 'BUSINESS_DEVELOPER' },
      { organizationId: orgId, systemUserId: ids.stranger, role: 'STAFF' },
      { organizationId: otherOrgId, systemUserId: ids.otherOwner, role: 'OWNER' },
    ]);
  });

  it('queues, writes the file in the background, and downloads it through a short redirect', async () => {
    const queued = (await start('developer', { dataset: 'transactions', type: 'EARN' }).expect(201)).body;
    expect(queued).toMatchObject({
      dataset: 'transactions',
      status: 'QUEUED',
      rows: 5,
      filters: { type: 'EARN' },
      requestedBy: { id: ids.developer, name: 'developer' },
    });
    expect(queued.filename).toMatch(/^octap-transactions-\d{4}-\d{2}-\d{2}\.csv$/);
    expect(await audits('export.transactions')).toHaveLength(1);

    expect(await worker.runOnce()).toBe(queued.id);
    expect(await worker.runOnce()).toBeNull();

    const ready = (await ctx.http().get(`${jobsPath()}/${queued.id}`).set(as('developer')).expect(200)).body;
    const file = storage.objects.get(`exports/${orgId}/${queued.id}.csv`)!;
    expect(ready).toMatchObject({ status: 'READY', rows: 5, sizeBytes: file.length });
    expect(ready.sha256).toBe(createHash('sha256').update(file).digest('hex'));
    expect(Date.parse(ready.expiresAt) - Date.now()).toBeGreaterThan(23 * 3_600_000);
    const text = file.toString('utf8');
    expect(text.startsWith('﻿created_at,transaction_id')).toBe(true);
    expect(text.trim().split('\r\n')).toHaveLength(6);
    // The key names no person or slug: only ids.
    expect([...storage.objects.keys()]).toEqual([`exports/${orgId}/${queued.id}.csv`]);

    const listed = (await ctx.http().get(jobsPath()).set(as('developer')).expect(200)).body.items;
    expect(listed.map((job: { id: string }) => job.id)).toEqual([queued.id]);

    const download = await ctx.http().get(`${jobsPath()}/${queued.id}/download`).set(as('developer')).expect(302);
    expect(download.headers.location).toBe(
      `https://storage.test/exports/${orgId}/${queued.id}.csv?filename=${queued.filename}&ttl=60`,
    );
    expect(download.headers['cache-control']).toBe('no-store');
    const [downloaded] = await audits('export.downloaded');
    expect(downloaded).toMatchObject({ actorId: ids.developer, targetId: queued.id });
  });

  it('keeps nothing when writing fails, and says so', async () => {
    const queued = (await start('owner', { dataset: 'transactions' }).expect(201)).body;
    storage.failWrites = true;
    await worker.runOnce();
    const failed = (await ctx.http().get(`${jobsPath()}/${queued.id}`).set(as('owner')).expect(200)).body;
    expect(failed).toMatchObject({ status: 'FAILED', error: expect.stringContaining('could not be written') });
    expect(storage.aborted).toEqual([`exports/${orgId}/${queued.id}.csv`]);
    expect(storage.objects.size).toBe(0);
    await ctx.http().get(`${jobsPath()}/${queued.id}/download`).set(as('owner')).expect(409);
  });

  it('answers 409 until ready and 410 once expired; the sweep expires old files and interrupted jobs', async () => {
    const queued = (await start('owner', { dataset: 'vouchers' }).expect(201)).body;
    await ctx.http().get(`${jobsPath()}/${queued.id}/download`).set(as('owner')).expect(409);
    await worker.runOnce();
    await ctx.db
      .update(schema.exportJobs)
      .set({ expiresAt: new Date(Date.now() - 1000) })
      .where(eq(schema.exportJobs.id, queued.id));
    expect((await ctx.http().get(`${jobsPath()}/${queued.id}`).set(as('owner')).expect(200)).body.status).toBe(
      'EXPIRED',
    );
    await ctx.http().get(`${jobsPath()}/${queued.id}/download`).set(as('owner')).expect(410);

    const stuck = (await start('owner', { dataset: 'transactions' }).expect(201)).body;
    await ctx.db
      .update(schema.exportJobs)
      .set({ status: 'RUNNING', startedAt: new Date(Date.now() - 31 * 60 * 1000) })
      .where(eq(schema.exportJobs.id, stuck.id));
    expect(await worker.sweep()).toEqual({ expired: 1, interrupted: 1 });
    const [row] = await ctx.db.select().from(schema.exportJobs).where(eq(schema.exportJobs.id, queued.id));
    expect(row.status).toBe('EXPIRED');
    expect((await ctx.http().get(`${jobsPath()}/${stuck.id}`).set(as('owner')).expect(200)).body).toMatchObject({
      status: 'FAILED',
      error: expect.stringContaining('interrupted'),
    });
  });

  it('keeps Owner-only files from a Business Developer, and refuses anyone who lost access', async () => {
    await start('developer', { dataset: 'members' }).expect(403);
    const members = (await start('owner', { dataset: 'members' }).expect(201)).body;
    await worker.runOnce();
    expect((await ctx.http().get(jobsPath()).set(as('developer')).expect(200)).body.items).toEqual([]);
    expect((await ctx.http().get(jobsPath()).set(as('owner')).expect(200)).body.items).toHaveLength(1);
    await ctx.http().get(`${jobsPath()}/${members.id}`).set(as('developer')).expect(403);
    await ctx.http().get(`${jobsPath()}/${members.id}/download`).set(as('developer')).expect(403);
    await ctx.http().get(jobsPath()).set(as('stranger')).expect(403);

    // The Owner leaves before downloading.
    await ctx.db
      .update(schema.organizationMemberships)
      .set({ status: 'REMOVED' })
      .where(eq(schema.organizationMemberships.systemUserId, ids.owner));
    await ctx.http().get(`${jobsPath()}/${members.id}/download`).set(as('owner')).expect(403);
  });

  it("never shows one organization another's jobs", async () => {
    const mine = (await start('owner', { dataset: 'transactions' }).expect(201)).body;
    await worker.runOnce();
    // The other organization's Owner, under their own organization's path: not found.
    await ctx
      .http()
      .get(`${jobsPath(otherOrgId)}/${mine.id}`)
      .set(as('otherOwner'))
      .expect(404);
    await ctx
      .http()
      .get(`${jobsPath(otherOrgId)}/${mine.id}/download`)
      .set(as('otherOwner'))
      .expect(404);
    expect((await ctx.http().get(jobsPath(otherOrgId)).set(as('otherOwner')).expect(200)).body.items).toEqual([]);
    // Under this organization's path: not a member.
    await ctx.http().get(jobsPath()).set(as('otherOwner')).expect(403);
  });

  it('gives the assistant a one-time Core link, never a storage URL', async () => {
    process.env.PUBLIC_API_URL = 'https://api.octap.test/';
    const queued = (await start('developer', { dataset: 'transactions' }).expect(201)).body;
    await ctx.http().post(`${jobsPath()}/${queued.id}/link`).set(as('developer')).expect(409);
    await worker.runOnce();
    const link = (await ctx.http().post(`${jobsPath()}/${queued.id}/link`).set(as('developer')).expect(201)).body;
    expect(link.url).toMatch(/^https:\/\/api\.octap\.test\/v1\/export-jobs\/[A-Za-z0-9_-]+$/);
    expect(link.url).not.toContain('storage.test');
    const path = new URL(link.url).pathname;
    const used = await ctx.http().get(path).expect(302);
    expect(used.headers.location).toContain(`storage.test/exports/${orgId}/${queued.id}.csv`);
    await ctx.http().get(path).expect(410);
  });

  it('answers 503 while no bucket is configured, and checks the request like a streamed export', async () => {
    await start('owner', { dataset: 'nonsense' }).expect(400);
    await start('owner', { dataset: 'transactions', type: 'MAGIC' }).expect(400);
    storage.configured = false;
    await start('owner', { dataset: 'transactions' }).expect(503);
  });
});
