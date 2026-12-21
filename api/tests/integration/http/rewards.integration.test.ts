import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_VOUCHER_REFUND_POLICY, type VoucherRefundPolicy } from '@octap/contracts';
import type { Response } from 'supertest';
import { RefundPolicyService } from '#domain/rewards/refund-policy.service.js';
import { RewardsRepository } from '#infra/db/repositories/rewards.repository.js';
import { createTestApp } from '../support/app.js';
import {
  schema,
  resetDb,
  seedProgram,
  seedCredential,
  seedMember,
  seedOrganization,
  setOwnership,
} from '../support/db.js';

let ctx: Awaited<ReturnType<typeof createTestApp>>;
let orgId: string;
let memberId: string;
let auth: { authorization: string };

beforeAll(async () => {
  ctx = await createTestApp();
});

beforeEach(async () => {
  await resetDb(ctx.db);
  orgId = (await seedOrganization(ctx.db)).id;
  memberId = (await seedMember(ctx.db, orgId)).memberId;
  auth = { authorization: `Bearer ${(await seedCredential(ctx.db, orgId, { scopes: ['read', 'write'] })).rawKey}` };
  await setOwnership(ctx.db, memberId, { confirmedBalance: 100, suiCreditAccountId: '0xaccount' });
  await seedProgram(ctx.db, orgId);
});

afterAll(async () => {
  await ctx.close();
});

/** POST, then what the worker does once the chain holds the terms, so callers get a claimable voucher. */
const createVoucher = (body: Record<string, unknown>) => {
  const sent = ctx.http().post('/v1/rewards/vouchers').set(auth).send(body);
  const published = async (response: Response) => {
    if (response.body?.publishStatus !== 'PUBLISHING') return response;
    await ctx.app.get(RewardsRepository).markVoucherPublished(response.body.id, `0xterms-${response.body.id}`);
    response.body = (await ctx.http().get(`/v1/rewards/vouchers/${response.body.id}`).set(auth)).body;
    return response;
  };
  return {
    expect: (status: number) => sent.expect(status).then(published),
    then: <T>(done: (response: Response) => T) => sent.then(published).then(done),
  };
};
let useCount = 0;
/** The merchant asks and the customer signs. Returns the finalize response. */
const useVoucher = async (serialCode: string) => {
  const { body } = await ctx
    .http()
    .post('/v1/rewards/vouchers/use')
    .set(auth)
    .send({ serialCode, idempotencyKey: `use-${++useCount}` })
    .expect(201);
  return ctx.http().post('/v1/rewards/vouchers/use/finalize').send({ digest: body.digest, signature: 'customer' });
};

