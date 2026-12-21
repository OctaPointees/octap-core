import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { UnauthorizedException } from '@nestjs/common';
import { eq } from 'drizzle-orm';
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

const ACTORS = ['owner', 'developer', 'stranger', 'admin'] as const;
type Actor = (typeof ACTORS)[number];

describe('on-chain evidence: org history, account ids, policy and balance reconciliation (OCT-334)', () => {
  let ctx: Awaited<ReturnType<typeof createTestApp>>;
  let orgId: string;
  let alice: string;
  let bob: string;
  let key: { authorization: string };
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
  const console_ = (actor: Actor, path: string) =>
    ctx.http().get(`/v1/console/organizations/${orgId}${path}`).set(as(actor));

  async function confirmedEarn(memberId: string, points: number, at: Date) {
    const [chainTx] = await ctx.db
      .insert(schema.blockchainTransactions)
      .values({ digest: `D-${randomUUID()}`, sender: '0xissuer', status: 'CONFIRMED', confirmedAt: at })
      .returning();
    return insertLoyaltyTransaction(ctx.db, {
      organizationId: orgId,
      organizationCustomerId: memberId,
      transactionType: 'EARN',
      pointsAmount: points,
      idempotencyKey: `earn-${randomUUID()}`,
      status: 'CONFIRMED',
      blockchainTransactionId: chainTx.id,
      createdAt: at,
    });
  }

  beforeAll(async () => {
    ctx = await createTestApp(undefined, google);
  });
  afterAll(async () => {
    await ctx?.close();
  });
  beforeEach(async () => {
    await resetDb(ctx.db);
    ctx.adapters.suiBuilder.creditAccountSpendable.mockClear();
    orgId = (await seedOrganization(ctx.db)).id;
    await seedProgram(ctx.db, orgId);
    alice = (await seedMember(ctx.db, orgId)).memberId;
    bob = (await seedMember(ctx.db, orgId)).memberId;
    key = { authorization: `Bearer ${(await seedCredential(ctx.db, orgId, { scopes: ['read'] })).rawKey}` };
    const ids = {} as Record<Actor, string>;
    for (const actor of ACTORS) {
      ids[actor] = (await ctx.http().post('/v1/console/auth/google').send({ idToken: actor }).expect(201)).body.user.id;
    }
    await ctx.db.insert(schema.organizationMemberships).values([
      { organizationId: orgId, systemUserId: ids.owner, role: 'OWNER' },
      { organizationId: orgId, systemUserId: ids.developer, role: 'BUSINESS_DEVELOPER' },
      { organizationId: orgId, systemUserId: ids.stranger, role: 'STAFF' },
    ]);
    await ctx.db
      .update(schema.systemUsers)
      .set({ systemRole: 'SYSTEM_ADMIN' })
      .where(eq(schema.systemUsers.id, ids.admin));
  });

  it('lists the organization’s history newest first, with digest and confirmation time, filterable and paged', async () => {
    const first = await confirmedEarn(alice, 100, new Date('2026-11-01T00:00:00Z'));
    const second = await confirmedEarn(bob, 200, new Date('2026-11-02T00:00:00Z'));

    const all = (await ctx.http().get('/v1/credits/transactions').set(key).expect(200)).body;
    expect(all.items.map((item: { id: string }) => item.id)).toEqual([second.id, first.id]);
    expect(all.items[0]).toMatchObject({
      blockchainDigest: expect.stringMatching(/^D-/),
      confirmedAt: '2026-11-02T00:00:00.000Z',
    });

    const onlyAlice = (await ctx.http().get('/v1/credits/transactions').query({ memberId: alice }).set(key)).body;
    expect(onlyAlice.items.map((item: { id: string }) => item.id)).toEqual([first.id]);
    const page = (await ctx.http().get('/v1/credits/transactions').query({ limit: '1' }).set(key)).body;
    expect(page.nextCursor).toBe(second.id);
    const next = (
      await ctx.http().get('/v1/credits/transactions').query({ limit: '1', cursor: page.nextCursor }).set(key)
    ).body;
    expect(next.items.map((item: { id: string }) => item.id)).toEqual([first.id]);
    await ctx.http().get('/v1/credits/transactions').query({ type: 'GIFT' }).set(key).expect(400);
    // A key that wrote none of them (these were seeded, not written through the API) lists nothing.
    const byKey = await ctx.http().get('/v1/credits/transactions').query({ credentialId: randomUUID() }).set(key);
    expect(byKey.status).toBe(200);
    expect(byKey.body.items).toEqual([]);
    await ctx.http().get('/v1/credits/transactions').query({ credentialId: 'nope' }).set(key).expect(400);

    expect((await console_('developer', '/transactions').expect(200)).body.items).toHaveLength(2);
    await console_('stranger', '/transactions').expect(403);
  });

  it('lists the organization’s and a member’s transactions between two dates, from included, to excluded', async () => {
    const nov1 = await confirmedEarn(alice, 100, new Date('2026-11-01T00:00:00Z'));
    const nov2 = await confirmedEarn(alice, 200, new Date('2026-11-02T00:00:00Z'));
    const nov2bob = await confirmedEarn(bob, 300, new Date('2026-11-02T12:00:00Z'));
    const nov3 = await confirmedEarn(alice, 400, new Date('2026-11-03T00:00:00Z'));
    const ids = (body: { items: Array<{ id: string }> }) => body.items.map((item) => item.id);
    const window = { from: '2026-11-02T00:00:00Z', to: '2026-11-03T00:00:00Z' };

    // The organization's history, with an API key and in the console.
    const org = (await ctx.http().get('/v1/credits/transactions').query(window).set(key).expect(200)).body;
    expect(ids(org)).toEqual([nov2bob.id, nov2.id]);
    expect(
      ids((await console_('owner', `/transactions?from=${window.from}&to=${window.to}`).expect(200)).body),
    ).toEqual([nov2bob.id, nov2.id]);
    // An offset is honoured: 2026-11-02 07:00 in Vietnam is midnight UTC.
    const offset = await ctx
      .http()
      .get('/v1/credits/transactions')
      .query({ from: '2026-11-02T07:00:00+07:00', memberId: alice })
      .set(key)
      .expect(200);
    expect(ids(offset.body)).toEqual([nov3.id, nov2.id]);

    // A member's history: only `from`, only `to`, and paging inside the window.
    const member = `/v1/credits/members/${alice}/transactions`;
    expect(ids((await ctx.http().get(member).query({ from: window.from }).set(key).expect(200)).body)).toEqual([
      nov3.id,
      nov2.id,
    ]);
    expect(ids((await ctx.http().get(member).query({ to: window.from }).set(key).expect(200)).body)).toEqual([nov1.id]);
    const first = (
      await ctx
        .http()
        .get(member)
        .query({ ...window, limit: '1' })
        .set(key)
        .expect(200)
    ).body;
    expect(ids(first)).toEqual([nov2.id]);
    expect(first.nextCursor).toBeNull();
    const wide = { from: '2026-11-01T00:00:00Z', to: '2026-11-04T00:00:00Z' };
    const page = (
      await ctx
        .http()
        .get(member)
        .query({ ...wide, limit: '2' })
        .set(key)
        .expect(200)
    ).body;
    expect(ids(page)).toEqual([nov3.id, nov2.id]);
    const rest = (
      await ctx
        .http()
        .get(member)
        .query({ ...wide, limit: '2', cursor: page.nextCursor })
        .set(key)
    ).body;
    expect(ids(rest)).toEqual([nov1.id]);
    expect(
      ids(
        (await console_('developer', `/members/${alice}/transactions?from=${window.from}&to=${window.to}`).expect(200))
          .body,
      ),
    ).toEqual([nov2.id]);

    // Bad windows are a 400, never an empty page.
    for (const query of [
      { from: '2026-11-02' },
      { to: 'yesterday' },
      { from: window.to, to: window.from },
      { from: window.from, to: window.from },
    ])
      await ctx.http().get('/v1/credits/transactions').query(query).set(key).expect(400);
    await ctx.http().get(member).query({ from: 'not-a-date' }).set(key).expect(400);
    await console_('owner', `/members/${alice}/transactions?from=2026-11-02`).expect(400);
  });

  it('keeps paging a status filter after the last row of a page changed status', async () => {
    const first = await confirmedEarn(alice, 100, new Date('2026-11-01T00:00:00Z'));
    const second = await confirmedEarn(bob, 200, new Date('2026-11-02T00:00:00Z'));
    const page = (
      await ctx.http().get('/v1/credits/transactions').query({ status: 'CONFIRMED', limit: '1' }).set(key).expect(200)
    ).body;
    expect(page.nextCursor).toBe(second.id);
    // The anchor leaves the filter (a PENDING earn the worker confirmed is the routine case).
    await ctx.db
      .update(schema.loyaltyTransactions)
      .set({ status: 'REVERSED' })
      .where(eq(schema.loyaltyTransactions.id, second.id));
    const next = (
      await ctx
        .http()
        .get('/v1/credits/transactions')
        .query({ status: 'CONFIRMED', limit: '1', cursor: page.nextCursor })
        .set(key)
        .expect(200)
    ).body;
    expect(next.items.map((item: { id: string }) => item.id)).toEqual([first.id]);
    // A cursor from another member's history is still refused.
    await ctx.http().get('/v1/credits/transactions').query({ memberId: alice, cursor: second.id }).set(key).expect(400);
  });

  it('shows the member’s CreditAccount id on their balance', async () => {
    await setOwnership(ctx.db, alice, { suiCreditAccountId: '0xalice', confirmedBalance: 0 });
    const balance = (await ctx.http().get(`/v1/credits/members/${alice}/balance`).set(key).expect(200)).body;
    expect(balance.creditAccountId).toBe('0xalice');
  });

  it('reconciles the recorded balance with the chain: MATCH, MISMATCH, PENDING', async () => {
    await setOwnership(ctx.db, alice, { suiCreditAccountId: '0xalice', confirmedBalance: 500 });
    ctx.adapters.suiBuilder.creditAccountSpendable.mockResolvedValueOnce(500n);
    const match = (await ctx.http().get(`/v1/credits/members/${alice}/reconciliation`).set(key).expect(200)).body;
    expect(match).toMatchObject({
      status: 'MATCH',
      creditAccountId: '0xalice',
      recordedBalance: 500,
      ledgerBalance: 500,
    });
    expect(ctx.adapters.suiBuilder.creditAccountSpendable).toHaveBeenCalledWith('0xalice');

    await setOwnership(ctx.db, bob, { suiCreditAccountId: '0xbob', confirmedBalance: 300 });
    ctx.adapters.suiBuilder.creditAccountSpendable.mockResolvedValueOnce(250n);
    const mismatch = (await console_('owner', `/members/${bob}/reconciliation`).expect(200)).body;
    expect(mismatch).toMatchObject({ status: 'MISMATCH', difference: -50 });

    const carol = (await seedMember(ctx.db, orgId)).memberId;
    await setOwnership(ctx.db, carol, { suiCreditAccountId: '0xcarol', confirmedBalance: 100 });
    await ctx.db.insert(schema.operations).values({
      tenantId: orgId,
      idempotencyKey: 'in-flight',
      commandType: 'CREDIT_REVERSAL_CHAIN_SUBMIT',
      status: 'PENDING',
      payload: { organizationEndUserId: carol },
    });
    ctx.adapters.suiBuilder.creditAccountSpendable.mockResolvedValueOnce(150n);
    const pending = (await ctx.http().get(`/v1/credits/members/${carol}/reconciliation`).set(key).expect(200)).body;
    expect(pending.status).toBe('PENDING');

    // A voucher claim is first recorded with `memberId` only; a voucher use never moves the balance.
    const dave = (await seedMember(ctx.db, orgId)).memberId;
    await setOwnership(ctx.db, dave, { suiCreditAccountId: '0xdave', confirmedBalance: 100 });
    await ctx.db.insert(schema.operations).values([
      {
        tenantId: orgId,
        idempotencyKey: 'claim',
        commandType: 'VOUCHER_CLAIM',
        status: 'PENDING',
        payload: { voucherId: randomUUID(), memberId: dave },
      },
    ]);
    ctx.adapters.suiBuilder.creditAccountSpendable.mockResolvedValueOnce(100n);
    expect((await ctx.http().get(`/v1/credits/members/${dave}/reconciliation`).set(key)).body.status).toBe('PENDING');

    const erin = (await seedMember(ctx.db, orgId)).memberId;
    await setOwnership(ctx.db, erin, { suiCreditAccountId: '0xerin', confirmedBalance: 100 });
    await ctx.db.insert(schema.operations).values({
      tenantId: orgId,
      idempotencyKey: 'use',
      commandType: 'VOUCHER_USE_RESERVE',
      status: 'PENDING',
      payload: { organizationEndUserId: erin },
    });
    ctx.adapters.suiBuilder.creditAccountSpendable.mockResolvedValueOnce(100n);
    expect((await ctx.http().get(`/v1/credits/members/${erin}/reconciliation`).set(key)).body.status).toBe('MATCH');

    await ctx.http().get(`/v1/credits/members/${randomUUID()}/reconciliation`).set(key).expect(404);
    await console_('stranger', `/members/${alice}/reconciliation`).expect(403);
  });

  it('shows the program and its frozen on-chain policy, compared with the rules OctaP applies', async () => {
    const program = (await ctx.http().get('/v1/credits/program').set(key).expect(200)).body;
    expect(program).toMatchObject({
      earnBps: 100,
      policyStatus: 'MATCH',
      policy: { version: 1, earnBps: 100, publishedDigest: 'POLICY-DIGEST', publishedAt: '2026-11-01T00:00:00.000Z' },
    });
    expect((await console_('developer', '/program').expect(200)).body.programControlId).toBe(program.programControlId);
    await console_('stranger', '/program').expect(403);
  });

  it('shows the program evidence to the System Admin too, and to no one outside', async () => {
    const platform = (path: string, actor: Actor) =>
      ctx.http().get(`/v1/platform/organizations/${path}/program`).set(as(actor));
    const program = (await platform(orgId, 'admin').expect(200)).body;
    expect(program).toMatchObject({ policyStatus: 'MATCH', policy: { publishedDigest: 'POLICY-DIGEST' } });
    await platform(orgId, 'owner').expect(403);
    await platform(randomUUID(), 'admin').expect(404);
  });

  describe('ledger records (OCT-328)', () => {
    const AT = new Date('2026-12-01T10:00:00Z');
    const command = (values: Partial<typeof schema.operations.$inferInsert>) =>
      ctx.db.insert(schema.operations).values({
        tenantId: orgId,
        idempotencyKey: `key-${randomUUID()}`,
        commandType: 'VOUCHER_TERMS_PUBLISH',
        status: 'PENDING',
        updatedAt: AT,
        ...values,
      });
    const voucher = async (organizationId = orgId) =>
      (
        await ctx.db
          .insert(schema.vouchers)
          .values({ organizationId, code: `V-${randomUUID()}`, title: 'Free coffee', pointsCost: 50 })
          .returning()
      )[0];

    it("reports a reversal's ledger by its chain mirror, not by its own CONFIRMED status", async () => {
      const earn = await confirmedEarn(alice, 100, new Date('2026-11-01T00:00:00Z'));
      const reversal = await insertLoyaltyTransaction(ctx.db, {
        organizationId: orgId,
        organizationCustomerId: alice,
        transactionType: 'REVERSAL',
        pointsAmount: 100,
        idempotencyKey: `reverse-${randomUUID()}`,
        status: 'CONFIRMED',
        reversesTransactionId: earn.id,
        createdAt: new Date('2026-11-02T00:00:00Z'),
      });
      await command({
        idempotencyKey: `reversal:${reversal.id}`,
        commandType: 'CREDIT_REVERSAL_CHAIN_SUBMIT',
        status: 'PROCESSING',
      });
      const ledgerOf = async () =>
        Object.fromEntries(
          (await console_('owner', '/transactions').expect(200)).body.items.map(
            (item: { id: string; ledger: unknown }) => [item.id, item.ledger],
          ),
        );
      expect(await ledgerOf()).toEqual({
        // Its mirror is being sent: the record says so.
        [reversal.id]: {
          status: 'PENDING',
          digest: null,
          confirmedAt: null,
          waiting: { reason: 'SENT', since: expect.any(String) },
        },
        [earn.id]: { status: 'CONFIRMED', digest: expect.stringMatching(/^D-/), confirmedAt: expect.any(String) },
      });
      await ctx.db
        .update(schema.operations)
        .set({ status: 'SUBMITTED', suiTxDigest: 'MirrorD', updatedAt: AT })
        .where(eq(schema.operations.idempotencyKey, `reversal:${reversal.id}`));
      expect((await ledgerOf())[reversal.id]).toEqual({
        status: 'CONFIRMED',
        digest: 'MirrorD',
        confirmedAt: AT.toISOString(),
      });
      // One transaction on its own, as an evidence view opened from a link reads it.
      expect((await console_('developer', `/transactions/${reversal.id}`).expect(200)).body).toMatchObject({
        id: reversal.id,
        transactionType: 'REVERSAL',
        ledger: { status: 'CONFIRMED', digest: 'MirrorD' },
      });
      await console_('owner', `/transactions/${randomUUID()}`).expect(404);
      await console_('stranger', `/transactions/${reversal.id}`).expect(403);
    });

    it("shows a voucher's terms with the publish that froze them, to members and the organization's API keys", async () => {
      const live = await voucher();
      await ctx.db
        .update(schema.vouchers)
        .set({ suiTermsId: '0xterms', publishStatus: 'PUBLISHED' })
        .where(eq(schema.vouchers.id, live.id));
      // A failed attempt first, then the one that landed: the latest counts.
      await command({ status: 'FAILED', payload: { voucherId: live.id }, createdAt: new Date('2026-11-30T00:00:00Z') });
      await command({ status: 'SUBMITTED', suiTxDigest: 'PubD', payload: { voucherId: live.id } });
      expect((await console_('developer', `/vouchers/${live.id}/ledger`).expect(200)).body).toEqual({
        voucherId: live.id,
        termsObjectId: '0xterms',
        published: { status: 'CONFIRMED', digest: 'PubD', confirmedAt: AT.toISOString() },
      });

      const draft = await voucher();
      expect((await console_('owner', `/vouchers/${draft.id}/ledger`).expect(200)).body.published).toBeNull();
      const other = await voucher((await seedOrganization(ctx.db)).id);
      await console_('owner', `/vouchers/${other.id}/ledger`).expect(404);
      await console_('stranger', `/vouchers/${live.id}/ledger`).expect(403);

      // A merchant's own app reads the same evidence with an API key, and only for its own vouchers.
      const viaKey = (await ctx.http().get(`/v1/rewards/vouchers/${live.id}/ledger`).set(key).expect(200)).body;
      expect(viaKey).toEqual((await console_('owner', `/vouchers/${live.id}/ledger`).expect(200)).body);
      await ctx.http().get(`/v1/rewards/vouchers/${other.id}/ledger`).set(key).expect(404);
      await ctx.http().get(`/v1/rewards/vouchers/${live.id}/ledger`).expect(401);
    });

    it("shows a member's paid voucher by its redemption, and its refund once the mirror lands", async () => {
      await setOwnership(ctx.db, alice, { suiCreditAccountId: '0xalice', confirmedBalance: 0 });
      const coffee = await voucher();
      await ctx.db.update(schema.vouchers).set({ suiTermsId: '0xterms' }).where(eq(schema.vouchers.id, coffee.id));
      const [chainTx] = await ctx.db
        .insert(schema.blockchainTransactions)
        .values({ digest: 'ClaimD', sender: '0xalice', status: 'CONFIRMED', confirmedAt: AT })
        .returning();
      const claim = await insertLoyaltyTransaction(ctx.db, {
        organizationId: orgId,
        organizationCustomerId: alice,
        transactionType: 'REDEEM',
        pointsAmount: 50,
        idempotencyKey: `claim-${randomUUID()}`,
        status: 'REVERSED',
        blockchainTransactionId: chainTx.id,
      });
      const [owned] = await ctx.db
        .insert(schema.voucherOwnerships)
        .values({
          voucherId: coffee.id,
          organizationCustomerId: alice,
          loyaltyTransactionId: claim.id,
          serialCode: `S-${randomUUID()}`,
          status: 'CANCELLED',
        })
        .returning();
      const refund = await insertLoyaltyTransaction(ctx.db, {
        organizationId: orgId,
        organizationCustomerId: alice,
        transactionType: 'REVERSAL',
        pointsAmount: 50,
        idempotencyKey: `refund-${randomUUID()}`,
        status: 'CONFIRMED',
        reversesTransactionId: claim.id,
      });
      await command({
        idempotencyKey: `reversal:${refund.id}`,
        commandType: 'CREDIT_REVERSAL_CHAIN_SUBMIT',
        status: 'FAILED',
      });

      const path = `/members/${alice}/vouchers/${owned.id}/ledger`;
      expect((await console_('owner', path).expect(200)).body).toEqual({
        voucherOwnershipId: owned.id,
        voucherId: coffee.id,
        organizationEndUserId: alice,
        reason: null,
        creditAccountId: '0xalice',
        termsObjectId: '0xterms',
        issued: { status: 'CONFIRMED', digest: 'ClaimD', confirmedAt: AT.toISOString() },
        used: null,
        refunded: { status: 'FAILED', digest: null, confirmedAt: null },
      });
      // Not Bob's voucher.
      await console_('owner', `/members/${bob}/vouchers/${owned.id}/ledger`).expect(404);
      await console_('stranger', path).expect(403);

      // The same evidence with the organization's API key.
      const viaKey = (await ctx.http().get(`/v1/rewards${path}`).set(key).expect(200)).body;
      expect(viaKey).toEqual((await console_('owner', path).expect(200)).body);
      await ctx.http().get(`/v1/rewards/members/${bob}/vouchers/${owned.id}/ledger`).set(key).expect(404);
    });

    it("shows a member's free voucher by its grant, and its latest use", async () => {
      const gift = await voucher();
      const [owned] = await ctx.db
        .insert(schema.voucherOwnerships)
        .values({
          voucherId: gift.id,
          organizationCustomerId: bob,
          serialCode: `S-${randomUUID()}`,
          status: 'REDEEMED',
        })
        .returning();
      await command({
        commandType: 'VOUCHER_GRANT',
        status: 'SUBMITTED',
        suiTxDigest: 'GrantD',
        payload: { voucherOwnershipId: owned.id },
      });
      await command({
        commandType: 'VOUCHER_USE_RESERVE',
        status: 'FAILED',
        payload: { voucherOwnershipId: owned.id },
        createdAt: new Date('2026-11-30T00:00:00Z'),
      });
      await command({
        commandType: 'VOUCHER_USE_RESERVE',
        status: 'SUBMITTED',
        suiTxDigest: 'UseD',
        payload: { voucherOwnershipId: owned.id },
      });
      expect(
        (await console_('developer', `/members/${bob}/vouchers/${owned.id}/ledger`).expect(200)).body,
      ).toMatchObject({
        creditAccountId: null,
        termsObjectId: null,
        issued: { status: 'CONFIRMED', digest: 'GrantD' },
        used: { status: 'CONFIRMED', digest: 'UseD' },
        refunded: null,
      });
    });

    it('shows each voucher of a use of several as used, with the one shared digest (OCT-218)', async () => {
      const gift = await voucher();
      const owned = await ctx.db
        .insert(schema.voucherOwnerships)
        .values(
          ['A', 'B', 'C'].map((suffix) => ({
            voucherId: gift.id,
            organizationCustomerId: bob,
            serialCode: `S-${suffix}-${randomUUID()}`,
            status: 'REDEEMED' as const,
          })),
        )
        .returning();
      const [first, second, alone] = owned;
      await command({
        commandType: 'VOUCHER_USE_RESERVE',
        status: 'SUBMITTED',
        suiTxDigest: 'PairD',
        payload: { voucherOwnershipIds: [first.id, second.id], organizationEndUserId: bob },
      });
      const usedOf = async (id: string) =>
        (await console_('owner', `/members/${bob}/vouchers/${id}/ledger`).expect(200)).body.used;
      expect(await usedOf(first.id)).toEqual({ status: 'CONFIRMED', digest: 'PairD', confirmedAt: AT.toISOString() });
      expect(await usedOf(second.id)).toEqual({ status: 'CONFIRMED', digest: 'PairD', confirmedAt: AT.toISOString() });
      // A voucher outside that use is not matched by it.
      expect(await usedOf(alone.id)).toBeNull();
    });
  });
});
