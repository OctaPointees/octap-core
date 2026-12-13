import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { CreditAccountEvent } from '@octap/chain';
import { CheckpointIndexerProcessor } from '#domain/indexer/checkpoint-indexer.processor.js';
import { MAX_REFUND_ATTEMPTS, UnrecognisedRefundProcessor } from '#domain/indexer/unrecognised-refund.processor.js';
import { CreditsRepository } from '#infra/db/repositories/credits.repository.js';
import { OperationsRepository } from '#infra/db/repositories/operations.repository.js';
import { IndexerRepository, CREDIT_ACCOUNT_STREAM } from '#infra/db/repositories/indexer.repository.js';
import { MemberPortalRepository } from '#infra/db/repositories/member-portal.repository.js';
import { ProgramsRepository } from '#infra/db/repositories/programs.repository.js';
import { PublicReceiptsRepository } from '#infra/db/repositories/public-receipts.repository.js';
import { RewardsRepository, VOUCHER_USE_COMMAND_TYPE } from '#infra/db/repositories/rewards.repository.js';
import { UnrecognisedActivityRepository } from '#infra/db/repositories/unrecognised-activity.repository.js';
import type { SuiClientService } from '#infra/clients/sui/sui.client.js';
import type { SuiTransactionBuilderClient } from '#infra/clients/sui/sui-transaction-builder.client.js';
import { createTestApp } from './support/app.js';
import {
  eventsOfType,
  insertLoyaltyTransaction,
  resetDb,
  schema,
  seedMember,
  seedOrganization,
  seedProgram,
  setOwnership,
} from './support/db.js';
import { stub } from '../helpers/stub.js';
import { b64, fakeChainResult } from '../helpers/fixtures.js';

/**
 * T-L2 (planning/2026-12-08_trust.md §9): a spend, voucher claim or voucher use on a customer's
 * account that OctaP never prepared. The indexer records it, takes the points off the recorded
 * balance as the chain did, and tells the business's Owner and OctaP; the refund worker gives back
 * what was taken, once.
 */
const DAY = 24 * 60 * 60 * 1000;
const SOON = Date.now() + 10 * DAY;
const LATER = Date.now() + 60 * DAY;

let ctx: Awaited<ReturnType<typeof createTestApp>>;
let orgId: string;
let otherOrgId: string;
let memberId: string;
let ownershipId: string;

beforeAll(async () => {
  ctx = await createTestApp();
});

beforeEach(async () => {
  await resetDb(ctx.db);
  orgId = (await seedOrganization(ctx.db)).id;
  otherOrgId = (await seedOrganization(ctx.db)).id;
  await seedProgram(ctx.db, orgId);
  await seedProgram(ctx.db, otherOrgId);
  memberId = (await seedMember(ctx.db, orgId, { suiAddress: '0xcustomer' })).memberId;
  ownershipId = (await setOwnership(ctx.db, memberId, { confirmedBalance: 500, suiCreditAccountId: '0xaccount' })).id;
  // 300 points expire soon and 200 later: a spend takes the soonest first, as `redeem` does.
  // One lot per earn, as Core records them.
  const earn = (points: number, key: string) =>
    insertLoyaltyTransaction(ctx.db, {
      organizationId: orgId,
      organizationCustomerId: memberId,
      transactionType: 'EARN',
      status: 'CONFIRMED',
      pointsAmount: points,
      idempotencyKey: key,
    } as typeof schema.loyaltyTransactions.$inferInsert);
  const [soon, later] = [await earn(300, 'earn-seed-soon'), await earn(200, 'earn-seed-later')];
  await ctx.db.insert(schema.creditBuckets).values([
    { creditOwnershipId: ownershipId, earnTransactionId: soon.id, amount: 300, remaining: 300, expiresAtMs: SOON },
    { creditOwnershipId: ownershipId, earnTransactionId: later.id, amount: 200, remaining: 200, expiresAtMs: LATER },
  ]);
  await ctx.app.get(IndexerRepository).initCursor(CREDIT_ACCOUNT_STREAM, 'C0', '1');
});

afterAll(async () => {
  await ctx.close();
});

