import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  NotFoundException,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import { OnboardingMonitorService } from './onboarding-monitor.service.js';
import { createHash } from 'node:crypto';
import type { Redis } from 'ioredis';
import type {
  IdentityConsentInput,
  OrganizationVerification,
  PlatformVerification,
  PlatformVerificationDetail,
  VerificationChallenge,
  VerificationOutcome,
} from '@octap/contracts';
import { VERIFICATION_ATTEMPTS } from '@octap/contracts';
import { REDIS_CLIENT } from '#infra/cache/redis.provider.js';
import {
  EkycClient,
  EkycRequestError,
  type EkycImage,
  type EkycVerification,
} from '#infra/clients/ekyc/ekyc.client.js';
import {
  NOT_LEGAL_REPRESENTATIVE,
  OrganizationVerificationsRepository,
  type CertificateUpload,
  type EvidencePhoto,
  type VerificationRecord,
  type VerificationView,
} from '#infra/db/repositories/organization-verifications.repository.js';
import { authorizationDatesProblem } from '#infra/db/repositories/authorization-letter.js';
import {
  ConsoleAccessError,
  ConsoleConflictError,
  ConsoleNotFoundError,
  ConsoleValidationError,
} from '#infra/db/repositories/console-access.js';
import { NATIONAL_ID_PATTERN, TAX_ID_PATTERN } from '#infra/db/organization-identity.rules.js';

/** The photos of one attempt, as uploaded (multipart). */
export interface VerificationUploads {
  front?: EkycImage[];
  back?: EkycImage[];
  frames?: EkycImage[];
}

export interface VerificationSubmission {
  token?: unknown;
  mirrored?: unknown;
  /** The person's CCCD, for a company (a household's is on file). */
  nationalId?: unknown;
}

/** A certificate as uploaded: one file, PDF or a photo. */
export interface CertificateFile {
  mimetype: string;
  buffer: Buffer;
}

/** The certificate upload's files: the certificate, and with an authorization, the letter and CCCD photos. */
export interface CertificateFiles {
  file?: CertificateFile[];
  authorizationLetter?: CertificateFile[];
  representativeFront?: EkycImage[];
  representativeBack?: EkycImage[];
}

/** The largest certificate file. */
export const MAX_CERTIFICATE_BYTES = 10 * 1024 * 1024;
/** What a certificate's first bytes must be, by its type: so a renamed file isn't taken for one. */
export const CERTIFICATE_SIGNATURES: Record<string, (data: Buffer) => boolean> = {
  'application/pdf': (data) => data.subarray(0, 5).toString('latin1') === '%PDF-',
  'image/jpeg': (data) => data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff,
  'image/png': (data) => data.subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47])),
  'image/webp': (data) =>
    data.subarray(0, 4).toString('latin1') === 'RIFF' && data.subarray(8, 12).toString('latin1') === 'WEBP',
};

/** The most liveness photos one attempt takes: `neutral` and up to 7 actions. */
export const MAX_FRAMES = 8;
/** The largest photo, like the eKYC service's own limit. */
export const MAX_PHOTO_BYTES = 8 * 1024 * 1024;
const IMAGE_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp']);

export const OUTCOMES: Record<EkycVerification['status'], VerificationOutcome> = {
  passed: 'PASSED',
  review: 'REVIEW',
  failed: 'FAILED',
};

/** Who a challenge was issued to; kept in Redis until it is used or expires. */
interface ChallengeBinding {
  challengeId: string;
  organizationId: string;
  userId: string;
  actions: string[];
}

/** Where people email documents for a System Admin to review by hand, when set. */
export const reviewEmail = () => process.env.VERIFICATION_REVIEW_EMAIL?.trim() || null;
const withEmail = (view: VerificationView): OrganizationVerification => ({ ...view, reviewEmail: reviewEmail() });

export const challengeKey = (token: string) => `ekyc:challenge:${createHash('sha256').update(token).digest('hex')}`;

/**
 * The eKYC check of the person behind an organization (onboarding): Core issues the liveness
 * challenge, takes the photos, asks the eKYC service, and decides what its answer means. A challenge
 * is bound to the organization and person it was issued to and works once.
 */

