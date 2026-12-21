import { emailApplicationDecision, emailCertificateReturned } from './application-email.js';
import { stripImageMetadata } from './image-metadata.js';
import { OutboundEmailsService } from '#domain/mail/outbound-emails.service.js';
import { ConsoleOrganizationsRepository } from '#infra/db/repositories/console-organizations.repository.js';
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
  AuthorizationPaperName,
  IdentityConsentInput,
  OrganizationVerification,
  PlatformNationalId,
  PlatformVerification,
  PlatformVerificationDetail,
  VerificationCardCheck,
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
  AUTHORIZATION_PAPERS,
  OrganizationVerificationsRepository,
  type EvidencePhoto,
  type VerificationRecord,
} from '#infra/db/repositories/organization-verifications.repository.js';
import {
  ConsoleAccessError,
  ConsoleConflictError,
  ConsoleNotFoundError,
  ConsoleValidationError,
} from '#infra/db/repositories/console-access.js';
import { NATIONAL_ID_PATTERN } from '#infra/db/organization-identity.rules.js';

/** The photos of one attempt, as uploaded (multipart). */
export interface VerificationUploads {
  front?: EkycImage[];
  back?: EkycImage[];
  frames?: EkycImage[];
}

export interface VerificationSubmission {
  token?: unknown;
  mirrored?: unknown;
  /** The person's own CCCD, when none is on file: a company's (the person verifying), or a household's. */
  nationalId?: unknown;
}

/** A certificate as uploaded: one file, PDF or a photo. */
export interface CertificateFile {
  mimetype: string;
  buffer: Buffer;
}

/** An authorized person's papers, as uploaded (multipart): one file each. */
export interface AuthorizationFiles {
  certificate?: CertificateFile[];
  letter?: CertificateFile[];
  representativeFront?: CertificateFile[];
  representativeBack?: CertificateFile[];
}

export interface AuthorizationSubmission {
  representativeName?: unknown;
  representativeNationalId?: unknown;
}

/** Each paper's multipart field, by its name (`AUTHORIZATION_PAPERS`), and what it is called in an error. */
const PAPER_FIELDS: Record<AuthorizationPaperName, { field: keyof AuthorizationFiles; what: string }> = {
  letter: { field: 'letter', what: 'The authorization letter' },
  'representative-front': { field: 'representativeFront', what: 'The front of the representative’s CCCD' },
  'representative-back': { field: 'representativeBack', what: 'The back of the representative’s CCCD' },
};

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

export const challengeKey = (token: string) => `ekyc:challenge:${createHash('sha256').update(token).digest('hex')}`;

/**
 * The eKYC check of the person behind an organization (onboarding): Core issues the liveness
 * challenge, takes the photos, asks the eKYC service, and decides what its answer means. A challenge
 * is bound to the organization and person it was issued to and works once.
 */

/**
 * Liveness checks one person, and one organization, may start in an hour: two rounds of failed tries
 * fit in an hour (`VERIFICATION_ATTEMPTS`, then `VERIFICATION_WAIT_MINUTES`), each with room for a
 * restart (a closed tab, a denied camera). Each start asks the eKYC service for a challenge, and a
 * refused submission spends a challenge without counting as an attempt, so without this one account
 * could keep the face models busy at will.
 */
export const CHALLENGES_PER_HOUR = 4 * VERIFICATION_ATTEMPTS;
/**
 * Card checks one person may run in an hour: a few retakes for each attempt. A check of a card that
 * can't be read keeps the eKYC service busy for seconds, so it is limited like a challenge.
 */
export const CARD_CHECKS_PER_HOUR = 4 * VERIFICATION_ATTEMPTS;
const HOUR_SECONDS = 3600;

/**
 * Reads the two sides of a CCCD alone, before the liveness check: for the organization's eKYC and the
 * person's own (founder change). Uses no try and keeps nothing; the caller checked access first.
 */
