import { describe, expect, it, vi } from 'vitest';
import { Logger } from '@nestjs/common';
import { ProgramsService } from '#domain/programs/programs.service.js';
import type { ProgramsRepository } from '#infra/db/repositories/programs.repository.js';
import type { ProgramAdminClient } from '#infra/clients/sui/program-admin.client.js';
import { stub } from '../../../helpers/stub.js';

const PROVISION_PARAMS = {
  organizationId: 'org-1',
  earnBps: 100,
  pointValueVnd: 1000,
  noticeDays: 30,
  expiryMs: 2_592_000_000,
  issuerRecipient: '0xissuer',
  shardCount: 2,
  totalBudget: 1_000_000,
  budgetCap: 2_000_000,
};

const PROVISIONED = {
  programId: '0xprogram',
  adminCapId: '0xadmincap',
  policyVersionId: '0xpolicy',
  issuerCapId: '0xissuercap',
  operationShardIds: ['0xop0', '0xop1'],
  budgetShardIds: ['0xbudget0', '0xbudget1'],
};

const uniqueViolation = () => Object.assign(new Error('Failed query'), { cause: { code: '23505' } });

describe('ProgramsService.provisionForOrganization', () => {
  it('reserves the organization before minting, then activates the row with the on-chain ids', async () => {
    const calls: string[] = [];
    const reserve = vi.fn(async (params: object) => {
      calls.push('reserve');
      return { id: 'program-row-1', ...params, status: 'PROVISIONING' };
    });
    const provisionProgram = vi.fn(async () => {
      calls.push('provisionProgram');
      return PROVISIONED;
    });
    const activate = vi.fn(async (id: string, chainIds: object) => {
      calls.push('activate');
      return { id, status: 'ACTIVE', ...chainIds };
    });

    const result = await new ProgramsService(
      stub<ProgramsRepository>({ reserve, activate }),
      stub<ProgramAdminClient>({ provisionProgram }),
    ).provisionForOrganization(PROVISION_PARAMS);

    expect(calls).toEqual(['reserve', 'provisionProgram', 'activate']);
    expect(reserve).toHaveBeenCalledWith({
      organizationId: 'org-1',
      policyVersion: 1,
      earnBps: 100,
      pointValueVnd: 1000,
      noticeDays: 30,
      expiryMs: 2_592_000_000,
      shardCount: 2,
      totalBudget: 1_000_000,
      budgetCap: 2_000_000,
    });
    // The cap and the point value are Core's alone: the chain only ever sees the budget and the rate.
    expect(provisionProgram).toHaveBeenCalledWith({
      earnBps: 100,
      expiryMs: 2_592_000_000,
      issuerRecipient: '0xissuer',
      shardCount: 2,
      totalBudget: 1_000_000,
    });
    expect(activate).toHaveBeenCalledWith('program-row-1', {
      programControlId: '0xprogram',
      adminCapId: '0xadmincap',
      policyVersionId: '0xpolicy',
      issuerCapId: '0xissuercap',
      operationShardIds: ['0xop0', '0xop1'],
      budgetShardIds: ['0xbudget0', '0xbudget1'],
    });
    expect(result).toMatchObject({ status: 'ACTIVE', programControlId: '0xprogram' });
  });

  it.each([
    ['drizzle-wrapped', uniqueViolation()],
    ['raw postgres-js', Object.assign(new Error('duplicate key'), { code: '23505' })],
  ])('a losing concurrent reservation (%s) is a ConflictException and never touches the chain', async (_label, err) => {
    const provisionProgram = vi.fn();
    const provision = new ProgramsService(
      stub<ProgramsRepository>({
        reserve: async () => {
          throw err;
        },
      }),
      stub<ProgramAdminClient>({ provisionProgram }),
    ).provisionForOrganization(PROVISION_PARAMS);

    await expect(provision).rejects.toMatchObject({
      name: 'ConflictException',
      message: expect.stringMatching(/already has a program/),
    });
    expect(provisionProgram).not.toHaveBeenCalled();
  });

  it('a non-unique reservation failure is rethrown as-is, not mapped to a conflict', async () => {
    const provision = new ProgramsService(
      stub<ProgramsRepository>({
        reserve: async () => {
          throw new Error('connection reset');
        },
      }),
      stub<ProgramAdminClient>(),
    ).provisionForOrganization(PROVISION_PARAMS);

    await expect(provision).rejects.toThrow('connection reset');
  });

  it('an on-chain failure releases the reservation so the organization can retry', async () => {
    const release = vi.fn(async () => {});
    const provision = new ProgramsService(
      stub<ProgramsRepository>({ reserve: async (params: object) => ({ id: 'program-row-1', ...params }), release }),
      stub<ProgramAdminClient>({
        provisionProgram: async () => {
          throw new Error('create_program failed on-chain');
        },
      }),
    ).provisionForOrganization(PROVISION_PARAMS);

    await expect(provision).rejects.toThrow(/create_program failed/);
    expect(release).toHaveBeenCalledWith('program-row-1');
  });

  it('a DB failure after minting keeps the reservation, blocking a duplicate mint', async () => {
    const release = vi.fn();
    const provision = new ProgramsService(
      stub<ProgramsRepository>({
        reserve: async (params: object) => ({ id: 'program-row-1', ...params }),
        activate: async () => {
          throw new Error('connection reset');
        },
        release,
      }),
      stub<ProgramAdminClient>({ provisionProgram: async () => PROVISIONED }),
    ).provisionForOrganization(PROVISION_PARAMS);

    await expect(provision).rejects.toThrow('connection reset');
    expect(release).not.toHaveBeenCalled();
  });
});