/**
 * Liveness checks one person, and one organization, may start in an hour: twice the failed attempts
 * an organization gets (`VERIFICATION_ATTEMPTS`), room for every attempt plus a restart each (a closed
 * tab, a denied camera). Each start asks the eKYC service for a challenge, and a refused submission
 * spends a challenge without counting as an attempt, so without this one account could keep the
 * face models busy at will.
 */
export const CHALLENGES_PER_HOUR = 2 * VERIFICATION_ATTEMPTS;
const HOUR_SECONDS = 3600;

@Injectable()
export class OrganizationVerificationService {
  constructor(
    private readonly verifications: OrganizationVerificationsRepository,
    private readonly ekyc: EkycClient,
    @Inject(REDIS_CLIENT) private readonly redis: Redis,
    @Optional() private readonly monitor?: OnboardingMonitorService,
  ) {}

  /** A call to the eKYC service, timed and kept for the onboarding monitor (`EKYC_CHECKED`). */
  private async timed<T>(userId: string, organizationId: string, call: string, action: () => Promise<T>): Promise<T> {
    const started = Date.now();
    try {
      const result = await action();
      await this.monitor?.record({
        userId,
        organizationId,
        step: 'EKYC_CHECKED',
        detail: call,
        durationMs: Date.now() - started,
      });
      return result;
    } catch (error) {
      // A refusal of the photos is the person's; only the service failing is an error.
      const outcome = error instanceof EkycRequestError ? 'REFUSED' : 'ERROR';
      await this.monitor?.record({
        userId,
        organizationId,
        step: 'EKYC_CHECKED',
        outcome,
        detail: error instanceof EkycRequestError ? `${call}_${error.code}`.slice(0, 80) : `${call}_unavailable`,
        durationMs: Date.now() - started,
      });
      throw error;
    }
  }

  private async run<T>(action: () => Promise<T>): Promise<T> {
    try {
      return await action();
    } catch (error) {
      if (error instanceof ConsoleAccessError)
        throw new ForbiddenException('Only the person who applied for this organization, or its Owner, can verify it');
      if (error instanceof ConsoleConflictError) throw new ConflictException(error.message);
      if (error instanceof ConsoleNotFoundError) throw new NotFoundException(error.message);
      if (error instanceof ConsoleValidationError) throw new BadRequestException(error.message);
      throw error;
    }
  }

  async state(userId: string, organizationId: string): Promise<OrganizationVerification> {
    return withEmail(await this.run(() => this.verifications.state(userId, organizationId)));
  }

  /**
   * Gives or withdraws the person's consents to processing their identity data, one per purpose
   * (`IdentityConsentPurpose`), to the wording `version` they saw.
   */
  async setConsents(
    userId: string,
    organizationId: string,
    body: Record<string, unknown>,
  ): Promise<OrganizationVerification> {
    const version = typeof body?.version === 'string' ? body.version : '';
    const input: IdentityConsentInput = { version };
    for (const purpose of ['BIOMETRIC_CHECK', 'REVIEW_PHOTOS', 'CERTIFICATE'] as const) {
      const value = body?.[purpose];
      if (value === undefined) continue;
      if (typeof value !== 'boolean') throw new BadRequestException(`${purpose} is true (give) or false (withdraw)`);
      input[purpose] = value;
    }
    return withEmail(await this.run(() => this.verifications.setConsents(userId, organizationId, input)));
  }

  /** Verifies the organization with the person's identity, proven by eKYC before: no new check. */
  async verifyWithIdentity(userId: string, organizationId: string): Promise<OrganizationVerification> {
    return withEmail(await this.run(() => this.verifications.verifyWithIdentity(userId, organizationId)));
  }