export async function checkCardPhotos(
  ekyc: EkycClient,
  redis: Redis,
  userId: string,
  uploads: Pick<VerificationUploads, 'front' | 'back'> | undefined,
  /** Wraps the eKYC call alone, e.g. to time it for the onboarding monitor. */
  around: <T>(call: () => Promise<T>) => Promise<T> = (call) => call(),
): Promise<VerificationCardCheck> {
  const front = single(uploads?.front, 'front');
  const back = single(uploads?.back, 'back');
  image(front);
  image(back);
  let count: number;
  try {
    const key = `ekyc:card-checks:user:${userId}`;
    await redis.set(key, 0, 'EX', HOUR_SECONDS, 'NX');
    count = await redis.incr(key);
  } catch {
    throw new ServiceUnavailableException('Rate limiting is temporarily unavailable; refusing to fail open');
  }
  if (count > CARD_CHECKS_PER_HOUR)
    throw new HttpException('Too many card checks in the last hour. Try again later.', HttpStatus.TOO_MANY_REQUESTS);
  try {
    return await around(() => ekyc.readCard(front, back));
  } catch (error) {
    if (error instanceof EkycRequestError) throw new BadRequestException(error.message);
    throw error;
  }
}

@Injectable()
export class OrganizationVerificationService {
  constructor(
    private readonly verifications: OrganizationVerificationsRepository,
    private readonly ekyc: EkycClient,
    @Inject(REDIS_CLIENT) private readonly redis: Redis,
    @Optional() private readonly monitor?: OnboardingMonitorService,
    @Optional() private readonly organizations?: ConsoleOrganizationsRepository,
    @Optional() private readonly emails?: OutboundEmailsService,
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
    return await this.run(() => this.verifications.state(userId, organizationId));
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
    return await this.run(() => this.verifications.setConsents(userId, organizationId, input));
  }

  /** Verifies the organization with the person's identity, proven by eKYC before: no new check. */
  async verifyWithIdentity(userId: string, organizationId: string): Promise<OrganizationVerification> {
    return await this.run(() => this.verifications.verifyWithIdentity(userId, organizationId));
  }

  /**
   * A company's business registration certificate, sent by its legal representative once their identity
   * is verified by eKYC. Kept for a System Admin, who checks it: the organization is `IN_REVIEW` until
   * then. Nothing reads it (no OCR, decided 2026-12-21).
   */
  async uploadCertificate(
    userId: string,
    organizationId: string,
    files: { file?: CertificateFile[] } | undefined,
    now = new Date(),
  ): Promise<OrganizationVerification> {
    const file = files?.file?.length === 1 ? files.file[0] : undefined;
    if (!file) throw new BadRequestException('Send the certificate as one file: PDF, JPEG, PNG or WebP');
    document(file, 'The certificate');
    const upload = { mimetype: file.mimetype, data: stripImageMetadata(file.mimetype, file.buffer) };
    return await this.run(() => this.verifications.recordCertificate(userId, organizationId, upload, now));
  }

  /**
   * The papers of someone a company's legal representative authorized, once their own identity is
   * verified by eKYC: the certificate, the letter that representative signed, and both sides of their
   * CCCD (each a PDF or a photo, up to 10 MB), with the representative's name and CCCD as typed. They
   * go to a System Admin, who checks them by hand: the organization is `IN_REVIEW` until then. Nothing
   * reads them (no OCR).
   */
  async sendAuthorization(
    userId: string,
    organizationId: string,
    files: AuthorizationFiles | undefined,
    body: AuthorizationSubmission,
    now = new Date(),
  ): Promise<OrganizationVerification> {
    const representativeName =
      typeof body?.representativeName === 'string' ? body.representativeName.trim().replace(/\s+/g, ' ') : '';
    if (representativeName.length < 2 || representativeName.length > 120)
      throw new BadRequestException(
        'representativeName is required: the legal representative’s name, as on their CCCD',
      );
    const representativeNationalId =
      typeof body?.representativeNationalId === 'string' ? body.representativeNationalId.trim() : '';
    if (!NATIONAL_ID_PATTERN.test(representativeNationalId))
      throw new BadRequestException('representativeNationalId is required: the legal representative’s CCCD, 12 digits');
    const certificate = files?.certificate?.length === 1 ? files.certificate[0] : undefined;
    if (!certificate) throw new BadRequestException('Send the business registration certificate as one file');
    document(certificate, 'The certificate');
    const papers = AUTHORIZATION_PAPERS.map((name) => {
      const { field, what } = PAPER_FIELDS[name];
      const sent = files?.[field];
      if (sent?.length !== 1)
        throw new BadRequestException(`Send ${what.charAt(0).toLowerCase()}${what.slice(1)} as one file (${field})`);
      document(sent[0], what);
      return { name, mimetype: sent[0].mimetype, data: stripImageMetadata(sent[0].mimetype, sent[0].buffer) };
    });
    const upload = {
      mimetype: certificate.mimetype,
      data: stripImageMetadata(certificate.mimetype, certificate.buffer),
    };
    return await this.run(() =>
      this.verifications.recordAuthorization(
        userId,
        organizationId,
        { certificate: upload, papers, representativeName, representativeNationalId },
        now,
      ),
    );
  }

