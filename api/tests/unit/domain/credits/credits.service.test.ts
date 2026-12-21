import { describe, expect, it, vi } from 'vitest';
import { BadRequestException } from '@nestjs/common';
import { CreditsService } from '#domain/credits/credits.service.js';
import type { CreditsRepository } from '#infra/db/repositories/credits.repository.js';
import type { IndexerRepository } from '#infra/db/repositories/indexer.repository.js';
import { stub } from '../../../helpers/stub.js';
import { PROGRAMS_REPO, buildLoyaltyTransaction } from '../../../helpers/fixtures.js';

const settled = {
  confirmedBalance: 100,
  pendingEarn: 0,
  pendingRedemption: 0,
  lifetimeEarned: 100,
  lifetimeRedeemed: 0,
};
const noCursor = stub<IndexerRepository>({ getCursor: async () => undefined });

describe('CreditsService.getBalance', () => {
  it('a member from another organization is treated as not found', async () => {
    const repo = stub<CreditsRepository>({
      findMemberOrganizationId: async (id: string) => (id === 'user-org1' ? 'org-1' : 'org-2'),
      expireDueBucketsForMember: async () => 0,
      releaseAbandonedPosHoldsForMember: async () => 0,
      getOrCreateCreditOwnership: async () => settled,
    });
    const service = new CreditsService(repo, noCursor, PROGRAMS_REPO);

    expect((await service.getBalance('org-1', 'user-org1')).confirmedBalance).toBe(100);
    await expect(service.getBalance('org-1', 'user-org2')).rejects.toThrow(/was not found for this organization/);
  });

  it('carries asOfCheckpoint/observedAt, and stale flips while anything is pending', async () => {
    let ownership = { ...settled };
    const repo = stub<CreditsRepository>({
      findMemberOrganizationId: async () => 'org-1',
      expireDueBucketsForMember: async () => 0,
      releaseAbandonedPosHoldsForMember: async () => 0,
      getOrCreateCreditOwnership: async () => ownership,
    });
    const indexerRepo = stub<IndexerRepository>({
      getCursor: async (stream: string) =>
        stream === 'octap::credit_account' ? { lastCheckpoint: '394761967' } : undefined,
    });
    const service = new CreditsService(repo, indexerRepo, PROGRAMS_REPO);

    const balance = await service.getBalance('org-1', 'user-1');
    expect(balance).toMatchObject({
      organizationEndUserId: 'user-1',
      confirmedBalance: 100,
      lifetimeEarned: 100,
      lifetimeRedeemed: 0,
      asOfCheckpoint: '394761967',
      stale: false,
    });
    expect(Number.isNaN(Date.parse(balance.observedAt))).toBe(false);

    ownership = { ...ownership, pendingEarn: 25 };
    expect((await service.getBalance('org-1', 'user-1')).stale).toBe(true);

    ownership = { ...ownership, pendingEarn: 0, pendingRedemption: 10 };
    expect((await service.getBalance('org-1', 'user-1')).stale).toBe(true);
  });

  it('reports a null checkpoint before the indexer has run', async () => {
    const repo = stub<CreditsRepository>({
      findMemberOrganizationId: async () => 'org-1',
      expireDueBucketsForMember: async () => 0,
      releaseAbandonedPosHoldsForMember: async () => 0,
      getOrCreateCreditOwnership: async () => settled,
    });

    expect(
      (await new CreditsService(repo, noCursor, PROGRAMS_REPO).getBalance('org-1', 'user-1')).asOfCheckpoint,
    ).toBeNull();
  });

  it('sweeps due buckets before reading the balance (lazy expiry)', async () => {
    const order: unknown[] = [];
    const repo = stub<CreditsRepository>({
      findMemberOrganizationId: async () => 'org-1',
      expireDueBucketsForMember: async (member: unknown) => {
        order.push(['expire', member]);
        return 2500;
      },
      releaseAbandonedPosHoldsForMember: async () => 0,
      getOrCreateCreditOwnership: async () => {
        order.push(['read']);
        return { ...settled, confirmedBalance: 0, lifetimeEarned: 2500 };
      },
    });

    const balance = await new CreditsService(repo, noCursor, PROGRAMS_REPO).getBalance('org-1', 'user-1');

    expect(order).toEqual([['expire', { organizationId: 'org-1', organizationEndUserId: 'user-1' }], ['read']]);
    expect(balance.confirmedBalance).toBe(0);
  });
});

