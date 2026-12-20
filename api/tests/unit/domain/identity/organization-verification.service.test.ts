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
  CHALLENGES_PER_HOUR,
  MAX_CERTIFICATE_BYTES,
  MAX_PHOTO_BYTES,
} from '#domain/identity/organization-verification.service.js';
import { EkycRequestError, type EkycClient } from '#infra/clients/ekyc/ekyc.client.js';
import {
  accountName,
  type OrganizationVerificationsRepository,
} from '#infra/db/repositories/organization-verifications.repository.js';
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

const reading = {
  isCertificate: true,
  taxId: '0312345678',
  companyName: 'CÔNG TY TNHH AN',
  representatives: [{ fullName: 'TRẦN THỊ BÌNH', nationalId: '079200009999' }],
};

function setup(org: Record<string, unknown> = {}, nationalId: string | null = '079200001234') {
  const repo = {
    begin: vi.fn(async () => ({
      org: { id: 'org', representativeName: 'An', organizationType: 'INDIVIDUAL_HOUSEHOLD', ...org },
      application: null,
      nationalId,
      ownCard: org.organizationType === 'COMPANY',
    })),
    beginCertificate: vi.fn(async () => undefined),
    // eslint-disable-next-line @typescript-eslint/no-unused-vars -- typed so tests can read the arguments
    recordCertificate: vi.fn(async (..._args: unknown[]) => ({ verificationStatus: 'VERIFIED' })),
    certificateFile: vi.fn(async () => ({ mimetype: 'application/pdf', data: Buffer.from('%PDF-') })),
    // eslint-disable-next-line @typescript-eslint/no-unused-vars -- typed so tests can read the arguments
    record: vi.fn(async (..._args: unknown[]) => ({ verificationStatus: 'VERIFIED' })),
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
    readCertificate: vi.fn(async () => reading),
  };
  const store = new Map<string, string>();
  const counts = new Map<string, number>();
  const redis = {
    incr: vi.fn(async (key: string) => {
      counts.set(key, (counts.get(key) ?? 0) + 1);
      return counts.get(key)!;
    }),
    expire: vi.fn(async () => 1),
    // A challenge binding is kept in `store`; a counter's window (SET NX EX) is not.
    set: vi.fn(async (key: string, value: string, ...options: unknown[]) =>
      options.includes('NX') ? 'OK' : void store.set(key, value),
    ),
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
  it('takes a certificate only as a real PDF or photo, and has the eKYC service read it', async () => {
    const { service, repo, ekyc } = setup();
    const file = (mimetype: string, buffer: Buffer) => ({ file: [{ mimetype, buffer }] });
    const pdf = Buffer.from('%PDF-1.7');
    const now = new Date('2026-12-19T02:00:00Z');
    const upload = (files: unknown) => service.uploadCertificate('user', 'org', files as never, now);
    await expect(upload(undefined)).rejects.toThrow('one file');
    await expect(upload({ file: [] })).rejects.toThrow('one file');
    await expect(upload(file('application/pdf', Buffer.from('<html>')))).rejects.toThrow('PDF, JPEG, PNG or WebP');
    await expect(upload(file('text/plain', pdf))).rejects.toThrow('PDF, JPEG, PNG or WebP');
    const big = Buffer.concat([pdf, Buffer.alloc(MAX_CERTIFICATE_BYTES)]);
    await expect(upload(file('application/pdf', big))).rejects.toThrow('10 MB');
    expect(ekyc.readCertificate).not.toHaveBeenCalled();
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0]);
    const webp = Buffer.from('RIFF0000WEBPVP8 ');
    for (const [mimetype, buffer] of [
      ['application/pdf', pdf],
      ['image/jpeg', jpeg],
      ['image/png', Buffer.from([0x89, 0x50, 0x4e, 0x47])],
      ['image/webp', webp],
    ] as const)
      await upload(file(mimetype, buffer));
    expect(ekyc.readCertificate).toHaveBeenCalledTimes(4);
    expect(repo.recordCertificate).toHaveBeenLastCalledWith(
      'user',
      'org',
      { mimetype: 'image/webp', data: webp },
      reading,
      now,
    );
    await expect(service.certificateFile('admin', 'org')).resolves.toMatchObject({ mimetype: 'application/pdf' });
  });

  it('reads nothing before access, consent and identity are checked, and counts nothing it couldn’t read', async () => {
    const pdf = { file: [{ mimetype: 'application/pdf', buffer: Buffer.from('%PDF-1.7') }] };
    const refused = setup();
    refused.repo.beginCertificate.mockRejectedValueOnce(
      new ConsoleConflictError('Verify your identity with eKYC first'),
    );
    await expect(refused.service.uploadCertificate('user', 'org', pdf)).rejects.toBeInstanceOf(ConflictException);
    expect(refused.ekyc.readCertificate).not.toHaveBeenCalled();

    const bad = setup();
    bad.ekyc.readCertificate.mockRejectedValueOnce(new EkycRequestError(400, 'document_unreadable', 'Not a PDF'));
    await expect(bad.service.uploadCertificate('user', 'org', pdf)).rejects.toBeInstanceOf(BadRequestException);

    const down = setup();
    down.ekyc.readCertificate.mockRejectedValueOnce(new ServiceUnavailableException('down'));
    await expect(down.service.uploadCertificate('user', 'org', pdf)).rejects.toBeInstanceOf(
      ServiceUnavailableException,
    );
    expect(bad.repo.recordCertificate).not.toHaveBeenCalled();
    expect(down.repo.recordCertificate).not.toHaveBeenCalled();
  });

  it('keeps a challenge for at least a second, even one the service says has expired', async () => {
    const { service, redis } = setup();
    const issued = await service.challenge('user', 'org');
    expect(issued.expiresAt).toBe(new Date(10_000).toISOString());
    expect(redis.set).toHaveBeenCalledWith(expect.stringMatching(/^ekyc:challenge:/), expect.any(String), 'EX', 1);
  });

  it('starts at most CHALLENGES_PER_HOUR liveness checks an hour for one person or organization', async () => {
    const { service, ekyc } = setup();
    for (let i = 0; i < CHALLENGES_PER_HOUR; i++) await service.challenge('user', 'org');
    await expect(service.challenge('user', 'org')).rejects.toThrow('Too many identity checks');
    // Another organization of the same person is limited too: the person's count is spent.
    await expect(service.challenge('user', 'other')).rejects.toThrow('Too many identity checks');
    expect(ekyc.challenge).toHaveBeenCalledTimes(CHALLENGES_PER_HOUR);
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

  it('needs a representative, and a typed CCCD for a company, without using up the challenge', async () => {
    const noRepresentative = setup({ representativeName: ' ' });
    await noRepresentative.service.challenge('user', 'org');
    await expect(noRepresentative.service.submit('user', 'org', uploads(), { token: 't' })).rejects.toBeInstanceOf(
      ConflictException,
    );
    expect(noRepresentative.store.size).toBe(1);

    // A household with no CCCD on file types one.
    const household = setup({}, null);
    await household.service.challenge('user', 'org');
    await expect(household.service.submit('user', 'org', uploads(), { token: 't', nationalId: '12' })).rejects.toThrow(
      'nationalId is required',
    );
    // The same challenge still works once the CCCD is there.
    expect(household.store.size).toBe(1);
    await household.service.submit('user', 'org', uploads(), { token: 't', nationalId: '079200001111' });
    expect(household.repo.begin).toHaveBeenLastCalledWith('user', 'org', '079200001111', 'submit');
    expect(household.repo.record.mock.calls[0][3]).toBe('079200001111');

    // A company's check is of the person verifying it: their own card, against the CCCD they type, and
    // no name to match (their certificate, next, must name them).
    const company = setup({ organizationType: 'COMPANY' }, null);
    await company.service.challenge('user', 'org');
    await expect(company.service.submit('user', 'org', uploads(), { token: 't' })).rejects.toThrow(
      'nationalId is required',
    );
    await company.service.submit('user', 'org', uploads(), {
      token: 't',
      mirrored: 'true',
      nationalId: '079200005555',
    });
    const sent = company.ekyc.verify.mock.calls[0] as unknown as [Record<string, unknown>];
    expect(sent[0]).toMatchObject({ expectedNationalId: '079200005555', mirrored: true });
    expect(sent[0]).not.toHaveProperty('expectedFullName');
    expect(company.repo.record.mock.calls[0]).toHaveLength(4);
    expect(company.repo.record.mock.calls[0][3]).toBe('079200005555');
  });

  it('passes the eKYC service’s reasons on as they are, a company’s too', async () => {
    for (const org of [{}, { organizationType: 'COMPANY' }]) {
      const { service, ekyc, repo } = setup(org);
      ekyc.verify.mockResolvedValueOnce({
        status: 'review',
        reasons: ['name_mismatch'],
        challengeId: 'c1',
        liveness: null,
        faceMatch: null,
        idCard: null,
      });
      await service.challenge('user', 'org');
      await service.submit('user', 'org', uploads(), { token: 't', nationalId: '079200001111' });
      expect(repo.record.mock.calls[0][2]).toMatchObject({ outcome: 'REVIEW', reasons: ['name_mismatch'] });
    }
  });

  it('says where to email documents when VERIFICATION_REVIEW_EMAIL is set', async () => {
    const { service, repo } = setup();
    repo.state.mockResolvedValue({ verificationStatus: 'IN_REVIEW' });
    vi.stubEnv('VERIFICATION_REVIEW_EMAIL', ' review@example.vn ');
    await expect(service.state('user', 'org')).resolves.toMatchObject({ reviewEmail: 'review@example.vn' });
    vi.stubEnv('VERIFICATION_REVIEW_EMAIL', '');
    await expect(service.state('user', 'org')).resolves.toMatchObject({ reviewEmail: null });
    vi.unstubAllEnvs();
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
      undefined,
    );
    // No photo is passed on: a failed try keeps none (2026-12-19).
    expect(repo.record.mock.calls[0]).toHaveLength(4);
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
      setProfile: vi.fn(async (_user: string, firstName: string, lastName: string) => ({
        firstName,
        lastName,
        fullName: `${lastName} ${firstName}`,
      })),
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

  it('keeps a typed name tidy, and refuses it once eKYC named the person', async () => {
    const { service, repo } = setupPhone();
    await expect(service.profile('u', { firstName: ' Văn  An ', lastName: 'Nguyễn' })).resolves.toEqual({
      firstName: 'Văn An',
      lastName: 'Nguyễn',
      fullName: 'Nguyễn Văn An',
    });
    await expect(service.profile('u', { firstName: '', lastName: 'Nguyễn' })).rejects.toThrow('First name');
    repo.setProfile.mockRejectedValueOnce(new ConsoleConflictError('Your name is the one on your verified CCCD'));
    await expect(service.profile('u', { firstName: 'A', lastName: 'B' })).rejects.toBeInstanceOf(ConflictException);
    repo.setProfile.mockRejectedValueOnce(new Error('down'));
    await expect(service.profile('u', { firstName: 'A', lastName: 'B' })).rejects.toThrow('down');
  });

  it('names the account as its card does: capitalised, family name first', () => {
    expect(accountName('MAI NGUYỄN  DUY KHÁNH')).toEqual({
      fullName: 'Mai Nguyễn Duy Khánh',
      firstName: 'Nguyễn Duy Khánh',
      lastName: 'Mai',
    });
    expect(accountName('ĐẠT')).toEqual({ fullName: 'Đạt', firstName: 'Đạt', lastName: null });
  });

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
    expect(await service.send('u', { phoneNumber: '0912 345 678' }, 'vi', '1.2.3.4')).toEqual({
      phoneNumber: '+84912345678',
      expiresAt: new Date(1000).toISOString(),
      resendAfter: new Date(2000).toISOString(),
    });
    // Its own purpose, bound to the account: a customer's code, or another account's, never verifies it.
    const target = { destination: '+84912345678', purpose: 'CONSOLE_PHONE_VERIFY', scope: 'u' };
    expect(codes.issue).toHaveBeenCalledWith(
      expect.objectContaining(target),
      { template: 'otp.phone_verify.onboarding', locale: 'vi' },
      { id: 'u', ip: '1.2.3.4' },
    );
    await service.confirm('u', { phoneNumber: '0912345678', code: '123456' });
    expect(codes.verify).toHaveBeenCalledWith(expect.objectContaining(target), '123456');
  });
});