  /**
   * A company's business registration certificate and what it says (tax ID, legal representative's
   * name and CCCD). Checked against the company and, once verified, the person's identity.
   */
  async uploadCertificate(
    userId: string,
    organizationId: string,
    files: CertificateFiles | undefined,
    body: Record<string, unknown>,
    now = new Date(),
  ): Promise<OrganizationVerification> {
    const file = files?.file?.length === 1 ? files.file[0] : undefined;
    if (!file) throw new BadRequestException('Send the certificate as one file: PDF, JPEG, PNG or WebP');
    document(file, 'The certificate');
    const text = (value: unknown) => (typeof value === 'string' ? value.trim().replace(/\s+/g, ' ') : '');
    const taxId = text(body?.taxId);
    if (!TAX_ID_PATTERN.test(taxId)) throw new BadRequestException('Type the tax ID as on the certificate');
    const representativeName = text(body?.representativeName);
    if (representativeName.length < 2 || representativeName.length > 160)
      throw new BadRequestException('Type the legal representative’s full name as on the certificate');
    const nationalId = text(body?.nationalId);
    if (!NATIONAL_ID_PATTERN.test(nationalId))
      throw new BadRequestException('Type the legal representative’s CCCD as on the certificate: 12 digits');
    // The Owner is not the legal representative: the representative's signed letter and CCCD photos.
    const authorized = body?.authorized === true || body?.authorized === 'true';
    let authorization: CertificateUpload['authorization'];
    if (authorized) {
      const letter = files?.authorizationLetter?.length === 1 ? files.authorizationLetter[0] : undefined;
      if (!letter) throw new BadRequestException('Send the authorization letter as one file: PDF, JPEG, PNG or WebP');
      document(letter, 'The authorization letter');
      const representativeFront = single(files?.representativeFront, 'representativeFront');
      const representativeBack = single(files?.representativeBack, 'representativeBack');
      // Kept and served back to a System Admin: the bytes must be the image type they claim.
      for (const photo of [representativeFront, representativeBack]) {
        image(photo);
        if (!CERTIFICATE_SIGNATURES[photo.mimetype]?.(photo.buffer))
          throw new BadRequestException('The representative’s CCCD photos must be JPEG, PNG or WebP files');
      }
      const signedOn = text(body?.authorizationSignedOn);
      const expiresOn = text(body?.authorizationExpiresOn);
      const problem = authorizationDatesProblem(signedOn, expiresOn, now);
      if (problem) throw new BadRequestException(problem);
      const asFile = (upload: { mimetype: string; buffer: Buffer }) => ({
        mimetype: upload.mimetype,
        data: upload.buffer,
      });
      authorization = {
        letter: asFile(letter),
        representativeFront: asFile(representativeFront),
        representativeBack: asFile(representativeBack),
        signedOn,
        expiresOn,
      };
    }
    return withEmail(
      await this.run(() =>
        this.verifications.uploadCertificate(
          userId,
          organizationId,
          {
            taxId,
            representativeName,
            nationalId,
            file: { mimetype: file.mimetype, data: file.buffer },
            ...(authorization ? { authorization } : {}),
          },
          now,
        ),
      ),
    );
  }

  /** A certificate's authorization letter, for a System Admin. */
  authorizationFile(adminId: string, organizationId: string): Promise<{ mimetype: string; data: Buffer }> {
    return this.run(() => this.verifications.authorizationFile(adminId, organizationId));
  }

  /** The legal representative's CCCD photo sent with an authorization letter, for a System Admin. */
  async representativePhoto(adminId: string, organizationId: string, side: string): Promise<EvidencePhoto> {
    if (side !== 'front' && side !== 'back') throw new NotFoundException('No such photo');
    return this.run(() => this.verifications.representativePhoto(adminId, organizationId, side));
  }

  /** A company's certificate file, for a System Admin. */
  certificateFile(adminId: string, organizationId: string): Promise<{ mimetype: string; data: Buffer }> {
    return this.run(() => this.verifications.certificateFile(adminId, organizationId));
  }