const redeemed = (
  reference: string,
  amount: number,
  digest = 'ROGUE-1',
  account = '0xaccount',
): CreditAccountEvent => ({
  name: 'CreditRedeemed',
  sender: '0xcustomer',
  json: { account_id: account, amount: String(amount), reference: b64(reference) },
  checkpoint: '50',
  transactionDigest: digest,
  eventIndex: 0,
});
const voucherUsed = (reference: string, digest = 'ROGUE-USE'): CreditAccountEvent => ({
  name: 'VoucherUsed',
  sender: '0xcustomer',
  json: { account_id: '0xaccount', reference: b64(reference) },
  checkpoint: '51',
  transactionDigest: digest,
  eventIndex: 0,
});

/** Who paid gas for the rogue transactions: the address a System Admin follows up. */
const GAS_PAYER = '0xgaspayer';

/** The indexer over one page of events; `claimed` lists the digests whose transaction also claimed a voucher. */
function indexer(events: CreditAccountEvent[], claimed: string[] = []) {
  return new CheckpointIndexerProcessor(
    ctx.app.get(IndexerRepository),
    ctx.app.get(CreditsRepository),
    ctx.app.get(OperationsRepository),
    stub<SuiTransactionBuilderClient>({
      listCreditAccountEvents: async () => ({ events, hasNextPage: false, startCursor: 'C1', endCursor: 'C1' }),
      // The rogue transaction: the customer signed, someone else's address paid its gas.
      findTransaction: async (digest: string) => ({
        ...fakeChainResult({
          digest,
          events: claimed.includes(digest)
            ? [{ type: '0xpkg::credit_account::VoucherClaimed', parsedJson: { reference: b64('rogue-claim') } }]
            : [],
        }),
        sender: '0xcustomer',
        gasOwner: GAS_PAYER,
      }),
    }),
    ctx.app.get(RewardsRepository),
    ctx.app.get(UnrecognisedActivityRepository),
  );
}

/** Replays the same page, as after a crash before the cursor moved. */
const replay = () =>
  ctx.db
    .update(schema.indexerCursors)
    .set({ cursor: 'C0' })
    .where(eq(schema.indexerCursors.streamName, CREDIT_ACCOUNT_STREAM));

type Sent = { call: string; reference?: string };
/** The refund worker, with a chain double: `answer` decides each call's outcome. */
function refunds(answer: (call: Sent) => ReturnType<typeof fakeChainResult> | Error = () => fakeChainResult()) {
  const sent: Sent[] = [];
  const signed = (call: string) => async (_program: unknown, params: { reference: string }) => ({
    call,
    reference: params.reference,
    digest: `SIGNED-${call}`,
    expirationEpoch: 1n,
  });
  const processor = new UnrecognisedRefundProcessor(
    ctx.app.get(UnrecognisedActivityRepository),
    ctx.app.get(RewardsRepository),
    ctx.app.get(ProgramsRepository),
    stub<SuiClientService>({
      issuerAddress: () => '0xissuer',
      signReverseRedeem: signed('reverse_redeem'),
      signCancelVoucher: signed('cancel_voucher'),
      execute: async (tx: Sent) => {
        sent.push({ call: tx.call, reference: tx.reference });
        const outcome = answer(tx);
        if (outcome instanceof Error) throw outcome;
        return outcome;
      },
    }),
  );
  // Each run is a month later, past any retry delay.
  let clock = Date.now();
  return { sent, run: () => processor.runDue(new Date((clock += 30 * DAY))) };
}
const abort = (code: number) =>
  Object.assign(fakeChainResult({ status: 'failure', errorMessage: `MoveAbort ${code}` }), {
    moveAbort: { module: 'credit_account', abortCode: String(code) },
  });

const activities = () => ctx.db.select().from(schema.unrecognisedActivities);
const lines = () =>
  ctx.db
    .select()
    .from(schema.loyaltyTransactions)
    .where(eq(schema.loyaltyTransactions.organizationCustomerId, memberId));
const balance = async () =>
  (
    await ctx.db
      .select({ confirmedBalance: schema.creditOwnerships.confirmedBalance })
      .from(schema.creditOwnerships)
      .where(eq(schema.creditOwnerships.id, ownershipId))
  )[0].confirmedBalance;
/**
 * The balance a console reads off the ledger: earns, plus each adjustment with its sign. The
 * member's lines here are only earns and adjustments.
 */