describe('rewards over HTTP', () => {
  it('keeps the API-key route as it was: required fields, ACTIVE and free by default, editable with the key', async () => {
    for (const body of [
      { title: 'T', discountType: 'FREE_ITEM' },
      { code: 'c', discountType: 'FREE_ITEM' },
      { code: 'c', title: 'T' },
    ]) {
      const refused = await ctx.http().post('/v1/rewards/vouchers').set(auth).send(body).expect(400);
      expect(refused.body.message).toBe('code, title, and either discountType or terms are required');
    }
    // No status: activated straight away, unlike the console route. No pointsCost: free.
    const created = await ctx
      .http()
      .post('/v1/rewards/vouchers')
      .set(auth)
      .send({ code: 'api-key', title: 'API key reward', discountType: 'FREE_ITEM' })
      .expect(201);
    expect(created.body).toMatchObject({ pointsCost: 0, status: 'DRAFT', publishStatus: 'PUBLISHING' });
    await ctx.app.get(RewardsRepository).markVoucherPublished(created.body.id, '0xterms-api-key');
    const paused = await ctx
      .http()
      .patch(`/v1/rewards/vouchers/${created.body.id}`)
      .set(auth)
      .send({ status: 'PAUSED', totalSupply: 3 })
      .expect(200);
    expect(paused.body).toMatchObject({ status: 'PAUSED', totalSupply: 3 });
  });
  it('returns 409 for concurrent duplicate creation and 400 for impossible dates or active expired rewards', async () => {
    const input = { code: 'duplicate', title: 'Duplicate', discountType: 'FREE_ITEM' };
    const responses = await Promise.all([createVoucher(input), createVoucher(input)]);
    expect(responses.map((response) => response.status).sort()).toEqual([201, 409]);
    await createVoucher({ ...input, code: 'invalid-date', startsAt: '2030-02-30T00:00:00Z' }).expect(400);
    await createVoucher({ ...input, code: 'expired', expiresAt: '2020-01-01T00:00:00Z' }).expect(400);
    const draft = await createVoucher({
      ...input,
      code: 'closing-draft',
      status: 'DRAFT',
      // A draft may close within a day, but can't be activated like that.
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    }).expect(201);
    await createVoucher({ ...input, code: 'expired-draft', status: 'DRAFT', expiresAt: '2020-01-01T00:00:00Z' }).expect(
      400,
    );
    await ctx.http().patch(`/v1/rewards/vouchers/${draft.body.id}`).set(auth).send({ status: 'ACTIVE' }).expect(400);
  });
  it('edits drafts, activates/pauses, validates merged fields and freezes claimed benefits', async () => {
    const created = await createVoucher({
      code: 'draft',
      title: 'Draft reward',
      discountType: 'PERCENTAGE',
      discountValue: '10.00',
      pointsCost: 25,
      totalSupply: 2,
      status: 'DRAFT',
    }).expect(201);
    expect(created.body).toMatchObject({ validForDays: null, perMemberLimit: null });
    const path = `/v1/rewards/vouchers/${created.body.id}`;
    // A draft's validity is still editable; it is part of the promise once publishing starts.
    expect((await ctx.http().patch(path).set(auth).send({ validForDays: 30 }).expect(200)).body.validForDays).toBe(30);
    await ctx.http().patch(path).set(auth).send({ validForDays: 0 }).expect(400);
    await ctx
      .http()
      .post(`${path}/claim`)
      .set(auth)
      .send({ organizationEndUserId: memberId, idempotencyKey: 'draft-claim' })
      .expect(400);
    const updated = await ctx.http().patch(path).set(auth).send({ title: 'New reward', status: 'ACTIVE' }).expect(200);
    expect(updated.body).toMatchObject({
      title: 'New reward',
      pointsCost: 25,
      status: 'DRAFT',
      publishStatus: 'PUBLISHING',
    });
    await ctx.http().patch(path).set(auth).send({ title: 'Too late' }).expect(409);
    await ctx.http().patch(path).set(auth).send({ validForDays: 7 }).expect(409);
    await ctx.app.get(RewardsRepository).markVoucherPublished(created.body.id, '0xterms');
    expect((await ctx.http().get(path).set(auth).expect(200)).body).toMatchObject({
      status: 'ACTIVE',
      publishStatus: 'PUBLISHED',
      suiTermsId: '0xterms',
    });
    await ctx.http().patch(path).set(auth).send({ discountValue: '101' }).expect(400);
    await ctx.http().patch(path).set(auth).send({ pointsCost: -1 }).expect(400);
    await ctx.http().patch(path).set(auth).send({ claimedCount: 0 }).expect(400);
    await ctx.http().patch(path).set(auth).send({}).expect(400);
    await ctx.http().patch('/v1/rewards/vouchers/not-a-uuid').set(auth).send({ title: 'X' }).expect(400);
    await ctx
      .http()
      .post(`${path}/claim`)
      .set(auth)
      .send({ organizationEndUserId: memberId, idempotencyKey: 'draft-claim' })
      .expect(201);
    await ctx.http().patch(path).set(auth).send({ pointsCost: 30 }).expect(409);
    await ctx.http().patch(path).set(auth).send({ expiresAt: '2030-01-01T00:00:00Z' }).expect(409);
    await ctx.http().patch(path).set(auth).send({ status: 'PAUSED' }).expect(200);
    const readonly = { authorization: `Bearer ${(await seedCredential(ctx.db, orgId, { scopes: ['read'] })).rawKey}` };
    await ctx.http().patch(path).set(readonly).send({ status: 'ACTIVE' }).expect(403);
    const other = await seedOrganization(ctx.db);
    const otherAuth = { authorization: `Bearer ${(await seedCredential(ctx.db, other.id)).rawKey}` };
    await ctx.http().patch(path).set(otherAuth).send({ title: 'Foreign' }).expect(404);
  });

  it('returns the saved claim result on retries, rejects changed payloads and never charges twice', async () => {
    const voucher = await createVoucher({
      code: 'one',
      title: 'One',
      discountType: 'FREE_ITEM',
      pointsCost: 25,
      totalSupply: 1,
    }).expect(201);
    const path = `/v1/rewards/vouchers/${voucher.body.id}/claim`;
    const body = { organizationEndUserId: memberId, idempotencyKey: 'repeat-key' };
    const first = await ctx.http().post(path).set(auth).send(body).expect(201);
    const second = await ctx.http().post(path).set(auth).send(body).expect(201);
    expect(second.body).toEqual(first.body);
    const another = await createVoucher({
      code: 'two',
      title: 'Two',
      discountType: 'FREE_ITEM',
      pointsCost: 25,
    }).expect(201);
    await ctx.http().post(`/v1/rewards/vouchers/${another.body.id}/claim`).set(auth).send(body).expect(409);
    expect(
      (await ctx.http().get(`/v1/credits/members/${memberId}/balance`).set(auth).expect(200)).body.confirmedBalance,
    ).toBe(100);
  });
  it('create -> list/get -> claim (deducting points) -> redeem the serial -> member’s vouchers', async () => {
    const created = await createVoucher({
      code: 'coffee',
      title: 'Free coffee',
      discountType: 'FREE_ITEM',
      pointsCost: 60,
      totalSupply: 2,
      perMemberLimit: 1,
    }).expect(201);
    expect(created.body).toMatchObject({
      code: 'coffee',
      pointsCost: 60,
      status: 'ACTIVE',
      claimedCount: 0,
      perMemberLimit: 1,
    });
    await createVoucher({ code: 'coffee', title: 'dup', discountType: 'FREE_ITEM' }).expect(409);

    expect((await ctx.http().get('/v1/rewards/vouchers').set(auth).expect(200)).body).toHaveLength(1);
    await ctx.http().get(`/v1/rewards/vouchers/${created.body.id}`).set(auth).expect(200);

    const claimed = await ctx
      .http()
      .post(`/v1/rewards/vouchers/${created.body.id}/claim`)
      .set(auth)
      .send({ organizationEndUserId: memberId, idempotencyKey: 'claim-1' })
      .expect(201);
    expect(claimed.body).toMatchObject({
      pointsDeducted: 0,
      pointsCost: 60,
      status: 'RESERVED',
      serialCode: expect.stringMatching(/^COFFEE-[0-9A-F]{16}$/),
    });
    expect((await ctx.http().get(`/v1/credits/members/${memberId}/balance`).set(auth).expect(200)).body).toMatchObject({
      confirmedBalance: 100,
      pendingRedemption: 60,
    });
    await ctx
      .http()
      .post('/v1/rewards/vouchers/use')
      .set(auth)
      .send({ serialCode: claimed.body.serialCode, idempotencyKey: 'too-early' })
      .expect(400);
    await ctx
      .http()
      .post('/v1/credits/redeem/finalize')
      .send({ digest: claimed.body.digest, signature: 'customer-signature' })
      .expect(201);
    const status = await ctx.http().get(`/v1/rewards/claims/${claimed.body.voucherOwnershipId}`).set(auth).expect(200);
    expect(status.body).toMatchObject({ status: 'AVAILABLE', pointsDeducted: 60 });
    expect(
      (await ctx.http().get(`/v1/credits/members/${memberId}/balance`).set(auth).expect(200)).body.confirmedBalance,
    ).toBe(40);

    // Same member again: refused by the voucher's per-member limit.
    const again = await ctx
      .http()
      .post(`/v1/rewards/vouchers/${created.body.id}/claim`)
      .set(auth)
      .send({ organizationEndUserId: memberId, idempotencyKey: 'claim-2' })
      .expect(409);
    expect(again.body.message).toMatch(/per-member limit \(1\)/);

    const prepared = await ctx
      .http()
      .post('/v1/rewards/vouchers/use')
      .set(auth)
      .send({ serialCode: claimed.body.serialCode, idempotencyKey: 'use-coffee' })
      .expect(201);
    expect(prepared.body).toMatchObject({
      status: 'AVAILABLE',
      digest: expect.any(String),
      voucherTitle: 'Free coffee',
    });
    // An API key alone changes nothing.
    expect(
      (await ctx.http().get(`/v1/rewards/claims/${claimed.body.voucherOwnershipId}`).set(auth).expect(200)).body.status,
    ).toBe('AVAILABLE');
    const redeemed = await ctx
      .http()
      .post('/v1/rewards/vouchers/use/finalize')
      .send({ digest: prepared.body.digest, signature: 'customer-signature' })
      .expect(201);
    expect(redeemed.body).toMatchObject({
      status: 'REDEEMED',
      voucherTitle: 'Free coffee',
      discountType: 'FREE_ITEM',
      blockchainDigest: prepared.body.digest,
    });
    await ctx
      .http()
      .post('/v1/rewards/vouchers/use')
      .set(auth)
      .send({ serialCode: claimed.body.serialCode, idempotencyKey: 'use-again' })
      .expect(400);
    // A retry of the settled use reports it, with nothing left to sign.
    expect(
      (
        await ctx
          .http()
          .post('/v1/rewards/vouchers/use')
          .set(auth)
          .send({ serialCode: claimed.body.serialCode, idempotencyKey: 'use-coffee' })
          .expect(201)
      ).body,
    ).toMatchObject({ status: 'REDEEMED', digest: null, transactionBytes: null });

    const mine = (await ctx.http().get(`/v1/rewards/members/${memberId}/vouchers`).set(auth).expect(200)).body;
    expect(mine).toMatchObject([{ status: 'REDEEMED', voucher: { code: 'coffee' } }]);
  });

  it('keeps an unknown or invalid-signature claim reserved and releases it only on a definitive chain failure', async () => {
    const voucher = await createVoucher({
      code: 'recover',
      title: 'Recover',
      discountType: 'FREE_ITEM',
      pointsCost: 25,
      totalSupply: 1,
    }).expect(201);
    const request = { organizationEndUserId: memberId, idempotencyKey: 'recover-claim' };
    const claim = (
      await ctx.http().post(`/v1/rewards/vouchers/${voucher.body.id}/claim`).set(auth).send(request).expect(201)
    ).body;
    ctx.adapters.enoki.executeSponsoredTransaction.mockRejectedValueOnce(new Error('invalid signature'));
    await ctx.http().post('/v1/credits/redeem/finalize').send({ digest: claim.digest, signature: 'bad' }).expect(400);
    expect(
      (await ctx.http().get(`/v1/rewards/claims/${claim.voucherOwnershipId}`).set(auth).expect(200)).body.status,
    ).toBe('RESERVED');
    expect((await ctx.http().get(`/v1/credits/members/${memberId}/balance`).set(auth).expect(200)).body).toMatchObject({
      confirmedBalance: 100,
      pendingRedemption: 25,
    });
    ctx.adapters.suiBuilder.waitForTransaction.mockRejectedValueOnce(new Error('RPC timeout'));
    await ctx
      .http()
      .post('/v1/credits/redeem/finalize')
      .send({ digest: claim.digest, signature: 'customer-signature' })
      .expect(500);
    expect(
      (await ctx.http().get(`/v1/rewards/claims/${claim.voucherOwnershipId}`).set(auth).expect(200)).body.status,
    ).toBe('RESERVED');
    ctx.adapters.suiBuilder.waitForTransaction.mockResolvedValueOnce({
      digest: claim.digest,
      status: 'failure',
      errorMessage: 'EInsufficientBalance',
      events: [],
    } as never);
    await ctx
      .http()
      .post('/v1/credits/redeem/finalize')
      .send({ digest: claim.digest, signature: 'customer-signature' })
      .expect(400);
    expect(
      (await ctx.http().get(`/v1/rewards/claims/${claim.voucherOwnershipId}`).set(auth).expect(200)).body,
    ).toMatchObject({ status: 'CANCELLED', pointsDeducted: 0 });
    expect((await ctx.http().get(`/v1/credits/members/${memberId}/balance`).set(auth).expect(200)).body).toMatchObject({
      confirmedBalance: 100,
      pendingRedemption: 0,
    });
    expect((await ctx.http().get(`/v1/rewards/vouchers/${voucher.body.id}`).set(auth).expect(200)).body).toMatchObject({
      claimedCount: 0,
      status: 'ACTIVE',
    });
    const other = await seedOrganization(ctx.db);
    await ctx
      .http()
      .get(`/v1/rewards/claims/${claim.voucherOwnershipId}`)
      .set({ authorization: `Bearer ${(await seedCredential(ctx.db, other.id)).rawKey}` })
      .expect(404);
  });

  it('replays a settled claim even if its program later becomes unavailable', async () => {
    const voucher = await createVoucher({
      code: 'settled',
      title: 'Settled',
      discountType: 'FREE_ITEM',
      pointsCost: 25,
    }).expect(201);
    const body = { organizationEndUserId: memberId, idempotencyKey: 'settled-claim' };
    const path = `/v1/rewards/vouchers/${voucher.body.id}/claim`;
    const claim = (await ctx.http().post(path).set(auth).send(body).expect(201)).body;
    await ctx
      .http()
      .post('/v1/credits/redeem/finalize')
      .send({ digest: claim.digest, signature: 'customer-signature' })
      .expect(201);
    await ctx.db
      .update(schema.programs)
      .set({ status: 'PROVISIONING' })
      .where(eq(schema.programs.organizationId, orgId));
    expect((await ctx.http().post(path).set(auth).send(body).expect(201)).body).toMatchObject({
      status: 'AVAILABLE',
      pointsDeducted: 25,
    });
  });

  it('a claim the member can’t afford is refused and changes nothing', async () => {
    const created = await createVoucher({
      code: 'big',
      title: 'Big',
      discountType: 'FIXED_AMOUNT',
      discountValue: '10.00',
      pointsCost: 500,
    }).expect(201);

    await ctx
      .http()
      .post(`/v1/rewards/vouchers/${created.body.id}/claim`)
      .set(auth)
      .send({ organizationEndUserId: memberId, idempotencyKey: 'too-big' })
      .expect(400);

    expect((await ctx.http().get(`/v1/rewards/members/${memberId}/vouchers`).set(auth).expect(200)).body).toEqual([]);
  });

  it('keeps tenants apart and validates bodies', async () => {
    const other = await seedOrganization(ctx.db);
    const otherAuth = { authorization: `Bearer ${(await seedCredential(ctx.db, other.id)).rawKey}` };
    const created = await createVoucher({
      code: 'mine',
      title: 'Mine',
      discountType: 'PERCENTAGE',
      discountValue: '10.00',
    }).expect(201);

    await ctx.http().get(`/v1/rewards/vouchers/${created.body.id}`).set(otherAuth).expect(404);
    await ctx.http().get(`/v1/rewards/members/${memberId}/vouchers`).set(otherAuth).expect(404);
    await createVoucher({ title: 'no code' }).expect(400);
    await ctx.http().post(`/v1/rewards/vouchers/${created.body.id}/claim`).set(auth).send({}).expect(400);
    await ctx.http().post('/v1/rewards/vouchers/use').set(auth).send({}).expect(400);
    await ctx.http().post(`/v1/rewards/vouchers/${created.body.id}/grant`).set(auth).send({}).expect(400);
    await ctx.http().post('/v1/rewards/vouchers/use/finalize').send({}).expect(400);
  });

  it('accepts free-form terms in place of a discount type, and refuses terms too large for the chain', async () => {
    const terms = { benefit: 'Two nights for one', fineprint: 'Weekdays only', layout: { banner: 'tet-2027' } };
    const created = await createVoucher({ code: 'hotel', title: 'Hotel', terms, pointsCost: 10 }).expect(201);
    expect(created.body).toMatchObject({ terms, discountType: null, status: 'ACTIVE', publishStatus: 'PUBLISHED' });
    await createVoucher({ code: 'neither', title: 'Neither' }).expect(400);
    await createVoucher({ code: 'array', title: 'Array', terms: ['no'] }).expect(400);
    await createVoucher({ code: 'huge', title: 'Huge', terms: { text: 'x'.repeat(9000) } }).expect(400);
  });

  it('refuses to publish for an organization with no program', async () => {
    await ctx.db.delete(schema.programs).where(eq(schema.programs.organizationId, orgId));
    await createVoucher({ code: 'no-program', title: 'No program', discountType: 'FREE_ITEM' }).expect(422);
    await createVoucher({ code: 'draft-ok', title: 'Draft', discountType: 'FREE_ITEM', status: 'DRAFT' }).expect(201);
  });

  it('a free claim and a grant both wait for the chain and spend no points', async () => {
    const free = await createVoucher({ code: 'free', title: 'Free', discountType: 'FREE_ITEM' }).expect(201);
    const claimed = await ctx
      .http()
      .post(`/v1/rewards/vouchers/${free.body.id}/claim`)
      .set(auth)
      .send({ organizationEndUserId: memberId, idempotencyKey: 'free-claim' })
      .expect(201);
    expect(claimed.body).toMatchObject({ status: 'RESERVED', pointsCost: 0, digest: null, transactionBytes: null });

    const gift = await createVoucher({ code: 'gift', title: 'Gift', discountType: 'FREE_ITEM', pointsCost: 99 }).expect(
      201,
    );
    const path = `/v1/rewards/vouchers/${gift.body.id}/grant`;
    const request = { organizationEndUserId: memberId, idempotencyKey: 'grant-1' };
    const granted = await ctx.http().post(path).set(auth).send(request).expect(201);
    expect(granted.body).toMatchObject({ status: 'RESERVED', pointsCost: 0, pointsDeducted: 0, transactionId: null });
    expect((await ctx.http().post(path).set(auth).send(request).expect(201)).body).toEqual(granted.body);

    expect(
      (await ctx.db.select().from(schema.operations)).filter((o) => o.commandType === 'VOUCHER_GRANT'),
    ).toHaveLength(2);
    expect((await ctx.http().get(`/v1/credits/members/${memberId}/balance`).set(auth).expect(200)).body).toMatchObject({
      confirmedBalance: 100,
      pendingRedemption: 0,
    });
    const readonly = { authorization: `Bearer ${(await seedCredential(ctx.db, orgId, { scopes: ['read'] })).rawKey}` };
    await ctx.http().post(path).set(readonly).send(request).expect(403);
  });

  it('removed the route that let an API key mark a voucher used', async () => {
    await ctx.http().post('/v1/rewards/vouchers/redeem').set(auth).send({ serialCode: 'ANY' }).expect(404);
  });

  it('a voucher use needs the customer: finalize is public, and a failed verdict leaves it available', async () => {
    const voucher = await createVoucher({
      code: 'use',
      title: 'Use',
      discountType: 'FREE_ITEM',
      pointsCost: 25,
    }).expect(201);
    const { body: claim } = await ctx
      .http()
      .post(`/v1/rewards/vouchers/${voucher.body.id}/claim`)
      .set(auth)
      .send({ organizationEndUserId: memberId, idempotencyKey: 'use-claim' })
      .expect(201);
    await ctx
      .http()
      .post('/v1/credits/redeem/finalize')
      .send({ digest: claim.digest, signature: 'customer-signature' })
      .expect(201);

    const refundPath = `/v1/credits/transactions/${claim.transactionId}/reverse`;
    const prepared = await ctx
      .http()
      .post('/v1/rewards/vouchers/use')
      .set(auth)
      .send({ serialCode: claim.serialCode, idempotencyKey: 'use-1' })
      .expect(201);
    expect(ctx.adapters.suiBuilder.buildUseVoucherTransactionKind).toHaveBeenCalled();
    // A signed use could still land, so the refund waits.
    await ctx.http().post(refundPath).set(auth).send({ idempotencyKey: 'refund', reason: 'Too soon' }).expect(409);

    ctx.adapters.suiBuilder.waitForTransaction.mockResolvedValueOnce({
      digest: prepared.body.digest,
      status: 'failure',
      errorMessage: 'EVoucherNotActive',
      events: [],
    } as never);
    await ctx
      .http()
      .post('/v1/rewards/vouchers/use/finalize')
      .send({ digest: prepared.body.digest, signature: 'customer-signature' })
      .expect(400);
    expect(
      (await ctx.http().get(`/v1/rewards/claims/${claim.voucherOwnershipId}`).set(auth).expect(200)).body.status,
    ).toBe('AVAILABLE');

    // The failed use no longer blocks the refund, which then asks the chain to cancel the voucher.
    await ctx.http().post(refundPath).set(auth).send({ idempotencyKey: 'refund', reason: 'After failure' }).expect(201);
    const reversal = (await ctx.db.select().from(schema.operations)).find(
      (o) => o.commandType === 'CREDIT_REVERSAL_CHAIN_SUBMIT',
    );
    expect(reversal?.payload).toMatchObject({ voucherAction: 'CANCEL' });
  });
});

