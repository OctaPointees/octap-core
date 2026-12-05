import { randomUUID } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { VoucherRefundPolicy } from '@octap/contracts';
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

/** OCT-263: a used voucher's benefit given back as a new voucher of the same kind. */
let ctx: Awaited<ReturnType<typeof createTestApp>>;
let orgId: string;
let memberId: string;
let writerId: string;
let auth: { authorization: string };

beforeAll(async () => {
  ctx = await createTestApp();
});

beforeEach(async () => {
  await resetDb(ctx.db);
  orgId = (await seedOrganization(ctx.db)).id;
  memberId = (await seedMember(ctx.db, orgId)).memberId;
  const writer = await seedCredential(ctx.db, orgId, { scopes: ['read', 'write'] });
  writerId = writer.credential.id;
  auth = { authorization: `Bearer ${writer.rawKey}` };
  await setOwnership(ctx.db, memberId, { confirmedBalance: 100, suiCreditAccountId: '0xaccount' });
  await seedProgram(ctx.db, orgId);
  // Each sponsored transaction gets its own digest, as on the chain.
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

afterAll(async () => {
  await ctx.close();
});

const repo = () => ctx.app.get(RewardsRepository);

const refundPolicy = (settings: Partial<VoucherRefundPolicy>) =>
  ctx.app.get(RefundPolicyService).publish(
    orgId,
    randomUUID(),
    {
      allowUnused: true,
      allowExpired: false,
      allowRedeemed: false,
      restockUnused: true,
      refundWindowDays: null,
      ...settings,
      reason: 'Merchant refund terms',
    },
    async () => undefined,
  );

/** A published voucher, as the worker leaves it once the chain holds its terms. */
async function voucher(body: Record<string, unknown> = {}) {
  const { body: created } = await ctx
    .http()
    .post('/v1/rewards/vouchers')
    .set(auth)
    .send({ code: `EXAM-${randomUUID().slice(0, 8)}`, title: 'Exam voucher', discountType: 'FREE_ITEM', ...body })
    .expect(201);
  await repo().markVoucherPublished(created.id, `0xterms-${created.id}`);
  return created as { id: string };
}

let keys = 0;
/** Claims with points (confirmed by the customer's signature) and returns the claim. */
async function paidClaim(voucherId: string) {
  const { body: claim } = await ctx
    .http()
    .post(`/v1/rewards/vouchers/${voucherId}/claim`)
    .set(auth)
    .send({ organizationEndUserId: memberId, idempotencyKey: `claim-${++keys}` })
    .expect(201);
  await ctx
    .http()
    .post('/v1/credits/redeem/finalize')
    .send({ digest: claim.digest, signature: 'customer' })
    .expect(201);
  return claim as { voucherOwnershipId: string; serialCode: string; transactionId: string };
}

/** The customer uses it: the merchant prepares, the customer signs. */
async function use(serialCode: string) {
  const { body } = await ctx
    .http()
    .post('/v1/rewards/vouchers/use')
    .set(auth)
    .send({ serialCode, idempotencyKey: `use-${++keys}` })
    .expect(201);
  await ctx
    .http()
    .post('/v1/rewards/vouchers/use/finalize')
    .send({ digest: body.digest, signature: 'customer' })
    .expect(201);
}

const reissue = (ownershipId: string, body: Record<string, unknown> = {}) =>
  ctx
    .http()
    .post(`/v1/rewards/claims/${ownershipId}/reissue`)
    .set(auth)
    .send({ idempotencyKey: `reissue-${++keys}`, reason: 'Booking B-42 cancelled 5 days ahead', ...body });

const ownerships = () => ctx.db.select().from(schema.voucherOwnerships);
const balance = async () => {
  const { body } = await ctx.http().get(`/v1/credits/members/${memberId}/balance`).set(auth).expect(200);
  return { confirmedBalance: body.confirmedBalance, pendingRedemption: body.pendingRedemption };
};
const catalog = async (id: string) =>
  (await ctx.http().get(`/v1/rewards/vouchers/${id}`).set(auth).expect(200)).body as {
    claimedCount: number;
    status: string;
  };

describe('reissuing a used voucher (OCT-263)', () => {
  it('gives one new voucher for a used one, without points, stock or the per-member limit', async () => {
    const exam = await voucher({ pointsCost: 25, totalSupply: 1, perMemberLimit: 1 });
    const used = await paidClaim(exam.id);
    await use(used.serialCode);
    // The only unit is taken: a new claim would be refused, a reissue isn't.
    const before = await balance();

    const request = { idempotencyKey: 'reissue-b42', reason: '  Booking B-42 cancelled 5 days ahead  ' };
    const first = await reissue(used.voucherOwnershipId, request).expect(201);
    expect(first.body).toMatchObject({
      voucherId: exam.id,
      organizationEndUserId: memberId,
      status: 'RESERVED',
      pointsCost: 0,
      pointsDeducted: 0,
      transactionId: null,
      reissuedFromOwnershipId: used.voucherOwnershipId,
    });
    expect(first.body.serialCode).not.toBe(used.serialCode);
    // The same key answers the same voucher.
    expect((await reissue(used.voucherOwnershipId, request).expect(201)).body).toEqual(first.body);
    // The same key for another reason is another request.
    await reissue(used.voucherOwnershipId, { ...request, reason: 'Something else' }).expect(409);
    // Once per used voucher.
    const again = await reissue(used.voucherOwnershipId).expect(409);
    expect(again.body.message).toMatch(/already reissued as/);

    expect(await balance()).toEqual(before);
    expect(await catalog(exam.id)).toMatchObject({ claimedCount: 1, status: 'DEPLETED' });
    const [row] = await ctx.db
      .select()
      .from(schema.voucherOwnerships)
      .where(eq(schema.voucherOwnerships.id, first.body.voucherOwnershipId));
    expect(row).toMatchObject({
      reissuedFromOwnershipId: used.voucherOwnershipId,
      reissueReason: 'Booking B-42 cancelled 5 days ahead',
    });
    const [usedRow] = await ctx.db
      .select()
      .from(schema.voucherOwnerships)
      .where(eq(schema.voucherOwnerships.id, used.voucherOwnershipId));
    expect(usedRow.status).toBe('REDEEMED');
    const commands = await ctx.db
      .select()
      .from(schema.operations)
      .where(and(eq(schema.operations.tenantId, orgId), eq(schema.operations.idempotencyKey, 'reissue-b42')));
    expect(commands).toMatchObject([{ commandType: 'VOUCHER_GRANT', status: 'PENDING' }]);

    const audit = await ctx.db.select().from(schema.auditLog).where(eq(schema.auditLog.action, 'voucher.reissued'));
    expect(audit).toMatchObject([
      {
        organizationId: orgId,
        actorType: 'CREDENTIAL',
        actorId: writerId,
        targetType: 'voucher_ownership',
        targetId: first.body.voucherOwnershipId,
        changes: { reissuedFromOwnershipId: used.voucherOwnershipId, voucherId: exam.id },
      },
    ]);

    // The chain records it: `voucher.granted` names the used voucher.
    await repo().confirmVoucherGrant({
      voucherOwnershipId: first.body.voucherOwnershipId,
      digest: 'reissue-digest',
      issuedAt: new Date(),
    });
    const [granted] = await ctx.db
      .select()
      .from(schema.organizationEvents)
      .where(eq(schema.organizationEvents.type, 'voucher.granted'));
    expect(granted.payload).toMatchObject({
      voucherOwnershipId: first.body.voucherOwnershipId,
      status: 'AVAILABLE',
      reissuedFromOwnershipId: used.voucherOwnershipId,
    });
    const listed = (await ctx.http().get(`/v1/rewards/members/${memberId}/vouchers`).set(auth).expect(200))
      .body as Array<{
      id: string;
      reissuedFromOwnershipId: string | null;
    }>;
    expect(Object.fromEntries(listed.map((o) => [o.id, o.reissuedFromOwnershipId]))).toEqual({
      [used.voucherOwnershipId]: null,
      [first.body.voucherOwnershipId]: used.voucherOwnershipId,
    });

    // The new voucher works like any other, and is never reissued in turn.
    await use(first.body.serialCode);
    const chained = await reissue(first.body.voucherOwnershipId).expect(409);
    expect(chained.body.message).toBe('A reissued voucher cannot be reissued again');
  });

  it('refuses a voucher that is not used, and changes nothing', async () => {
    const exam = await voucher({ pointsCost: 25 });
    const unused = await paidClaim(exam.id);
    const refused = await reissue(unused.voucherOwnershipId).expect(409);
    expect(refused.body.message).toBe('Only a used voucher can be reissued (current status: AVAILABLE)');

    await ctx.db
      .update(schema.voucherOwnerships)
      .set({ status: 'EXPIRED', expiresAt: new Date(Date.now() - 1000) })
      .where(eq(schema.voucherOwnerships.id, unused.voucherOwnershipId));
    await reissue(unused.voucherOwnershipId).expect(409);

    expect(await ownerships()).toHaveLength(1);
    expect(await ctx.db.select().from(schema.auditLog).where(eq(schema.auditLog.action, 'voucher.reissued'))).toEqual(
      [],
    );
    expect(await catalog(exam.id)).toMatchObject({ claimedCount: 1 });
  });

  it('validates the request, and keeps another organization and a read key out', async () => {
    const exam = await voucher();
    const { body: free } = await ctx
      .http()
      .post(`/v1/rewards/vouchers/${exam.id}/grant`)
      .set(auth)
      .send({ organizationEndUserId: memberId, idempotencyKey: 'gift' })
      .expect(201);
    await reissue(free.voucherOwnershipId, { reason: undefined }).expect(400);
    await reissue(free.voucherOwnershipId, { reason: '   ' }).expect(400);
    await reissue(free.voucherOwnershipId, { reason: 'x'.repeat(501) }).expect(400);
    await reissue(free.voucherOwnershipId, { idempotencyKey: 'bad key!' }).expect(400);
    await ctx.http().post('/v1/rewards/claims/not-a-uuid/reissue').set(auth).send({}).expect(400);
    await reissue(randomUUID()).expect(404);

    const foreign = await seedOrganization(ctx.db);
    const foreignKey = { authorization: `Bearer ${(await seedCredential(ctx.db, foreign.id)).rawKey}` };
    await ctx
      .http()
      .post(`/v1/rewards/claims/${free.voucherOwnershipId}/reissue`)
      .set(foreignKey)
      .send({ idempotencyKey: 'foreign', reason: 'Not theirs' })
      .expect(404);
    const reader = { authorization: `Bearer ${(await seedCredential(ctx.db, orgId, { scopes: ['read'] })).rawKey}` };
    await ctx
      .http()
      .post(`/v1/rewards/claims/${free.voucherOwnershipId}/reissue`)
      .set(reader)
      .send({ idempotencyKey: 'reader', reason: 'Read only' })
      .expect(403);
  });

  it('reissues a used free voucher too, from a paused catalog: there were no points to refund', async () => {
    const exam = await voucher({ pointsCost: 40 });
    const { body: gift } = await ctx
      .http()
      .post(`/v1/rewards/vouchers/${exam.id}/grant`)
      .set(auth)
      .send({ organizationEndUserId: memberId, idempotencyKey: 'gift' })
      .expect(201);
    await repo().confirmVoucherGrant({
      voucherOwnershipId: gift.voucherOwnershipId,
      digest: 'gift',
      issuedAt: new Date(),
    });
    await use(gift.serialCode);
    // Pausing the catalog stops new claims, not a reissue.
    await ctx.http().patch(`/v1/rewards/vouchers/${exam.id}`).set(auth).send({ status: 'PAUSED' }).expect(200);
    expect((await reissue(gift.voucherOwnershipId).expect(201)).body).toMatchObject({
      pointsCost: 0,
      reissuedFromOwnershipId: gift.voucherOwnershipId,
    });
  });

  it('compensates once: a refunded voucher is not reissued, and a reissued one is not refunded', async () => {
    await refundPolicy({ allowRedeemed: true });
    const exam = await voucher({ pointsCost: 25 });
    const refunded = await paidClaim(exam.id);
    await use(refunded.serialCode);
    await ctx
      .http()
      .post(`/v1/credits/transactions/${refunded.transactionId}/reverse`)
      .set(auth)
      .send({ idempotencyKey: 'refund-1', reason: 'Booking cancelled' })
      .expect(201);
    const notAgain = await reissue(refunded.voucherOwnershipId).expect(409);
    expect(notAgain.body.message).toBe("This voucher's points were refunded, so it cannot be reissued");

    const reissued = await paidClaim(exam.id);
    await use(reissued.serialCode);
    const { body: replacement } = await reissue(reissued.voucherOwnershipId).expect(201);
    const refusal = await ctx
      .http()
      .post(`/v1/credits/transactions/${reissued.transactionId}/reverse`)
      .set(auth)
      .send({ idempotencyKey: 'refund-2', reason: 'Booking cancelled' })
      .expect(409);
    expect(refusal.body.message).toContain(`it was reissued as ${replacement.serialCode}`);
  });

  it('lets exactly one of a concurrent refund and reissue of the same voucher win, whichever comes first', async () => {
    await refundPolicy({ allowRedeemed: true });
    const exam = await voucher({ pointsCost: 10 });
    const wait = (ms: number) => new Promise((done) => setTimeout(done, ms));
    // Even rounds start the refund first, odd ones the reissue: both orders meet the voucher's lock.
    for (let round = 0; round < 6; round++) {
      const used = await paidClaim(exam.id);
      await use(used.serialCode);
      const refund = async () => {
        if (round % 2) await wait(150);
        return ctx
          .http()
          .post(`/v1/credits/transactions/${used.transactionId}/reverse`)
          .set(auth)
          .send({ idempotencyKey: `race-refund-${round}`, reason: 'Booking cancelled' });
      };
      const give = async () => {
        if (!(round % 2)) await wait(150);
        return reissue(used.voucherOwnershipId);
      };
      const [refunded, given] = await Promise.all([refund(), give()]);
      expect([refunded.status, given.status].sort()).toEqual([201, 409]);
    }
  });

  it('a reissue the chain refuses is cancelled, returns no stock, and can be tried again', async () => {
    const exam = await voucher({ pointsCost: 25, totalSupply: 2 });
    const used = await paidClaim(exam.id);
    await use(used.serialCode);
    const { body: failed } = await reissue(used.voucherOwnershipId).expect(201);
    await repo().failVoucherGrant(failed.voucherOwnershipId);
    expect(await catalog(exam.id)).toMatchObject({ claimedCount: 1, status: 'ACTIVE' });
    const [cancelled] = await ctx.db
      .select()
      .from(schema.voucherOwnerships)
      .where(eq(schema.voucherOwnerships.id, failed.voucherOwnershipId));
    expect(cancelled.status).toBe('CANCELLED');
    expect((await reissue(used.voucherOwnershipId).expect(201)).body.reissuedFromOwnershipId).toBe(
      used.voucherOwnershipId,
    );
  });

  it('refuses when the voucher expires too soon for the chain to issue a new one', async () => {
    const exam = await voucher({ pointsCost: 25 });
    const used = await paidClaim(exam.id);
    await use(used.serialCode);
    await ctx.db
      .update(schema.vouchers)
      .set({ expiresAt: new Date(Date.now() + 60 * 60 * 1000) })
      .where(eq(schema.vouchers.id, exam.id));
    const refused = await reissue(used.voucherOwnershipId).expect(400);
    expect(refused.body.message).toBe('Voucher expires too soon to be issued');
    expect(await ownerships()).toHaveLength(1);
  });

  it('a reissue holds no slot of the per-member limit: the used voucher already does', async () => {
    const exam = await voucher({ pointsCost: 10, perMemberLimit: 2 });
    const used = await paidClaim(exam.id);
    await use(used.serialCode);
    await reissue(used.voucherOwnershipId).expect(201);
    // Two non-cancelled vouchers, but one is a reissue: a second claim still fits.
    await paidClaim(exam.id);
    await ctx
      .http()
      .post(`/v1/rewards/vouchers/${exam.id}/claim`)
      .set(auth)
      .send({ organizationEndUserId: memberId, idempotencyKey: 'third' })
      .expect(409);
  });
});
