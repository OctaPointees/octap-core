import { describe, expect, it, vi } from 'vitest';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { OnboardingMonitorService, refusalCode } from '#domain/identity/onboarding-monitor.service.js';
import type { OnboardingEventsRepository } from '#infra/db/repositories/onboarding-events.repository.js';
import { ConsoleAccessError } from '#infra/db/repositories/console-access.js';

const setup = () => {
  const events = {
    record: vi.fn(async () => undefined),
    recordPage: vi.fn(async () => undefined),
    metrics: vi.fn(async () => ({ funnel: [] })),
  };
  return { events, service: new OnboardingMonitorService(events as unknown as OnboardingEventsRepository) };
};

describe('OnboardingMonitorService', () => {
  it('names why the details step refused, never with what was typed', () => {
    const cases: [unknown, string][] = [
      [new ServiceUnavailableException('The national business register could not be reached'), 'register_unreachable'],
      [new ConflictException('This CCCD is registered to another account'), 'national_id_taken'],
      [new ConflictException('This tax ID is registered to another account'), 'tax_id_taken'],
      [new BadRequestException('This tax ID is not in the national business register'), 'tax_id_not_registered'],
      [
        new BadRequestException('… lists this company as “X”: only an operating company can apply'),
        'company_not_operating',
      ],
      [
        new BadRequestException('The terms of use page must be on the same domain as your website'),
        'terms_other_domain',
      ],
      [new BadRequestException('The terms of use page did not answer'), 'terms_page_problem'],
      [new BadRequestException('The website has no content'), 'website_problem'],
      [new ConflictException('Something else'), 'conflict'],
      [new BadRequestException('Invalid tax ID'), 'invalid_input'],
      [new Error('boom'), 'error'],
      ['not an error', 'error'],
    ];
    for (const [error, code] of cases) expect(refusalCode(error)).toBe(code);
  });

  it('records a step, and never fails the request when it can’t', async () => {
    const { service, events } = setup();
    await service.record({ userId: 'u', step: 'PHONE_CODE_SENT' });
    expect(events.record).toHaveBeenCalledWith({ userId: 'u', step: 'PHONE_CODE_SENT' });
    events.record.mockRejectedValueOnce(new Error('db down'));
    await expect(service.record({ userId: 'u', step: 'EKYC_STARTED' })).resolves.toBeUndefined();
  });

  it('takes the wizard’s pages, with the organization only when it is an id', async () => {
    const { service, events } = setup();
    await service.page('u', { step: 'TYPE' });
    await service.page('u', { step: 'VERIFY', organizationId: '018f2b6e-0000-4000-8000-000000000001' });
    await service.page('u', { step: 'VERIFY', organizationId: 'nope' });
    expect(events.recordPage.mock.calls).toEqual([
      ['u', 'WIZARD_TYPE', undefined],
      ['u', 'VERIFY_OPENED', '018f2b6e-0000-4000-8000-000000000001'],
      ['u', 'VERIFY_OPENED', undefined],
    ]);
    for (const body of [{}, { step: 'PAY' }, { step: 'toString' }, { step: 3 }])
      await expect(service.page('u', body)).rejects.toBeInstanceOf(BadRequestException);
    await expect(service.page('u', undefined as never)).rejects.toBeInstanceOf(BadRequestException);
    events.recordPage.mockRejectedValueOnce(new Error('db down'));
    await expect(service.page('u', { step: 'REVIEW' })).resolves.toBeUndefined();
  });

  it('reads 1 to 90 days, 30 by default, for System Admins only', async () => {
    const { service, events } = setup();
    for (const days of [undefined, '']) await service.metrics('admin', days);
    await service.metrics('admin', '7');
    const [, since, until] = events.metrics.mock.calls.at(-1) as unknown as [string, Date, Date];
    expect(until.getTime() - since.getTime()).toBe(7 * 24 * 60 * 60 * 1000);
    const [, defaultSince, defaultUntil] = events.metrics.mock.calls[0] as unknown as [string, Date, Date];
    expect(defaultUntil.getTime() - defaultSince.getTime()).toBe(30 * 24 * 60 * 60 * 1000);
    for (const days of ['0', '91', '1.5', 'week'])
      await expect(service.metrics('admin', days)).rejects.toBeInstanceOf(BadRequestException);
    events.metrics.mockRejectedValueOnce(new ConsoleAccessError('System Admin role required'));
    await expect(service.metrics('user', '7')).rejects.toBeInstanceOf(ForbiddenException);
    events.metrics.mockRejectedValueOnce(new Error('db down'));
    await expect(service.metrics('admin', '7')).rejects.toThrow('db down');
  });
});
