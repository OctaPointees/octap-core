import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { UnauthorizedException } from '@nestjs/common';
import { count, eq } from 'drizzle-orm';
import type {
  EvidenceArchiveAnchor,
  EvidenceBundle,
  EvidenceBundleV3,
  EvidenceHistory,
  EvidenceRecomputation,
} from '@octap/contracts';
import { verifyBundle, verifyHistory, verifyRecomputation, type OnChainSeal, type SealReader } from '@octap/verify';
import { EvidenceBuilder } from '#domain/audit/evidence-builder.service.js';
import { EvidenceRepository, type EvidenceFormat } from '#infra/db/repositories/evidence.repository.js';
import { OperationsRepository } from '#infra/db/repositories/operations.repository.js';
import { EvidenceDriveRepository } from '#infra/db/repositories/evidence-drive.repository.js';
import { createTestApp } from '../support/app.js';
import { resetDb, schema, seedMember, seedOrganization } from '../support/db.js';

const ACTORS = ['owner', 'developer'] as const;
type Actor = (typeof ACTORS)[number];
const DAY_START = new Date('2026-11-20T00:00:00.000Z');
const DAY_END = new Date('2026-11-21T00:00:00.000Z');

describe('audit evidence: sealed periods, bundles and checks, Owner only (OCT-77)', () => {
  let ctx: Awaited<ReturnType<typeof createTestApp>>;
  let orgId: string;
  let memberId: string;
  let earnId: string;
  let periodId: string;
  let seal: OnChainSeal;
  let ownerId: string;
  const reader: SealReader = { readSeal: async () => seal, latestSealId: async () => seal.sealObjectId };
  const google = {
    verify: async (token: string) => {
      if (!(ACTORS as readonly string[]).includes(token)) throw new UnauthorizedException();
      return {
        subject: token,
        email: `${token}@example.com`,
        fullName: `${token} name`,
        avatarUrl: null,
        expiresAt: Math.floor(Date.now() / 1000) + 3600,
      };
    },
  };
  const as = (actor: Actor) => ({ Authorization: `Bearer ${actor}` });
  const path = (p: string) => `/v1/console/organizations/${orgId}/evidence${p}`;

  /**
   * Seals the day as the worker would (in `format`, v3 now, naming `archives`), with the chain stood
   * in by `seal`.
   */
  async function sealDay(format: EvidenceFormat = 'v3', archives: EvidenceArchiveAnchor[] = []): Promise<string> {
    const builder = ctx.app.get(EvidenceBuilder);
    const repo = ctx.app.get(EvidenceRepository);
    await ctx.db.delete(schema.evidencePeriods).where(eq(schema.evidencePeriods.organizationId, orgId));
    const built = await builder.build(
      ctx.db,
      orgId,
      DAY_START,
      DAY_END,
      null,
      format === 'v3' ? { archives } : { format },
    );
    const vouchers = built.manifest.format === 'octap.evidence.manifest/v1' ? null : built.manifest.vouchers;
    const row = await repo.insert({
      organizationId: orgId,
      periodStart: DAY_START,
      periodEnd: DAY_END,
      ledgerCount: built.manifest.ledger.count,
      ledgerHash: built.manifest.ledger.sha256,
      auditCount: built.manifest.audit.count,
      auditHash: built.manifest.audit.sha256,
      voucherCount: vouchers?.count ?? null,
      voucherHash: vouchers?.sha256 ?? null,
      archiveAnchors: built.archives,
      previousManifestHash: null,
      manifestHash: built.manifestHash,
      network: 'testnet',
      archiveStatus: 'DISABLED',
    });
    const sealedAt = new Date(DAY_END.getTime() + 600_000);
    await repo.markSealed(row.id, { sealObjectId: '0x' + 'ab'.repeat(32), sealDigest: 'SealTx', sealedAt });
    seal = {
      sealObjectId: '0x' + 'ab'.repeat(32),
      organizationId: orgId,
      periodStartMs: DAY_START.getTime(),
      periodEndMs: DAY_END.getTime(),
      manifestHash: built.manifestHash,
      previousManifestHash: null,
      sealedAtMs: sealedAt.getTime(),
      transactionDigest: 'SealTx',
    };
    return row.id;
  }

  beforeAll(async () => {
    ctx = await createTestApp(undefined, google);
  });
  afterAll(async () => {
    await ctx?.close();
  });
  beforeEach(async () => {
    await resetDb(ctx.db);
    orgId = (await seedOrganization(ctx.db)).id;
    const ids = {} as Record<Actor, string>;
    for (const actor of ACTORS) {
      ids[actor] = (await ctx.http().post('/v1/console/auth/google').send({ idToken: actor }).expect(201)).body.user.id;
    }
    ownerId = ids.owner;
    await ctx.db.insert(schema.organizationMemberships).values([
      { organizationId: orgId, systemUserId: ids.owner, role: 'OWNER' },
      { organizationId: orgId, systemUserId: ids.developer, role: 'BUSINESS_DEVELOPER' },
    ]);
    memberId = (await seedMember(ctx.db, orgId)).memberId;
    const at = new Date('2026-11-20T08:00:00.000Z');
    const [chainTx] = await ctx.db
      .insert(schema.blockchainTransactions)
      .values({ digest: 'Dg-earn', sender: '0x1', status: 'CONFIRMED', confirmedAt: at })
      .returning();
    const [earn] = await ctx.db
      .insert(schema.loyaltyTransactions)
      .values({
        organizationId: orgId,
        organizationCustomerId: memberId,
        blockchainTransactionId: chainTx.id,
        transactionType: 'EARN',
        pointsAmount: 100,
        purchaseAmount: 10_000,
        idempotencyKey: 'earn-1',
        status: 'CONFIRMED',
      })
      .returning();
    earnId = earn.id;
    // Next day's activity: not part of the sealed day.
    await ctx.db.insert(schema.auditLog).values([
      { organizationId: orgId, occurredAt: at, actorType: 'SYSTEM', action: 'member.blocked', targetType: 'member' },
      {
        organizationId: orgId,
        occurredAt: DAY_END,
        actorType: 'SYSTEM',
        action: 'member.unblocked',
        targetType: 'member',
      },
    ]);
    periodId = await sealDay();
  });

  it('lists the sealed periods with how far sealing has reached', async () => {
    const { body } = await ctx.http().get(path('')).set(as('owner')).expect(200);
    expect(body).toEqual({
      sealedThrough: DAY_END.toISOString(),
      periodCount: 1,
      changedPeriodCount: 0,
      lastCheckedAt: null,
      nextCursor: null,
      items: [
        {
          id: periodId,
          periodStart: DAY_START.toISOString(),
          periodEnd: DAY_END.toISOString(),
          ledgerCount: 1,
          auditCount: 1,
          voucherCount: 0,
          status: 'SEALED',
          archiveStatus: 'DISABLED',
          driveSavedAt: null,
          checkResult: null,
          checkedAt: null,
        },
      ],
    });
  });

  it('shows a period’s seal', async () => {
    const { body } = await ctx
      .http()
      .get(path(`/${periodId}`))
      .set(as('owner'))
      .expect(200);
    expect(body.seal).toMatchObject({
      network: 'testnet',
      transactionDigest: 'SealTx',
      sealObjectId: seal.sealObjectId,
    });
    expect(body.manifestHash).toBe(seal.manifestHash);
    expect(body.archive.anchoredIn).toBeNull();
  });

  it('gives a bundle that verifies against its seal, and names the ledger once a fact is edited', async () => {
    const res = await ctx
      .http()
      .get(path(`/${periodId}/bundle`))
      .set(as('owner'))
      .expect(200);
    expect(res.headers['content-disposition']).toContain('attachment');
    const bundle = res.body as EvidenceBundle;
    expect(bundle.ledger.map((f) => f.id)).toEqual([earnId]);
    expect(await verifyBundle(bundle, reader)).toMatchObject({ result: 'MATCH' });
    const again = await ctx
      .http()
      .get(path(`/${periodId}/bundle`))
      .set(as('owner'))
      .expect(200);
    expect(again.text).toBe(res.text);

    await ctx.db
      .update(schema.loyaltyTransactions)
      .set({ pointsAmount: 1000 })
      .where(eq(schema.loyaltyTransactions.id, earnId));
    const tampered = (
      await ctx
        .http()
        .get(path(`/${periodId}/bundle`))
        .set(as('owner'))
        .expect(200)
    ).body as EvidenceBundle;
    expect(await verifyBundle(tampered, reader)).toMatchObject({ result: 'MISMATCH', mismatched: ['ledger'] });
  });

  it('recomputes the period for the Verify button: MATCH, then MISMATCH once the data changes', async () => {
    const check = async () =>
      verifyRecomputation(
        (
          await ctx
            .http()
            .get(path(`/${periodId}/verification`))
            .set(as('owner'))
            .expect(200)
        ).body as EvidenceRecomputation,
        reader,
      );
    expect(await check()).toMatchObject({ result: 'MATCH' });
    // A status change is not a fact: a later reversal does not unseal the day.
    await ctx.db
      .update(schema.loyaltyTransactions)
      .set({ status: 'REVERSED' })
      .where(eq(schema.loyaltyTransactions.id, earnId));
    expect(await check()).toMatchObject({ result: 'MATCH' });
    await ctx.db.delete(schema.loyaltyTransactions).where(eq(schema.loyaltyTransactions.id, earnId));
    expect(await check()).toMatchObject({ result: 'MISMATCH', mismatched: ['ledger'] });
  });

  /** A voucher with one member's copy, and a confirmed chain transaction. */
  async function voucherCopy(paidBy: string | null = null) {
    const [voucher] = await ctx.db
      .insert(schema.vouchers)
      .values({ organizationId: orgId, code: `V-${randomUUID()}`, title: 'Free latte', pointsCost: paidBy ? 50 : 0 })
      .returning();
    const [copy] = await ctx.db
      .insert(schema.voucherOwnerships)
      .values({
        voucherId: voucher.id,
        organizationCustomerId: memberId,
        loyaltyTransactionId: paidBy,
        serialCode: `LATTE-${randomUUID()}`,
        status: 'AVAILABLE',
      })
      .returning();
    return copy;
  }
  async function chainTx(at: Date) {
    const [row] = await ctx.db
      .insert(schema.blockchainTransactions)
      .values({ digest: `Dg-${randomUUID()}`, sender: '0x1', status: 'CONFIRMED', confirmedAt: at })
      .returning();
    return row;
  }
  /** A confirmed command, as the worker leaves it once the chain executed it. */
  async function confirmedCommand(commandType: string, payload: object) {
    const [op] = await ctx.db
      .insert(schema.operations)
      .values({ tenantId: orgId, idempotencyKey: randomUUID(), commandType, status: 'PENDING', payload })
      .returning();
    await ctx.app.get(OperationsRepository).markSubmitted(op.id, `Dg-${randomUUID()}`);
    const [submitted] = await ctx.db.select().from(schema.operations).where(eq(schema.operations.id, op.id));
    expect(submitted.confirmedAt).toBeInstanceOf(Date);
    return submitted;
  }
  /** Moves a command's first confirmation into the sealed day. */
  async function confirmedAt(id: string, at: Date) {
    await ctx.db.update(schema.operations).set({ confirmedAt: at }).where(eq(schema.operations.id, id));
  }

  it("seals the day's voucher writes, and names the vouchers once one changes", async () => {
    const at = (hour: number) => new Date(DAY_START.getTime() + hour * 3_600_000);
    // A free grant, and a use of it and another copy in one transaction.
    const granted = await voucherCopy();
    const other = await voucherCopy();
    const grant = await confirmedCommand('VOUCHER_GRANT', { voucherOwnershipId: granted.id });
    const use = await confirmedCommand('VOUCHER_USE_RESERVE', { voucherOwnershipIds: [granted.id, other.id] });
    await confirmedAt(grant.id, at(9));
    await confirmedAt(use.id, at(10));
    // A paid claim, refunded: the refund's mirror landed, which links its chain transaction (OCT-50).
    const [paid] = await ctx.db
      .insert(schema.loyaltyTransactions)
      .values({
        organizationId: orgId,
        organizationCustomerId: memberId,
        blockchainTransactionId: (await chainTx(at(11))).id,
        transactionType: 'REDEEM',
        pointsAmount: 50,
        idempotencyKey: `claim-${randomUUID()}`,
        status: 'CONFIRMED',
      })
      .returning();
    const claimed = await voucherCopy(paid.id);
    const [refund] = await ctx.db
      .insert(schema.loyaltyTransactions)
      .values({
        organizationId: orgId,
        organizationCustomerId: memberId,
        blockchainTransactionId: (await chainTx(at(12))).id,
        transactionType: 'REVERSAL',
        pointsAmount: 50,
        reversesTransactionId: paid.id,
        idempotencyKey: `refund-${randomUUID()}`,
        status: 'CONFIRMED',
      })
      .returning();
    // Confirmed the next day: not this day's.
    const late = await confirmedCommand('VOUCHER_GRANT', { voucherOwnershipId: (await voucherCopy()).id });
    await confirmedAt(late.id, DAY_END);

    periodId = await sealDay();
    const bundle = (
      await ctx
        .http()
        .get(path(`/${periodId}/bundle`))
        .set(as('owner'))
        .expect(200)
    ).body as EvidenceBundleV3;
    expect(bundle.format).toBe('octap.evidence/v3');
    expect(bundle.manifest.archives).toEqual([]);
    expect(bundle.ledger.map((fact) => [fact.id, fact.type])).toEqual([
      [earnId, 'EARN'],
      [paid.id, 'REDEEM'],
      [refund.id, 'REVERSAL'],
    ]);
    expect(bundle.ledger[2]).toMatchObject({ reversesTransactionId: paid.id, confirmedAt: at(12).toISOString() });
    expect(bundle.vouchers.map((fact) => [fact.kind, fact.voucherCopyId, fact.transactionId])).toEqual([
      ['GRANT', granted.id, null],
      ...[
        ['USE', granted.id, null],
        ['USE', other.id, null],
      ].sort((a, b) => (String(a[1]) < String(b[1]) ? -1 : 1)),
      ['CLAIM', claimed.id, paid.id],
      ['REFUND', claimed.id, refund.id],
    ]);
    expect(bundle.vouchers[0]).toMatchObject({
      voucherId: granted.voucherId,
      memberId,
      confirmedAt: at(9).toISOString(),
    });
    expect(await verifyBundle(bundle, reader)).toMatchObject({ result: 'MATCH' });
    const listed = (await ctx.http().get(path('')).set(as('owner')).expect(200)).body;
    expect(listed.items[0]).toMatchObject({ ledgerCount: 3, voucherCount: 5 });

    const check = async () =>
      verifyRecomputation(
        (
          await ctx
            .http()
            .get(path(`/${periodId}/verification`))
            .set(as('owner'))
            .expect(200)
        ).body as EvidenceRecomputation,
        reader,
      );
    // A command touched or settled again later keeps its first confirmation: the day still matches.
    await ctx.app.get(OperationsRepository).touch(grant.id);
    await ctx.app.get(OperationsRepository).markSubmitted(grant.id, grant.suiTxDigest!);
    await ctx.app.get(OperationsRepository).settleFromChain(grant.id, 'SUBMITTED');
    const [kept] = await ctx.db.select().from(schema.operations).where(eq(schema.operations.id, grant.id));
    expect(kept.confirmedAt).toEqual(at(9));
    expect(kept.updatedAt.getTime()).toBeGreaterThan(at(9).getTime());
    expect(await check()).toMatchObject({ result: 'MATCH' });
    // A grant gone from the database since sealing is named.
    await ctx.db.delete(schema.operations).where(eq(schema.operations.id, grant.id));
    expect(await check()).toMatchObject({ result: 'MISMATCH', mismatched: ['vouchers'] });
  });

  it('stamps a command settled without a confirmation time, once, at now: after every sealed day', async () => {
    const [legacy] = await ctx.db
      .insert(schema.operations)
      .values({
        tenantId: orgId,
        idempotencyKey: randomUUID(),
        commandType: 'VOUCHER_GRANT',
        status: 'SUBMITTED',
        suiTxDigest: 'Dg-legacy',
        payload: { voucherOwnershipId: (await voucherCopy()).id },
      })
      .returning();
    expect(legacy.confirmedAt).toBeNull();
    const repo = ctx.app.get(EvidenceRepository);
    expect(await repo.stampUnconfirmed()).toBe(1);
    const [stamped] = await ctx.db.select().from(schema.operations).where(eq(schema.operations.id, legacy.id));
    expect(stamped.confirmedAt!.getTime()).toBeGreaterThan(DAY_END.getTime());
    expect(await repo.stampUnconfirmed()).toBe(0);
    // The sealed day is untouched.
    const recomputation = (
      await ctx
        .http()
        .get(path(`/${periodId}/verification`))
        .set(as('owner'))
        .expect(200)
    ).body as EvidenceRecomputation;
    expect(await verifyRecomputation(recomputation, reader)).toMatchObject({ result: 'MATCH' });
  });

  it('names earlier copies in the seal: the bundle verifies, and a changed copy id is caught', async () => {
    const archives = [
      { periodStart: '2026-11-18T00:00:00.000Z', walrusBlobId: 'blob-of-the-18th' },
      { periodStart: '2026-11-19T00:00:00.000Z', walrusBlobId: 'blob-of-the-19th' },
    ];
    periodId = await sealDay('v3', archives);
    const bundle = (
      await ctx
        .http()
        .get(path(`/${periodId}/bundle`))
        .set(as('owner'))
        .expect(200)
    ).body as EvidenceBundleV3;
    expect(bundle.manifest).toMatchObject({ format: 'octap.evidence.manifest/v3', archives });
    expect(await verifyBundle(bundle, reader)).toMatchObject({ result: 'MATCH' });

    // A file that names another copy for a day is not the one sealed.
    const swapped = structuredClone(bundle);
    swapped.manifest.archives[1].walrusBlobId = 'another-blob';
    expect(await verifyBundle(swapped, reader)).toMatchObject({ result: 'MISMATCH', mismatched: ['manifest'] });

    // Nor is OctaP's own record, once the copy id it keeps is changed.
    await ctx.db
      .update(schema.evidencePeriods)
      .set({ archiveAnchors: [archives[0]] })
      .where(eq(schema.evidencePeriods.id, periodId));
    const recomputation = (
      await ctx
        .http()
        .get(path(`/${periodId}/verification`))
        .set(as('owner'))
        .expect(200)
    ).body as EvidenceRecomputation;
    expect(await verifyRecomputation(recomputation, reader)).toMatchObject({
      result: 'MISMATCH',
      mismatched: ['manifest'],
    });
  });

  it('hands the next period the copies no seal names yet, and marks them named by it', async () => {
    const repo = ctx.app.get(EvidenceRepository);
    await ctx.db.delete(schema.evidencePeriods).where(eq(schema.evidencePeriods.organizationId, orgId));
    const earlier = (start: string, blob: string | null, status: 'ARCHIVED' | 'PENDING') => ({
      organizationId: orgId,
      periodStart: new Date(start),
      periodEnd: new Date(new Date(start).getTime() + 86_400_000),
      ledgerCount: 1,
      ledgerHash: 'a'.repeat(64),
      auditCount: 0,
      auditHash: 'b'.repeat(64),
      voucherCount: 0,
      voucherHash: 'c'.repeat(64),
      archiveAnchors: [],
      previousManifestHash: null,
      manifestHash: randomUUID().replaceAll('-', '').padEnd(64, '0'),
      network: 'testnet',
      archiveStatus: status,
      walrusBlobId: blob,
    });
    const the18th = await repo.insert(earlier('2026-11-18T00:00:00.000Z', 'blob-18', 'ARCHIVED'));
    await repo.insert(earlier('2026-11-19T00:00:00.000Z', null, 'PENDING'));
    const anchors = await repo.unanchoredArchives(orgId, DAY_START, 200);
    expect(anchors).toEqual([
      { periodId: the18th.id, periodStart: '2026-11-18T00:00:00.000Z', walrusBlobId: 'blob-18' },
    ]);
    const the20th = await repo.insert(
      { ...earlier(DAY_START.toISOString(), null, 'PENDING'), archiveAnchors: anchors },
      anchors.map((a) => a.periodId),
    );
    expect(await repo.unanchoredArchives(orgId, DAY_END, 200)).toEqual([]);
    // A copy is never named twice: a period naming an already named copy is not recorded at all.
    await expect(
      repo.insert(
        { ...earlier(DAY_END.toISOString(), null, 'PENDING'), archiveAnchors: anchors },
        anchors.map((a) => a.periodId),
      ),
    ).rejects.toThrow(/0 of 1 copies could be marked as named/);
    const [{ total }] = await ctx.db
      .select({ total: count() })
      .from(schema.evidencePeriods)
      .where(eq(schema.evidencePeriods.organizationId, orgId));
    expect(total).toBe(3);
    const { body } = await ctx
      .http()
      .get(path(`/${the18th.id}`))
      .set(as('owner'))
      .expect(200);
    expect(body.archive.anchoredIn).toEqual({ periodId: the20th.id, periodStart: DAY_START.toISOString() });
  });

  it('exports the whole sealed history as a file that verifies end to end', async () => {
    periodId = await sealDay();
    const res = await ctx.http().get(path('/history')).set(as('owner')).expect(200);
    expect(res.headers['content-disposition']).toContain('octap-evidence-history-');
    const history = res.body as EvidenceHistory;
    expect(history).toMatchObject({ format: 'octap.evidence.history/v1', organizationId: orgId, walrusNetwork: null });
    expect(history.periods).toHaveLength(1);
    expect(await verifyHistory(history, reader)).toMatchObject({ result: 'MATCH', periods: 1 });
    await ctx.http().get(path('/history')).set(as('developer')).expect(403);
  });

  it('keeps a day sealed as v2 as v2: it rebuilds and verifies as v2', async () => {
    periodId = await sealDay('v2');
    const bundle = (
      await ctx
        .http()
        .get(path(`/${periodId}/bundle`))
        .set(as('owner'))
        .expect(200)
    ).body as EvidenceBundle;
    expect(bundle).toMatchObject({ format: 'octap.evidence/v2', manifest: { format: 'octap.evidence.manifest/v2' } });
    expect(bundle.manifest).not.toHaveProperty('archives');
    expect(await verifyBundle(bundle, reader)).toMatchObject({ result: 'MATCH' });
    const recomputation = (
      await ctx
        .http()
        .get(path(`/${periodId}/verification`))
        .set(as('owner'))
        .expect(200)
    ).body as EvidenceRecomputation;
    expect(recomputation.recomputedManifest.format).toBe('octap.evidence.manifest/v2');
    expect(await verifyRecomputation(recomputation, reader)).toMatchObject({ result: 'MATCH' });
  });

  it('keeps a day sealed before vouchers were as v1: it rebuilds and verifies as v1', async () => {
    const granted = await voucherCopy();
    const grant = await confirmedCommand('VOUCHER_GRANT', { voucherOwnershipId: granted.id });
    await confirmedAt(grant.id, new Date(DAY_START.getTime() + 3_600_000));
    periodId = await sealDay('v1');
    const listed = (await ctx.http().get(path('')).set(as('owner')).expect(200)).body;
    expect(listed.items[0]).toMatchObject({ ledgerCount: 1, voucherCount: null });
    const bundle = (
      await ctx
        .http()
        .get(path(`/${periodId}/bundle`))
        .set(as('owner'))
        .expect(200)
    ).body as EvidenceBundle;
    expect(bundle).toMatchObject({ format: 'octap.evidence/v1', manifest: { format: 'octap.evidence.manifest/v1' } });
    expect(bundle).not.toHaveProperty('vouchers');
    expect(await verifyBundle(bundle, reader)).toMatchObject({ result: 'MATCH' });
    const recomputation = (
      await ctx
        .http()
        .get(path(`/${periodId}/verification`))
        .set(as('owner'))
        .expect(200)
    ).body as EvidenceRecomputation;
    expect(recomputation.recomputedManifest.format).toBe('octap.evidence.manifest/v1');
    expect(await verifyRecomputation(recomputation, reader)).toMatchObject({ result: 'MATCH' });
  });

  it('is the Owner’s alone, and another organization’s period is not found', async () => {
    await ctx.http().get(path('')).set(as('developer')).expect(403);
    await ctx
      .http()
      .get(path(`/${periodId}/bundle`))
      .set(as('developer'))
      .expect(403);
    const other = (await seedOrganization(ctx.db)).id;
    await ctx.http().get(`/v1/console/organizations/${other}/evidence/${periodId}`).set(as('owner')).expect(403);
  });

  it('refuses a bundle while the period is still being sealed', async () => {
    const repo = ctx.app.get(EvidenceRepository);
    const next = await repo.insert({
      organizationId: orgId,
      periodStart: DAY_END,
      periodEnd: new Date(DAY_END.getTime() + 86_400_000),
      ledgerCount: 0,
      ledgerHash: 'x',
      auditCount: 1,
      auditHash: 'y',
      previousManifestHash: seal.manifestHash,
      manifestHash: 'z',
      network: 'testnet',
      archiveStatus: 'DISABLED',
    });
    await ctx
      .http()
      .get(path(`/${next.id}/bundle`))
      .set(as('owner'))
      .expect(409);
    const { body } = await ctx
      .http()
      .get(path(`/${next.id}`))
      .set(as('owner'))
      .expect(200);
    expect(body).toMatchObject({ status: 'SEALING', seal: null });
  });

  it("keeps the Owner's Google Drive connection: status, connect and disconnect, each audited", async () => {
    const drive = ctx.app.get(EvidenceDriveRepository);
    const repo = ctx.app.get(EvidenceRepository);
    const status = async () => (await ctx.http().get(path('/drive')).set(as('owner')).expect(200)).body;
    expect(await status()).toMatchObject({ available: false, state: 'NOT_CONNECTED', pendingCount: 1 });
    await ctx.http().get(path('/drive')).set(as('developer')).expect(403);
    // This test deployment has no Google client secret: connecting is not available.
    await ctx
      .http()
      .post(path('/drive/connect'))
      .set(as('owner'))
      .send({ returnUrl: 'https://dash.example/audit' })
      .expect(503);

    await ctx.http().post(path('/drive/picker')).set(as('owner')).expect(503);
    await ctx.http().put(path('/drive/folder')).set(as('owner')).send({ folderId: null }).expect(503);
    // A Developer never reaches it: unavailable here comes first, as for connecting.
    await ctx.http().post(path('/drive/picker')).set(as('developer')).expect(503);

    // Saved earlier, into a Drive connected before.
    await ctx.db
      .update(schema.evidencePeriods)
      .set({ driveFolderId: 'old-folder', driveSavedAt: new Date() })
      .where(eq(schema.evidencePeriods.id, periodId));
    const grant = {
      organizationId: orgId,
      accountEmail: 'owner@example.com',
      refreshTokenCiphertext: 'v1.a.b.c',
      connectedByUserId: ownerId,
    };
    await drive.connect(grant, { type: 'USER', id: ownerId });
    // Access given, nothing saved until the Owner chooses where; what was saved before is saved again.
    expect(await status()).toMatchObject({
      state: 'CHOOSING_FOLDER',
      accountEmail: 'owner@example.com',
      folderUrl: null,
      locationName: null,
      pendingCount: 1,
      lastSavedAt: null,
    });
    expect(await drive.connected()).toEqual([]);

    const shared = { rootFolderId: 'root-folder', locationName: 'Kế toán', inSharedDrive: true };
    // Only with the grant the folder was made with: not another user's, nor one replaced meanwhile.
    const ownGrant = { connectedByUserId: ownerId, refreshTokenCiphertext: grant.refreshTokenCiphertext };
    const choose = (by: Partial<typeof ownGrant>) =>
      drive.chooseFolder(orgId, { ...ownGrant, ...by }, shared, { type: 'USER', id: ownerId });
    expect(await choose({ connectedByUserId: randomUUID() })).toBe(false);
    expect(await choose({ refreshTokenCiphertext: 'v1.other.account.grant' })).toBe(false);
    expect(await choose({})).toBe(true);
    expect(await status()).toMatchObject({
      state: 'CONNECTED',
      folderUrl: 'https://drive.google.com/drive/folders/root-folder',
      locationName: 'Kế toán',
      inSharedDrive: true,
    });
    expect(await drive.connected()).toHaveLength(1);

    // A run that started in the old folder writes nothing once the Owner changed folder: the period
    // it was saving, the next one, history.json and any problem all stay with the new folder.
    expect(await repo.setDriveFolder(periodId, 'period-in-old-root', 'root-folder')).toBe(true);
    const myDrive = { rootFolderId: 'root-2', locationName: 'My Drive', inSharedDrive: false };
    await drive.chooseFolder(orgId, ownGrant, myDrive, { type: 'USER', id: ownerId });
    await repo.markDriveSaved(periodId, 'period-in-old-root', new Date());
    expect(await repo.setDriveFolder(periodId, 'next-in-old-root', 'root-folder')).toBe(false);
    await drive.setHistoryFile(orgId, 'root-folder', 'history-in-old-root');
    await drive.setProblem(orgId, 'root-folder', 'Saving to Google Drive is delayed.');
    await drive.markBroken(orgId, 'root-folder', 'The OctaP records folder was deleted.');
    expect(await repo.unsavedToDrive(orgId, 10)).toHaveLength(1);
    const [row] = await ctx.db
      .select()
      .from(schema.evidenceDriveConnections)
      .where(eq(schema.evidenceDriveConnections.organizationId, orgId));
    expect(row).toMatchObject({ state: 'CONNECTED', rootFolderId: 'root-2', historyFileId: null, problem: null });

    await drive.markBroken(orgId, 'root-2', 'Google access was removed.');
    expect(await status()).toMatchObject({ state: 'BROKEN', problem: 'Google access was removed.' });
    expect(await drive.connected()).toEqual([]);
    // Choosing a folder again starts saving again.
    await drive.chooseFolder(orgId, ownGrant, shared, { type: 'USER', id: ownerId });
    expect(await status()).toMatchObject({ state: 'CONNECTED', problem: null });

    // Connecting again replaces it: that stops the Drive that was saving.
    await drive.connect(grant, { type: 'USER', id: ownerId });
    expect((await ctx.http().delete(path('/drive')).set(as('owner')).expect(200)).body).toMatchObject({
      state: 'NOT_CONNECTED',
    });
    await ctx.http().delete(path('/drive')).set(as('owner')).expect(404);
    const actions = (
      await ctx.db
        .select({ action: schema.auditLog.action, actorId: schema.auditLog.actorId })
        .from(schema.auditLog)
        .where(eq(schema.auditLog.targetId, orgId))
        .orderBy(schema.auditLog.occurredAt)
    ).map((row) => row.action);
    // The grant never given a folder, removed last, saved nothing: no record of stopping it.
    expect(actions).toEqual([
      'evidence_drive.connected',
      'evidence_drive.folder_changed',
      'evidence_drive.stopped',
      'evidence_drive.folder_changed',
      'evidence_drive.disconnected',
    ]);
  });

  it("records OctaP's daily check, counts changed periods, and never saves a changed one to Drive", async () => {
    const repo = ctx.app.get(EvidenceRepository);
    expect((await repo.dueForCheck(new Date(), 10)).map((p) => p.id)).toEqual([periodId]);
    const at = new Date();
    await repo.recordCheck(periodId, false, at);
    expect(await repo.dueForCheck(new Date(at.getTime() - 1), 10)).toEqual([]);
    expect(await repo.unsavedToDrive(orgId, 10)).toEqual([]);
    // Never saved, so not waiting either.
    expect((await repo.driveProgress(ctx.db, orgId)).pendingCount).toBe(0);
    const { body } = await ctx.http().get(path('')).set(as('owner')).expect(200);
    expect(body).toMatchObject({
      changedPeriodCount: 1,
      lastCheckedAt: at.toISOString(),
      items: [{ id: periodId, checkResult: 'MISMATCH', driveSavedAt: null }],
    });
  });

  it('keeps the tenant role out of writing periods', async () => {
    await expect(
      ctx.db.transaction(async (tx) => {
        await tx.execute(
          (await import('drizzle-orm'))
            .sql`select set_config('role', 'authenticated', true), set_config('app.current_tenant_id', ${orgId}, true)`,
        );
        await tx
          .update(schema.evidencePeriods)
          .set({ manifestHash: 'forged' })
          .where(eq(schema.evidencePeriods.id, periodId));
      }),
      // drizzle wraps the Postgres error: the refusal is on its cause.
    ).rejects.toMatchObject({
      cause: expect.objectContaining({ message: expect.stringMatching(/permission denied/) }),
    });
  });
});