const ledgerBalance = async () =>
  (await lines())
    .filter((line) => line.status === 'CONFIRMED')
    .reduce((sum, line) => sum + Number(line.pointsAmount), 0);
const buckets = async () =>
  (await ctx.db.select().from(schema.creditBuckets).where(eq(schema.creditBuckets.creditOwnershipId, ownershipId)))
    .sort((a, b) => Number(a.expiresAtMs) - Number(b.expiresAtMs))
    .map((bucket) => Number(bucket.remaining));

async function usedVoucher(withCommand?: 'FAILED' | 'SUBMITTED') {
  const [voucher] = await ctx.db
    .insert(schema.vouchers)
    .values({
      organizationId: orgId,
      code: `R-${randomUUID().slice(0, 8)}`,
      title: 'Free coffee',
      pointsCost: 0,
      status: 'ACTIVE',
      totalSupply: 1,
      claimedCount: 1,
      suiTermsId: '0xterms',
    })
    .returning();
  const [copy] = await ctx.db
    .insert(schema.voucherOwnerships)
    .values({
      voucherId: voucher.id,
      organizationCustomerId: memberId,
      serialCode: `S-${randomUUID().slice(0, 8).toUpperCase()}`,
      status: 'AVAILABLE',
      issuedVia: 'GRANT',
    })
    .returning();
  if (withCommand) {
    await ctx.db.insert(schema.operations).values({
      tenantId: orgId,
      idempotencyKey: `use-${randomUUID()}`,
      commandType: VOUCHER_USE_COMMAND_TYPE,
      status: withCommand,
      payload: { voucherOwnershipId: copy.id, organizationEndUserId: memberId },
    });
  }
  return { voucher, copy };
}

