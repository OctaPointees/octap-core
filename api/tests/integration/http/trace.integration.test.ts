import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { UnauthorizedException } from '@nestjs/common';
import { eq } from 'drizzle-orm';
import { drainRequestLogWrites } from '#domain/developer/request-log.middleware.js';
import { createTestApp } from '../support/app.js';
import {
  insertLoyaltyTransaction,
  resetDb,
  schema,
  seedCredential,
  seedMember,
  seedOrganization,
  seedProgram,
} from '../support/db.js';

const ACTORS = ['owner', 'developer', 'staff', 'outsider', 'otherOwner'] as const;
type Actor = (typeof ACTORS)[number];
const DAY = 86_400_000;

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
    { receiptReference, at = new Date() }: { receiptReference?: string; at?: Date } = {},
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
      organizationEndUserId: memberId,
      transactionType: 'EARN',
      pointsAmount: 400,
      idempotencyKey: `earn-${randomUUID()}`,
      status: 'CONFIRMED',
      blockchainTransactionId: chainTx.id,
      receiptReference,
      createdAt: at,
    });
    return { tx, digest: chainTx.digest };
  }

  /** The audit row an outbox event leaves for its target, with the call that made it. */
  async function audited(
    organizationId: string,
    action: string,
    target: { type: string; id: string },
    actor: { type: 'USER' | 'CREDENTIAL' | 'SYSTEM' | 'MEMBER'; id: string | null; requestId?: string | null },
    occurredAt = new Date(),
    eventId?: string,
  ) {
    await ctx.db.insert(schema.auditLog).values({
      organizationId,
      action,
      actorType: actor.type,
      actorId: actor.id,
      targetType: target.type,
      targetId: target.id,
      requestId: actor.requestId ?? null,
      changes: eventId ? { eventId } : {},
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
        .values({ voucherId: theirVoucher.id, organizationEndUserId: bob, serialCode: 'BOOK-0123456789ABCDEF' })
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
      // The audit row the event left: an API key's write whose call was never linked.
      await audited(
        orgId,
        'credits.earned',
        { type: 'loyalty_transaction', id: tx.id },
        { type: 'CREDENTIAL', id: (await seedCredential(ctx.db, orgId)).credential.id, requestId: null },
        new Date(),
        event.id,
      );

      const byId = (await trace(tx.id).expect(200)).body;
      expect(byId).toMatchObject({ status: 'FOUND', matchedAs: 'transactionId' });
      expect(byId.trace.ledger).toEqual([
        {
          step: 'earn',
          record: { status: 'CONFIRMED', digest, confirmedAt: expect.any(String) },
          request: null,
          requestAbsent: 'NOT_LOGGED',
        },
      ]);
      expect(byId.trace.deliveries).toEqual([
        expect.objectContaining({ id: delivery.id, endpointId: endpoint.id, eventType: 'credits.earned' }),
      ]);
      expect(byId.trace.deliveriesAbsent).toBeNull();

      const byDigest = (await trace(digest).expect(200)).body;
      expect(byDigest).toMatchObject({ status: 'FOUND', matchedAs: 'digest', trace: { subject: byId.trace.subject } });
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
      });
      expect(await absent({ type: 'SYSTEM', id: null })).toMatchObject({ request: null, requestAbsent: 'WORKER' });
      expect(await absent({ type: 'MEMBER', id: alice })).toMatchObject({ request: null, requestAbsent: 'PORTAL' });
      // A call made recently, missing from the log: a failed log write.
      expect(await absent({ type: 'CREDENTIAL', id: key.id, requestId: randomUUID() })).toMatchObject({
        request: null,
        requestAbsent: 'NOT_LOGGED',
      });
      expect(
        await absent({ type: 'CREDENTIAL', id: key.id, requestId: randomUUID() }, new Date(Date.now() - 40 * DAY)),
      ).toMatchObject({ request: null, requestAbsent: 'EXPIRED' });
    });

    it('says no endpoint takes its events when nothing was delivered', async () => {
      const { tx } = await confirmedEarn(orgId, alice);
      const body = (await trace(tx.id).expect(200)).body;
      expect(body.trace.deliveries).toEqual([]);
      expect(body.trace.deliveriesAbsent).toBe('NO_ENDPOINT');
    });

    it('lists the facts an order reference matches instead of guessing', async () => {
      const first = await confirmedEarn(orgId, alice, {
        receiptReference: 'A-1029',
        at: new Date(Date.now() - 60_000),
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
        organizationEndUserId: alice,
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
          organizationEndUserId: alice,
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
      await audited(orgId, 'voucher.granted', target, { type: 'CREDENTIAL', id: key.id, requestId: claimCall });
      await audited(orgId, 'voucher.redeemed', target, { type: 'CREDENTIAL', id: key.id, requestId: useCall });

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
  });
});