  async challenge(userId: string, organizationId: string): Promise<VerificationChallenge> {
    await this.run(() => this.verifications.begin(userId, organizationId, undefined, 'challenge'));
    await this.limitChallenges(userId, organizationId);
    const issued = await this.timed(userId, organizationId, 'challenge', () => this.ekyc.challenge());
    const binding: ChallengeBinding = {
      challengeId: issued.challengeId,
      organizationId,
      userId,
      actions: issued.actions,
    };
    const ttl = Math.max(1, issued.expiresAt - Math.floor(Date.now() / 1000));
    await this.redis.set(challengeKey(issued.token), JSON.stringify(binding), 'EX', ttl);
    await this.monitor?.record({ userId, organizationId, step: 'EKYC_STARTED' });
    return {
      challengeId: issued.challengeId,
      actions: issued.actions,
      expiresAt: new Date(issued.expiresAt * 1000).toISOString(),
      token: issued.token,
    };
  }

  /** One more challenge against the person's and the organization's hourly allowance (M5). */
  private async limitChallenges(userId: string, organizationId: string): Promise<void> {
    let over = false;
    try {
      for (const key of [`ekyc:challenges:user:${userId}`, `ekyc:challenges:org:${organizationId}`]) {
        // The window is set when the key is made (SET NX EX), so a crash can't leave a counter with no
        // expiry; INCR keeps it.
        await this.redis.set(key, 0, 'EX', HOUR_SECONDS, 'NX');
        const count = await this.redis.incr(key);
        if (count > CHALLENGES_PER_HOUR) over = true;
      }
    } catch {
      throw new ServiceUnavailableException('Rate limiting is temporarily unavailable; refusing to fail open');
    }
    if (over)
      throw new HttpException(
        'Too many identity checks started in the last hour. Try again later.',
        HttpStatus.TOO_MANY_REQUESTS,
      );
  }

  async submit(
    userId: string,
    organizationId: string,
    uploads: VerificationUploads | undefined,
    body: VerificationSubmission,
  ): Promise<OrganizationVerification> {
    const token = typeof body?.token === 'string' ? body.token.trim() : '';
    if (!token) throw new BadRequestException('token is required: start a liveness check first');
    const front = single(uploads?.front, 'front');
    const back = single(uploads?.back, 'back');
    const frames = uploads?.frames ?? [];
    if (frames.length === 0 || frames.length > MAX_FRAMES)
      throw new BadRequestException(`Send one photo per action in frames (1–${MAX_FRAMES})`);
    for (const photo of [front, back, ...frames]) image(photo);
    const mirrored = body?.mirrored === true || body?.mirrored === 'true';

    const typedInput = typeof body?.nationalId === 'string' ? body.nationalId.trim() : '';
    const candidate = NATIONAL_ID_PATTERN.test(typedInput) ? typedInput : undefined;
    // Access and every check of the input first, so neither someone else's refused attempt nor a
    // missing detail uses up the person's challenge. A typed CCCD must be no other account's.
    const subject = await this.run(() => this.verifications.begin(userId, organizationId, candidate, 'submit'));
    // A company's card must be the legal representative's its certificate names; a household's, the
    // owner's on file (or typed now).
    const company = subject.certificate !== null;
    // An Owner the legal representative authorized: their own card, against the CCCD they typed.
    const fullName = subject.authorizedOwner
      ? undefined
      : (subject.certificate?.representativeName ?? subject.org.representativeName?.trim());
    if (!fullName && !subject.authorizedOwner)
      throw new ConflictException(
        'Add the legal representative to the organization first: eKYC checks that person’s CCCD',
      );
    let nationalId = subject.certificate?.nationalId ?? subject.nationalId;
    let typedNationalId: string | undefined = subject.certificate?.nationalId;
    if (!nationalId) {
      if (!candidate) throw new BadRequestException('nationalId is required: your CCCD, 12 digits');
      nationalId = typedNationalId = candidate;
    }

    // Used once, by the person and for the organization it was issued to: taken now, whatever follows.
    const saved = await this.redis.getdel(challengeKey(token));
    const binding = saved ? (JSON.parse(saved) as ChallengeBinding) : null;
    if (!binding || binding.organizationId !== organizationId || binding.userId !== userId)
      throw new BadRequestException('This liveness check has expired or was already used; start a new one');
    if (frames.length !== binding.actions.length)
      throw new BadRequestException(`Send ${binding.actions.length} photos, one per action, in order`);

    let result: EkycVerification;
    try {
      result = await this.timed(userId, organizationId, 'verify', () =>
        this.ekyc.verify({
          token,
          frames,
          front,
          back,
          mirrored,
          expectedNationalId: nationalId,
          ...(fullName ? { expectedFullName: fullName } : {}),
        }),
      );
    } catch (error) {
      if (error instanceof EkycRequestError) throw new BadRequestException(error.message);
      throw error;
    }

    const reasons = [...(result.reasons ?? [])];
    // A company is verified only by the legal representative its certificate names: another person's
    // card is a fail, so the Owner can send an authorization letter. An authorized Owner's own card is
    // checked against the CCCD they typed: a mismatch there is an ordinary failed try.
    const notRepresentative =
      company &&
      !subject.authorizedOwner &&
      (reasons.includes('name_mismatch') || reasons.includes('national_id_mismatch'));
    if (notRepresentative) reasons.push(NOT_LEGAL_REPRESENTATIVE);
    const record: VerificationRecord = {
      challengeId: binding.challengeId,
      // Not the representative: a fail, whatever the service's confidence, so the Owner can authorize.
      outcome: notRepresentative ? 'FAILED' : (OUTCOMES[result.status] ?? 'FAILED'),
      reasons,
      idCard: result.idCard
        ? {
            nationalIdLast4: result.idCard.nationalId?.slice(-4) ?? null,
            fullName: result.idCard.fullName,
            dateOfBirth: result.idCard.dateOfBirth,
            expiryDate: result.idCard.expiryDate,
            sources: result.idCard.sources ?? [],
            conflicts: result.idCard.conflicts ?? [],
          }
        : null,
      faceMatchScore: result.faceMatch?.score ?? null,
      liveScore: result.liveness?.liveScore ?? null,
      actions: binding.actions,
      frameCount: frames.length,
    };
    const photos: EvidencePhoto[] = [
      { name: 'front', mimetype: front.mimetype, data: front.buffer },
      { name: 'back', mimetype: back.mimetype, data: back.buffer },
      ...frames.map((frame, index) => ({ name: `frame-${index}`, mimetype: frame.mimetype, data: frame.buffer })),
    ];
    return withEmail(
      await this.run(() => this.verifications.record(userId, organizationId, record, photos, typedNationalId)),
    );
  }

