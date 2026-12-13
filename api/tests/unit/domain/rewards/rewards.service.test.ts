import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { RewardsService } from '#domain/rewards/rewards.service.js';
import { RewardsRuleError, type RewardsRepository } from '#infra/db/repositories/rewards.repository.js';
import type { PosRedemptionService } from '#domain/credits/pos-redemption.service.js';
import { OperationPayloadConflictError } from '#infra/db/repositories/operations.repository.js';
import type { CreditsRepository } from '#infra/db/repositories/credits.repository.js';
import type { VoucherCopiesRepository } from '#infra/db/repositories/voucher-copies.repository.js';
import { stub } from '../../../helpers/stub.js';
import { PROGRAMS_REPO, buildVoucher, programsRepoFor } from '../../../helpers/fixtures.js';

const KEY = { role: 'CREDENTIAL', credentialId: 'cred-1' } as const;

const sameOrgMember = stub<CreditsRepository>({
  findMemberOrganizationId: async () => 'org-1',
  findOperationForClaim: async () => undefined,
  findBeneficiaryAddress: async () => '0xmember',
});

function ownership(overrides: Record<string, unknown> = {}) {
  return {
    id: 'own-1',
    voucherId: 'v-1',
    organizationEndUserId: 'user-1',
    serialCode: 'DISCOUNT10-ABCD1234',
    status: 'AVAILABLE',
    claimedAt: new Date('2026-10-02T00:00:00Z'),
    redeemedAt: null,
    expiresAt: null,
    voucher: buildVoucher(),
    ...overrides,
  };
}

function service(rewardsRepo: { [K in keyof RewardsRepository]?: unknown }, creditsRepo = sameOrgMember) {
  return new RewardsService(
    stub<RewardsRepository>({
      findVoucherById: async () => buildVoucher({ pointsCost: 0 }),
      latestApprovals: async () => new Map(),
      expireDueFor: async () => undefined,
      ...rewardsRepo,
    }),
    creditsRepo,
    stub<PosRedemptionService>({}),
    PROGRAMS_REPO,
    stub<VoucherCopiesRepository>({ counts: async () => new Map() }),
  );
}

