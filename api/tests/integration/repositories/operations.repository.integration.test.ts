import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import {
  OperationPayloadConflictError,
  OperationsRepository,
  acceptCommand,
  hashPayload,
} from '#infra/db/repositories/operations.repository.js';
import { connectTestDb, resetDb, schema, seedOrganization } from '../support/db.js';

const { db, client } = connectTestDb();
const repo = new OperationsRepository(db);

let orgId: string;

beforeEach(async () => {
  await resetDb(client);
  orgId = (await seedOrganization(db)).id;
});

afterAll(async () => {
  await client.end();
});

async function insertOperation(values: Partial<typeof schema.operations.$inferInsert> & { idempotencyKey: string }) {
  const [row] = await db
    .insert(schema.operations)
    .values({ tenantId: orgId, commandType: 'CREDIT_EARN_CHAIN_SUBMIT', status: 'PENDING', ...values })
    .returning();
  return row;
}

const statusOf = async (id: string) =>
  (await db.select().from(schema.operations).where(eq(schema.operations.id, id)))[0];

describe('acceptCommand (live)', () => {
  const accept = (payload: Record<string, unknown>) =>
    db.transaction((tx) => acceptCommand(tx, { tenantId: orgId, idempotencyKey: 'k1', commandType: 'X', payload }));

  it('inserts once, replays an identical payload, and conflicts on a different one', async () => {
    const first = await accept({ a: 1, b: 2 });
    const replay = await accept({ b: 2, a: 1 });

    expect(first.isNew).toBe(true);
    expect(replay).toMatchObject({ isNew: false, operation: { id: first.operation.id } });
    await expect(accept({ a: 1, b: 3 })).rejects.toThrow(OperationPayloadConflictError);
  });

  it('adopts the hash of a row accepted before payload hashes existed', async () => {
    const legacy = await insertOperation({ idempotencyKey: 'k1', commandType: 'X', payloadHash: null });

    const result = await accept({ amount: 10 });

    expect(result).toMatchObject({
      isNew: false,
      operation: { id: legacy.id, payloadHash: hashPayload({ amount: 10 }) },
    });
    expect((await statusOf(legacy.id)).payloadHash).toBe(hashPayload({ amount: 10 }));
  });
});

