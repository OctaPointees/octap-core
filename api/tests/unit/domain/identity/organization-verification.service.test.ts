import { describe, expect, it, vi } from 'vitest';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import {
  OrganizationVerificationService,
  MAX_PHOTO_BYTES,
} from '#domain/identity/organization-verification.service.js';
import { EkycRequestError, type EkycClient } from '#infra/clients/ekyc/ekyc.client.js';
import type { OrganizationVerificationsRepository } from '#infra/db/repositories/organization-verifications.repository.js';
import {
  ConsoleAccessError,
  ConsoleConflictError,
  ConsoleNotFoundError,
  ConsoleValidationError,
} from '#infra/db/repositories/console-access.js';
import { ConsolePhoneService } from '#domain/identity/console-phone.service.js';
import type { ConsoleOnboardingRepository } from '#infra/db/repositories/console-onboarding.repository.js';
import type { OneTimeCodesService } from '#domain/otp/one-time-codes.service.js';

const photo = (mimetype = 'image/png', size = 10) => ({ buffer: Buffer.alloc(size), mimetype });
const uploads = (frames = 2) => ({
  front: [photo()],
  back: [photo()],
  frames: Array.from({ length: frames }, () => photo()),
});

function setup(org: Record<string, unknown> = {}, nationalId: string | null = '079200001234') {
  const repo = {
    begin: vi.fn(async () => ({
      org: { id: 'org', representativeName: 'An', organizationType: 'INDIVIDUAL_HOUSEHOLD', ...org },
      application: null,
      nationalId,
    })),
    record: vi.fn(async () => ({ verificationStatus: 'VERIFIED' })),
    state: vi.fn(),
    queue: vi.fn(),
    photo: vi.fn(async () => ({ name: 'front', mimetype: 'image/png', data: Buffer.alloc(1) })),
    review: vi.fn(),
  };
  const ekyc = {
    challenge: vi.fn(async () => ({ challengeId: 'c1', actions: ['neutral', 'smile'], expiresAt: 10, token: 't' })),
    verify: vi.fn(async () => ({
      status: 'review',
      reasons: ['face_match_uncertain'],
      challengeId: 'c1',
      liveness: null,
      faceMatch: null,
      idCard: null,
    })),
  };
  const store = new Map<string, string>();
  const redis = {
    set: vi.fn(async (key: string, value: string) => void store.set(key, value)),
    getdel: vi.fn(async (key: string) => {
      const value = store.get(key) ?? null;
      store.delete(key);
      return value;
    }),
  };
  const service = new OrganizationVerificationService(
    repo as unknown as OrganizationVerificationsRepository,
    ekyc as unknown as EkycClient,
    redis as never,
  );
  return { service, repo, ekyc, redis, store };
}