  queue(adminId: string): Promise<PlatformVerification[]> {
    return this.run(() => this.verifications.queue(adminId));
  }

  /** One organization's identity check, whatever its state, for a System Admin. */
  detail(adminId: string, organizationId: string): Promise<PlatformVerificationDetail> {
    return this.run(() => this.verifications.detail(adminId, organizationId));
  }

  async photo(adminId: string, organizationId: string, name: string): Promise<EvidencePhoto> {
    if (!/^(front|back|frame-[0-9])$/.test(name)) throw new NotFoundException('No such photo');
    return this.run(() => this.verifications.photo(adminId, organizationId, name));
  }

  review(adminId: string, organizationId: string, approve: boolean, reason: unknown) {
    if (typeof reason !== 'string' || !reason.trim() || reason.length > 1000)
      throw new BadRequestException('A review reason is required (up to 1000 characters)');
    return this.run(() => this.verifications.review(adminId, organizationId, approve, reason.trim()));
  }
}

export function single(files: EkycImage[] | undefined, field: string): EkycImage {
  if (!files || files.length !== 1) throw new BadRequestException(`Send one photo as ${field}`);
  return files[0];
}

function document(file: CertificateFile, what: string): void {
  if (!CERTIFICATE_SIGNATURES[file.mimetype]?.(file.buffer))
    throw new BadRequestException(`${what} must be a PDF, JPEG, PNG or WebP file`);
  if (file.buffer.length > MAX_CERTIFICATE_BYTES) throw new BadRequestException(`${what} must be 10 MB or smaller`);
}

export function image(photo: EkycImage): void {
  if (!IMAGE_TYPES.has(photo.mimetype)) throw new BadRequestException('Photos must be JPEG, PNG or WebP');
  if (photo.buffer.length > MAX_PHOTO_BYTES) throw new BadRequestException('Each photo must be 8 MB or smaller');
}