describe('RewardsService.createVoucher', () => {
  it('creates a voucher with defaults and parsed dates, and maps it to a DTO', async () => {
    // The dates below are fixed, and a voucher must stay usable for 24 hours from now: pin "now"
    // before them, so the test doesn't start failing once the real clock reaches them.
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-10-15T00:00:00Z'));
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const createVoucher = vi.fn(async () =>
      buildVoucher({ startsAt: new Date('2026-11-01T00:00:00Z'), expiresAt: new Date('2026-12-01T00:00:00Z') }),
    );

    const dto = await service({ findVoucherByCode: async () => undefined, createVoucher }).createVoucher(
      'org-1',
      {
        code: 'DISCOUNT10',
        title: '10% Off',
        discountType: 'PERCENTAGE',
        discountValue: '10.00',
        startsAt: '2026-11-01T00:00:00Z',
        expiresAt: '2026-12-01T00:00:00Z',
      },
      KEY,
    );

    expect(createVoucher).toHaveBeenCalledWith(
      expect.objectContaining({
        organizationId: 'org-1',
        pointsCost: 0,
        startsAt: new Date('2026-11-01T00:00:00Z'),
        expiresAt: new Date('2026-12-01T00:00:00Z'),
      }),
      // No transaction of the caller's: the repository opens its own.
      undefined,
      KEY,
    );
    expect(dto).toMatchObject({
      id: 'v-1',
      pointsCost: 50,
      startsAt: '2026-11-01T00:00:00.000Z',
      expiresAt: '2026-12-01T00:00:00.000Z',
      createdAt: '2026-10-01T00:00:00.000Z',
    });
  });

  it('leaves optional dates undefined and passes an explicit points cost through', async () => {
    const createVoucher = vi.fn(async () => buildVoucher());

    const dto = await service({ findVoucherByCode: async () => undefined, createVoucher }).createVoucher(
      'org-1',
      {
        code: 'X',
        title: 'X',
        discountType: 'FIXED_AMOUNT',
        discountValue: '10.00',
        pointsCost: 25,
      },
      KEY,
    );

    expect(createVoucher).toHaveBeenCalledWith(
      expect.objectContaining({ pointsCost: 25, startsAt: undefined, expiresAt: undefined }),
      undefined,
      KEY,
    );
    expect(dto.startsAt).toBeNull();
    expect(dto.expiresAt).toBeNull();
  });

  it('rejects a duplicate code within the organization', async () => {
    const create = service({ findVoucherByCode: async () => buildVoucher() }).createVoucher(
      'org-1',
      {
        code: 'DISCOUNT10',
        title: 't',
        discountType: 'PERCENTAGE',
        discountValue: '10.00',
      },
      KEY,
    );

    await expect(create).rejects.toThrow(/already exists for this organization/);
  });

  it('requires code, title, and either discountType or terms, for every route that creates one', async () => {
    const createVoucher = vi.fn();
    const svc = service({ findVoucherByCode: async () => undefined, createVoucher });
    const voucher = { code: 'C', title: 'T', discountType: 'FREE_ITEM' as const };
    for (const missing of ['code', 'title', 'discountType'] as const) {
      await expect(svc.createVoucher('org-1', { ...voucher, [missing]: '' }, KEY)).rejects.toThrow(
        /code, title, and either discountType or terms are required/,
      );
    }
    await expect(svc.createVoucher('org-1', undefined as never, KEY)).rejects.toThrow(/are required/);
    expect(createVoucher).not.toHaveBeenCalled();
  });

  it('refuses a draft whose window is already in the past, before writing anything', async () => {
    const createVoucher = vi.fn();
    const svc = service({ findVoucherByCode: async () => undefined, createVoucher });
    const draft = { code: 'C', title: 'T', discountType: 'FREE_ITEM' as const, status: 'DRAFT' as const };
    const hourAgo = new Date(Date.now() - 3_600_000).toISOString();
    await expect(svc.createVoucher('org-1', { ...draft, expiresAt: hourAgo }, KEY)).rejects.toThrow(
      'expiresAt must be in the future',
    );
    await expect(svc.createVoucher('org-1', { ...draft, startsAt: hourAgo }, KEY)).rejects.toThrow(
      'startsAt cannot be in the past',
    );
    expect(createVoucher).not.toHaveBeenCalled();
  });

  it('passes the caller transaction and actor to the repository on create and update', async () => {
    const tx = { tx: true } as never;
    const owner = { role: 'OWNER', userId: 'user-1' } as const;
    const createVoucher = vi.fn(async () => buildVoucher());
    const updateVoucher = vi.fn(async () => buildVoucher());
    const latestApprovals = vi.fn(async () => new Map());
    const svc = service({ findVoucherByCode: async () => undefined, createVoucher, updateVoucher, latestApprovals });

    const created = await svc.createVoucher(
      'org-1',
      { code: 'C', title: 'T', discountType: 'FREE_ITEM', status: 'DRAFT' },
      owner,
      tx,
    );
    expect(createVoucher).toHaveBeenCalledWith(expect.objectContaining({ code: 'C' }), tx, owner);
    // Its own approval request is read in the same transaction, before the write commits.
    expect(latestApprovals).toHaveBeenCalledWith('org-1', ['v-1'], tx);
    expect(created.approval).toBeNull();
    await svc.updateVoucher('org-1', 'v-1', { title: 'New' }, owner, tx);
    expect(updateVoucher).toHaveBeenCalledWith('org-1', 'v-1', { title: 'New' }, expect.any(Function), tx, owner, null);
  });

  it('maps approval requests, and a repository refusal to a 403', async () => {
    const submittedAt = new Date('2026-11-18T00:00:00Z');
    const request = {
      id: 'req-1',
      organizationId: 'org-1',
      voucherId: 'v-1',
      status: 'REJECTED',
      submittedByUserId: null,
      submittedByCredentialId: 'cred-1',
      reviewedById: 'owner-1',
      reason: 'Cap too high',
      snapshot: null,
      submittedAt,
      reviewedAt: submittedAt,
    };
    const svc = service({
      latestApprovals: async () => new Map([['v-1', request]]),
      submitVoucher: async () => {
        throw new RewardsRuleError('FORBIDDEN', 'no');
      },
    });
    expect((await svc.getVoucher('org-1', 'v-1')).approval).toEqual({
      id: 'req-1',
      status: 'REJECTED',
      submittedBy: { type: 'API_CREDENTIAL', id: 'cred-1' },
      submittedAt: '2026-11-18T00:00:00.000Z',
      reviewedById: 'owner-1',
      reviewedAt: '2026-11-18T00:00:00.000Z',
      reason: 'Cap too high',
      snapshot: null,
    });
    await expect(svc.submitVoucher('org-1', 'v-1', 'bd-1')).rejects.toMatchObject({ status: 403 });
  });
});

