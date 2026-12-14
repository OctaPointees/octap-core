import { describe, expect, it, vi } from 'vitest';
import { ConflictException } from '@nestjs/common';
import { ConsoleRewardsService } from '#domain/rewards/console-rewards.service.js';
import type { RewardsService } from '#domain/rewards/rewards.service.js';
import type { ReversalService } from '#domain/credits/reversal.service.js';
import {
  ConsoleAccessError,
  type ConsoleOrganizationsRepository,
} from '#infra/db/repositories/console-organizations.repository.js';

function setup(access: 'granted' | 'denied' = 'granted', role: 'OWNER' | 'BUSINESS_DEVELOPER' = 'OWNER') {
  const run = vi.fn(async (...args: unknown[]) => {
    if (access === 'denied') throw new ConsoleAccessError();
    return (args.at(-1) as (tx: unknown, role: string) => unknown)('tx', role);
  });
  const organizations = { withAccess: run, withOwnerAccess: run, withEditorAccess: run };
  const rewards = {
    listVouchers: vi.fn(async () => []),
    getVoucher: vi.fn(async () => ({ id: 'v-1' })),
    createVoucher: vi.fn(async () => ({ id: 'v-1' })),
    updateVoucher: vi.fn(async () => ({ id: 'v-1' })),
    submitVoucher: vi.fn(async () => ({ id: 'v-1' })),
    withdrawVoucher: vi.fn(async () => ({ id: 'v-1' })),
    approveVoucher: vi.fn(async () => ({ id: 'v-1' })),
    rejectVoucher: vi.fn(async () => ({ id: 'v-1' })),
    grantVoucher: vi.fn(async () => ({ voucherOwnershipId: 'own-1' })),
    endVoucherEarly: vi.fn(async () => ({ id: 'v-1', status: 'EXPIRED' })),
    voucherEndCopies: vi.fn(async () => ({
      copies: { paidUnused: 2, freeUnused: 1, used: 3, pending: 0 },
      refundable: [
        { id: 'own-1', serialCode: 'S-1', loyaltyTransactionId: 'tx-1' },
        { id: 'own-2', serialCode: 'S-2', loyaltyTransactionId: 'tx-2' },
      ],
    })),
  };
  const reversals = { reverseTransaction: vi.fn(async () => ({})) };
  const service = new ConsoleRewardsService(
    organizations as unknown as ConsoleOrganizationsRepository,
    rewards as unknown as RewardsService,
    reversals as unknown as ReversalService,
  );
  return { service, organizations, rewards, reversals };
}

const voucher = { code: 'C', title: 'T', discountType: 'FREE_ITEM' as const, pointsCost: 100 };
const owner = { role: 'OWNER', userId: 'user' };
const developer = { role: 'DEVELOPER', userId: 'user' };