describe('finding activity OctaP did not prepare', () => {
  it('records a spend with no OctaP record, takes it off the balance like the chain did, and tells the Owner', async () => {
    expect(await indexer([redeemed('shop-own-order-7', 350)]).processNextPage()).toBe(false);

    const [activity] = await activities();
    expect(activity).toMatchObject({
      organizationId: orgId,
      organizationCustomerId: memberId,
      kind: 'SPEND',
      digest: 'ROGUE-1',
      eventIndex: 0,
      reference: 'shop-own-order-7',
      pointsAmount: 350,
      sender: '0xcustomer',
      gasOwner: GAS_PAYER,
      refundStatus: 'PENDING',
      voucherOwnershipId: null,
    });
    const taken = (await lines()).find((line) => line.id === activity.takenTransactionId)!;
    // Points leaving the balance: a negative line.
    expect(taken).toMatchObject({
      transactionType: 'ADJUSTMENT',
      status: 'CONFIRMED',
      pointsAmount: -350,
      metadata: { unrecognised: 'TAKEN', unrecognisedActivityId: activity.id },
    });
    expect(await balance()).toBe(150);
    expect(await ledgerBalance()).toBe(150);
    // Soonest-expiring first: 300 from the first bucket, 50 from the next.
    expect(await buckets()).toEqual([0, 150]);

    const [event] = await eventsOfType(ctx.db, 'activity.unrecognised');
    expect(event).toMatchObject({ organizationId: orgId });
    expect(event.payload).toEqual({
      unrecognisedActivityId: activity.id,
      kind: 'SPEND',
      organizationEndUserId: memberId,
      pointsAmount: 350,
      voucherOwnershipId: null,
      digest: 'ROGUE-1',
      sender: '0xcustomer',
      gasOwner: GAS_PAYER,
    });
  });

  it('records it once when the same page is read again', async () => {
    await indexer([redeemed('shop-own-order-7', 100)]).processNextPage();
    await replay();
    await indexer([redeemed('shop-own-order-7', 100)]).processNextPage();

    expect(await activities()).toHaveLength(1);
    expect((await lines()).filter((line) => line.transactionType === 'ADJUSTMENT')).toHaveLength(1);
    expect(await balance()).toBe(400);
    expect(await eventsOfType(ctx.db, 'activity.unrecognised')).toHaveLength(1);
  });

  it('calls it a claim when the same transaction also claimed a voucher', async () => {
    await indexer([redeemed('rogue-claim', 120, 'ROGUE-CLAIM')], ['ROGUE-CLAIM']).processNextPage();
    expect(await activities()).toMatchObject([{ kind: 'CLAIM', pointsAmount: 120, reference: 'rogue-claim' }]);
  });

  it('leaves a late real redemption alone: OctaP prepared it, even though it gave up on it', async () => {
    const posId = randomUUID();
    const reference = `pos-redeem-${posId}:${'a'.repeat(64)}`;
    await insertLoyaltyTransaction(ctx.db, {
      id: posId,
      organizationId: orgId,
      organizationCustomerId: memberId,
      transactionType: 'REDEEM',
      pointsAmount: 100,
      idempotencyKey: 'pos-late',
      receiptReference: reference,
      status: 'FAILED',
    });

    await indexer([redeemed(reference, 100, 'LATE-REAL')]).processNextPage();

    expect(await activities()).toHaveLength(0);
    expect(await eventsOfType(ctx.db, 'activity.unrecognised')).toHaveLength(0);
  });

  it("ignores accounts this deployment didn't open", async () => {
    await indexer([redeemed('x', 100, 'ELSEWHERE', '0xsomeone-else')]).processNextPage();
    expect(await activities()).toHaveLength(0);
  });

  it('records a voucher use with no use command behind it, and not one OctaP prepared', async () => {
    const rogue = await usedVoucher();
    const prepared = await usedVoucher('FAILED');

    await indexer([
      voucherUsed(`voucher-claim-${rogue.copy.id}`, 'ROGUE-USE'),
      { ...voucherUsed(`voucher-claim-${prepared.copy.id}`, 'LATE-USE'), eventIndex: 1 },
    ]).processNextPage();

    expect(await activities()).toMatchObject([
      {
        kind: 'USE',
        voucherOwnershipId: rogue.copy.id,
        pointsAmount: 0,
        takenTransactionId: null,
        gasOwner: GAS_PAYER,
      },
    ]);
    // The chain marked both used; PostgreSQL follows it either way.
    const copies = await ctx.db.select().from(schema.voucherOwnerships);
    expect(copies.map((copy) => copy.status)).toEqual(['REDEEMED', 'REDEEMED']);
  });

  it("tells only the business whose customer's account it was", async () => {
    await indexer([redeemed('shop-own-order-7', 100)]).processNextPage();
    const events = await ctx.db.select().from(schema.organizationEvents);
    expect(events.filter((event) => event.organizationId === otherOrgId)).toHaveLength(0);
  });
});

