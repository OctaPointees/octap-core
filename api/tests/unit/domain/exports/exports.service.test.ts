import { describe, expect, it, vi } from 'vitest';
import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { ExportsService, MAX_ROWS } from '#domain/exports/exports.service.js';
import { ConsoleAccessError } from '#infra/db/repositories/console-access.js';

function setup(rows: number) {
  const tx = {};
  const organizations = {
    withAccess: vi.fn(async (_u: string, _o: string, _m: boolean, work: (tx: unknown) => unknown) => work(tx)),
    withOwnerAccess: vi.fn(async (_u: string, _o: string, work: (tx: unknown) => unknown) => work(tx)),
  };
  const exports = {
    countTransactions: vi.fn(async () => rows),
    countMembers: vi.fn(async () => rows),
    timeZoneOf: vi.fn(async () => 'Asia/Ho_Chi_Minh'),
    recordExport: vi.fn(async () => undefined),
  };
  const service = new ExportsService(organizations as never, exports as never, {} as never, {} as never);
  return { service, organizations, exports };
}

describe('ExportsService.plan', () => {
  it('refuses a file over the row limit before anything is sent or recorded', async () => {
    const { service, exports } = setup(MAX_ROWS + 1);
    await expect(service.plan('u', 'o', 'transactions.csv', {})).rejects.toThrow(BadRequestException);
    expect(exports.recordExport).not.toHaveBeenCalled();
  });

  it('records the export with its filters and rows, unless told not to', async () => {
    const { service, exports } = setup(3);
    const plan = await service.plan('u', 'o', 'transactions.csv', { type: 'EARN' });
    expect(plan).toMatchObject({ dataset: 'transactions', rows: 3, timeZone: 'Asia/Ho_Chi_Minh' });
    expect(exports.recordExport).toHaveBeenCalledWith(
      {},
      'o',
      'transactions',
      expect.objectContaining({ type: 'EARN', rows: 3 }),
      undefined,
    );
    await service.plan('u', 'o', 'transactions.csv', {}, { record: false });
    expect(exports.recordExport).toHaveBeenCalledTimes(1);
  });

  it("checks an Owner's access for members, and names the rule when it fails", async () => {
    const { service, organizations } = setup(1);
    await service.plan('u', 'o', 'members.csv', {});
    expect(organizations.withOwnerAccess).toHaveBeenCalled();
    organizations.withOwnerAccess.mockRejectedValueOnce(new ConsoleAccessError('no'));
    await expect(service.plan('u', 'o', 'members.csv', {})).rejects.toThrow('Only the Owner can export members');
    organizations.withAccess.mockRejectedValueOnce(new ConsoleAccessError('no'));
    await expect(service.plan('u', 'o', 'transactions.csv', {})).rejects.toThrow(ForbiddenException);
    organizations.withAccess.mockRejectedValueOnce(new Error('db down'));
    await expect(service.plan('u', 'o', 'transactions.csv', {})).rejects.toThrow('db down');
  });
});
