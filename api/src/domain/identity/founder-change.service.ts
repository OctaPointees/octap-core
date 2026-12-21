import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { stripImageMetadata } from './image-metadata.js';
import { createHash } from 'node:crypto';
import type { Redis } from 'ioredis';
import {
  FOUNDER_CHANGE_MAX_DOCUMENTS,
  FOUNDER_CHANGE_MAX_DOCUMENT_BYTES,
  IDENTITY_CONSENT_VERSION,
  type FounderChange,
  type PersonVerification,
  type VerificationCardCheck,
  type VerificationChallenge,
} from '@octap/contracts';
import { REDIS_CLIENT } from '#infra/cache/redis.provider.js';
import { EkycClient, EkycRequestError, type EkycVerification } from '#infra/clients/ekyc/ekyc.client.js';
import { FounderChangeRepository } from '#infra/db/repositories/founder-change.repository.js';
import {
  ConsoleAccessError,
  ConsoleConflictError,
  ConsoleNotFoundError,
  ConsoleValidationError,
  UUID_PATTERN,
} from '#infra/db/repositories/console-access.js';
import { NATIONAL_ID_PATTERN } from '#infra/db/organization-identity.rules.js';
import {
  CERTIFICATE_SIGNATURES,
  MAX_FRAMES,
  OUTCOMES,
  checkCardPhotos,
  image,
  single,
  type CertificateFile,
  type VerificationUploads,
} from './organization-verification.service.js';

/** Who a person challenge was issued to; kept in Redis until it is used or expires. */
interface PersonChallenge {
  challengeId: string;
  userId: string;
  actions: string[];
  consentVersion: string;
}

const personChallengeKey = (token: string) =>
  `ekyc:person-challenge:${createHash('sha256').update(token).digest('hex')}`;

const text = (value: unknown) => (typeof value === 'string' ? value.trim().replace(/\s+/g, ' ') : '');

function reasonOf(value: unknown): string {
  const reason = text(value);
  if (!reason || reason.length > 1000) throw new BadRequestException('A reason of 1–1000 characters is required');
  return reason;
}

/**
 * Changing an organization's founder, and the person's own eKYC check the new founder may need. The
 * documents are files a System Admin reads, checked like a registration certificate (PDF, JPEG, PNG
 * or WebP by their first bytes, 10 MB each).
 */
@Injectable()
export class FounderChangeService {
  constructor(
    private readonly founderChanges: FounderChangeRepository,
    private readonly ekyc: EkycClient,
    @Inject(REDIS_CLIENT) private readonly redis: Redis,
  ) {}

  private async run<T>(action: () => Promise<T>): Promise<T> {
    try {
      return await action();
    } catch (error) {
      if (error instanceof ConsoleAccessError)
        throw new ForbiddenException('Only an Owner of this organization can do this, and only the founder can object');
      if (error instanceof ConsoleConflictError) throw new ConflictException(error.message);
      if (error instanceof ConsoleNotFoundError) throw new NotFoundException(error.message);
      if (error instanceof ConsoleValidationError) throw new BadRequestException(error.message);
      throw error;
    }
  }

  current(userId: string, organizationId: string): Promise<FounderChange | null> {
    return this.run(() => this.founderChanges.current(userId, organizationId));
  }

  request(
    userId: string,
    organizationId: string,
    files: { documents?: CertificateFile[] } | undefined,
    body: Record<string, unknown>,
  ): Promise<FounderChange> {
    const targetUserId = text(body?.targetUserId);
    if (!UUID_PATTERN.test(targetUserId))
      throw new BadRequestException('targetUserId must be the new founder’s user id');
    const reason = reasonOf(body?.reason);
    const documents = files?.documents ?? [];
    if (documents.length === 0 || documents.length > FOUNDER_CHANGE_MAX_DOCUMENTS)
      throw new BadRequestException(
        `Send the documents that show the change, 1–${FOUNDER_CHANGE_MAX_DOCUMENTS} files: PDF, JPEG, PNG or WebP`,
      );
    for (const document of documents) {
      if (!CERTIFICATE_SIGNATURES[document.mimetype]?.(document.buffer))
        throw new BadRequestException('Each document must be a PDF, JPEG, PNG or WebP file');
      if (document.buffer.length > FOUNDER_CHANGE_MAX_DOCUMENT_BYTES)
        throw new BadRequestException('Each document must be 10 MB or smaller');
    }
    return this.run(() =>
      this.founderChanges.request(userId, organizationId, {
        targetUserId,
        reason,
        files: documents.map((document) => ({
          mimetype: document.mimetype,
          data: stripImageMetadata(document.mimetype, document.buffer),
        })),
      }),
    );
  }

  object(userId: string, organizationId: string, body: Record<string, unknown>): Promise<FounderChange> {
    const reason = reasonOf(body?.reason);
    return this.run(() => this.founderChanges.object(userId, organizationId, reason));
  }

