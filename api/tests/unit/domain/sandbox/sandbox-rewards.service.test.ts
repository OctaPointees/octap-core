import { describe, expect, it, vi } from 'vitest';
import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { SandboxHoldReleasedError } from '#infra/db/repositories/sandbox.repository.js';
import { SandboxRewardsService } from '#domain/sandbox/sandbox-rewards.service.js';

const ORG = '1c9b7b1f-7b9c-4d9f-8b3a-4e8c3d2f5a61';
const MEMBER = '0b8a6a0e-6a8b-4c8e-9a2f-3d7b2c1e4f50';
const tenant = { organizationId: ORG, credentialId: 'cred' } as never;

function service(memberOrg: string | null = ORG) {
  const sandbox = {
    claimVoucher: vi.fn(),
    findVoucherCopy: vi.fn(async () => undefined),
    memberVoucherCopies: vi.fn(async () => []),
    cancelVoucherUse: vi.fn(async (): Promise<'CANCELLED' | 'USED' | undefined> => undefined),
    finalizeVoucherUse: vi.fn(async (): Promise<unknown> => undefined),
  };
  const creditsRepo = { findMemberOrganizationId: vi.fn(async () => memberOrg) };
  return { svc: new SandboxRewardsService(sandbox as never, creditsRepo as never), sandbox };
}

describe('SandboxRewardsService: what it refuses before touching the sandbox', () => {
  it('checks a claim’s member and key, and a member of another organization is a 404', async () => {
    const { svc, sandbox } = service();
    await expect(svc.claim(tenant, 'v', { organizationEndUserId: 'x', idempotencyKey: 'k' })).rejects.toThrow(
      BadRequestException,
    );
    await expect(svc.claim(tenant, 'v', { organizationEndUserId: MEMBER, idempotencyKey: '' })).rejects.toThrow(
      'idempotencyKey',
    );
    await expect(
      service('another-org').svc.claim(tenant, 'v', { organizationEndUserId: MEMBER, idempotencyKey: 'k' }),
    ).rejects.toThrow(NotFoundException);
    expect(sandbox.claimVoucher).not.toHaveBeenCalled();
  });

  it('answers 404 for an unknown copy or a member of another organization', async () => {
    await expect(service().svc.getClaim(ORG, MEMBER)).rejects.toThrow('Sandbox voucher not found');
    await expect(service(null).svc.memberVouchers(ORG, MEMBER)).rejects.toThrow(NotFoundException);
    expect(await service().svc.memberVouchers(ORG, MEMBER)).toEqual([]);
  });

  it('cancels a prepared use once: unknown is 404, already used is 409, a bad key is 400', async () => {
    const { svc, sandbox } = service();
    await expect(svc.cancelUse(ORG, { idempotencyKey: 'bad key' })).rejects.toThrow(BadRequestException);
    await expect(svc.cancelUse(ORG, { idempotencyKey: 'use-1' })).rejects.toThrow(NotFoundException);
    sandbox.cancelVoucherUse.mockResolvedValueOnce('USED');
    await expect(svc.cancelUse(ORG, { idempotencyKey: 'use-1' })).rejects.toThrow(ConflictException);
    sandbox.cancelVoucherUse.mockResolvedValueOnce('CANCELLED');
    expect(await svc.cancelUse(ORG, { idempotencyKey: 'use-1' })).toEqual({
      idempotencyKey: 'use-1',
      status: 'CANCELLED',
      isSandbox: true,
    });
  });

  it('finalizes nothing for an unknown digest, and a released hold is a 409', async () => {
    const { svc, sandbox } = service();
    await expect(svc.finalizeUse({ digest: 'sandbox_x', signature: 's' } as never)).rejects.toThrow(NotFoundException);
    sandbox.finalizeVoucherUse.mockRejectedValueOnce(new SandboxHoldReleasedError('released'));
    await expect(svc.finalizeUse({ digest: 'sandbox_x', signature: 's' } as never)).rejects.toThrow(ConflictException);
    sandbox.finalizeVoucherUse.mockRejectedValueOnce(new Error('boom'));
    await expect(svc.finalizeUse({ digest: 'sandbox_x', signature: 's' } as never)).rejects.toThrow('boom');
  });
});