describe('RewardsService.listVouchers / getVoucher', () => {
  it('lists the organization’s vouchers as DTOs', async () => {
    const list = await service({
      listVouchersByOrganization: async () => [buildVoucher(), buildVoucher({ id: 'v-2' })],
    }).listVouchers('org-1', {});
    expect(list.map((v) => v.id)).toEqual(['v-1', 'v-2']);
  });

  it('leaves revoked vouchers out unless revoked=true asks for only them', async () => {
    const listVouchersByOrganization = vi.fn(async () => [buildVoucher()]);
    const svc = service({ listVouchersByOrganization });
    await svc.listVouchers('org-1', {});
    await svc.listVouchers('org-1', { revoked: 'false' });
    await svc.listVouchers('org-1', { revoked: 'true' });
    expect(listVouchersByOrganization.mock.calls).toEqual([
      ['org-1', { revoked: false }],
      ['org-1', { revoked: false }],
      ['org-1', { revoked: true }],
    ]);
    await expect(svc.listVouchers('org-1', { revoked: 'yes' })).rejects.toThrow(/revoked must be true or false/);
    await expect(svc.listVouchers('org-1', { status: 'REVOKED' })).rejects.toThrow(/Only revoked may be sent/);
  });

  it('shows a revoked voucher with when, who and why, and every other with no revocation', async () => {
    const revokedAt = new Date('2026-12-13T10:00:00.000Z');
    const [revoked, live] = await service({
      listVouchersByOrganization: async () => [
        buildVoucher({ status: 'REVOKED', revokedAt, revokedByUserId: 'owner-1', revokeReason: 'Wrong price' }),
        buildVoucher({ id: 'v-2' }),
      ],
    }).listVouchers('org-1', { revoked: 'true' });
    expect(revoked.revocation).toEqual({
      revokedAt: '2026-12-13T10:00:00.000Z',
      revokedBy: { type: 'USER', id: 'owner-1' },
      reason: 'Wrong price',
    });
    expect(live.revocation).toBeNull();
  });

  it('revokes through the repository and turns its refusal into a 409', async () => {
    const revokeVoucher = vi.fn(async () => buildVoucher({ status: 'REVOKED' }));
    const svc = service({ revokeVoucher });
    await expect(svc.revokeVoucher('org-1', 'v-1', 'owner-1', 'Wrong price')).resolves.toMatchObject({
      status: 'REVOKED',
    });
    expect(revokeVoucher).toHaveBeenCalledWith('org-1', 'v-1', 'owner-1', 'Wrong price', undefined);
    const refused = service({
      revokeVoucher: async () => {
        throw new RewardsRuleError(
          'CONFLICT',
          'Customers already claimed or were given this voucher; pause it instead',
        );
      },
    });
    await expect(refused.revokeVoucher('org-1', 'v-1', 'owner-1', 'Wrong price')).rejects.toMatchObject({
      status: 409,
    });
  });

  it('a voucher belonging to another organization is treated as not found', async () => {
    const rewards = service({
      findVoucherById: async (_organizationId: string, id: string) => (id === 'v-1' ? buildVoucher() : undefined),
    });

    expect((await rewards.getVoucher('org-1', 'v-1')).id).toBe('v-1');
    await expect(rewards.getVoucher('org-2', 'v-1')).rejects.toThrow(/not found/);
    await expect(rewards.getVoucher('org-1', 'v-missing')).rejects.toThrow(/not found/);
  });
});