describe('cancelling what waits for the customer’s signature (role gaps)', () => {
  const claimPaid = async (idempotencyKey: string) => {
    const created = await createVoucher({
      code: `tea${idempotencyKey.replace(/[^a-z0-9]/gi, '')}`,
      title: 'Free tea',
      discountType: 'FREE_ITEM',
      pointsCost: 40,
      totalSupply: 1,
    }).expect(201);
    const claimed = await ctx
      .http()
      .post(`/v1/rewards/vouchers/${created.body.id}/claim`)
      .set(auth)
      .send({ organizationEndUserId: memberId, idempotencyKey })
      .expect(201);
    return { voucherId: created.body.id as string, claim: claimed.body };
  };
  const balance = async () =>
    (await ctx.http().get(`/v1/credits/members/${memberId}/balance`).set(auth).expect(200)).body;

  it('cancels a paid claim before it is signed: points free, the copy cancelled, the unit back in stock', async () => {
    const { voucherId, claim } = await claimPaid('claim-cancel');
    expect(await balance()).toMatchObject({ pendingRedemption: 40 });
    const cancelled = await ctx.http().post(`/v1/credits/redeem/${claim.transactionId}/cancel`).set(auth).expect(200);
    expect(cancelled.body).toMatchObject({ status: 'FAILED', failureCode: 'CANCELLED' });
    expect(await balance()).toMatchObject({ confirmedBalance: 100, pendingRedemption: 0 });
    expect(
      (await ctx.http().get(`/v1/rewards/claims/${claim.voucherOwnershipId}`).set(auth).expect(200)).body.status,
    ).toBe('CANCELLED');
    expect((await ctx.http().get(`/v1/rewards/vouchers/${voucherId}`).set(auth).expect(200)).body.claimedCount).toBe(0);
    await ctx
      .http()
      .post('/v1/credits/redeem/finalize')
      .send({ digest: claim.digest, signature: 'customer-signature' })
      .expect(404);
  });

  it('cancels a prepared voucher use: the voucher can be used again at once; a signed one cannot be cancelled', async () => {
    const { claim } = await claimPaid('claim-use');
    await ctx
      .http()
      .post('/v1/credits/redeem/finalize')
      .send({ digest: claim.digest, signature: 'customer-signature' })
      .expect(201);
    const prepare = (idempotencyKey: string) =>
      ctx.http().post('/v1/rewards/vouchers/use').set(auth).send({ serialCode: claim.serialCode, idempotencyKey });
    const cancelUse = (idempotencyKey: string) =>
      ctx.http().post('/v1/rewards/vouchers/use/cancel').set(auth).send({ idempotencyKey });
    const first = (await prepare('use-cancel-1').expect(201)).body;
    expect((await cancelUse('use-cancel-1').expect(200)).body).toEqual({
      idempotencyKey: 'use-cancel-1',
      status: 'CANCELLED',
    });
    await cancelUse('use-cancel-1').expect(200);
    await ctx
      .http()
      .post('/v1/rewards/vouchers/use/finalize')
      .send({ digest: first.digest, signature: 'customer-signature' })
      .expect(404);
    const second = (await prepare('use-cancel-2').expect(201)).body;
    await ctx
      .http()
      .post('/v1/rewards/vouchers/use/finalize')
      .send({ digest: second.digest, signature: 'customer-signature' })
      .expect(201);
    await cancelUse('use-cancel-2').expect(409);
    await cancelUse('never-prepared').expect(404);
  });
});

