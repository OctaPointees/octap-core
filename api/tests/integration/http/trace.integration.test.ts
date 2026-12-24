import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { UnauthorizedException } from '@nestjs/common';
import { and, eq, sql } from 'drizzle-orm';
import { drainRequestLogWrites } from '#domain/developer/request-log.middleware.js';
import { RewardsRepository } from '#infra/db/repositories/rewards.repository.js';
import { deliveriesQuery } from '#infra/db/repositories/trace.repository.js';
import { createTestApp } from '../support/app.js';
import {
  insertLoyaltyTransaction,
  resetDb,
  schema,
  seedCredential,
  seedMember,
  seedOrganization,
  seedProgram,
  setOwnership,
} from '../support/db.js';

const ACTORS = ['owner', 'developer', 'staff', 'outsider', 'otherOwner', 'admin'] as const;
type Actor = (typeof ACTORS)[number];
const DAY = 86_400_000;

/** A query with its parameters written in, for `explain`: the values here are UUIDs and literals. */
function inline(text: string, params: unknown[]): string {
  return text.replace(/\$(\d+)/g, (_, n: string) => `'${String(params[Number(n) - 1]).replaceAll("'", "''")}'`);
}

/**
 * Trace by one key (T-C4): one business fact followed from its API call to the chain and its
 * webhooks. Read-only, and only ever within the caller's organization.
 */