describe('RewardsService claims and redemption', () => {
  const memberId = '11111111-1111-4111-8111-111111111111';
  it('delegates the entire claim to one atomic repository operation', async () => {
    const result = { voucherOwnershipId: 'own-1', serialCode: 'CODE-123', pointsDeducted: 25 };
    const claimVoucher = vi.fn(async () => result);
    expect(
      await service({ claimVoucher }).claimVoucher('org-1', 'v-1', {
        organizationEndUserId: memberId,
        idempotencyKey: 'claim-key',
      }),
    ).toEqual(result);
    expect(claimVoucher).toHaveBeenCalledWith('org-1', 'v-1', memberId, 'claim-key', {});
  });
  describe('a paid claim', () => {
    const reserved = {
      voucherOwnershipId: 'ownership-1',
      voucherId: 'v-1',
      organizationEndUserId: memberId,
      status: 'RESERVED',
      pointsCost: 25,
      pointsDeducted: 0,
      transactionId: 'tx-1',
      serialCode: 'CODE',
      claimedAt: '2026-10-29T00:00:00Z',
    };
    const hold = { transaction: { id: 'tx-1' }, accountId: '0xaccount', submittedDigest: null };

    function paidClaim({
      claim = reserved as Record<string, unknown>,
      previousOperation = undefined as unknown,
      beneficiary = '0xmember' as string | null,
      programs = PROGRAMS_REPO,
      sponsored = { status: 'PENDING', digest: 'digest', transactionBytes: 'bytes' } as Record<string, unknown>,
    } = {}) {
      const claimVoucher = vi.fn(async () => claim);
      const sponsorReservation = vi.fn(async () => sponsored);
      const findVoucherClaimHold = vi.fn(async () => hold);
      const getClaim = vi.fn(async () => ({ ...reserved, status: 'CANCELLED' }));
      const rewards = new RewardsService(
        stub<RewardsRepository>({
          findVoucherById: async () => buildVoucher({ pointsCost: 25 }),
          expireDueFor: async () => undefined,
          claimVoucher,
          getClaim,
        }),
        stub<CreditsRepository>({
          findBeneficiaryAddress: async () => beneficiary,
          findOperationForClaim: async () => previousOperation,
          findVoucherClaimHold,
        }),
        stub<PosRedemptionService>({ sponsorReservation }),
        programs,
        stub<VoucherCopiesRepository>({ counts: async () => new Map() }),
      );
      const run = (idempotencyKey: string | null = 'claim-key') =>
        rewards.claimVoucher('org-1', 'v-1', {
          organizationEndUserId: memberId,
          idempotencyKey: idempotencyKey as string,
        });
      return { run, claimVoucher, sponsorReservation, findVoucherClaimHold, getClaim };
    }

    it('sponsors the reservation it just made, returning signable bytes without debiting points', async () => {
      const { run, sponsorReservation, findVoucherClaimHold } = paidClaim();

      await expect(run()).resolves.toMatchObject({
        status: 'RESERVED',
        pointsDeducted: 0,
        digest: 'digest',
        transactionBytes: 'bytes',
      });
      expect(findVoucherClaimHold).toHaveBeenCalledWith('org-1', 'claim-key');
      expect(sponsorReservation).toHaveBeenCalledWith(
        'org-1',
        { organizationEndUserId: memberId, pointsAmount: 25, idempotencyKey: 'claim-key' },
        { ...hold, voucherTermsId: '0xterms' },
      );
    });

    it('requires an explicit idempotency key', async () => {
      const { run, claimVoucher } = paidClaim();
      await expect(run(null)).rejects.toThrow(/idempotencyKey/);
      expect(claimVoucher).not.toHaveBeenCalled();
    });

    it('refuses an organization with no provisioned program before reserving anything', async () => {
      const { run, claimVoucher } = paidClaim({ programs: programsRepoFor({}) });
      await expect(run()).rejects.toThrow(/no on-chain program provisioned/);
      expect(claimVoucher).not.toHaveBeenCalled();
    });

    it('refuses a member with no linked Sui address before reserving anything', async () => {
      const { run, claimVoucher } = paidClaim({ beneficiary: null });
      await expect(run()).rejects.toThrow(/no linked Sui address/);
      expect(claimVoucher).not.toHaveBeenCalled();
    });

    it('a retry under an accepted key skips the prechecks and resumes signing', async () => {
      const { run, claimVoucher, sponsorReservation } = paidClaim({
        previousOperation: { suiTxDigest: null },
        beneficiary: null,
      });
      await expect(run()).resolves.toMatchObject({ digest: 'digest' });
      expect(claimVoucher).toHaveBeenCalledWith('org-1', 'v-1', memberId, 'claim-key', {});
      expect(sponsorReservation).toHaveBeenCalledOnce();
    });

    it('a retry still refuses to sponsor once the program is gone', async () => {
      const { run, sponsorReservation } = paidClaim({
        previousOperation: { suiTxDigest: null },
        programs: programsRepoFor({}),
      });
      await expect(run()).rejects.toThrow(/no on-chain program provisioned/);
      expect(sponsorReservation).not.toHaveBeenCalled();
    });

    it('a claim the chain already settled is reported as is, with nothing to sign', async () => {
      const { run, sponsorReservation } = paidClaim({
        previousOperation: { suiTxDigest: 'D' },
        claim: { ...reserved, status: 'AVAILABLE', pointsDeducted: 25 },
      });
      await expect(run()).resolves.toMatchObject({ status: 'AVAILABLE', pointsDeducted: 25 });
      expect(sponsorReservation).not.toHaveBeenCalled();
    });

    it('re-reads the claim when the hold settled between reserving and sponsoring', async () => {
      const { run, getClaim } = paidClaim({ sponsored: { status: 'FAILED', digest: null, transactionBytes: null } });
      await expect(run()).resolves.toMatchObject({ status: 'CANCELLED' });
      expect(getClaim).toHaveBeenCalledWith('org-1', 'ownership-1');
    });
  });

  it.each([
    [new RewardsRuleError('NOT_FOUND', 'Voucher not found'), 'NotFoundException'],
    [new RewardsRuleError('INVALID', 'Insufficient points'), 'BadRequestException'],
    [new RewardsRuleError('CONFLICT', 'Claim has no saved result'), 'ConflictException'],
    [new OperationPayloadConflictError('claim-key'), 'ConflictException'],
    [Object.assign(new Error('duplicate key'), { code: '23505' }), 'ConflictException'],
  ])('maps the repository failure %s to %s', async (failure, name) => {
    const claimVoucher = vi.fn(async () => {
      throw failure;
    });
    await expect(
      service({ claimVoucher }).claimVoucher('org-1', 'v-1', { organizationEndUserId: memberId, idempotencyKey: 'k' }),
    ).rejects.toMatchObject({ name });
  });

  describe('grantVoucher', () => {
    const request = { organizationEndUserId: memberId, idempotencyKey: 'grant-1' };

    it('reserves a grant, spending nothing, with no bytes to sign', async () => {
      const claimVoucher = vi.fn(async () => ({ status: 'RESERVED', transactionId: null }));
      await expect(service({ claimVoucher }).grantVoucher('org-1', 'v-1', request)).resolves.toMatchObject({
        status: 'RESERVED',
      });
      expect(claimVoucher).toHaveBeenCalledWith('org-1', 'v-1', memberId, 'grant-1', { grant: true });
    });

    it("passes a console give's reason on to the copy", async () => {
      const claimVoucher = vi.fn(async () => ({ status: 'RESERVED', transactionId: null }));
      await service({ claimVoucher }).grantVoucher('org-1', 'v-1', request, { reason: 'Birthday treat' });
      expect(claimVoucher).toHaveBeenCalledWith('org-1', 'v-1', memberId, 'grant-1', {
        grant: true,
        reason: 'Birthday treat',
      });
    });

    it('validates the member and key, and needs an address on-chain', async () => {
      const claimVoucher = vi.fn();
      const rewards = service({ claimVoucher });
      await expect(rewards.grantVoucher('org-1', 'v-1', { ...request, organizationEndUserId: 'bad' })).rejects.toThrow(
        /UUID/,
      );
      await expect(rewards.grantVoucher('org-1', 'v-1', { ...request, idempotencyKey: '' })).rejects.toThrow(
        /idempotencyKey/,
      );
      const noAddress = stub<CreditsRepository>({
        findOperationForClaim: async () => undefined,
        findBeneficiaryAddress: async () => null,
      });
      await expect(service({ claimVoucher }, noAddress).grantVoucher('org-1', 'v-1', request)).rejects.toThrow(
        /no linked Sui address/,
      );
      expect(claimVoucher).not.toHaveBeenCalled();
    });

    it('a retry skips the prechecks, and a voucher from another organization is not found', async () => {
      const claimVoucher = vi.fn(async () => ({ status: 'RESERVED', transactionId: null }));
      const retrying = stub<CreditsRepository>({
        findOperationForClaim: async () => ({ id: 'op' }),
        findBeneficiaryAddress: async () => null,
      });
      await service({ claimVoucher }, retrying).grantVoucher('org-1', 'v-1', request);
      expect(claimVoucher).toHaveBeenCalledOnce();
      await expect(
        service({ findVoucherById: async () => buildVoucher({ organizationId: 'org-2' }) }).grantVoucher(
          'org-1',
          'v-1',
          request,
        ),
      ).rejects.toThrow(/not found/);
    });
  });

  it('rejects malformed members and claim keys before reaching the database', async () => {
    const claimVoucher = vi.fn();
    const rewards = service({ claimVoucher });
    await expect(
      rewards.claimVoucher('org-1', 'v-1', { organizationEndUserId: 'bad', idempotencyKey: 'k' }),
    ).rejects.toThrow(/UUID/);
    await expect(
      rewards.claimVoucher('org-1', 'v-1', { organizationEndUserId: memberId, idempotencyKey: '' }),
    ).rejects.toThrow(/idempotencyKey/);
    expect(claimVoucher).not.toHaveBeenCalled();
  });
});

