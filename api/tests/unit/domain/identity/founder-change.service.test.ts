import { describe, expect, it, vi } from 'vitest';
import { BadRequestException, ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { FOUNDER_CHANGE_MAX_DOCUMENTS, IDENTITY_CONSENT_VERSION } from '@octap/contracts';
import { FounderChangeService } from '#domain/identity/founder-change.service.js';
import { EkycRequestError, type EkycClient } from '#infra/clients/ekyc/ekyc.client.js';
import type { FounderChangeRepository } from '#infra/db/repositories/founder-change.repository.js';
import {
  ConsoleAccessError,
  ConsoleConflictError,
  ConsoleNotFoundError,
  ConsoleValidationError,
} from '#infra/db/repositories/console-access.js';

const TARGET = '7c9e6679-7425-40de-944b-e07fc1f90ae7';
const NATIONAL_ID = '079200001234';
const pdf = (size = 10) => ({
  mimetype: 'application/pdf',
  buffer: Buffer.concat([Buffer.from('%PDF-'), Buffer.alloc(size)]),
});
const photo = (mimetype = 'image/png', size = 10) => ({ buffer: Buffer.alloc(size), mimetype });
const uploads = (frames = 2) => ({
  front: [photo()],
  back: [photo()],
  frames: Array.from({ length: frames }, () => photo()),
});
const attempt = (overrides: Record<string, unknown> = {}) => ({
  token: 'tok',
  nationalId: NATIONAL_ID,
  fullName: 'Trần  Thị Bình',
  ...overrides,
});

function setup() {
  const repo = {
    current: vi.fn(async () => null),
    request: vi.fn(async () => ({ id: 'fc-1' })),
    object: vi.fn(async () => ({ id: 'fc-1' })),
    cancel: vi.fn(async () => ({ id: 'fc-1' })),
    document: vi.fn(async () => ({ mimetype: 'application/pdf', data: Buffer.from('%PDF-') })),
    personState: vi.fn(async () => ({ status: 'NOT_VERIFIED' })),
    beginPerson: vi.fn(async () => undefined),
    // eslint-disable-next-line @typescript-eslint/no-unused-vars -- typed so tests can read the arguments
    recordPerson: vi.fn(async (..._args: unknown[]) => ({ status: 'VERIFIED' })),
  };
  const ekyc = {
    challenge: vi.fn(async () => ({
      challengeId: 'c1',
      actions: ['neutral', 'smile'],
      expiresAt: Math.floor(Date.now() / 1000) + 300,
      token: 'tok',
    })),
    verify: vi.fn(async () => ({ status: 'passed' }) as Record<string, unknown>),
  };
  const store = new Map<string, string>();
  const redis = {
    set: vi.fn(async (key: string, value: string) => {
      store.set(key, value);
      return 'OK';
    }),
    getdel: vi.fn(async (key: string) => {
      const value = store.get(key) ?? null;
      store.delete(key);
      return value;
    }),
  };
  const service = new FounderChangeService(
    repo as unknown as FounderChangeRepository,
    ekyc as unknown as EkycClient,
    redis as never,
  );
  return { service, repo, ekyc, redis, store };
}

/** #260: the checks the founder change and the new founder's own eKYC run before the repository. */
describe('FounderChangeService', () => {
  it('asks for a target, a reason and 1 to N documents of an allowed type and size', async () => {
    const { service, repo } = setup();
    const body = { targetUserId: TARGET, reason: '  Sold   the shop ' };
    expect(() => service.request('u', 'org', { documents: [pdf()] }, { ...body, targetUserId: 'nope' })).toThrow(
      'new founder',
    );
    expect(() => service.request('u', 'org', { documents: [pdf()] }, { ...body, reason: 42 })).toThrow('reason');
    expect(() => service.request('u', 'org', { documents: [pdf()] }, { ...body, reason: 'x'.repeat(1001) })).toThrow(
      'reason',
    );
    expect(() => service.request('u', 'org', undefined, body)).toThrow('documents');
    const tooMany = Array.from({ length: FOUNDER_CHANGE_MAX_DOCUMENTS + 1 }, () => pdf());
    expect(() => service.request('u', 'org', { documents: tooMany }, body)).toThrow('documents');
    expect(() => service.request('u', 'org', { documents: [photo('text/plain')] }, body)).toThrow('PDF, JPEG');
    expect(() => service.request('u', 'org', { documents: [pdf(10 * 1024 * 1024)] }, body)).toThrow('10 MB');
    await service.request('u', 'org', { documents: [pdf()] }, body);
    expect(repo.request).toHaveBeenCalledWith('u', 'org', {
      targetUserId: TARGET,
      reason: 'Sold the shop',
      files: [expect.objectContaining({ mimetype: 'application/pdf' })],
    });
  });

  it('turns the repository refusals into HTTP errors, and passes others through', async () => {
    const { service, repo } = setup();
    const cases: [Error, unknown][] = [
      [new ConsoleAccessError('no'), ForbiddenException],
      [new ConsoleConflictError('busy'), ConflictException],
      [new ConsoleNotFoundError('gone'), NotFoundException],
      [new ConsoleValidationError('bad'), BadRequestException],
      [new Error('database down'), Error],
    ];
    for (const [error, type] of cases) {
      repo.cancel.mockRejectedValueOnce(error);
      await expect(service.cancel('u', 'org')).rejects.toBeInstanceOf(type);
    }
    await expect(service.current('u', 'org')).resolves.toBeNull();
    await expect(service.object('u', 'org', { reason: 'Not agreed' })).resolves.toEqual({ id: 'fc-1' });
    await expect(service.document('admin', 'fc-1', 'd-1')).resolves.toMatchObject({ mimetype: 'application/pdf' });
    await expect(service.personState('u')).resolves.toMatchObject({ status: 'NOT_VERIFIED' });
  });

  it('issues a challenge only after consent, bound to the person', async () => {
    const { service, redis } = setup();
    await expect(service.personChallenge('u', {})).rejects.toThrow('consentVersion');
    const issued = await service.personChallenge('u', { consentVersion: IDENTITY_CONSENT_VERSION });
    expect(issued.actions).toEqual(['neutral', 'smile']);
    expect(redis.set).toHaveBeenCalledWith(
      expect.stringMatching(/^ekyc:person-challenge:/),
      expect.any(String),
      'EX',
      expect.any(Number),
    );
  });

  it('checks the attempt before spending the challenge', async () => {
    const { service, redis } = setup();
    await expect(service.personAttempt('u', uploads(), attempt({ token: '' }))).rejects.toThrow('token');
    await expect(service.personAttempt('u', uploads(), attempt({ nationalId: '12' }))).rejects.toThrow('nationalId');
    await expect(service.personAttempt('u', uploads(), attempt({ fullName: 'A' }))).rejects.toThrow('fullName');
    await expect(service.personAttempt('u', uploads(), attempt({ fullName: 'A'.repeat(161) }))).rejects.toThrow(
      'fullName',
    );
    await expect(service.personAttempt('u', undefined, attempt())).rejects.toThrow('front');
    await expect(service.personAttempt('u', { ...uploads(), frames: undefined }, attempt())).rejects.toThrow('frames');
    await expect(service.personAttempt('u', uploads(9), attempt())).rejects.toThrow('frames');
    expect(redis.getdel).not.toHaveBeenCalled();
    // No challenge saved, or someone else's: refused.
    await expect(service.personAttempt('u', uploads(), attempt())).rejects.toThrow('expired');
    await service.personChallenge('other', { consentVersion: IDENTITY_CONSENT_VERSION });
    await expect(service.personAttempt('u', uploads(), attempt())).rejects.toThrow('expired');
  });

  it('records the outcome, refusing a wrong photo count and an eKYC refusal', async () => {
    const { service, repo, ekyc } = setup();
    const consent = { consentVersion: IDENTITY_CONSENT_VERSION };
    await service.personChallenge('u', consent);
    await expect(service.personAttempt('u', uploads(3), attempt())).rejects.toThrow('Send 2 photos');

    await service.personChallenge('u', consent);
    ekyc.verify.mockRejectedValueOnce(new EkycRequestError(422, 'BLURRED', 'The card is blurred'));
    await expect(service.personAttempt('u', uploads(), attempt())).rejects.toThrow('The card is blurred');

    await service.personChallenge('u', consent);
    ekyc.verify.mockRejectedValueOnce(new Error('eKYC down'));
    await expect(service.personAttempt('u', uploads(), attempt())).rejects.toThrow('eKYC down');

    // A bare result: nothing more than its status.
    await service.personChallenge('u', consent);
    await expect(service.personAttempt('u', uploads(), attempt({ mirrored: 'true' }))).resolves.toMatchObject({
      status: 'VERIFIED',
    });
    expect(ekyc.verify).toHaveBeenLastCalledWith(
      expect.objectContaining({ mirrored: true, expectedFullName: 'Trần Thị Bình' }),
    );
    expect(repo.recordPerson).toHaveBeenLastCalledWith(
      'u',
      { challengeId: 'c1', outcome: 'PASSED', reasons: [], cardName: null, faceMatchScore: null, liveScore: null },
      NATIONAL_ID,
      IDENTITY_CONSENT_VERSION,
    );

    // A full result, and a status the service doesn't know, which counts as failed.
    await service.personChallenge('u', consent);
    ekyc.verify.mockResolvedValueOnce({
      status: 'odd',
      reasons: ['NAME_MISMATCH'],
      idCard: { fullName: 'TRẦN THỊ BÌNH' },
      faceMatch: { score: 0.91 },
      liveness: { liveScore: 0.88 },
    });
    await service.personAttempt('u', uploads(), attempt({ mirrored: true }));
    expect(repo.recordPerson).toHaveBeenLastCalledWith(
      'u',
      {
        challengeId: 'c1',
        outcome: 'FAILED',
        reasons: ['NAME_MISMATCH'],
        cardName: 'TRẦN THỊ BÌNH',
        faceMatchScore: 0.91,
        liveScore: 0.88,
      },
      NATIONAL_ID,
      IDENTITY_CONSENT_VERSION,
    );
  });
});