describe('trace: one key followed to the chain', () => {
  let ctx: Awaited<ReturnType<typeof createTestApp>>;
  let orgId: string;
  let otherOrgId: string;
  let alice: string;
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
  const trace = (key: string, actor: Actor = 'owner', organizationId = orgId) =>
    ctx
      .http()
      .get(`/v1/console/organizations/${organizationId}/trace`)
      .query({ key })
      .set({ Authorization: `Bearer ${actor}` });

  /** A confirmed earn with its chain transaction, as the worker leaves it. */
  async function confirmedEarn(
    organizationId: string,
    memberId: string,
    {
      receiptReference,
      at = new Date(),
      status = 'CONFIRMED',
    }: { receiptReference?: string; at?: Date; status?: 'CONFIRMED' | 'FAILED' } = {},
  ) {
    const [chainTx] = await ctx.db
      .insert(schema.blockchainTransactions)
      .values({
        digest: `D${randomUUID().replaceAll('-', '')}`,
        sender: '0xissuer',
        status: 'CONFIRMED',
        confirmedAt: at,
      })
      .returning();
    const tx = await insertLoyaltyTransaction(ctx.db, {
      organizationId,
      organizationCustomerId: memberId,
      transactionType: 'EARN',
      pointsAmount: 400,
      idempotencyKey: `earn-${randomUUID()}`,
      status,
      blockchainTransactionId: chainTx.id,
      receiptReference,
      createdAt: at,
    });
    return { tx, digest: chainTx.digest };
  }

  /** The audit row a write leaves for its target, with the call that made it. */
  async function audited(
    organizationId: string,
    action: string,
    target: { type: string; id: string },
    actor: { type: 'USER' | 'CREDENTIAL' | 'SYSTEM' | 'MEMBER'; id: string | null; requestId?: string | null },
    occurredAt = new Date(),
  ) {
    await ctx.db.insert(schema.auditLog).values({
      organizationId,
      action,
      actorType: actor.type,
      actorId: actor.id,
      targetType: target.type,
      targetId: target.id,
      requestId: actor.requestId ?? null,
      changes: {},
      occurredAt,
    });
  }

  async function loggedCall(organizationId: string, credentialId: string, path: string, at = new Date()) {
    const requestId = randomUUID();
    await ctx.db.insert(schema.apiRequestLogs).values({
      organizationId,
      credentialId,
      requestId,
      method: 'POST',
      route: path,
      path,
      statusCode: 201,
      latencyMs: 182,
      category: 'CREDITS',
      createdAt: at,
    });
    return requestId;
  }

  beforeAll(async () => {
    ctx = await createTestApp(undefined, google);
  });
  afterAll(async () => {
    await ctx?.close();
  });
  beforeEach(async () => {
    await resetDb(ctx.db);
    orgId = (await seedOrganization(ctx.db, { name: 'Alpha Cafe' })).id;
    otherOrgId = (await seedOrganization(ctx.db, { name: 'Beta Books' })).id;
    await seedProgram(ctx.db, orgId);
    alice = (await seedMember(ctx.db, orgId)).memberId;
    const ids = {} as Record<Actor, string>;
    for (const actor of ACTORS)
      ids[actor] = (await ctx.http().post('/v1/console/auth/google').send({ idToken: actor }).expect(201)).body.user.id;
    await ctx.db.insert(schema.organizationMemberships).values([
      { organizationId: orgId, systemUserId: ids.owner, role: 'OWNER' },
      { organizationId: orgId, systemUserId: ids.developer, role: 'BUSINESS_DEVELOPER' },
      { organizationId: orgId, systemUserId: ids.staff, role: 'STAFF' },
      { organizationId: otherOrgId, systemUserId: ids.otherOwner, role: 'OWNER' },
    ]);
    await ctx.db
      .update(schema.systemUsers)
      .set({ systemRole: 'SYSTEM_ADMIN' })
      .where(eq(schema.systemUsers.id, ids.admin));
  });

  describe('for a System Admin', () => {
    const platformTrace = (key: string, actor: Actor = 'admin', org = orgId) =>
      ctx
        .http()
        .get(`/v1/platform/organizations/${org}/trace`)
        .query({ key })
        .set({ Authorization: `Bearer ${actor}` });
    const reads = (org: string) =>
      ctx.db
        .select()
        .from(schema.auditLog)
        .where(and(eq(schema.auditLog.organizationId, org), eq(schema.auditLog.action, 'platform.trace.read')));

    it("reads the same trace as the Owner, of any organization and whatever its status, each read in that organization's audit log", async () => {
      const { tx } = await confirmedEarn(orgId, alice, { receiptReference: 'A-7' });
      const owners = (await trace(tx.id).expect(200)).body;
      expect((await platformTrace(tx.id).expect(200)).body).toEqual(owners);
      expect((await platformTrace('A-7').expect(200)).body.status).toBe('FOUND');
      // Within that organization only.
      expect((await platformTrace(tx.id, 'admin', otherOrgId).expect(200)).body.status).toBe('NOT_FOUND');

      const recorded = await reads(orgId);
      expect(recorded).toHaveLength(2);
      expect(recorded.map((row) => row.changes)).toEqual(expect.arrayContaining([{ key: tx.id }, { key: 'A-7' }]));
      expect(recorded[0]).toMatchObject({ targetType: 'organization', targetId: orgId });
      expect(await reads(otherOrgId)).toHaveLength(1);

      // A suspended organization stays open to the System Admin.
      await ctx.db.update(schema.organizations).set({ status: 'SUSPENDED' }).where(eq(schema.organizations.id, orgId));
      expect((await platformTrace(tx.id).expect(200)).body.status).toBe('FOUND');
    });

    it('is for a System Admin only, and refuses what the Owner route refuses', async () => {
      const { tx } = await confirmedEarn(orgId, alice);
      await platformTrace(tx.id, 'owner').expect(403);
      await platformTrace(tx.id, 'developer').expect(403);
      await platformTrace(tx.id, 'outsider').expect(403);
      await ctx.http().get(`/v1/platform/organizations/${orgId}/trace`).query({ key: tx.id }).expect(401);
      await platformTrace(tx.id, 'admin', randomUUID()).expect(404);
      await platformTrace('').expect(400);
      await platformTrace('x'.repeat(201)).expect(400);
      await ctx
        .http()
        .get(`/v1/platform/organizations/${orgId}/trace`)
        .query({ key: 'A-1029', limit: '5' })
        .set({ Authorization: 'Bearer admin' })
        .expect(400);
      // Refused calls leave no read behind.
      expect(await reads(orgId)).toHaveLength(0);
    });
  });

  describe('isolation', () => {
    it("never returns another organization's records, and answers their keys like unknown ones", async () => {
      // The other organization: an earn on the same order number, its call, its voucher copy.
      const bob = (await seedMember(ctx.db, otherOrgId)).memberId;
      const theirKey = (await seedCredential(ctx.db, otherOrgId)).credential;
      const theirs = await confirmedEarn(otherOrgId, bob, { receiptReference: 'A-1029' });
      const theirCall = await loggedCall(otherOrgId, theirKey.id, '/v1/credits/earn');
      await audited(
        otherOrgId,
        'credits.earned',
        { type: 'loyalty_transaction', id: theirs.tx.id },
        {
          type: 'CREDENTIAL',
          id: theirKey.id,
          requestId: theirCall,
        },
      );
      const [theirVoucher] = await ctx.db
        .insert(schema.vouchers)
        .values({ organizationId: otherOrgId, code: `V-${randomUUID()}`, title: 'Free book', pointsCost: 50 })
        .returning();
      const [theirCopy] = await ctx.db
        .insert(schema.voucherOwnerships)
        .values({ voucherId: theirVoucher.id, organizationCustomerId: bob, serialCode: 'BOOK-0123456789ABCDEF' })
        .returning();
      // Ours, on the same order number.
      const ours = await confirmedEarn(orgId, alice, { receiptReference: 'A-1029' });

      const notFound = async (key: string) =>
        expect((await trace(key).expect(200)).body).toEqual({ status: 'NOT_FOUND', key });
      await notFound(theirs.tx.id);
      await notFound(theirCall);
      await notFound(theirs.digest);
      await notFound(theirCopy.id);
      await notFound('BOOK-0123456789ABCDEF');
      // Exactly what a key nobody has gives.
      await notFound(randomUUID());
      await notFound('no-such-order');

      // The shared order number finds only ours.
      const found = (await trace('A-1029').expect(200)).body;
      expect(found).toMatchObject({ status: 'FOUND', matchedAs: 'orderReference' });
      expect(found.trace.subject).toEqual({ type: 'transaction', id: ours.tx.id });
      expect(JSON.stringify(found)).not.toContain(theirs.tx.id);

      // Their Owner reads theirs, not ours.
      expect((await trace(ours.tx.id, 'otherOwner', otherOrgId).expect(200)).body.status).toBe('NOT_FOUND');
      expect((await trace(theirs.tx.id, 'otherOwner', otherOrgId).expect(200)).body.status).toBe('FOUND');
    });

    it('is for an active Owner or Business Developer of the organization only', async () => {
      const { tx } = await confirmedEarn(orgId, alice);
      await trace(tx.id, 'developer').expect(200);
      await trace(tx.id, 'staff').expect(403);
      await trace(tx.id, 'outsider').expect(403);
      await trace(tx.id, 'otherOwner').expect(403);
      await ctx.http().get(`/v1/console/organizations/${orgId}/trace`).query({ key: tx.id }).expect(401);
    });

    it('refuses an empty or overlong key, and fields it does not take', async () => {
      await trace('').expect(400);
      await trace('   ').expect(400);
      await trace('x'.repeat(201)).expect(400);
      await ctx
        .http()
        .get(`/v1/console/organizations/${orgId}/trace`)
        .query({ key: 'A-1029', limit: '5' })
        .set({ Authorization: 'Bearer owner' })
        .expect(400);
    });
  });

  describe('an earn', () => {
    it('follows a real API earn from its call by its request id', async () => {
      const key = await seedCredential(ctx.db, orgId);
      const earned = await ctx
        .http()
        .post('/v1/credits/earn')
        .set({ authorization: `Bearer ${key.rawKey}` })
        .send({ organizationEndUserId: alice, purchaseAmount: 100_000, idempotencyKey: 'e1' })
        .expect(201);
      await drainRequestLogWrites();
      const requestId = earned.headers['x-request-id'];
      expect(requestId).toEqual(expect.any(String));

      const body = (await trace(requestId).expect(200)).body;
      expect(body).toMatchObject({ status: 'FOUND', matchedAs: 'requestId' });
      expect(body.trace.subject).toEqual({ type: 'transaction', id: earned.body.transactionId });
      expect(body.trace.transaction).toMatchObject({ id: earned.body.transactionId, transactionType: 'EARN' });
      expect(body.trace.voucherCopy).toBeNull();
      expect(body.trace.ledger).toHaveLength(1);
      expect(body.trace.ledger[0]).toMatchObject({
        step: 'earn',
        request: { requestId, method: 'POST', credential: { id: key.credential.id } },
        requestAbsent: null,
      });
      // Not on chain yet: the worker hasn't sent it.
      expect(body.trace.ledger[0].record?.status ?? null).not.toBe('CONFIRMED');
    });

    it('finds the same fact by transaction id and by digest, with its chain record and webhooks', async () => {
      const { tx, digest } = await confirmedEarn(orgId, alice, { receiptReference: 'A-7' });
      const [endpoint] = await ctx.db
        .insert(schema.webhookEndpoints)
        .values({ organizationId: orgId, url: 'https://hooks.example.com', secret: 's' })
        .returning();
      const [event] = await ctx.db
        .insert(schema.organizationEvents)
        .values({ organizationId: orgId, type: 'credits.earned', payload: { transactionId: tx.id } })
        .returning();
      const [delivery] = await ctx.db
        .insert(schema.webhookDeliveries)
        .values({ organizationId: orgId, endpointId: endpoint.id, eventId: event.id, status: 'DELIVERED' })
        .returning();
      // The audit row the earn left: an API key's write whose call was never linked.
      await audited(
        orgId,
        'credits.earned',
        { type: 'loyalty_transaction', id: tx.id },
        { type: 'CREDENTIAL', id: (await seedCredential(ctx.db, orgId)).credential.id, requestId: null },
      );

      const byId = (await trace(tx.id).expect(200)).body;
      expect(byId).toMatchObject({ status: 'FOUND', matchedAs: 'transactionId' });
      expect(byId.trace.ledger).toEqual([
        {
          step: 'earn',
          // The fixture's times are set apart from each other, so their order isn't checked here.
          timeline: expect.arrayContaining([
            { kind: 'ACCEPTED', at: expect.any(String) },
            { kind: 'CONFIRMED', at: expect.any(String) },
          ]),
          record: { status: 'CONFIRMED', digest, confirmedAt: expect.any(String) },
          failureCode: null,
          request: null,
          requestAbsent: 'NOT_LOGGED',
          expiredRequest: null,
          actor: null,
          via: null,
          sealedIn: null,
          sealedAbsent: 'NOT_SEALED_YET',
        },
      ]);
      expect(byId.trace.deliveries).toEqual([
        expect.objectContaining({ id: delivery.id, endpointId: endpoint.id, eventType: 'credits.earned' }),
      ]);
      expect(byId.trace.deliveriesAbsent).toBeNull();

      const byDigest = (await trace(digest).expect(200)).body;
      expect(byDigest).toMatchObject({ status: 'FOUND', matchedAs: 'digest', trace: { subject: byId.trace.subject } });
    });

    it('names the sealed day a write belongs to by its chain confirmation, within the organization only', async () => {
      const period = (organizationId: string, start: Date, status: 'SEALING' | 'SEALED') => ({
        organizationId,
        periodStart: start,
        periodEnd: new Date(start.getTime() + DAY),
        ledgerCount: 1,
        ledgerHash: 'a'.repeat(64),
        auditCount: 0,
        auditHash: 'b'.repeat(64),
        manifestHash: randomUUID(),
        status,
        network: 'testnet',
      });
      // Today is the day the fresh earn below is confirmed in, so the test holds across midnight.
      const freshAt = new Date();
      const { tx: fresh } = await confirmedEarn(orgId, alice, { at: freshAt });
      const today = new Date(Math.floor(freshAt.getTime() / DAY) * DAY);
      const yesterday = new Date(today.getTime() - DAY);
      const [sealed] = await ctx.db
        .insert(schema.evidencePeriods)
        .values([period(orgId, yesterday, 'SEALED'), period(otherOrgId, today, 'SEALED')])
        .returning();
      // Created today, but the chain confirmed it yesterday: the sealer files it under yesterday.
      const { tx: old } = await confirmedEarn(orgId, alice, { at: new Date(yesterday.getTime() + 3_600_000) });
      await ctx.db
        .update(schema.loyaltyTransactions)
        .set({ createdAt: new Date() })
        .where(eq(schema.loyaltyTransactions.id, old.id));
      expect((await trace(old.id).expect(200)).body.trace.ledger[0]).toMatchObject({
        sealedIn: {
          periodId: sealed.id,
          periodStart: yesterday.toISOString(),
          periodEnd: today.toISOString(),
          status: 'SEALED',
        },
        sealedAbsent: null,
      });

      // Today's period is another organization's: this one's today is not sealed yet.
      expect((await trace(fresh.id).expect(200)).body.trace.ledger[0]).toMatchObject({
        sealedIn: null,
        sealedAbsent: 'NOT_SEALED_YET',
      });
      const [sealing] = await ctx.db
        .insert(schema.evidencePeriods)
        .values(period(orgId, today, 'SEALING'))
        .returning();
      expect((await trace(fresh.id).expect(200)).body.trace.ledger[0].sealedIn).toMatchObject({
        periodId: sealing.id,
        status: 'SEALING',
      });

      // A write the chain has not confirmed is not sealed, whatever its day.
      const pending = await insertLoyaltyTransaction(ctx.db, {
        organizationId: orgId,
        organizationCustomerId: alice,
        transactionType: 'EARN',
        pointsAmount: 100,
        idempotencyKey: `earn-${randomUUID()}`,
        status: 'PENDING',
      });
      expect((await trace(pending.id).expect(200)).body.trace.ledger[0]).toMatchObject({
        sealedIn: null,
        sealedAbsent: 'NOT_CONFIRMED',
      });
    });

    it('says why a step has no call: the console, the worker, or a call past the request log', async () => {
      const owner = await ctx.db.query.systemUsers.findFirst({
        where: eq(schema.systemUsers.email, 'owner@example.com'),
      });
      const key = (await seedCredential(ctx.db, orgId)).credential;
      const absent = async (actor: Parameters<typeof audited>[3], at?: Date) => {
        const { tx } = await confirmedEarn(orgId, alice, { at });
        await audited(orgId, 'credits.earned', { type: 'loyalty_transaction', id: tx.id }, actor, at);
        return (await trace(tx.id).expect(200)).body.trace.ledger[0];
      };
      expect(await absent({ type: 'USER', id: owner!.id, requestId: randomUUID() })).toMatchObject({
        request: null,
        requestAbsent: 'CONSOLE',
        actor: { id: owner!.id, label: 'owner' },
        via: null,
      });
      expect(await absent({ type: 'SYSTEM', id: null })).toMatchObject({ request: null, requestAbsent: 'WORKER' });
      expect(await absent({ type: 'MEMBER', id: alice })).toMatchObject({ request: null, requestAbsent: 'PORTAL' });
      // A call made recently, missing from the log: a failed log write.
      expect(await absent({ type: 'CREDENTIAL', id: key.id, requestId: randomUUID() })).toMatchObject({
        request: null,
        requestAbsent: 'NOT_LOGGED',
      });
      // Past the request log, the audit row still names the key and the request, also once the key
      // is revoked: only the HTTP details are gone.
      const requestId = randomUUID();
      const old = new Date(Date.now() - 40 * DAY);
      await ctx.db.update(schema.apiCredentials).set({ status: 'REVOKED' }).where(eq(schema.apiCredentials.id, key.id));
      expect(await absent({ type: 'CREDENTIAL', id: key.id, requestId }, old)).toEqual({
        step: 'earn',
        timeline: expect.any(Array),
        record: expect.objectContaining({ status: 'CONFIRMED' }),
        failureCode: null,
        request: null,
        requestAbsent: 'EXPIRED',
        expiredRequest: {
          requestId,
          credential: { id: key.id, name: key.name, keyPrefix: key.keyPrefix },
          occurredAt: old.toISOString(),
        },
        actor: null,
        via: null,
        sealedIn: null,
        sealedAbsent: 'NOT_SEALED_YET',
      });
      expect(await absent({ type: 'SYSTEM', id: null }, old)).toMatchObject({ expiredRequest: null });
    });

    it("finds a write an AI app made over MCP by the call's request id, and names the app, tool and person", async () => {
      const owner = await ctx.db.query.systemUsers.findFirst({
        where: eq(schema.systemUsers.email, 'owner@example.com'),
      });
      // As recordAudit leaves it: the request's mcp.tool_call_made row, then the write's own.
      const requestId = randomUUID();
      const actor = { type: 'USER' as const, id: owner!.id, requestId };
      const { tx } = await confirmedEarn(orgId, alice);
      await ctx.db.insert(schema.auditLog).values({
        organizationId: orgId,
        action: 'mcp.tool_call_made',
        actorType: 'USER',
        actorId: owner!.id,
        targetType: 'mcp_tool_call',
        targetId: randomUUID(),
        requestId,
        changes: { tool: 'earn_points', client: 'Claude Code' },
      });
      await audited(orgId, 'credits.earned', { type: 'loyalty_transaction', id: tx.id }, actor);

      // The request id MCP -> Activity shows finds the fact, and only it (the marker is no subject).
      const found = (await trace(requestId, 'developer').expect(200)).body;
      expect(found).toMatchObject({ status: 'FOUND', matchedAs: 'requestId', trace: { subject: { id: tx.id } } });
      expect(found.trace.ledger[0]).toMatchObject({
        request: null,
        requestAbsent: 'MCP',
        actor: null,
        via: { clientName: 'Claude Code', tool: 'earn_points', user: { id: owner!.id, label: 'owner' } },
      });
      // Never by email: developers read Trace too. A Google account with no name signs in with its
      // email as the name: that is a team member.
      expect(JSON.stringify(found)).not.toContain('owner@example.com');
      await ctx.db
        .update(schema.systemUsers)
        .set({ fullName: 'Owner@Example.com' })
        .where(eq(schema.systemUsers.id, owner!.id));
      expect((await trace(requestId, 'developer').expect(200)).body.trace.ledger[0].via.user).toEqual({
        id: owner!.id,
        label: 'Team member',
      });

      // Another organization's marker under the same request id does not make this one's write MCP.
      const { tx: other } = await confirmedEarn(orgId, alice);
      const consoleRequest = randomUUID();
      await ctx.db.insert(schema.auditLog).values({
        organizationId: otherOrgId,
        action: 'mcp.tool_call_made',
        actorType: 'USER',
        actorId: owner!.id,
        targetType: 'mcp_tool_call',
        targetId: randomUUID(),
        requestId: consoleRequest,
        changes: { tool: 'earn_points', client: 'Claude Code' },
      });
      await audited(
        orgId,
        'credits.earned',
        { type: 'loyalty_transaction', id: other.id },
        {
          ...actor,
          requestId: consoleRequest,
        },
      );
      expect((await trace(other.id).expect(200)).body.trace.ledger[0]).toMatchObject({
        requestAbsent: 'CONSOLE',
        via: null,
      });
    });

    it("finds a fact's webhooks through the events' indexes, not a scan of every payload", async () => {
      // Enough of the organization's events that reading them all would cost more than the index.
      await ctx.db.insert(schema.organizationEvents).values(
        Array.from({ length: 500 }, (_, n) => ({
          organizationId: orgId,
          type: n % 2 ? 'credits.earned' : 'voucher.granted',
          payload: n % 2 ? { transactionId: randomUUID() } : { voucherOwnershipId: randomUUID() },
        })),
      );
      await ctx.db.execute(sql`analyze organization_events`);
      const id = randomUUID();
      const query = deliveriesQuery(ctx.db, orgId, { transactionIds: [id], copyIds: [randomUUID()] })!.toSQL();
      const plan = await ctx.db.transaction(async (tx) => {
        await tx.execute(sql`set local enable_seqscan = off`);
        return tx.execute(sql.raw(`explain ${inline(query.sql, query.params)}`));
      });
      const text = JSON.stringify(plan);
      for (const index of [
        'organization_events_org_transaction_idx',
        'organization_events_org_reversal_idx',
        'organization_events_org_voucher_copy_idx',
      ])
        expect(text).toContain(index);
    });

    it('says no endpoint takes its events when nothing was delivered', async () => {
      const { tx } = await confirmedEarn(orgId, alice);
      const body = (await trace(tx.id).expect(200)).body;
      expect(body.trace.deliveries).toEqual([]);
      expect(body.trace.deliveriesAbsent).toBe('NO_ENDPOINT');
    });

    it("finds a store's order number that is a UUID, when no id matches it", async () => {
      const order = randomUUID();
      const { tx } = await confirmedEarn(orgId, alice, { receiptReference: order });
      const body = (await trace(order).expect(200)).body;
      expect(body).toMatchObject({ status: 'FOUND', matchedAs: 'orderReference', trace: { subject: { id: tx.id } } });
      expect((await trace(order, 'otherOwner', otherOrgId).expect(200)).body).toEqual({
        status: 'NOT_FOUND',
        key: order,
      });
    });

    it('lists the facts an order reference matches instead of guessing', async () => {
      // One earn per order number: a second earn for the order is only possible once the first failed.
      const first = await confirmedEarn(orgId, alice, {
        receiptReference: 'A-1029',
        at: new Date(Date.now() - 60_000),
        status: 'FAILED',
      });
      const second = await confirmedEarn(orgId, alice, { receiptReference: 'A-1029' });
      const body = (await trace('A-1029').expect(200)).body;
      expect(body).toMatchObject({ status: 'CHOOSE', key: 'A-1029', matchedAs: 'orderReference' });
      expect(body.choices.map((choice: { subject: { id: string } }) => choice.subject.id)).toEqual([
        second.tx.id,
        first.tx.id,
      ]);
      expect(body.choices[0]).toMatchObject({ at: expect.any(String), summary: expect.stringMatching(/400 points/) });
    });
  });

  describe("a member's voucher", () => {
    it('follows each write by its serial: the paid claim and the use, each with its own call', async () => {
      const key = (await seedCredential(ctx.db, orgId)).credential;
      const [voucher] = await ctx.db
        .insert(schema.vouchers)
        .values({ organizationId: orgId, code: `V-${randomUUID()}`, title: 'Free latte', pointsCost: 50 })
        .returning();
      const [claimChain] = await ctx.db
        .insert(schema.blockchainTransactions)
        .values({
          digest: `C${randomUUID().replaceAll('-', '')}`,
          sender: '0xissuer',
          status: 'CONFIRMED',
          confirmedAt: new Date(),
        })
        .returning();
      const claim = await insertLoyaltyTransaction(ctx.db, {
        organizationId: orgId,
        organizationCustomerId: alice,
        transactionType: 'REDEEM',
        pointsAmount: 50,
        idempotencyKey: `claim-${randomUUID()}`,
        status: 'CONFIRMED',
        blockchainTransactionId: claimChain.id,
      });
      const [copy] = await ctx.db
        .insert(schema.voucherOwnerships)
        .values({
          voucherId: voucher.id,
          organizationCustomerId: alice,
          loyaltyTransactionId: claim.id,
          serialCode: 'LATTE-0123456789ABCDEF',
          status: 'REDEEMED',
        })
        .returning();
      await ctx.db.insert(schema.operations).values({
        tenantId: orgId,
        idempotencyKey: `use-${randomUUID()}`,
        commandType: 'VOUCHER_USE_RESERVE',
        status: 'PENDING',
        suiTxDigest: 'UseDigest',
        payload: { voucherOwnershipId: copy.id },
      });
      const claimCall = await loggedCall(orgId, key.id, '/v1/vouchers/claim');
      const useCall = await loggedCall(orgId, key.id, '/v1/vouchers/redeem');
      const target = { type: 'voucher_ownership', id: copy.id };
      await audited(orgId, 'voucher.claim.accepted', target, { type: 'CREDENTIAL', id: key.id, requestId: claimCall });
      await audited(orgId, 'voucher.use.accepted', target, { type: 'CREDENTIAL', id: key.id, requestId: useCall });

      const body = (await trace('LATTE-0123456789ABCDEF').expect(200)).body;
      expect(body).toMatchObject({ status: 'FOUND', matchedAs: 'serial' });
      expect(body.trace.subject).toEqual({ type: 'voucherCopy', id: copy.id, voucherId: voucher.id });
      expect(body.trace.voucherCopy).toMatchObject({ id: copy.id, serialCode: 'LATTE-0123456789ABCDEF' });
      expect(body.trace.transaction).toBeNull();
      expect(
        body.trace.ledger.map(
          (step: { step: string; record: { status: string } | null; request: { requestId: string } | null }) => [
            step.step,
            step.record?.status ?? null,
            step.request?.requestId ?? null,
          ],
        ),
      ).toEqual([
        ['claim', 'CONFIRMED', claimCall],
        ['use', 'PENDING', useCall],
      ]);

      // The use's call finds the same copy.
      const byCall = (await trace(useCall).expect(200)).body;
      expect(byCall).toMatchObject({ status: 'FOUND', matchedAs: 'requestId', trace: { subject: body.trace.subject } });
      expect((await trace(copy.id).expect(200)).body).toMatchObject({ status: 'FOUND', matchedAs: 'voucherCopyId' });
      // So do the use's digest, before it confirms, and the claim's transaction id.
      expect((await trace('UseDigest').expect(200)).body).toMatchObject({
        status: 'FOUND',
        matchedAs: 'digest',
        trace: { subject: body.trace.subject },
      });
      expect((await trace(claim.id).expect(200)).body).toMatchObject({
        status: 'FOUND',
        matchedAs: 'transactionId',
        trace: { subject: body.trace.subject },
      });
    });

    it("finds an order's voucher use and its earn by the order number, and lets the user choose", async () => {
      await setOwnership(ctx.db, alice, { confirmedBalance: 0, suiCreditAccountId: '0xalice' });
      const writer = {
        authorization: `Bearer ${(await seedCredential(ctx.db, orgId, { scopes: ['read', 'write'] })).rawKey}`,
      };
      const rewards = ctx.app.get(RewardsRepository);
      const created = (
        await ctx
          .http()
          .post('/v1/rewards/vouchers')
          .set(writer)
          .send({ code: 'MOCHA', title: 'Free mocha', discountType: 'FREE_ITEM', pointsCost: 50 })
          .expect(201)
      ).body as { id: string };
      await rewards.markVoucherPublished(created.id, `0xterms-${created.id}`);
      const granted = await ctx
        .http()
        .post(`/v1/rewards/vouchers/${created.id}/grant`)
        .set(writer)
        .send({ organizationEndUserId: alice, idempotencyKey: 'grant-order' })
        .expect(201);
      await rewards.confirmVoucherGrant({
        voucherOwnershipId: granted.body.voucherOwnershipId,
        digest: 'OrderGrantDigest',
        issuedAt: new Date(),
      });
      // The store's order: the customer pays part of it with the voucher, then earns on the rest.
      const order = randomUUID();
      await ctx
        .http()
        .post('/v1/rewards/vouchers/use')
        .set(writer)
        .send({ serialCode: granted.body.serialCode, idempotencyKey: 'use-order', orderReference: order })
        .expect(201);
      const earned = await ctx
        .http()
        .post('/v1/credits/earn')
        .set(writer)
        .send({
          organizationEndUserId: alice,
          purchaseAmount: 80_000,
          idempotencyKey: 'earn-order',
          receiptReference: order,
        })
        .expect(201);

      const body = (await trace(order).expect(200)).body;
      expect(body).toMatchObject({ status: 'CHOOSE', key: order, matchedAs: 'orderReference' });
      expect(
        body.choices.map((choice: { subject: { type: string; id: string } }) => [
          choice.subject.type,
          choice.subject.id,
        ]),
      ).toEqual(
        expect.arrayContaining([
          ['transaction', earned.body.transactionId],
          ['voucherCopy', granted.body.voucherOwnershipId],
        ]),
      );
      expect(body.choices).toHaveLength(2);
      expect((await trace(order, 'otherOwner', otherOrgId).expect(200)).body).toEqual({
        status: 'NOT_FOUND',
        key: order,
      });
    });

    it('follows a real API grant and use: each call by its request id, and the webhooks the worker sent', async () => {
      // Alice's points account is open on the chain, as after her first earn: a use needs it.
      await setOwnership(ctx.db, alice, { confirmedBalance: 0, suiCreditAccountId: '0xalice' });
      const writer = {
        authorization: `Bearer ${(await seedCredential(ctx.db, orgId, { scopes: ['read', 'write'] })).rawKey}`,
      };
      const [endpoint] = await ctx.db
        .insert(schema.webhookEndpoints)
        .values({ organizationId: orgId, url: 'https://hooks.example.com', secret: 's' })
        .returning();
      const rewards = ctx.app.get(RewardsRepository);
      const created = (
        await ctx
          .http()
          .post('/v1/rewards/vouchers')
          .set(writer)
          .send({ code: 'LATTE', title: 'Free latte', discountType: 'FREE_ITEM', pointsCost: 50 })
          .expect(201)
      ).body as { id: string };
      await rewards.markVoucherPublished(created.id, `0xterms-${created.id}`);

      // The API grant: accepted in the call, issued later by the worker, which has no call of its own.
      const granted = await ctx
        .http()
        .post(`/v1/rewards/vouchers/${created.id}/grant`)
        .set(writer)
        .send({ organizationEndUserId: alice, idempotencyKey: 'grant-1' })
        .expect(201);
      const grantCall = granted.headers['x-request-id'];
      const copyId = granted.body.voucherOwnershipId as string;
      await rewards.confirmVoucherGrant({ voucherOwnershipId: copyId, digest: 'GrantDigest', issuedAt: new Date() });
      await ctx.db
        .update(schema.operations)
        .set({ status: 'SUBMITTED', suiTxDigest: 'GrantDigest' })
        .where(sql`${schema.operations.payload} ->> 'voucherOwnershipId' = ${copyId}`);

      // The use at the till: accepted in the call, confirmed later from the chain.
      const used = await ctx
        .http()
        .post('/v1/rewards/vouchers/use')
        .set(writer)
        .send({ serialCode: granted.body.serialCode, idempotencyKey: 'use-1', orderReference: 'A-1029' })
        .expect(201);
      const useCall = used.headers['x-request-id'];
      await ctx
        .http()
        .post('/v1/rewards/vouchers/use/finalize')
        .send({ digest: used.body.digest, signature: 'customer' })
        .expect(201);
      await rewards.confirmVoucherUse({ voucherOwnershipId: copyId, digest: used.body.digest });
      await drainRequestLogWrites();

      const body = (await trace(grantCall).expect(200)).body;
      expect(body).toMatchObject({ status: 'FOUND', matchedAs: 'requestId' });
      expect(body.trace.subject).toEqual({ type: 'voucherCopy', id: copyId, voucherId: created.id });
      expect(
        body.trace.ledger.map(
          (step: { step: string; request: { requestId: string } | null; requestAbsent: string | null }) => [
            step.step,
            step.request?.requestId ?? step.requestAbsent,
          ],
        ),
      ).toEqual([
        ['grant', grantCall],
        ['use', useCall],
      ]);
      // The worker's grant and the chain's use each reached the endpoint.
      expect(body.trace.deliveries.map((delivery: { eventType: string }) => delivery.eventType)).toEqual([
        'voucher.granted',
        'voucher.redeemed',
      ]);
      expect(
        body.trace.deliveries.every((delivery: { endpointId: string }) => delivery.endpointId === endpoint.id),
      ).toBe(true);
      expect(body.trace.deliveriesAbsent).toBeNull();

      expect((await trace(useCall).expect(200)).body).toMatchObject({
        status: 'FOUND',
        matchedAs: 'requestId',
        trace: { subject: body.trace.subject },
      });
      // Another organization sees none of it.
      for (const key of [grantCall, useCall, copyId, granted.body.serialCode])
        expect((await trace(key, 'otherOwner', otherOrgId).expect(200)).body).toEqual({ status: 'NOT_FOUND', key });
    });
  });
});