describe('several vouchers with one signature over HTTP (OCT-218)', () => {
  let issuedCount = 0;
  /** Each sponsored transaction gets its own digest, as on the chain. */
  beforeEach(() => {
    let sponsored = 0;
    ctx.adapters.enoki.createSponsoredTransaction.mockImplementation(async () => ({
      bytes: 'sponsored-bytes',
      digest: `SPONSORED-${++sponsored}`,
    }));
  });
  afterEach(() => {
    ctx.adapters.enoki.createSponsoredTransaction.mockImplementation(async () => ({
      bytes: 'sponsored-bytes',
      digest: 'SPONSORED-DIGEST',
    }));
  });
  /** A voucher the customer owns and can use. */
  const issue = async () => {
    const voucher = await createVoucher({
      code: `order-${++issuedCount}`,
      title: `Order ${issuedCount}`,
      discountType: 'FREE_ITEM',
      pointsCost: 10,
    }).expect(201);
    const { body: claim } = await ctx
      .http()
      .post(`/v1/rewards/vouchers/${voucher.body.id}/claim`)
      .set(auth)
      .send({ organizationEndUserId: memberId, idempotencyKey: `order-claim-${issuedCount}` })
      .expect(201);
    await ctx
      .http()
      .post('/v1/credits/redeem/finalize')
      .send({ digest: claim.digest, signature: 'customer-signature' })
      .expect(201);
    return claim as { voucherOwnershipId: string; serialCode: string };
  };
  const statusOf = async (claim: { voucherOwnershipId: string }) =>
    (await ctx.http().get(`/v1/rewards/claims/${claim.voucherOwnershipId}`).set(auth).expect(200)).body.status;

  it('uses three vouchers with one signature and announces each with the shared digest and order', async () => {
    const claims = [await issue(), await issue(), await issue()];
    await ctx.db
      .insert(schema.webhookEndpoints)
      .values({ organizationId: orgId, url: 'https://example.com/hook', secret: 'test-secret' });
    const build = ctx.adapters.suiBuilder.buildUseVoucherTransactionKind;
    build.mockClear();
    const prepared = await ctx
      .http()
      .post('/v1/rewards/vouchers/use')
      .set(auth)
      .send({ serialCodes: claims.map((c) => c.serialCode), idempotencyKey: 'order-1', orderReference: 'ORDER-1' })
      .expect(201);
    expect(prepared.body).toEqual({
      vouchers: [...claims]
        .sort((a, b) => a.serialCode.localeCompare(b.serialCode))
        .map((c) => expect.objectContaining({ voucherOwnershipId: c.voucherOwnershipId, status: 'AVAILABLE' })),
      digest: expect.any(String),
      transactionBytes: expect.any(String),
      orderReference: 'ORDER-1',
    });
    expect(build).toHaveBeenCalledTimes(1);
    expect((build.mock.calls[0] as unknown as [{ uses: unknown[] }])[0].uses).toHaveLength(3);

    const redeemed = await ctx
      .http()
      .post('/v1/rewards/vouchers/use/finalize')
      .send({ digest: prepared.body.digest, signature: 'customer-signature' })
      .expect(201);
    expect(redeemed.body).toMatchObject({ blockchainDigest: prepared.body.digest, orderReference: 'ORDER-1' });
    expect(redeemed.body.vouchers).toHaveLength(3);
    for (const claim of claims) expect(await statusOf(claim)).toBe('REDEEMED');

    const events = (await ctx.db.select().from(schema.organizationEvents)).filter((e) => e.type === 'voucher.redeemed');
    expect(events).toHaveLength(3);
    for (const event of events)
      expect(event.payload).toMatchObject({ blockchainDigest: prepared.body.digest, orderReference: 'ORDER-1' });
  });

  it('a transaction that fails on-chain leaves all of them available', async () => {
    const claims = [await issue(), await issue(), await issue()];
    const prepared = await ctx
      .http()
      .post('/v1/rewards/vouchers/use')
      .set(auth)
      .send({ serialCodes: claims.map((c) => c.serialCode), idempotencyKey: 'order-2' })
      .expect(201);
    ctx.adapters.suiBuilder.waitForTransaction.mockResolvedValueOnce({
      digest: prepared.body.digest,
      status: 'failure',
      errorMessage: 'EVoucherExpired',
      events: [],
    } as never);
    await ctx
      .http()
      .post('/v1/rewards/vouchers/use/finalize')
      .send({ digest: prepared.body.digest, signature: 'customer-signature' })
      .expect(400);
    for (const claim of claims) expect(await statusOf(claim)).toBe('AVAILABLE');
    // Free again: a new use of the same vouchers can be prepared at once.
    await ctx
      .http()
      .post('/v1/rewards/vouchers/use')
      .set(auth)
      .send({ serialCodes: claims.map((c) => c.serialCode), idempotencyKey: 'order-2-again' })
      .expect(201);
  });

  it('refuses the whole set when one voucher was already used, naming it', async () => {
    const [fresh, spent] = [await issue(), await issue()];
    await useVoucher(spent.serialCode).then((r) => expect(r.status).toBe(201));
    const refused = await ctx
      .http()
      .post('/v1/rewards/vouchers/use')
      .set(auth)
      .send({ serialCodes: [fresh.serialCode, spent.serialCode], idempotencyKey: 'order-3' })
      .expect(400);
    expect(refused.body.message).toContain(spent.serialCode);
    expect(
      (
        await ctx
          .http()
          .post('/v1/rewards/vouchers/use')
          .set(auth)
          .send({ serialCode: 'X', serialCodes: ['Y'], idempotencyKey: 'k' })
      ).status,
    ).toBe(400);
  });
});