describe('ProgramsService.topUpBudget', () => {
  const ACTIVE_ROW = {
    id: 'program-row-1',
    status: 'ACTIVE',
    adminCapId: '0xadmincap',
    budgetShardIds: ['0xbudget0', '0xbudget1'],
  };

  it("tops up the organization's own program with its AdminCap and budget shards", async () => {
    const topUps = { digest: 'D', shards: [{ budgetShardId: '0xbudget0', amount: 50, remaining: 50 }] };
    const topUpBudget = vi.fn(async () => topUps);
    const findByOrganization = vi.fn(async () => ACTIVE_ROW);

    const result = await new ProgramsService(
      stub<ProgramsRepository>({ findByOrganization }),
      stub<ProgramAdminClient>({ topUpBudget }),
    ).topUpBudget({ organizationId: 'org-1', amount: 100 });

    expect(findByOrganization).toHaveBeenCalledWith('org-1');
    expect(topUpBudget).toHaveBeenCalledWith({
      adminCapId: '0xadmincap',
      budgetShardIds: ['0xbudget0', '0xbudget1'],
      amount: 100,
    });
    expect(result).toBe(topUps);
  });

  it.each([
    ['no program row', undefined],
    ['a PROVISIONING row', { ...ACTIVE_ROW, status: 'PROVISIONING' }],
    ['a row without an AdminCap', { ...ACTIVE_ROW, adminCapId: null }],
    ['a row without budget shards', { ...ACTIVE_ROW, budgetShardIds: [] }],
  ])('is a NotFoundException for %s, without touching the chain', async (_label, row) => {
    const topUpBudget = vi.fn();
    const topUp = new ProgramsService(
      stub<ProgramsRepository>({ findByOrganization: async () => row }),
      stub<ProgramAdminClient>({ topUpBudget }),
    ).topUpBudget({ organizationId: 'org-1', amount: 100 });

    await expect(topUp).rejects.toMatchObject({ name: 'NotFoundException' });
    expect(topUpBudget).not.toHaveBeenCalled();
  });
});

describe('ProgramsService.rotateEarnRate', () => {
  const ACTIVE_ROW = {
    id: 'program-row-1',
    status: 'ACTIVE',
    programControlId: '0xprogram',
    adminCapId: '0xadmincap',
    policyVersion: 3,
    expiryMs: 2_592_000_000,
  };
  const PARAMS = { organizationId: 'org-1', earnBps: 250, fromPolicyVersion: 3 };

  it('publishes the next version with the same expiry, then records it on the same row', async () => {
    const rotatePolicy = vi.fn(async () => ({ policyVersionId: '0xpolicy-v4' }));
    const updatePolicy = vi.fn(async () => ({ ...ACTIVE_ROW, policyVersion: 4 }));

    await new ProgramsService(
      stub<ProgramsRepository>({ findByOrganization: async () => ACTIVE_ROW, updatePolicy }),
      stub<ProgramAdminClient>({ rotatePolicy }),
    ).rotateEarnRate(PARAMS);

    expect(rotatePolicy).toHaveBeenCalledWith({
      adminCapId: '0xadmincap',
      programId: '0xprogram',
      version: 4,
      earnBps: 250,
      expiryMs: 2_592_000_000,
    });
    expect(updatePolicy).toHaveBeenCalledWith('program-row-1', 3, {
      policyVersionId: '0xpolicy-v4',
      policyVersion: 4,
      earnBps: 250,
    });
  });

  it.each([
    ['no program row', undefined],
    ['a PROVISIONING row', { ...ACTIVE_ROW, status: 'PROVISIONING' }],
    ['a row without an AdminCap', { ...ACTIVE_ROW, adminCapId: null }],
  ])('is a NotFoundException for %s, without touching the chain', async (_label, row) => {
    const rotatePolicy = vi.fn();
    const rotate = new ProgramsService(
      stub<ProgramsRepository>({ findByOrganization: async () => row }),
      stub<ProgramAdminClient>({ rotatePolicy }),
    ).rotateEarnRate(PARAMS);
    await expect(rotate).rejects.toMatchObject({ name: 'NotFoundException' });
    expect(rotatePolicy).not.toHaveBeenCalled();
  });

  it('is a ConflictException when the row moved past the approved version, without touching the chain', async () => {
    const rotatePolicy = vi.fn();
    const rotate = new ProgramsService(
      stub<ProgramsRepository>({ findByOrganization: async () => ({ ...ACTIVE_ROW, policyVersion: 4 }) }),
      stub<ProgramAdminClient>({ rotatePolicy }),
    ).rotateEarnRate(PARAMS);
    await expect(rotate).rejects.toMatchObject({ name: 'ConflictException' });
    expect(rotatePolicy).not.toHaveBeenCalled();
  });

  it('fails loudly (not as a refusal) when the chain rotated but the row could not follow', async () => {
    const log = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => {});
    const service = (updatePolicy: () => Promise<unknown>) =>
      new ProgramsService(
        stub<ProgramsRepository>({ findByOrganization: async () => ACTIVE_ROW, updatePolicy }),
        stub<ProgramAdminClient>({ rotatePolicy: async () => ({ policyVersionId: '0xpolicy-v4' }) }),
      );

    const lost = service(async () => undefined).rotateEarnRate(PARAMS);
    await expect(lost).rejects.toThrow(/0xpolicy-v4.*repair manually/);
    await expect(lost).rejects.not.toMatchObject({ name: 'ConflictException' });

    const dbDown = service(async () => {
      throw new Error('connection reset');
    }).rotateEarnRate(PARAMS);
    await expect(dbDown).rejects.toThrow('connection reset');
    expect(log).toHaveBeenCalledWith(expect.stringContaining('0xpolicy-v4'));
    log.mockRestore();
  });
});