describe('OperationsRepository', () => {
  it('claimNextPending claims oldest-first, filters by command type, respects the limit, and flips to PROCESSING', async () => {
    const a = await insertOperation({ idempotencyKey: 'a', createdAt: new Date(Date.now() - 3000) });
    const b = await insertOperation({ idempotencyKey: 'b', createdAt: new Date(Date.now() - 2000) });
    await insertOperation({ idempotencyKey: 'c', createdAt: new Date(Date.now() - 1000) });
    await insertOperation({ idempotencyKey: 'other', commandType: 'CREDIT_POS_REDEEM_RESERVE' });
    await insertOperation({ idempotencyKey: 'done', status: 'SUBMITTED' });

    const claimed = await repo.claimNextPending(['CREDIT_EARN_CHAIN_SUBMIT'], 2);

    expect(claimed.map((o) => o.id)).toEqual([a.id, b.id]);
    expect(claimed.every((o) => o.status === 'PROCESSING')).toBe(true);
    expect((await repo.claimNextPending(['CREDIT_EARN_CHAIN_SUBMIT'])).map((o) => o.idempotencyKey)).toEqual(['c']);
  });

  it('two workers racing never claim the same row', async () => {
    for (let i = 0; i < 6; i++) {
      await insertOperation({ idempotencyKey: `op-${i}` });
    }

    const [first, second] = await Promise.all([
      repo.claimNextPending(['CREDIT_EARN_CHAIN_SUBMIT'], 6),
      repo.claimNextPending(['CREDIT_EARN_CHAIN_SUBMIT'], 6),
    ]);

    const ids = [...first, ...second].map((o) => o.id);
    expect(ids).toHaveLength(6);
    expect(new Set(ids).size).toBe(6);
  });

  it('markSubmitted and markFailed record the outcome', async () => {
    const a = await insertOperation({ idempotencyKey: 'a', status: 'PROCESSING' });
    const b = await insertOperation({ idempotencyKey: 'b', status: 'PROCESSING' });

    await repo.markSubmitted(a.id, 'DIGEST');
    await repo.markFailed(b.id, 'EAbort');

    expect(await statusOf(a.id)).toMatchObject({ status: 'SUBMITTED', suiTxDigest: 'DIGEST' });
    expect(await statusOf(b.id)).toMatchObject({ status: 'FAILED', errorMessage: 'EAbort' });
  });

  it('markUnknown only moves a PROCESSING row, keeping the digest when one is known', async () => {
    const processing = await insertOperation({ idempotencyKey: 'p', status: 'PROCESSING' });
    const noDigest = await insertOperation({ idempotencyKey: 'n', status: 'PROCESSING' });
    const settled = await insertOperation({ idempotencyKey: 's', status: 'SUBMITTED', suiTxDigest: 'D-INDEXER' });

    expect(await repo.markUnknown(processing.id, 'PG down after landing', 'D-1')).toBe(true);
    expect(await repo.markUnknown(noDigest.id, 'outcome unknown')).toBe(true);
    expect(await repo.markUnknown(settled.id, 'late', 'D-2')).toBe(false);

    expect(await statusOf(processing.id)).toMatchObject({
      status: 'UNKNOWN',
      errorMessage: 'PG down after landing',
      suiTxDigest: 'D-1',
    });
    expect(await statusOf(noDigest.id)).toMatchObject({ status: 'UNKNOWN', suiTxDigest: null });
    expect(await statusOf(settled.id)).toMatchObject({ status: 'SUBMITTED', suiTxDigest: 'D-INDEXER' });
  });

  it('markSubmittedFromChain settles any unresolved state but never a terminal one', async () => {
    const rows = await Promise.all(
      (['PENDING', 'PROCESSING', 'UNKNOWN', 'FAILED', 'SUBMITTED'] as const).map((status) =>
        insertOperation({ idempotencyKey: status, status }),
      ),
    );

    for (const row of rows) {
      await repo.markSubmittedFromChain({
        tenantId: orgId,
        idempotencyKey: row.idempotencyKey,
        suiTxDigest: 'D-CHAIN',
      });
    }

    const after = await Promise.all(rows.map((r) => statusOf(r.id)));
    expect(after.map((r) => [r.idempotencyKey, r.status])).toEqual([
      ['PENDING', 'SUBMITTED'],
      ['PROCESSING', 'SUBMITTED'],
      ['UNKNOWN', 'SUBMITTED'],
      ['FAILED', 'FAILED'],
      ['SUBMITTED', 'SUBMITTED'],
    ]);
  });

  it('markSubmittedFromChain records when the digest was first known, and keeps an earlier time', async () => {
    const earlier = new Date('2026-12-21T09:00:00Z');
    const fresh = await insertOperation({ idempotencyKey: 'chain-first', status: 'PENDING' });
    const recorded = await insertOperation({
      idempotencyKey: 'sent-first',
      status: 'PROCESSING',
      digestRecordedAt: earlier,
    });
    for (const row of [fresh, recorded])
      await repo.markSubmittedFromChain({
        tenantId: orgId,
        idempotencyKey: row.idempotencyKey,
        suiTxDigest: 'D-CHAIN',
      });
    expect((await statusOf(fresh.id)).digestRecordedAt).toBeInstanceOf(Date);
    expect((await statusOf(recorded.id)).digestRecordedAt).toEqual(earlier);
  });

  it('markSubmittedFromChain is scoped to the tenant', async () => {
    const other = await seedOrganization(db);
    const row = await insertOperation({ idempotencyKey: 'k', status: 'UNKNOWN' });

    await repo.markSubmittedFromChain({ tenantId: other.id, idempotencyKey: 'k', suiTxDigest: 'D' });

    expect((await statusOf(row.id)).status).toBe('UNKNOWN');
  });

  it('recoverStaleProcessing flips only its own command type’s rows older than the threshold', async () => {
    const stale = await insertOperation({ idempotencyKey: 'stale', status: 'PROCESSING' });
    const fresh = await insertOperation({ idempotencyKey: 'fresh', status: 'PROCESSING' });
    const otherType = await insertOperation({
      idempotencyKey: 'other',
      status: 'PROCESSING',
      commandType: 'SOMETHING_ELSE',
    });
    const pending = await insertOperation({ idempotencyKey: 'pending', status: 'PENDING' });
    await db
      .update(schema.operations)
      .set({ updatedAt: sql`now() - interval '10 minutes'` })
      .where(sql`${schema.operations.id} in (${stale.id}, ${otherType.id}, ${pending.id})`);

    const recovered = await repo.recoverStaleProcessing(['CREDIT_EARN_CHAIN_SUBMIT'], 5 * 60 * 1000);

    expect(recovered.map((o) => o.id)).toEqual([stale.id]);
    expect((await statusOf(stale.id)).status).toBe('UNKNOWN');
    expect((await statusOf(fresh.id)).status).toBe('PROCESSING');
    expect((await statusOf(otherType.id)).status).toBe('PROCESSING');
    expect((await statusOf(pending.id)).status).toBe('PENDING');
  });

  it('recoverStaleProcessing never flips a command the running worker is still carrying', async () => {
    const carried = await insertOperation({ idempotencyKey: 'carried', status: 'PROCESSING' });
    const left = await insertOperation({ idempotencyKey: 'left', status: 'PROCESSING' });
    await db
      .update(schema.operations)
      .set({ updatedAt: sql`now() - interval '10 minutes'` })
      .where(sql`${schema.operations.id} in (${carried.id}, ${left.id})`);

    const recovered = await repo.recoverStaleProcessing(['CREDIT_EARN_CHAIN_SUBMIT'], 5 * 60 * 1000, [carried.id]);

    expect(recovered.map((o) => o.id)).toEqual([left.id]);
    expect((await statusOf(carried.id)).status).toBe('PROCESSING');
  });
});