describe('CreditsService.getBalance abandoned POS holds (OCT-244)', () => {
  it('releases the member’s abandoned POS holds before reading the balance', async () => {
    const order: unknown[] = [];
    const repo = stub<CreditsRepository>({
      findMemberOrganizationId: async () => 'org-1',
      expireDueBucketsForMember: async () => 0,
      releaseAbandonedPosHoldsForMember: async (member: unknown) => {
        order.push(['release', member]);
        return 50;
      },
      getOrCreateCreditOwnership: async () => {
        order.push(['read']);
        return settled;
      },
    });

    await new CreditsService(repo, noCursor, PROGRAMS_REPO).getBalance('org-1', 'user-1');

    expect(order).toEqual([['release', { organizationId: 'org-1', organizationEndUserId: 'user-1' }], ['read']]);
  });
});

describe('CreditsService.listTransactions', () => {
  const MEMBER_CURSOR = '00000000-0000-4000-8000-000000000001';
  const service = (repo: CreditsRepository) => new CreditsService(repo, noCursor, PROGRAMS_REPO);

  it('maps rows to DTOs, including the blockchain digest when there is one', async () => {
    const listTransactionPageByMember = vi.fn(async () => ({
      rows: [
        {
          row: buildLoyaltyTransaction({ id: 'tx-1', blockchainTransactionId: 'btx-1', metadata: { a: 1 } }),
          digest: 'DIGEST-1',
          confirmedAt: new Date('2026-10-01T00:00:05Z'),
          command: null,
        },
        {
          row: buildLoyaltyTransaction({ id: 'tx-2', transactionType: 'REDEEM' }),
          digest: null,
          confirmedAt: null,
          command: null,
        },
        {
          // Confirmed in OctaP at once; its chain mirror is still on its way.
          row: buildLoyaltyTransaction({ id: 'tx-3', transactionType: 'REVERSAL' }),
          digest: null,
          confirmedAt: null,
          command: { status: 'PROCESSING', suiTxDigest: null, updatedAt: new Date('2026-10-01T00:00:06Z') },
        },
      ],
      nextCursor: 'tx-2',
    }));
    const repo = stub<CreditsRepository>({
      findMemberOrganizationId: async () => 'org-1',
      listTransactionPageByMember,
    });

    const result = await service(repo).listTransactions('org-1', 'user-1', { limit: '10', cursor: MEMBER_CURSOR });

    expect(listTransactionPageByMember).toHaveBeenCalledWith('org-1', 'user-1', 10, MEMBER_CURSOR, {}, {});
    expect(result.nextCursor).toBe('tx-2');
    expect(result.items[0]).toEqual({
      id: 'tx-1',
      organizationId: 'org-1',
      organizationEndUserId: 'user-1',
      createdByMembershipId: null,
      blockchainTransactionId: 'btx-1',
      blockchainDigest: 'DIGEST-1',
      confirmedAt: '2026-10-01T00:00:05.000Z',
      transactionType: 'EARN',
      pointsAmount: 50,
      purchaseAmount: null,
      estimatedPoints: null,
      idempotencyKey: 'earn-1',
      receiptReference: null,
      status: 'CONFIRMED',
      failureCode: null,
      ledger: { status: 'CONFIRMED', digest: 'DIGEST-1', confirmedAt: '2026-10-01T00:00:05.000Z' },
      metadata: { a: 1 },
      campaignId: null,
      multiplierBps: 10_000,
      level: null,
      createdAt: '2026-10-01T00:00:00.000Z',
      updatedAt: '2026-10-01T00:00:00.000Z',
    });
    expect(result.items[1].blockchainDigest).toBeNull();
    expect(result.items[1].confirmedAt).toBeNull();
    expect(result.items[2].status).toBe('CONFIRMED');
    expect(result.items[2].ledger).toEqual({
      status: 'PENDING',
      digest: null,
      confirmedAt: null,
      waiting: { reason: 'SENT', since: '2026-10-01T00:00:06.000Z' },
    });
  });

  it('says why a FAILED transaction failed', async () => {
    const row = (status: 'FAILED' | 'CONFIRMED') => ({
      row: buildLoyaltyTransaction({ id: `tx-${status}`, status, failureCode: 'BUDGET_EXHAUSTED' }),
      digest: null,
      confirmedAt: null,
      command: null,
    });
    const repo = stub<CreditsRepository>({
      findMemberOrganizationId: async () => 'org-1',
      listTransactionPageByMember: async () => ({ rows: [row('FAILED'), row('CONFIRMED')], nextCursor: null }),
    });

    const result = await service(repo).listTransactions('org-1', 'user-1', {});

    expect(result.items.map((item) => item.failureCode)).toEqual(['BUDGET_EXHAUSTED', null]);
  });

  it('lists the organization’s history with validated filters', async () => {
    const listTransactionPageByOrganization = vi.fn(async () => ({ rows: [], nextCursor: null }));
    const repo = stub<CreditsRepository>({ listTransactionPageByOrganization });
    const svc = service(repo);
    await svc.listOrganizationTransactions('org-1', { type: 'EARN', status: 'CONFIRMED', limit: '5' });
    expect(listTransactionPageByOrganization).toHaveBeenCalledWith(
      'org-1',
      { type: 'EARN', status: 'CONFIRMED', memberId: undefined, campaignId: undefined, credentialId: undefined },
      5,
      undefined,
    );
    const campaignId = '7a0c2b1e-4d3f-4e5a-9b8c-1d2e3f4a5b6c';
    await svc.listOrganizationTransactions('org-1', { campaignId });
    expect(listTransactionPageByOrganization).toHaveBeenLastCalledWith(
      'org-1',
      { type: undefined, status: undefined, memberId: undefined, campaignId, credentialId: undefined },
      25,
      undefined,
    );
    // One API key's writes: the earns, redemptions, claims and reversals it made.
    const credentialId = '0b6f3a2c-8e1d-4c7a-9f5e-2d4b6a8c0e1f';
    await svc.listOrganizationTransactions('org-1', { credentialId });
    expect(listTransactionPageByOrganization).toHaveBeenLastCalledWith(
      'org-1',
      { type: undefined, status: undefined, memberId: undefined, campaignId: undefined, credentialId },
      25,
      undefined,
    );
    // One order number, exactly as the earn sent it.
    await svc.listOrganizationTransactions('org-1', { receiptReference: 'ORDER-1042' });
    expect(listTransactionPageByOrganization).toHaveBeenLastCalledWith(
      'org-1',
      expect.objectContaining({ receiptReference: 'ORDER-1042' }),
      25,
      undefined,
    );
    for (const query of [
      { receiptReference: 'x'.repeat(201) },
      { receiptReference: ['a', 'b'] },
      { type: 'GIFT' },
      { status: 'DONE' },
      { memberId: 'nope' },
      { campaignId: 'nope' },
      { credentialId: 'nope' },
      { limit: '0' },
      { sort: 'asc' },
    ]) {
      await expect(svc.listOrganizationTransactions('org-1', query)).rejects.toMatchObject({
        name: 'BadRequestException',
      });
    }
  });

  it('defaults to 25 rows from the newest', async () => {
    const listTransactionPageByMember = vi.fn(async () => ({ rows: [], nextCursor: null }));
    const repo = stub<CreditsRepository>({
      findMemberOrganizationId: async () => 'org-1',
      listTransactionPageByMember,
    });

    expect(await service(repo).listTransactions('org-1', 'user-1')).toEqual({ items: [], nextCursor: null });
    expect(listTransactionPageByMember).toHaveBeenCalledWith('org-1', 'user-1', 25, undefined, {}, {});
  });

  it('rejects a bad limit or cursor before reading, and a cursor from another member', async () => {
    const repo = stub<CreditsRepository>({
      findMemberOrganizationId: async () => 'org-1',
      listTransactionPageByMember: async () => null,
    });
    for (const query of [{ limit: '0' }, { limit: '101' }, { limit: 'x' }, { cursor: 'bad' }])
      await expect(service(repo).listTransactions('org-1', 'user-1', query)).rejects.toThrow(BadRequestException);
    await expect(service(repo).listTransactions('org-1', 'user-1', { cursor: MEMBER_CURSOR })).rejects.toThrow(
      'Invalid cursor',
    );
  });

  it('rejects a member from another organization', async () => {
    const repo = stub<CreditsRepository>({
      findMemberOrganizationId: async () => 'org-2',
      listTransactionPageByMember: () => expect.fail('membership check must happen first'),
    });

    await expect(service(repo).listTransactions('org-1', 'user-1')).rejects.toThrow(/not found/);
  });
});

describe('CreditsService.getBalance programId', () => {
  const repo = stub<CreditsRepository>({
    findMemberOrganizationId: async () => 'org-1',
    expireDueBucketsForMember: async () => 0,
    releaseAbandonedPosHoldsForMember: async () => 0,
    getOrCreateCreditOwnership: async () => settled,
  });
  const service = new CreditsService(repo, noCursor, PROGRAMS_REPO);

  it.each(['program-org-1', '0xprogram-org-1'])('accepts the organization program %s', async (programId) => {
    expect((await service.getBalance('org-1', 'user-1', programId)).confirmedBalance).toBe(100);
  });

  it('rejects another program instead of ignoring programId', async () => {
    await expect(service.getBalance('org-1', 'user-1', 'another-program')).rejects.toMatchObject({ status: 404 });
  });
});