describe('RewardsService.listMemberVouchers', () => {
  it('lists only this organization’s vouchers for the member', async () => {
    const list = await service({
      listOwnershipsByMember: async () => [
        ownership({ redeemedAt: new Date('2026-10-05T00:00:00Z'), expiresAt: new Date('2027-01-01T00:00:00Z') }),
        ownership({ id: 'own-foreign', voucher: buildVoucher({ organizationId: 'org-2' }) }),
      ],
    }).listMemberVouchers('org-1', 'user-1');

    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({
      id: 'own-1',
      redeemedAt: '2026-10-05T00:00:00.000Z',
      expiresAt: '2027-01-01T00:00:00.000Z',
      voucher: { id: 'v-1' },
    });
  });

  it('maps missing optional dates to null', async () => {
    const [entry] = await service({ listOwnershipsByMember: async () => [ownership()] }).listMemberVouchers(
      'org-1',
      'user-1',
    );
    expect(entry.redeemedAt).toBeNull();
    expect(entry.expiresAt).toBeNull();
  });

  it('rejects a cross-tenant member instead of silently returning an empty list', async () => {
    const list = service(
      { listOwnershipsByMember: () => expect.fail('membership check must happen first') },
      stub<CreditsRepository>({ findMemberOrganizationId: async () => 'org-2' }),
    ).listMemberVouchers('org-1', 'user-org2');

    await expect(list).rejects.toThrow(/was not found for this organization/);
  });
});

