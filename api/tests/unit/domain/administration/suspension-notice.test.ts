import { describe, expect, it, vi } from 'vitest';
import { BadRequestException } from '@nestjs/common';
import { MIN_SUSPENSION_NOTICE_DAYS } from '@octap/contracts';
import { AdministrationService } from '#domain/administration/administration.service.js';

/** The notice a suspension gives (OCT-439): 0 for the at-once reasons only, otherwise 5–30 days. */
describe('AdministrationService.suspend notice days', () => {
  const suspend = vi.fn(async () => ({ status: 'SCHEDULED' }));
  const service = new AdministrationService({} as never, { suspend } as never, {} as never, {} as never, {} as never);
  const call = (reasonCode: string, noticeDays?: unknown) =>
    service.suspend('admin', 'org', { reasonCode, reason: 'Checked', noticeDays });

  it('is at least 5 days when it gives notice', async () => {
    expect(MIN_SUSPENSION_NOTICE_DAYS).toBe(5);
    for (const days of [1, 2, 3, 4]) await expect(call('UNPAID_LICENSE', days)).rejects.toThrow(BadRequestException);
    for (const days of [1, 4]) await expect(call('SUSPECTED_FRAUD', days)).rejects.toThrow('0 (at once) or 5–30');
    for (const days of [5, 7, 30]) await expect(call('TERMS_VIOLATION', days)).resolves.toBeDefined();
  });

  it('is 7 days when none is named, and 0 only for fraud, a security incident or a legal request', async () => {
    suspend.mockClear();
    await call('OTHER');
    expect(suspend.mock.calls[0]?.slice(0, 3)).toEqual(['admin', 'org', expect.objectContaining({ noticeDays: 7 })]);
    await expect(call('UNPAID_LICENSE', 0)).rejects.toThrow('at least 5 days of notice');
    for (const reason of ['SUSPECTED_FRAUD', 'SECURITY_INCIDENT', 'LEGAL_REQUEST'])
      await expect(call(reason, 0)).resolves.toBeDefined();
  });
});
