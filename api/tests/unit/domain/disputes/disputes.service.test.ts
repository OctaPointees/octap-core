import { describe, expect, it, vi } from 'vitest';
import { BadRequestException, ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { ConsoleAccessError } from '#infra/db/repositories/console-access.js';
import { DisputeFileError } from '#infra/db/repositories/disputes.repository.js';
import { DisputesService, readFiling } from '#domain/disputes/disputes.service.js';

const NOW = Date.parse('2026-12-21T20:00:00Z');
const ID = '0b8a6a0e-6a8b-4c8e-9a2f-3d7b2c1e4f50';
const ORG = '1c9b7b1f-7b9c-4d9f-8b3a-4e8c3d2f5a61';

const dispute = (values: Record<string, unknown> = {}) => ({
  dispute: {
    id: ID,
    organizationId: ORG,
    organizationCustomerId: ID,
    kind: 'NOT_CREDITED',
    status: 'OPEN',
    transactionId: null,
    voucherOwnershipId: null,
    orderReference: 'HD-1',
    purchasedOn: '2026-12-20',
    purchaseAmount: 1000,
    note: null,
    resolution: null,
    rejectReason: null,
    rejectNote: null,
    resolveNote: null,
    resultTransactionId: null,
    resultVoucherOwnershipId: null,
    closedById: null,
    closedAt: null,
    createdAt: new Date(NOW),
    updatedAt: new Date(NOW),
    ...values,
  },
  memberName: 'An',
});

function service(found = dispute(), access: { deny?: boolean } = {}) {
  const run = async (_user: string, _org: string, ...rest: unknown[]) => {
    if (access.deny) throw new ConsoleAccessError('no');
    const action = rest.at(-1) as (tx: unknown) => unknown;
    return action({});
  };
  const repo = {
    file: vi.fn(),
    forMember: vi.fn(async () => undefined),
    forOrganization: vi.fn(async () => []),
    find: vi.fn(async () => found),
    noteCreditSent: vi.fn(),
    context: vi.fn(async () => new Map()),
    pointsOnTheWay: vi.fn(async () => false),
    findForMember: vi.fn(async () => found.dispute),
    orderEarn: vi.fn(async (): Promise<{ id: string; receiptReference: string | null } | undefined> => undefined),
  };
  const organizations = {
    withAccess: vi.fn(run),
    withEditorWriteAccess: vi.fn(run),
    withOwnerAccess: vi.fn(run),
  };
  const rewards = { reissueVoucher: vi.fn(async () => ({ voucherOwnershipId: ID })) };
  const earn = { executeEarn: vi.fn(async () => ({ transactionId: ID, status: 'PENDING' })) };
  const trace = { writesOf: vi.fn(async (): Promise<unknown[] | null> => null) };
  const svc = new DisputesService(
    repo as never,
    organizations as never,
    {} as never,
    rewards as never,
    earn as never,
    trace as never,
  );
  return { svc, repo, rewards, earn, trace };
}

describe('readFiling, the shapes it refuses', () => {
  it('refuses a body that is not an object, and line kinds with the wrong subject', () => {
    for (const input of [null, 'x', [1]]) expect(() => readFiling(input, NOW)).toThrow(BadRequestException);
    expect(() => readFiling({ kind: 'NOT_CREDITED', orderReference: 7 }, NOW)).toThrow('orderReference');
    expect(() =>
      readFiling({ kind: 'NOT_CREDITED', orderReference: 'A', purchasedOn: 20261220, purchaseAmount: 1 }, NOW),
    ).toThrow('purchasedOn');
    expect(() => readFiling({ kind: 'VOUCHER_BROKEN' }, NOW)).toThrow('VOUCHER_BROKEN');
    expect(() => readFiling({ kind: 'VOUCHER_BROKEN', voucherOwnershipId: ID, transactionId: ID }, NOW)).toThrow(
      'VOUCHER_BROKEN',
    );
  });
});

describe('DisputesService', () => {
  it('maps each filing refusal, and a membership that is not the member’s', async () => {
    const { svc, repo } = service();
    repo.file.mockRejectedValueOnce(new DisputeFileError('ALREADY_CREDITED'));
    await expect(svc.file('u', ID, { kind: 'RETURNED', transactionId: ID })).rejects.toMatchObject({
      response: { code: 'DISPUTE_ALREADY_CREDITED' },
    });
    repo.file.mockRejectedValueOnce(new DisputeFileError('NOT_MEMBER'));
    await expect(svc.file('u', ID, { kind: 'RETURNED', transactionId: ID })).rejects.toThrow(NotFoundException);
    repo.file.mockRejectedValueOnce(new Error('boom'));
    await expect(svc.file('u', ID, { kind: 'RETURNED', transactionId: ID })).rejects.toThrow('boom');
    await expect(svc.forMember('u', ID)).rejects.toThrow(NotFoundException);
  });

  it('lists by OPEN or CLOSED only, and answers 403 without access', async () => {
    const { svc, repo } = service();
    await svc.list('u', ORG, 'CLOSED');
    expect(repo.forOrganization).toHaveBeenCalledWith({}, ORG, ['RESOLVED', 'REJECTED']);
    await expect(svc.list('u', ORG, 'DONE')).rejects.toThrow(BadRequestException);
    await expect(service(dispute(), { deny: true }).svc.list('u', ORG, undefined)).rejects.toThrow(ForbiddenException);
    await expect(service(dispute(), { deny: true }).svc.reverse('u', ORG, ID, { idempotencyKey: 'k' })).rejects.toThrow(
      'Only an active Owner',
    );
  });

  it('refuses a bad dispute id, a closed one, and a body that is not an object', async () => {
    const { svc } = service();
    await expect(svc.resolve('u', ORG, 'not-a-uuid', {})).rejects.toThrow(NotFoundException);
    await expect(svc.resolve('u', ORG, ID, 'note')).rejects.toThrow(BadRequestException);
    await expect(svc.resolve('u', ORG, ID, { note: 'x', extra: 1 })).rejects.toThrow('Unknown field');
    await expect(service(dispute({ status: 'REJECTED' })).svc.resolve('u', ORG, ID, {})).rejects.toThrow(
      ConflictException,
    );
    const missing = service();
    missing.repo.find.mockResolvedValueOnce(undefined as never);
    await expect(missing.svc.resolve('u', ORG, ID, {})).rejects.toThrow(NotFoundException);
  });

  it('checks a credit’s key, amount, fields and kind before it earns anything', async () => {
    const { svc, earn } = service();
    await expect(svc.credit('u', ORG, ID, { purchaseAmount: 1 })).rejects.toThrow('idempotencyKey');
    for (const purchaseAmount of [0, 1.5, '100'])
      await expect(svc.credit('u', ORG, ID, { idempotencyKey: 'k', purchaseAmount })).rejects.toThrow('purchaseAmount');
    await expect(svc.credit('u', ORG, ID, { idempotencyKey: 'k', purchaseAmount: 1, x: 1 })).rejects.toThrow(
      'Unknown field',
    );
    await expect(
      service(dispute({ kind: 'RETURNED', transactionId: ID })).svc.credit('u', ORG, ID, {
        idempotencyKey: 'k',
        purchaseAmount: 1,
      }),
    ).rejects.toThrow('Only a purchase that earned nothing');
    expect(earn.executeEarn).not.toHaveBeenCalled();
  });

  it('refuses a reverse or reissue on a dispute about something else', async () => {
    await expect(service().svc.reverse('u', ORG, ID, { idempotencyKey: 'k' })).rejects.toThrow(
      'not about a spend or claim',
    );
    await expect(service().svc.reissue('u', ORG, ID, { idempotencyKey: 'k' })).rejects.toThrow(
      'not about a used voucher',
    );
    await expect(service().svc.reissue('u', ORG, ID, {})).rejects.toThrow('idempotencyKey');
  });

  it('reissues a copy the member says they never used with the NOT_ME reason', async () => {
    const { svc, rewards } = service(dispute({ kind: 'NOT_ME', voucherOwnershipId: ID }));
    await svc.reissue('u', ORG, ID, { idempotencyKey: 'k' });
    expect(rewards.reissueVoucher).toHaveBeenCalledWith(
      ORG,
      ID,
      expect.objectContaining({ idempotencyKey: 'k' }),
      expect.any(Function),
    );
    const reason = (rewards.reissueVoucher.mock.calls[0] as unknown[])[2] as { reason: string };
    const broken = service(dispute({ kind: 'VOUCHER_BROKEN', voucherOwnershipId: ID }));
    await broken.svc.reissue('u', ORG, ID, { idempotencyKey: 'k' });
    expect(((broken.rewards.reissueVoucher.mock.calls[0] as unknown[])[2] as { reason: string }).reason).not.toBe(
      reason.reason,
    );
  });

  it('rejects only for a reason that fits the kind, and never while points are on their way', async () => {
    const broken = service(dispute({ kind: 'VOUCHER_BROKEN', voucherOwnershipId: ID, orderReference: null }));
    await expect(broken.svc.reject('u', ORG, ID, { reasonCode: 'ALREADY_CREDITED' })).rejects.toThrow(
      BadRequestException,
    );
    const waiting = service();
    waiting.repo.pointsOnTheWay.mockResolvedValue(true);
    for (const answer of [
      () => waiting.svc.reject('u', ORG, ID, { reasonCode: 'ORDER_NOT_FOUND' }),
      () => waiting.svc.resolve('u', ORG, ID, {}),
    ])
      await expect(answer()).rejects.toMatchObject({ response: { code: 'DISPUTE_POINTS_ON_THE_WAY' } });
  });

  it('refuses a credit for an order another spelling of it already earned, before any earn', async () => {
    const { svc, repo, earn } = service(dispute({ orderReference: 'hd 1' }));
    repo.orderEarn.mockResolvedValueOnce({ id: ID, receiptReference: 'HD1' });
    await expect(svc.credit('u', ORG, ID, { idempotencyKey: 'k', purchaseAmount: 1 })).rejects.toMatchObject({
      response: { code: 'ORDER_ALREADY_EARNED', transactionId: ID },
    });
    expect(earn.executeEarn).not.toHaveBeenCalled();
    // The exact text is left to the earn, which replays a retry under the same key.
    repo.orderEarn.mockResolvedValueOnce({ id: ID, receiptReference: 'hd 1' });
    await svc.credit('u', ORG, ID, { idempotencyKey: 'k', purchaseAmount: 1 });
    expect(earn.executeEarn).toHaveBeenCalledOnce();
  });

  it('answers 404 for a membership id that is not a UUID, before reading anything', async () => {
    const { svc, repo } = service();
    await expect(svc.forMember('u', 'nope')).rejects.toThrow(NotFoundException);
    await expect(svc.file('u', 'nope', { kind: 'RETURNED', transactionId: ID })).rejects.toThrow(NotFoundException);
    expect(repo.forMember).not.toHaveBeenCalled();
    expect(repo.file).not.toHaveBeenCalled();
  });

  it('gives the member the timeline field by field, with the channel and never the call behind it', async () => {
    const { svc, trace } = service(dispute({ kind: 'RETURNED', transactionId: ID, orderReference: null }));
    const at = '2026-12-21T10:00:00.000Z';
    trace.writesOf.mockResolvedValueOnce([
      {
        step: 'redeem',
        timeline: [
          { kind: 'HELD', at },
          { kind: 'CANCELLED', at, by: 'CUSTOMER' },
        ],
        record: { status: 'CONFIRMED', digest: '0xsecret', confirmedAt: at },
        request: { requestId: 'r-1', credential: { id: 'k-1', name: 'POS', keyPrefix: 'ok_live' } },
        requestAbsent: null,
        actor: null,
        via: null,
      },
      { step: 'use', timeline: [], record: null, request: null, requestAbsent: 'MCP', actor: null, via: {} },
    ]);
    const evidence = await svc.evidence('u', ID, ID);
    expect(trace.writesOf).toHaveBeenCalledWith(ORG, { transactionId: ID });
    expect(evidence).toEqual({
      disputeId: ID,
      steps: [
        {
          step: 'redeem',
          timeline: [
            { kind: 'HELD', at },
            { kind: 'CANCELLED', at, by: 'CUSTOMER' },
          ],
          channel: 'STORE_SYSTEM',
          verified: true,
        },
        { step: 'use', timeline: [], channel: 'AI_APP', verified: false },
      ],
    });
    await expect(svc.evidence('u', ID, 'nope')).rejects.toThrow(NotFoundException);
  });
});