describe('RewardsService.listVoucherCopies', () => {
  const ownershipId = '00000000-0000-4000-8000-000000000001';
  const row = (id: string, patch: Record<string, unknown> = {}) => ({
    ownership: {
      ...ownership({ id }),
      refundPolicySnapshot: null,
      reissuedFromOwnershipId: null,
      issuedVia: 'GRANT',
      giveReason: null,
      reissueReason: null,
      ...patch,
    },
    member: { id: 'm-1', displayName: 'Lan' },
    pointsPaid: 0,
    claimDigest: 'ClaimD',
    useDigest: null,
    orderReference: null,
  });
  const copies = (page: unknown) => {
    const pageFn = vi.fn(async () => page);
    const rewards = new RewardsService(
      stub<RewardsRepository>({ expireDueFor: async () => undefined }),
      sameOrgMember,
      stub<PosRedemptionService>({}),
      PROGRAMS_REPO,
      stub<VoucherCopiesRepository>({ counts: async () => new Map(), page: pageFn }),
    );
    return { rewards, pageFn };
  };

  it("shows why a copy was given: the Owner's give reason, a reissue's, or none", async () => {
    const { rewards, pageFn } = copies([
      row('a', { giveReason: 'Birthday treat' }),
      row('b', { issuedVia: 'REISSUE', reissueReason: 'Wrong size' }),
      row('c', { issuedVia: 'PAID_CLAIM' }),
    ]);
    const page = await rewards.listVoucherCopies('org-1', 'v-1', {});
    expect(page.items.map((item) => item.reason)).toEqual(['Birthday treat', 'Wrong size', null]);
    expect(page.nextCursor).toBeNull();
    expect(pageFn).toHaveBeenCalledWith('org-1', 'v-1', expect.objectContaining({ limit: 25 }));
  });

  it('reads one row past the page to say another follows, and filters by status and serial', async () => {
    const { rewards, pageFn } = copies([row(ownershipId), row('extra')]);
    const page = await rewards.listVoucherCopies('org-1', 'v-1', {
      limit: '1',
      status: 'AVAILABLE,REDEEMED',
      serial: 'FREE',
      cursor: ownershipId,
    });
    expect(page.items).toHaveLength(1);
    expect(page.nextCursor).toBe(ownershipId);
    expect(pageFn).toHaveBeenCalledWith(
      'org-1',
      'v-1',
      expect.objectContaining({ limit: 1, statuses: ['AVAILABLE', 'REDEEMED'], serialPrefix: 'FREE' }),
    );
  });

  it("404s another organization's voucher", async () => {
    await expect(copies(null).rewards.listVoucherCopies('org-1', 'v-1', undefined)).rejects.toThrow(/not found/);
  });

  it.each([
    [{ other: 1 }, /Unsupported query fields: other/],
    [{ limit: '0' }, /limit must be 1/],
    [{ limit: '101' }, /limit must be 1/],
    [{ cursor: 'not-a-uuid' }, /Invalid cursor/],
    [{ status: 'LOST' }, /status must be a comma-separated list/],
    [{ status: 3 }, /status must be a comma-separated list/],
    [{ serial: '' }, /serial must be 1-100/],
    [{ serial: 'x'.repeat(101) }, /serial must be 1-100/],
  ])('refuses the query %o', async (query, message) => {
    await expect(copies([]).rewards.listVoucherCopies('org-1', 'v-1', query)).rejects.toThrow(message);
  });
});