  /** One file of an authorized person's papers, for a System Admin. */
  async paperFile(adminId: string, organizationId: string, name: string): Promise<EvidencePhoto> {
    if (!(AUTHORIZATION_PAPERS as readonly string[]).includes(name)) throw new NotFoundException('No such paper');
    return this.run(() => this.verifications.paperFile(adminId, organizationId, name as AuthorizationPaperName));
  }

  /** A company's certificate file, for a System Admin. */
  nationalId(adminId: string, organizationId: string): Promise<PlatformNationalId> {
    return this.run(() => this.verifications.nationalId(adminId, organizationId));
  }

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

  /**
   * The CCCD photos read alone, before the liveness check, so photos that would send the attempt to
   * review are taken again first: for the person who may verify the organization now. Uses no try.
   */
  async checkCard(
    userId: string,
    organizationId: string,
    uploads: VerificationUploads | undefined,
  ): Promise<VerificationCardCheck> {
    await this.run(() => this.verifications.begin(userId, organizationId, undefined, 'challenge'));
    return checkCardPhotos(this.ekyc, this.redis, userId, uploads, (call) =>
      this.timed(userId, organizationId, 'card', call),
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
    // A company's check is of the person verifying it, against the CCCD they type: the certificate,
    // next, must name them. A household's is of its owner, on file (or typed now).
    const fullName = subject.ownCard ? undefined : subject.org.representativeName?.trim();
    if (!fullName && !subject.ownCard)
      throw new ConflictException(
        'Add the legal representative to the organization first: eKYC checks that person’s CCCD',
      );
    let nationalId = subject.nationalId;
    let typedNationalId: string | undefined;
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
    const record: VerificationRecord = {
      challengeId: binding.challengeId,
      outcome: OUTCOMES[result.status] ?? 'FAILED',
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
    // Kept only from a passed check, for the System Admin deciding the application; a failed or unsure
    // try stays the person's to retry, and its photos are not kept (decided 2026-12-21).
    // Kept without what the phone wrote besides the picture (EXIF can hold where it was taken).
    const photos: EvidencePhoto[] = [
      { name: 'front', mimetype: front.mimetype, data: front.buffer },
      { name: 'back', mimetype: back.mimetype, data: back.buffer },
      ...frames.map((frame, index) => ({ name: `frame-${index}`, mimetype: frame.mimetype, data: frame.buffer })),
    ].map((photo) => ({ ...photo, data: stripImageMetadata(photo.mimetype, photo.data) }));
    return await this.run(() => this.verifications.record(userId, organizationId, record, photos, typedNationalId));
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

  async review(adminId: string, organizationId: string, approve: boolean, reason: unknown) {
    if (typeof reason !== 'string' || !reason.trim() || reason.length > 1000)
      throw new BadRequestException('A review reason is required (up to 1000 characters)');
    const { applicationId, ...decided } = await this.run(() =>
      this.verifications.review(adminId, organizationId, approve, reason.trim()),
    );
    // An application decided with it: its applicant hears of the decision. A certificate sent back: its
    // sender hears what to correct.
    if (applicationId && this.organizations && this.emails)
      await emailApplicationDecision(this.organizations, this.emails, applicationId);
    else if (decided.verificationStatus === 'NOT_VERIFIED' && this.emails)
      await emailCertificateReturned(this.verifications, this.emails, organizationId);
    return decided;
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