  cancel(userId: string, organizationId: string): Promise<FounderChange> {
    return this.run(() => this.founderChanges.cancel(userId, organizationId));
  }

  document(adminId: string, requestId: string, documentId: string): Promise<{ mimetype: string; data: Buffer }> {
    return this.run(() => this.founderChanges.document(adminId, requestId, documentId));
  }

  // The person's own eKYC check.

  async personState(userId: string): Promise<PersonVerification> {
    return this.run(() => this.founderChanges.personState(userId));
  }

  /**
   * The CCCD photos of the person's own check read alone, before the liveness check, once they agreed
   * to the biometric check (`consentVersion`), so photos that would send it to review are taken again
   * first. Uses no try and keeps nothing.
   */
  async personCardCheck(
    userId: string,
    uploads: VerificationUploads | undefined,
    body: Record<string, unknown>,
  ): Promise<VerificationCardCheck> {
    if (text(body?.consentVersion) !== IDENTITY_CONSENT_VERSION)
      throw new BadRequestException(
        `Agree to the biometric check first: send consentVersion ${IDENTITY_CONSENT_VERSION}, the wording you were shown`,
      );
    await this.run(() => this.founderChanges.beginPerson(userId));
    return checkCardPhotos(this.ekyc, this.redis, userId, uploads);
  }

  async personChallenge(userId: string, body: Record<string, unknown>): Promise<VerificationChallenge> {
    const consentVersion = text(body?.consentVersion);
    if (consentVersion !== IDENTITY_CONSENT_VERSION)
      throw new BadRequestException(
        `Agree to the biometric check first: send consentVersion ${IDENTITY_CONSENT_VERSION}, the wording you were shown`,
      );
    await this.run(() => this.founderChanges.beginPerson(userId));
    const issued = await this.ekyc.challenge();
    const binding: PersonChallenge = {
      challengeId: issued.challengeId,
      userId,
      actions: issued.actions,
      consentVersion,
    };
    const ttl = Math.max(1, issued.expiresAt - Math.floor(Date.now() / 1000));
    await this.redis.set(personChallengeKey(issued.token), JSON.stringify(binding), 'EX', ttl);
    return {
      challengeId: issued.challengeId,
      actions: issued.actions,
      expiresAt: new Date(issued.expiresAt * 1000).toISOString(),
      token: issued.token,
    };
  }

  /**
   * The photos of the person's own check: both sides of the CCCD and one per action. The card must
   * be theirs: the CCCD and full name they typed, as on it. A pass makes them a verified person and
   * applies any founder change approved for them.
   */
  async personAttempt(
    userId: string,
    uploads: VerificationUploads | undefined,
    body: Record<string, unknown>,
  ): Promise<PersonVerification> {
    const token = text(body?.token);
    if (!token) throw new BadRequestException('token is required: start a liveness check first');
    const nationalId = text(body?.nationalId);
    if (!NATIONAL_ID_PATTERN.test(nationalId))
      throw new BadRequestException('nationalId is required: your CCCD, 12 digits');
    const fullName = text(body?.fullName);
    if (fullName.length < 2 || fullName.length > 160)
      throw new BadRequestException('fullName is required: your full name, as on your CCCD');
    const front = single(uploads?.front, 'front');
    const back = single(uploads?.back, 'back');
    const frames = uploads?.frames ?? [];
    if (frames.length === 0 || frames.length > MAX_FRAMES)
      throw new BadRequestException(`Send one photo per action in frames (1–${MAX_FRAMES})`);
    for (const photo of [front, back, ...frames]) image(photo);
    const mirrored = body?.mirrored === true || body?.mirrored === 'true';

    // Before the challenge is spent: a refusal here must not use it up.
    await this.run(() => this.founderChanges.beginPerson(userId, nationalId));
    const saved = await this.redis.getdel(personChallengeKey(token));
    const binding = saved ? (JSON.parse(saved) as PersonChallenge) : null;
    if (!binding || binding.userId !== userId)
      throw new BadRequestException('This liveness check has expired or was already used; start a new one');
    if (frames.length !== binding.actions.length)
      throw new BadRequestException(`Send ${binding.actions.length} photos, one per action, in order`);

    let result: EkycVerification;
    try {
      result = await this.ekyc.verify({
        token,
        frames,
        front,
        back,
        mirrored,
        expectedNationalId: nationalId,
        expectedFullName: fullName,
      });
    } catch (error) {
      if (error instanceof EkycRequestError) throw new BadRequestException(error.message);
      throw error;
    }
    const view = await this.run(() =>
      this.founderChanges.recordPerson(
        userId,
        {
          challengeId: binding.challengeId,
          outcome: OUTCOMES[result.status] ?? 'FAILED',
          reasons: result.reasons ?? [],
          cardName: result.idCard?.fullName ?? null,
          faceMatchScore: result.faceMatch?.score ?? null,
          liveScore: result.liveness?.liveScore ?? null,
        },
        nationalId,
        binding.consentVersion,
      ),
    );
    return view;
  }
}