describe('RewardsService.updateVoucher: dates in the past', () => {
  const dayAgo = new Date(Date.now() - 86_400_000);
  const stored = buildVoucher({ status: 'DRAFT', startsAt: dayAgo, expiresAt: null });
  // The repository merges the patch into the stored voucher and asks the service to check it.
  const repo = {
    updateVoucher: async (
      _org: string,
      _id: string,
      patch: Record<string, unknown>,
      validate: (merged: unknown, current: unknown) => void,
    ) => {
      const merged = { ...stored, ...patch };
      validate(merged, stored);
      return merged;
    },
  };

  it('keeps a saved start that has passed when it is sent back unchanged', async () => {
    await expect(
      service(repo).updateVoucher('org-1', 'v-1', { title: 'New title', startsAt: dayAgo.toISOString() }, KEY),
    ).resolves.toMatchObject({ title: 'New title' });
  });

  it('refuses moving a date into the past', async () => {
    const hourAgo = new Date(Date.now() - 3_600_000).toISOString();
    await expect(service(repo).updateVoucher('org-1', 'v-1', { startsAt: hourAgo }, KEY)).rejects.toThrow(
      'startsAt cannot be in the past',
    );
    await expect(service(repo).updateVoucher('org-1', 'v-1', { expiresAt: hourAgo }, KEY)).rejects.toThrow(
      'expiresAt must be in the future',
    );
  });
});