describe('OperationsRepository outcome reconciliation (OCT-52, live)', () => {
  const ago = (ms: number) => new Date(Date.now() - ms);
  const customerRedeem = {
    customerRedeemCommandTypes: ['CREDIT_POS_REDEEM_RESERVE', 'VOUCHER_CLAIM_RESERVE'],
    abandonedUnsignedCommandTypes: ['VOUCHER_CLAIM_RESERVE'],
    abandonedAfterMs: 30 * 60 * 1000,
  };

  it('recordSubmitDigest stores digest + expiration only on the worker’s PROCESSING claim, never a swept or settled one', async () => {
    const open = await insertOperation({ idempotencyKey: 'open', status: 'PROCESSING' });
    const settled = await insertOperation({ idempotencyKey: 'settled', status: 'SUBMITTED', suiTxDigest: 'LANDED' });

    const swept = await insertOperation({ idempotencyKey: 'swept', status: 'UNKNOWN' });
    // Says whether it was recorded: only on the worker's own claim, never a swept or settled one.
    expect(await repo.recordSubmitDigest(open.id, 'D-PRE', 1262n)).toBe(true);
    expect(await repo.recordSubmitDigest(settled.id, 'D-OTHER', 1262n)).toBe(false);
    expect(await repo.recordSubmitDigest(swept.id, 'D-LATE', 1262n)).toBe(false);
    expect(await statusOf(swept.id)).toMatchObject({ status: 'UNKNOWN', suiTxDigest: null });
    // The time it was first recorded, for the trace's timeline: kept on a retry of the same row.
    const recordedAt = (await statusOf(open.id)).digestRecordedAt;
    expect(recordedAt).toBeInstanceOf(Date);
    await repo.recordSubmitDigest(open.id, 'D-PRE', 1262n);
    expect((await statusOf(open.id)).digestRecordedAt).toEqual(recordedAt);

    expect(await statusOf(open.id)).toMatchObject({
      status: 'PROCESSING',
      suiTxDigest: 'D-PRE',
      suiTxExpirationEpoch: 1262n,
    });
    expect(await statusOf(settled.id)).toMatchObject({ suiTxDigest: 'LANDED', suiTxExpirationEpoch: null });
  });

  it('recordSubmitDigestForCommand finds the command by tenant + key and returns its id, or null once settled', async () => {
    const pending = await insertOperation({ idempotencyKey: 'pos-1', commandType: 'CREDIT_POS_REDEEM_RESERVE' });
    await insertOperation({ idempotencyKey: 'pos-done', commandType: 'CREDIT_POS_REDEEM_RESERVE', status: 'FAILED' });
    const other = await seedOrganization(db);

    await expect(
      repo.recordSubmitDigestForCommand({
        tenantId: orgId,
        idempotencyKey: 'pos-1',
        suiTxDigest: 'D-POS',
        expirationEpoch: null,
      }),
    ).resolves.toBe(pending.id);
    await expect(
      repo.recordSubmitDigestForCommand({
        tenantId: orgId,
        idempotencyKey: 'pos-done',
        suiTxDigest: 'D-POS',
        expirationEpoch: null,
      }),
    ).resolves.toBeNull();
    await expect(
      repo.recordSubmitDigestForCommand({
        tenantId: other.id,
        idempotencyKey: 'pos-1',
        suiTxDigest: 'D-X',
        expirationEpoch: null,
      }),
    ).resolves.toBeNull();
    expect(await statusOf(pending.id)).toMatchObject({ status: 'PENDING', suiTxDigest: 'D-POS' });
  });

  it('pins the first finalize digest and lists only sufficiently old unsigned voucher claims for abandonment', async () => {
    await insertOperation({ idempotencyKey: 'pin', commandType: 'CREDIT_POS_REDEEM_RESERVE' });
    const pin = (digest: string) =>
      repo.recordSubmitDigestForCommand({
        tenantId: orgId,
        idempotencyKey: 'pin',
        suiTxDigest: digest,
        expirationEpoch: 5n,
      });
    expect(await pin('first')).toBeTruthy();
    expect(await pin('second')).toBeNull();
    expect(await pin('first')).toBeTruthy();
    const expired = await insertOperation({
      idempotencyKey: 'unsigned',
      commandType: 'VOUCHER_CLAIM_RESERVE',
      updatedAt: ago(31 * 60 * 1000),
    });
    await insertOperation({
      idempotencyKey: 'fresh',
      commandType: 'VOUCHER_CLAIM_RESERVE',
      updatedAt: ago(10 * 60 * 1000),
    });
    await insertOperation({
      idempotencyKey: 'pos',
      commandType: 'CREDIT_POS_REDEEM_RESERVE',
      // The command type decides abandonment, not what the payload happens to carry.
      payload: { voucherOwnershipId: 'coupon' },
      updatedAt: ago(40 * 60 * 1000),
    });
    expect(
      (
        await repo.listUnresolvedChainOutcomes({
          unknownCommandTypes: [],
          ...customerRedeem,
          olderThanMs: 5 * 60 * 1000,
          limit: 20,
        })
      ).map((o) => o.id),
    ).toEqual([expired.id]);
  });

  it('listUnresolvedChainOutcomes returns old UNKNOWN earns and customer redeems with a digest, oldest first', async () => {
    const old = ago(10 * 60 * 1000);
    const earnUnknown = await insertOperation({
      idempotencyKey: 'e-unknown',
      status: 'UNKNOWN',
      updatedAt: ago(20 * 60 * 1000),
    });
    const posWithDigest = await insertOperation({
      idempotencyKey: 'pos-digest',
      commandType: 'CREDIT_POS_REDEEM_RESERVE',
      suiTxDigest: 'D-POS',
      updatedAt: old,
    });
    const claimWithDigest = await insertOperation({
      idempotencyKey: 'claim-digest',
      commandType: 'VOUCHER_CLAIM_RESERVE',
      suiTxDigest: 'D-CLAIM',
      updatedAt: ago(15 * 60 * 1000),
    });
    await insertOperation({ idempotencyKey: 'e-fresh', status: 'UNKNOWN' });
    await insertOperation({ idempotencyKey: 'e-pending', status: 'PENDING', updatedAt: old });
    await insertOperation({ idempotencyKey: 'e-submitted', status: 'SUBMITTED', updatedAt: old });
    await insertOperation({
      idempotencyKey: 'pos-no-digest',
      commandType: 'CREDIT_POS_REDEEM_RESERVE',
      updatedAt: old,
    });
    await insertOperation({
      idempotencyKey: 'pos-done',
      commandType: 'CREDIT_POS_REDEEM_RESERVE',
      status: 'SUBMITTED',
      suiTxDigest: 'D',
      updatedAt: old,
    });
    await insertOperation({ idempotencyKey: 'other', commandType: 'X', status: 'UNKNOWN', updatedAt: old });

    const due = await repo.listUnresolvedChainOutcomes({
      unknownCommandTypes: ['CREDIT_EARN_CHAIN_SUBMIT'],
      ...customerRedeem,
      olderThanMs: 5 * 60 * 1000,
      limit: 10,
    });

    expect(due.map((o) => o.id)).toEqual([earnUnknown.id, claimWithDigest.id, posWithDigest.id]);
  });

  it('settleFromChain settles PENDING or UNKNOWN once, and reports when someone else already settled it', async () => {
    const unknown = await insertOperation({ idempotencyKey: 'u', status: 'UNKNOWN', errorMessage: 'timeout' });
    const settled = await insertOperation({ idempotencyKey: 's', status: 'SUBMITTED' });

    await expect(repo.settleFromChain(unknown.id, 'SUBMITTED')).resolves.toBe(true);
    await expect(repo.settleFromChain(unknown.id, 'FAILED', 'late')).resolves.toBe(false);
    await expect(repo.settleFromChain(settled.id, 'FAILED', 'never')).resolves.toBe(false);

    expect(await statusOf(unknown.id)).toMatchObject({ status: 'SUBMITTED', errorMessage: 'timeout' });
    expect(await statusOf(settled.id)).toMatchObject({ status: 'SUBMITTED' });
  });

  it('touch moves a row to the back of the queue without changing it', async () => {
    const row = await insertOperation({ idempotencyKey: 't', status: 'UNKNOWN', updatedAt: ago(60 * 60 * 1000) });

    await repo.touch(row.id);

    const after = await statusOf(row.id);
    expect(after.status).toBe('UNKNOWN');
    expect(after.updatedAt.getTime()).toBeGreaterThan(Date.now() - 60 * 1000);
  });
});