describe('OrganizationVerificationService', () => {
  it('keeps a challenge for at least a second, even one the service says has expired', async () => {
    const { service, redis } = setup();
    const issued = await service.challenge('user', 'org');
    expect(issued.expiresAt).toBe(new Date(10_000).toISOString());
    expect(redis.set).toHaveBeenCalledWith(expect.stringMatching(/^ekyc:challenge:/), expect.any(String), 'EX', 1);
  });

  it('refuses a submission that is missing pieces before using the challenge', async () => {
    const { service, redis } = setup();
    const submit = (files: unknown, body: Record<string, unknown> = { token: 't' }) =>
      service.submit('user', 'org', files as never, body);
    await expect(submit(uploads(), {})).rejects.toThrow('token is required');
    await expect(submit(undefined)).rejects.toThrow('Send one photo as front');
    await expect(submit({ ...uploads(), back: [] })).rejects.toThrow('Send one photo as back');
    await expect(submit({ ...uploads(), frames: [] })).rejects.toThrow('one photo per action');
    await expect(submit({ ...uploads(), front: [photo('image/gif')] })).rejects.toThrow('JPEG, PNG or WebP');
    await expect(submit({ ...uploads(), front: [photo('image/png', MAX_PHOTO_BYTES + 1)] })).rejects.toThrow('8 MB');
    expect(redis.getdel).not.toHaveBeenCalled();
  });

  it('wants one photo per action of its own challenge', async () => {
    const { service, store } = setup();
    await service.challenge('user', 'org');
    await expect(service.submit('user', 'org', uploads(3), { token: 't' })).rejects.toThrow('Send 2 photos');
    expect(store.size).toBe(0);
  });

  it('needs a representative, and a typed CCCD for a company', async () => {
    const noRepresentative = setup({ representativeName: ' ' });
    await noRepresentative.service.challenge('user', 'org');
    await expect(noRepresentative.service.submit('user', 'org', uploads(), { token: 't' })).rejects.toBeInstanceOf(
      ConflictException,
    );

    const company = setup({ organizationType: 'COMPANY' });
    await company.service.challenge('user', 'org');
    await expect(company.service.submit('user', 'org', uploads(), { token: 't', nationalId: '12' })).rejects.toThrow(
      'nationalId is required',
    );
    await company.service.challenge('user', 'org');
    await company.service.submit('user', 'org', uploads(), {
      token: 't',
      nationalId: '079200009999',
      mirrored: 'true',
    });
    expect(company.ekyc.verify).toHaveBeenCalledWith(
      expect.objectContaining({ expectedNationalId: '079200009999', mirrored: true }),
    );
  });

  it('records what the service answered, an unknown status as a failure', async () => {
    const { service, repo, ekyc } = setup();
    ekyc.verify.mockResolvedValueOnce({
      status: 'odd',
      reasons: undefined,
      challengeId: null,
      liveness: null,
      faceMatch: null,
      idCard: {
        nationalId: null,
        fullName: null,
        dateOfBirth: null,
        sex: null,
        expiryDate: null,
        issueDate: null,
        address: null,
        sources: undefined,
        conflicts: undefined,
      },
    } as never);
    await service.challenge('user', 'org');
    await service.submit('user', 'org', uploads(), { token: 't' });
    expect(repo.record).toHaveBeenCalledWith(
      'user',
      'org',
      expect.objectContaining({
        challengeId: 'c1',
        outcome: 'FAILED',
        reasons: [],
        idCard: expect.objectContaining({ nationalIdLast4: null, sources: [], conflicts: [] }),
        faceMatchScore: null,
        liveScore: null,
      }),
      expect.arrayContaining([expect.objectContaining({ name: 'frame-1' })]),
    );
  });

  it('turns a photo the service refused into a 400, and passes other failures on', async () => {
    const { service, ekyc } = setup();
    ekyc.verify.mockRejectedValueOnce(new EkycRequestError(400, 'image_too_small', 'Too small'));
    await service.challenge('user', 'org');
    await expect(service.submit('user', 'org', uploads(), { token: 't' })).rejects.toThrow(BadRequestException);
    ekyc.verify.mockRejectedValueOnce(new ServiceUnavailableException('down'));
    await service.challenge('user', 'org');
    await expect(service.submit('user', 'org', uploads(), { token: 't' })).rejects.toThrow(ServiceUnavailableException);
  });

  it('maps repository errors to HTTP ones', async () => {
    const { service, repo } = setup();
    repo.state.mockRejectedValueOnce(new ConsoleAccessError());
    await expect(service.state('user', 'org')).rejects.toBeInstanceOf(ForbiddenException);
    repo.queue.mockRejectedValueOnce(new ConsoleConflictError('busy'));
    await expect(service.queue('admin')).rejects.toBeInstanceOf(ConflictException);
    repo.queue.mockRejectedValueOnce(new ConsoleNotFoundError('gone'));
    await expect(service.queue('admin')).rejects.toBeInstanceOf(NotFoundException);
    repo.queue.mockRejectedValueOnce(new ConsoleValidationError('bad'));
    await expect(service.queue('admin')).rejects.toBeInstanceOf(BadRequestException);
    repo.queue.mockRejectedValueOnce(new Error('boom'));
    await expect(service.queue('admin')).rejects.toThrow('boom');
  });

  it('serves only known photo names, and wants a reason for a decision', async () => {
    const { service, repo } = setup();
    await expect(service.photo('admin', 'org', '../front')).rejects.toBeInstanceOf(NotFoundException);
    await service.photo('admin', 'org', 'frame-3');
    expect(repo.photo).toHaveBeenCalledWith('admin', 'org', 'frame-3');
    expect(() => service.review('admin', 'org', true, '  ')).toThrow(BadRequestException);
    expect(() => service.review('admin', 'org', true, 'x'.repeat(1001))).toThrow(BadRequestException);
    await service.review('admin', 'org', false, ' fake ');
    expect(repo.review).toHaveBeenCalledWith('admin', 'org', false, 'fake');
  });
});

describe('ConsolePhoneService', () => {
  const setupPhone = () => {
    const repo = {
      onboarding: vi.fn(),
      phoneNumberOf: vi.fn(async () => null),
      setVerifiedPhone: vi.fn(async () => 'SET' as const),
    };
    const codes = {
      issue: vi.fn(async () => ({ id: 'c', expiresAt: new Date(1000), resendAfter: new Date(2000) })),
      verify: vi.fn(async () => true),
    };
    return {
      repo,
      codes,
      service: new ConsolePhoneService(
        repo as unknown as ConsoleOnboardingRepository,
        codes as unknown as OneTimeCodesService,
      ),
    };
  };

  it('refuses a wrong code and a number another account took at the same moment', async () => {
    const { service, codes, repo } = setupPhone();
    codes.verify.mockResolvedValueOnce(false);
    await expect(service.confirm('u', { phoneNumber: '0912345678', code: '1' })).rejects.toBeInstanceOf(
      BadRequestException,
    );
    repo.setVerifiedPhone.mockRejectedValueOnce({ cause: { code: '23505' } });
    await expect(service.confirm('u', { phoneNumber: '0912345678', code: '123456' })).rejects.toBeInstanceOf(
      ConflictException,
    );
    repo.setVerifiedPhone.mockRejectedValueOnce({ code: '23505' });
    await expect(service.confirm('u', { phoneNumber: '0912345678', code: '123456' })).rejects.toBeInstanceOf(
      ConflictException,
    );
    repo.setVerifiedPhone.mockRejectedValueOnce(new Error('db down'));
    await expect(service.confirm('u', { phoneNumber: '0912345678', code: '123456' })).rejects.toThrow('db down');
  });

  it('sends a code with the user as requester', async () => {
    const { service, codes } = setupPhone();
    expect(await service.send('u', { phoneNumber: '0912 345 678' }, '1.2.3.4')).toEqual({
      phoneNumber: '+84912345678',
      expiresAt: new Date(1000).toISOString(),
      resendAfter: new Date(2000).toISOString(),
    });
    expect(codes.issue).toHaveBeenCalledWith(expect.objectContaining({ destination: '+84912345678' }), {
      id: 'u',
      ip: '1.2.3.4',
    });
  });
});