describe('giving it back', () => {
  it('returns spent points with reverse_redeem, once, as points that never expire', async () => {
    await indexer([redeemed('shop-own-order-7', 350)]).processNextPage();
    const chain = refunds(() => fakeChainResult({ digest: 'REFUND-1' }));

    await chain.run();
    await chain.run();

    expect(chain.sent).toEqual([{ call: 'reverse_redeem', reference: 'shop-own-order-7' }]);
    const [activity] = await activities();
    expect(activity).toMatchObject({ refundStatus: 'DONE', refundDigest: 'REFUND-1', refundError: null });
    expect(activity.refundedAt).toBeInstanceOf(Date);
    const returned = (await lines()).find((line) => line.id === activity.refundTransactionId)!;
    expect(returned).toMatchObject({
      transactionType: 'ADJUSTMENT',
      status: 'CONFIRMED',
      pointsAmount: 350,
      metadata: { unrecognised: 'RETURNED', unrecognisedActivityId: activity.id },
    });
    expect(await balance()).toBe(500);
    // Taken and returned net to nothing, so the ledger reads the same balance as the account.
    expect(await ledgerBalance()).toBe(500);
    // No bucket: like the chain's `non_expiring`.
    expect(await buckets()).toEqual([0, 150]);
  });

  it('counts a refund the chain already has as done, without giving it twice', async () => {
    await indexer([redeemed('shop-own-order-7', 100)]).processNextPage();
    // A crash after the chain refund and before its record: the chain refuses a second one.
    const chain = refunds(() => abort(8));

    await chain.run();

    const [activity] = await activities();
    expect(activity).toMatchObject({ refundStatus: 'DONE', refundDigest: null });
    expect(
      (await lines()).filter(
        (line) => line.metadata && (line.metadata as { unrecognised?: string }).unrecognised === 'RETURNED',
      ),
    ).toHaveLength(1);
    expect(await balance()).toBe(500);
  });

  it('cancels a claimed voucher with its points, or returns the points if it was already used', async () => {
    await indexer([redeemed('rogue-claim', 120, 'ROGUE-CLAIM')], ['ROGUE-CLAIM']).processNextPage();
    const chain = refunds((call) =>
      call.call === 'cancel_voucher' ? abort(12) : fakeChainResult({ digest: 'REFUND-2' }),
    );

    await chain.run();

    expect(chain.sent).toEqual([
      { call: 'cancel_voucher', reference: 'rogue-claim' },
      { call: 'reverse_redeem', reference: 'rogue-claim' },
    ]);
    expect(await activities()).toMatchObject([{ refundStatus: 'DONE', refundDigest: 'REFUND-2' }]);
    expect(await balance()).toBe(500);
  });

  it('tries again later when the chain could not be reached, and gives up after the last attempt', async () => {
    await indexer([redeemed('shop-own-order-7', 100)]).processNextPage();
    const chain = refunds(() => new Error('DEADLINE_EXCEEDED'));

    await chain.run();
    expect(await activities()).toMatchObject([
      { refundStatus: 'PENDING', refundAttempts: 1, refundError: 'DEADLINE_EXCEEDED' },
    ]);
    const [{ refundNextAttemptAt }] = await activities();
    expect(refundNextAttemptAt.getTime()).toBeGreaterThan(Date.now());

    for (let attempt = 1; attempt < MAX_REFUND_ATTEMPTS; attempt++) await chain.run();
    expect(await activities()).toMatchObject([{ refundStatus: 'FAILED', refundAttempts: MAX_REFUND_ATTEMPTS }]);
    expect(await balance()).toBe(400);
  });

  it("gives a replacement for a used voucher, outside the voucher's stock, once", async () => {
    const { voucher, copy } = await usedVoucher();
    await indexer([voucherUsed(`voucher-claim-${copy.id}`)]).processNextPage();
    const chain = refunds();

    await chain.run();
    await chain.run();

    expect(chain.sent).toEqual([]);
    const [activity] = await activities();
    const replacements = await ctx.db
      .select()
      .from(schema.voucherOwnerships)
      .where(eq(schema.voucherOwnerships.reissuedFromOwnershipId, copy.id));
    expect(replacements).toHaveLength(1);
    expect(activity).toMatchObject({ refundStatus: 'DONE', replacementOwnershipId: replacements[0].id });
    const [catalog] = await ctx.db.select().from(schema.vouchers).where(eq(schema.vouchers.id, voucher.id));
    expect(catalog.claimedCount).toBe(1);
  });
});

describe("what the customer's history and receipts say", () => {
  it('marks the two lines as taken by activity OctaP did not prepare, and returned by OctaP', async () => {
    await indexer([redeemed('shop-own-order-7', 100)]).processNextPage();
    await refunds().run();
    const [activity] = await activities();

    const details = await ctx.app
      .get(MemberPortalRepository)
      .lineDetails([activity.takenTransactionId!, activity.refundTransactionId!]);
    expect(details.get(activity.takenTransactionId!)?.unrecognised).toBe('TAKEN');
    expect(details.get(activity.refundTransactionId!)?.unrecognised).toBe('RETURNED');

    const receipts = ctx.app.get(PublicReceiptsRepository);
    expect((await receipts.transactionById(activity.takenTransactionId!))?.unrecognised).toBe('TAKEN');
    expect((await receipts.transactionById(activity.refundTransactionId!))?.unrecognised).toBe('RETURNED');
  });

  it('leaves every other adjustment unmarked', async () => {
    const plain = await insertLoyaltyTransaction(ctx.db, {
      organizationId: orgId,
      organizationCustomerId: memberId,
      transactionType: 'ADJUSTMENT',
      pointsAmount: 10,
      idempotencyKey: 'plain',
      status: 'CONFIRMED',
    });
    const details = await ctx.app.get(MemberPortalRepository).lineDetails([plain.id]);
    expect(details.get(plain.id)?.unrecognised).toBeNull();
  });
});