/** What an Owner does from the console (covered in console-webhooks-refund-policy): no API key publishes a policy. */
const setRefundPolicy = (settings: VoucherRefundPolicy, reason = 'Merchant refund terms') =>
  ctx.app.get(RefundPolicyService).publish(orgId, randomUUID(), { ...settings, reason }, async () => undefined);

describe('voucher refund policy over HTTP', () => {
  const settings: VoucherRefundPolicy = {
    allowUnused: true,
    allowExpired: false,
    allowRedeemed: false,
    restockUnused: true,
    refundWindowDays: null,
  };

  it.each([
    ['REDEEMED', true],
    ['REDEEMED', false],
    ['EXPIRED', true],
    ['EXPIRED', false],
    ['AVAILABLE_PAST_EXPIRY', true],
    ['AVAILABLE_PAST_EXPIRY', false],
  ] as const)(
    'lets a write key refund a %s coupon only when the policy allows it (allowed: %s), rolling back a refusal',
    async (state, allowed) => {
      // The coupon keeps the terms in force when it was claimed, so the policy is set first.
      await setRefundPolicy({ ...settings, allowExpired: allowed, allowRedeemed: allowed });
      const writer = await seedCredential(ctx.db, orgId, { scopes: ['read', 'write'] });
      const write = { authorization: `Bearer ${writer.rawKey}` };
      const voucher = await createVoucher({
        code: 'SERVICE-RECOVERY',
        title: 'Service recovery',
        discountType: 'FREE_ITEM',
        pointsCost: 25,
        totalSupply: 1,
      }).expect(201);
      const { body: claim } = await ctx
        .http()
        .post(`/v1/rewards/vouchers/${voucher.body.id}/claim`)
        .set(auth)
        .send({ organizationEndUserId: memberId, idempotencyKey: 'refund-claim' })
        .expect(201);
      await ctx
        .http()
        .post('/v1/credits/redeem/finalize')
        .send({ digest: claim.digest, signature: 'customer-signature' })
        .expect(201);
      if (state === 'REDEEMED') {
        expect((await useVoucher(claim.serialCode)).status).toBe(201);
      } else {
        await ctx.db
          .update(schema.voucherOwnerships)
          .set({
            status: state === 'EXPIRED' ? 'EXPIRED' : 'AVAILABLE',
            expiresAt: new Date(Date.now() - 1000),
          })
          .where(eq(schema.voucherOwnerships.id, claim.voucherOwnershipId));
      }
      const reversePath = `/v1/credits/transactions/${claim.transactionId}/reverse`;
      const input = { idempotencyKey: 'service-recovery', reason: 'Service recovery' };
      const foreignOrg = await seedOrganization(ctx.db);
      const foreign = { authorization: `Bearer ${(await seedCredential(ctx.db, foreignOrg.id)).rawKey}` };
      await ctx.http().post(reversePath).set(foreign).send(input).expect(404);

      if (!allowed) {
        const denied = await ctx.http().post(reversePath).set(write).send(input).expect(409);
        expect(denied.body.message).toMatch(
          state === 'REDEEMED' ? /Redeemed coupon refunds/ : /Expired coupon refunds/,
        );
        const original = await ctx.db.query.loyaltyTransactions.findFirst({
          where: eq(schema.loyaltyTransactions.id, claim.transactionId),
        });
        expect(original?.status).toBe('CONFIRMED');
        expect(
          await ctx.db
            .select()
            .from(schema.loyaltyTransactions)
            .where(eq(schema.loyaltyTransactions.transactionType, 'REVERSAL')),
        ).toEqual([]);
        expect(
          (await ctx.http().get(`/v1/credits/members/${memberId}/balance`).set(auth).expect(200)).body.confirmedBalance,
        ).toBe(75);
        return;
      }

      const result = await ctx.http().post(reversePath).set(write).send(input).expect(201);
      expect(result.body.newBalance).toBe(100);
      const reversal = await ctx.db.query.loyaltyTransactions.findFirst({
        where: eq(schema.loyaltyTransactions.id, result.body.reversalTransactionId),
      });
      expect(reversal?.metadata).toMatchObject({
        voucherRefund: { refundedByCredentialId: writer.credential.id },
      });
      expect((await ctx.http().post(reversePath).set(write).send(input).expect(201)).body.reversalTransactionId).toBe(
        result.body.reversalTransactionId,
      );
      const coupon = await ctx.db.query.voucherOwnerships.findFirst({
        where: eq(schema.voucherOwnerships.id, claim.voucherOwnershipId),
      });
      expect(coupon?.status).toBe(state === 'REDEEMED' ? 'REDEEMED' : 'EXPIRED');
      expect(
        (await ctx.http().get(`/v1/rewards/vouchers/${voucher.body.id}`).set(auth).expect(200)).body,
      ).toMatchObject({ claimedCount: 1, status: 'DEPLETED' });
    },
  );

  it('allows a write-scoped credential to cancel an unused coupon without restocking when configured', async () => {
    await setRefundPolicy(
      { ...settings, restockUnused: false, refundWindowDays: 1 },
      'Each claim consumes a limited campaign allocation',
    );
    const voucher = await createVoucher({
      code: 'NO-RESTOCK',
      title: 'Limited allocation',
      discountType: 'FREE_ITEM',
      pointsCost: 25,
      totalSupply: 1,
    }).expect(201);
    const { body: claim } = await ctx
      .http()
      .post(`/v1/rewards/vouchers/${voucher.body.id}/claim`)
      .set(auth)
      .send({ organizationEndUserId: memberId, idempotencyKey: 'no-restock-claim' })
      .expect(201);
    await ctx
      .http()
      .post('/v1/credits/redeem/finalize')
      .send({ digest: claim.digest, signature: 'customer-signature' })
      .expect(201);
    const reversal = await ctx
      .http()
      .post(`/v1/credits/transactions/${claim.transactionId}/reverse`)
      .set(auth)
      .send({ idempotencyKey: 'no-restock-refund', reason: 'Customer cancellation' })
      .expect(201);
    expect(reversal.body.newBalance).toBe(100);
    expect(
      (await ctx.http().get(`/v1/rewards/claims/${claim.voucherOwnershipId}`).set(auth).expect(200)).body.status,
    ).toBe('CANCELLED');
    expect((await ctx.http().get(`/v1/rewards/vouchers/${voucher.body.id}`).set(auth).expect(200)).body).toMatchObject({
      claimedCount: 1,
      status: 'DEPLETED',
    });
  });

  const request = { ...settings, allowExpired: true, refundWindowDays: 30 };
  const path = '/v1/rewards/refund-policy';

  it('reads the policy and its history with a read key, scoped to the key’s organization; no key publishes', async () => {
    const reader = { authorization: `Bearer ${(await seedCredential(ctx.db, orgId, { scopes: ['read'] })).rawKey}` };
    expect((await ctx.http().get(path).set(reader).expect(200)).body).toMatchObject({
      ...DEFAULT_VOUCHER_REFUND_POLICY,
      createdByUserId: null,
      createdByCredentialId: null,
    });
    // Publishing is the Owner's, from the console: the API-key route is gone, for every key.
    await ctx
      .http()
      .put(path)
      .set(auth)
      .send({ ...request, reason: 'With a key' })
      .expect(404);

    for (const reason of ['Version 1', 'Version 2', 'Version 3']) await setRefundPolicy(request, reason);
    expect((await ctx.http().get(path).set(reader).expect(200)).body).toMatchObject({
      version: 3,
      allowExpired: true,
      reason: 'Version 3',
      createdByUserId: expect.any(String),
      createdByCredentialId: null,
    });
    const history = (await ctx.http().get(`${path}/history`).set(reader).expect(200)).body;
    expect(history.map((r: { version: number }) => r.version)).toEqual([3, 2, 1]);
    const firstPage = await ctx.http().get(`${path}/history?limit=2`).set(reader).expect(200);
    expect(firstPage.body.map((row: { version: number }) => row.version)).toEqual([3, 2]);
    const secondPage = await ctx.http().get(`${path}/history?limit=2&beforeVersion=2`).set(reader).expect(200);
    expect(secondPage.body.map((row: { version: number }) => row.version)).toEqual([1]);
    for (const query of [
      'limit=0',
      'limit=101',
      'limit=1.5',
      'beforeVersion=0',
      'beforeVersion=2147483648',
      'beforeVersion=no',
    ]) {
      await ctx.http().get(`${path}/history?${query}`).set(reader).expect(400);
    }

    const other = await seedOrganization(ctx.db);
    const foreign = { authorization: `Bearer ${(await seedCredential(ctx.db, other.id)).rawKey}` };
    expect((await ctx.http().get(path).set(foreign).expect(200)).body.version).toBe(0);
    expect((await ctx.http().get(`${path}/history`).set(foreign).expect(200)).body).toEqual([]);
    await ctx.http().get(path).expect(401);
  });

  it('exposes the claimed snapshot on claim and member reads', async () => {
    await setRefundPolicy(request);
    const voucher = await createVoucher({ code: 'SNAPSHOT', title: 'Snapshot', discountType: 'FREE_ITEM' }).expect(201);
    const claim = await ctx
      .http()
      .post(`/v1/rewards/vouchers/${voucher.body.id}/claim`)
      .set(auth)
      .send({ organizationEndUserId: memberId, idempotencyKey: 'snapshot' })
      .expect(201);
    expect(claim.body.refundPolicy).toMatchObject({ version: 1, allowExpired: true, refundWindowDays: 30 });
    const owned = await ctx.http().get(`/v1/rewards/members/${memberId}/vouchers`).set(auth).expect(200);
    expect(owned.body[0].refundPolicy).toEqual(claim.body.refundPolicy);
  });
});