describe('ConsoleRewardsService', () => {
  it('always creates a DRAFT inside the editor check, and refuses any other status', async () => {
    const { service, organizations, rewards } = setup();
    await service.create('user', 'org', voucher);
    expect(organizations.withEditorAccess).toHaveBeenCalledWith('user', 'org', expect.any(Function));
    expect(rewards.createVoucher).toHaveBeenLastCalledWith('org', { ...voucher, status: 'DRAFT' }, owner, 'tx');
    await service.create('user', 'org', { ...voucher, status: 'DRAFT' });
    expect(rewards.createVoucher).toHaveBeenCalledTimes(2);

    rewards.createVoucher.mockClear();
    organizations.withEditorAccess.mockClear();
    for (const status of ['ACTIVE', 'PAUSED', 'DEPLETED']) {
      expect(() => service.create('user', 'org', { ...voucher, status } as never)).toThrow(
        /created as DRAFT; activate it with PATCH/,
      );
    }
    expect(organizations.withEditorAccess).not.toHaveBeenCalled();
    expect(rewards.createVoucher).not.toHaveBeenCalled();
  });

  it('requires pointsCost, but allows 0, before any access check', async () => {
    const { service, organizations } = setup();
    const withoutCost: Record<string, unknown> = { ...voucher };
    delete withoutCost.pointsCost;
    expect(() => service.create('user', 'org', withoutCost as never)).toThrow(/pointsCost is required/);
    expect(() => service.create('user', 'org', null as never)).toThrow(/must be an object/);
    expect(organizations.withEditorAccess).not.toHaveBeenCalled();
    await expect(service.create('user', 'org', { ...voucher, pointsCost: 0 })).resolves.toEqual({ id: 'v-1' });
  });

  it("passes the caller's role on as the actor: a Business Developer writes as DEVELOPER", async () => {
    const { service, rewards } = setup('granted', 'BUSINESS_DEVELOPER');
    await service.create('user', 'org', voucher);
    expect(rewards.createVoucher).toHaveBeenLastCalledWith('org', { ...voucher, status: 'DRAFT' }, developer, 'tx');
    await service.update('user', 'org', 'v-1', { status: 'ACTIVE' });
    expect(rewards.updateVoucher).toHaveBeenCalledWith('org', 'v-1', { status: 'ACTIVE' }, developer, 'tx', null);
  });

  it('updates inside the editor check, and reads with Owner or Business Developer access', async () => {
    const { service, organizations, rewards } = setup();
    await service.update('user', 'org', 'v-1', { status: 'PAUSED' });
    expect(rewards.updateVoucher).toHaveBeenCalledWith('org', 'v-1', { status: 'PAUSED' }, owner, 'tx', null);

    await service.list('user', 'org');
    await service.detail('user', 'org', 'v-1');
    expect(organizations.withAccess).toHaveBeenCalledWith('user', 'org', false, expect.any(Function));
    expect(rewards.listVouchers).toHaveBeenCalledWith('org');
    expect(rewards.getVoucher).toHaveBeenCalledWith('org', 'v-1');
  });

  it('lets a Business Developer submit and withdraw; an Owner activates directly instead of submitting', async () => {
    const bd = setup('granted', 'BUSINESS_DEVELOPER');
    await bd.service.submit('user', 'org', 'v-1');
    expect(bd.rewards.submitVoucher).toHaveBeenCalledWith('org', 'v-1', 'user', 'tx');
    await bd.service.withdraw('user', 'org', 'v-1');
    expect(bd.rewards.withdrawVoucher).toHaveBeenCalledWith('org', 'v-1', 'user', 'tx');

    const own = setup();
    await expect(own.service.submit('user', 'org', 'v-1')).rejects.toThrow(/Owner needs no approval/);
    expect(own.rewards.submitVoucher).not.toHaveBeenCalled();
    await own.service.withdraw('user', 'org', 'v-1');
    expect(own.rewards.withdrawVoucher).toHaveBeenCalledWith('org', 'v-1', 'user', 'tx');
  });

  it('approves and rejects inside the Owner check, the submission the Owner reviewed, and requires a reason to reject', async () => {
    const { service, organizations, rewards } = setup();
    const approvalRequestId = '7b9f5a4e-1c2d-4e3f-8a9b-0c1d2e3f4a5b';
    await service.approve('user', 'org', 'v-1', { approvalRequestId });
    expect(organizations.withOwnerAccess).toHaveBeenCalledWith('user', 'org', expect.any(Function));
    expect(rewards.approveVoucher).toHaveBeenCalledWith('org', 'v-1', 'user', approvalRequestId, 'tx');
    await service.reject('user', 'org', 'v-1', { approvalRequestId, reason: '  Cap too high ' });
    expect(rewards.rejectVoucher).toHaveBeenCalledWith('org', 'v-1', 'user', approvalRequestId, 'Cap too high', 'tx');

    rewards.rejectVoucher.mockClear();
    for (const body of [{}, { reason: '  ' }, { reason: 'x'.repeat(501) }, null]) {
      expect(() => service.reject('user', 'org', 'v-1', { approvalRequestId, ...body } as never)).toThrow(
        /rejection reason is required/,
      );
    }
    expect(rewards.rejectVoucher).not.toHaveBeenCalled();
  });

  it('says which keys a rejection may send', () => {
    const { service } = setup();
    const approvalRequestId = '7b9f5a4e-1c2d-4e3f-8a9b-0c1d2e3f4a5b';
    expect(() => service.reject('user', 'org', 'v-1', { approvalRequestId, reason: 'ok', extra: 1 } as never)).toThrow(
      /Only approvalRequestId and reason may be sent/,
    );
  });

  it('takes the reviewed updatedAt apart from the change, and refuses one that is not a timestamp', async () => {
    const { service, rewards } = setup();
    const at = '2026-11-25T10:00:00.123Z';
    await service.update('user', 'org', 'v-1', { status: 'ACTIVE', expectedUpdatedAt: at });
    expect(rewards.updateVoucher).toHaveBeenCalledWith(
      'org',
      'v-1',
      { status: 'ACTIVE' },
      expect.anything(),
      'tx',
      new Date(at),
    );
    expect(() => service.update('user', 'org', 'v-1', { status: 'ACTIVE', expectedUpdatedAt: 'soon' })).toThrow(
      /expectedUpdatedAt must be/,
    );
  });

  it('refuses to approve or reject without the reviewed submission', () => {
    const { service, rewards } = setup();
    for (const body of [null, {}, { approvalRequestId: 'not-a-uuid' }, { approvalRequestId: 7 }]) {
      expect(() => service.approve('user', 'org', 'v-1', body as never)).toThrow(/approvalRequestId is required/);
      expect(() => service.reject('user', 'org', 'v-1', { ...(body ?? {}), reason: 'no' } as never)).toThrow(
        /approvalRequestId is required/,
      );
    }
    expect(() =>
      service.approve('user', 'org', 'v-1', {
        approvalRequestId: '7b9f5a4e-1c2d-4e3f-8a9b-0c1d2e3f4a5b',
        x: 1,
      } as never),
    ).toThrow(/Only approvalRequestId/);
    expect(rewards.approveVoucher).not.toHaveBeenCalled();
    expect(rewards.rejectVoucher).not.toHaveBeenCalled();
  });

  it('answers 403 when the access check refuses, and writes nothing', async () => {
    const { service, rewards } = setup('denied');
    await expect(service.create('user', 'org', voucher)).rejects.toMatchObject({
      name: 'ForbiddenException',
      message: expect.stringMatching(/Only an active Owner or Business Developer/),
    });
    await expect(service.update('user', 'org', 'v-1', { status: 'ACTIVE' })).rejects.toThrow(/Only an active Owner/);
    await expect(service.submit('user', 'org', 'v-1')).rejects.toThrow(/Only an active Owner/);
    const approvalRequestId = '7b9f5a4e-1c2d-4e3f-8a9b-0c1d2e3f4a5b';
    await expect(service.approve('user', 'org', 'v-1', { approvalRequestId })).rejects.toThrow(
      /Only an active Owner of an active/,
    );
    await expect(service.reject('user', 'org', 'v-1', { approvalRequestId, reason: 'no' })).rejects.toThrow(
      /approve or reject/,
    );
    await expect(service.list('user', 'org')).rejects.toThrow(/Owner or Business Developer/);
    await expect(service.detail('user', 'org', 'v-1')).rejects.toThrow(/Owner or Business Developer/);
    expect(rewards.createVoucher).not.toHaveBeenCalled();
    expect(rewards.updateVoucher).not.toHaveBeenCalled();
    expect(rewards.approveVoucher).not.toHaveBeenCalled();
  });

  it('lets other errors through unchanged', async () => {
    const { service, rewards } = setup();
    const failure = new Error('db down');
    rewards.updateVoucher.mockRejectedValueOnce(failure);
    await expect(service.update('user', 'org', 'v-1', { title: 'x' })).rejects.toBe(failure);
  });

  describe('give', () => {
    const body = { organizationEndUserId: 'm-1', reason: '  Birthday treat  ', idempotencyKey: 'k-1' };

    it("grants under the API grant's rules, with the trimmed reason kept for the copy", async () => {
      const { service, organizations, rewards } = setup();
      await expect(service.give('user', 'org', 'v-1', body)).resolves.toEqual({ voucherOwnershipId: 'own-1' });
      expect(organizations.withOwnerAccess).toHaveBeenCalledWith('user', 'org', expect.any(Function));
      expect(rewards.grantVoucher).toHaveBeenCalledWith(
        'org',
        'v-1',
        { organizationEndUserId: 'm-1', idempotencyKey: 'k-1' },
        { reason: 'Birthday treat' },
      );
      await service.give('user', 'org', 'v-1', { ...body, reason: 'a'.repeat(500) });
      expect(rewards.grantVoucher).toHaveBeenCalledTimes(2);
    });

    it('checks the Owner before reading the body, so a refused caller learns nothing from it', async () => {
      const { service, rewards } = setup('denied');
      await expect(service.give('user', 'org', 'v-1', { nonsense: true } as never)).rejects.toMatchObject({
        status: 403,
      });
      expect(rewards.grantVoucher).not.toHaveBeenCalled();
    });

    it('lets any other failure through unchanged', async () => {
      const { service, organizations } = setup();
      organizations.withOwnerAccess.mockRejectedValueOnce(new Error('database down'));
      await expect(service.give('user', 'org', 'v-1', body)).rejects.toThrow('database down');
    });

    it.each([
      ['an unknown field', { ...body, extra: 1 }, /Only organizationEndUserId, reason and idempotencyKey/],
      ['no reason', { ...body, reason: undefined }, /A reason is required/],
      ['an empty reason', { ...body, reason: '   ' }, /A reason is required/],
      ['a reason that is not text', { ...body, reason: 42 }, /A reason is required/],
      ['a reason over 500 characters', { ...body, reason: 'a'.repeat(501) }, /up to 500 characters/],
      ['no body', null, /A reason is required/],
    ])('refuses %s', async (_, input, message) => {
      const { service, rewards } = setup();
      await expect(service.give('user', 'org', 'v-1', input as never)).rejects.toThrow(message);
      expect(rewards.grantVoucher).not.toHaveBeenCalled();
    });
  });

  describe('end', () => {
    const live = { id: 'v-1', status: 'ACTIVE', publishStatus: 'PUBLISHED', expiresAt: null, endedEarly: null };

    it('ends the voucher inside the Owner check and refunds nothing unless asked', async () => {
      const { service, organizations, rewards, reversals } = setup();
      const result = await service.end('user', 'org', 'v-1', {});
      expect(organizations.withOwnerAccess).toHaveBeenCalledWith('user', 'org', expect.any(Function));
      expect(rewards.endVoucherEarly).toHaveBeenCalledWith('org', 'v-1', 'user', 'tx');
      expect(reversals.reverseTransaction).not.toHaveBeenCalled();
      expect(result).toMatchObject({ dryRun: false, refunded: 0, notRefunded: [] });
    });

    it('refunds each unused paid copy through its own reversal, after ending, and reports the ones refused', async () => {
      const { service, rewards, reversals } = setup();
      rewards.voucherEndCopies.mockResolvedValueOnce({
        copies: { paidUnused: 3, freeUnused: 0, used: 0, pending: 0 },
        refundable: ['1', '2', '3'].map((n) => ({
          id: `own-${n}`,
          serialCode: `S-${n}`,
          loyaltyTransactionId: `tx-${n}`,
        })),
      });
      reversals.reverseTransaction
        .mockResolvedValueOnce({})
        .mockRejectedValueOnce(new ConflictException('Unused coupon refunds are disabled'))
        .mockRejectedValueOnce(new Error('connection reset: secret host'));
      const result = await service.end('user', 'org', 'v-1', { refundUnused: true });
      expect(rewards.endVoucherEarly.mock.invocationCallOrder[0]).toBeLessThan(
        reversals.reverseTransaction.mock.invocationCallOrder[0],
      );
      expect(reversals.reverseTransaction).toHaveBeenCalledWith(
        'org',
        { transactionId: 'tx-1', idempotencyKey: 'voucher-end:own-1', reason: expect.any(String) },
        undefined,
        { onlyUnused: true },
      );
      expect(result.refunded).toBe(1);
      expect(result.notRefunded).toEqual([
        { voucherOwnershipId: 'own-2', serialCode: 'S-2', reason: 'Unused coupon refunds are disabled' },
        // Anything that isn't Core's own refusal stays generic: no driver or host text.
        { voucherOwnershipId: 'own-3', serialCode: 'S-3', reason: 'It could not be refunded; try again' },
      ]);
    });

    it('a dry run only counts, and refuses a voucher that cannot be ended', async () => {
      const { service, rewards, reversals } = setup();
      rewards.getVoucher.mockResolvedValueOnce(live as never);
      const result = await service.end('user', 'org', 'v-1', { dryRun: true, refundUnused: true });
      expect(result).toMatchObject({ dryRun: true, copies: { paidUnused: 2, freeUnused: 1, used: 3, pending: 0 } });
      expect(rewards.endVoucherEarly).not.toHaveBeenCalled();
      expect(reversals.reverseTransaction).not.toHaveBeenCalled();

      rewards.getVoucher.mockResolvedValueOnce({ ...live, status: 'DRAFT', publishStatus: 'NOT_PUBLISHED' } as never);
      await expect(service.end('user', 'org', 'v-1', { dryRun: true })).rejects.toMatchObject({ status: 409 });
    });

    it.each([
      [{ reason: 'x' }, /Only refundUnused and dryRun/],
      [{ refundUnused: 'yes' }, /refundUnused must be true or false/],
      [{ dryRun: 1 }, /dryRun must be true or false/],
    ])('refuses %j before any access check', async (input, message) => {
      const { service, organizations } = setup();
      await expect(service.end('user', 'org', 'v-1', input as never)).rejects.toThrow(message);
      expect(organizations.withOwnerAccess).not.toHaveBeenCalled();
    });

    it('is Owner only', async () => {
      const { service, rewards } = setup('denied');
      await expect(service.end('user', 'org', 'v-1', {})).rejects.toMatchObject({ status: 403 });
      expect(rewards.endVoucherEarly).not.toHaveBeenCalled();
    });
  });
});
