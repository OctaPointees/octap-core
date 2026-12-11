import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { createHash } from 'node:crypto';
import type { Redis } from 'ioredis';
import type {
  OrganizationVerification,
  PlatformVerification,
  VerificationChallenge,
  VerificationOutcome,
} from '@octap/contracts';
import { REDIS_CLIENT } from '#infra/cache/redis.provider.js';
import {
  EkycClient,
  EkycRequestError,
  type EkycImage,
  type EkycVerification,
} from '#infra/clients/ekyc/ekyc.client.js';
import {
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
  /** The person's CCCD, for a company (a household's is on file). */
  nationalId?: unknown;
}

/** The most liveness photos one attempt takes: `neutral` and up to 7 actions. */
export const MAX_FRAMES = 8;
/** The largest photo, like the eKYC service's own limit. */
export const MAX_PHOTO_BYTES = 8 * 1024 * 1024;
const IMAGE_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp']);

const OUTCOMES: Record<EkycVerification['status'], VerificationOutcome> = {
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

const challengeKey = (token: string) => `ekyc:challenge:${createHash('sha256').update(token).digest('hex')}`;

/**
 * The eKYC check of the person behind an organization (onboarding): Core issues the liveness
 * challenge, takes the photos, asks the eKYC service, and decides what its answer means. A challenge
 * is bound to the organization and person it was issued to and works once.
 */
@Injectable()
export class OrganizationVerificationService {
  constructor(
    private readonly verifications: OrganizationVerificationsRepository,
    private readonly ekyc: EkycClient,
    @Inject(REDIS_CLIENT) private readonly redis: Redis,
  ) {}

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

  state(userId: string, organizationId: string): Promise<OrganizationVerification> {
    return this.run(() => this.verifications.state(userId, organizationId));
  }

  async challenge(userId: string, organizationId: string): Promise<VerificationChallenge> {
    await this.run(() => this.verifications.begin(userId, organizationId));
    const issued = await this.ekyc.challenge();
    const binding: ChallengeBinding = {
      challengeId: issued.challengeId,
      organizationId,
      userId,
      actions: issued.actions,
    };
    const ttl = Math.max(1, issued.expiresAt - Math.floor(Date.now() / 1000));
    await this.redis.set(challengeKey(issued.token), JSON.stringify(binding), 'EX', ttl);
    return {
      challengeId: issued.challengeId,
      actions: issued.actions,
      expiresAt: new Date(issued.expiresAt * 1000).toISOString(),
      token: issued.token,
    };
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

    // Access first, so someone else's refused attempt never uses up the person's challenge.
    const subject = await this.run(() => this.verifications.begin(userId, organizationId));
    // Used once, by the person and for the organization it was issued to: taken now, whatever follows.
    const saved = await this.redis.getdel(challengeKey(token));
    const binding = saved ? (JSON.parse(saved) as ChallengeBinding) : null;
    if (!binding || binding.organizationId !== organizationId || binding.userId !== userId)
      throw new BadRequestException('This liveness check has expired or was already used; start a new one');
    if (frames.length !== binding.actions.length)
      throw new BadRequestException(`Send ${binding.actions.length} photos, one per action, in order`);

    const fullName = subject.org.representativeName?.trim();
    if (!fullName)
      throw new ConflictException(
        'Add the legal representative to the organization first: eKYC checks that person’s CCCD',
      );
    let nationalId = subject.nationalId;
    if (subject.org.organizationType === 'COMPANY' || !nationalId) {
      const typed = typeof body?.nationalId === 'string' ? body.nationalId.trim() : '';
      if (!NATIONAL_ID_PATTERN.test(typed))
        throw new BadRequestException('nationalId is required: the legal representative’s CCCD, 12 digits');
      nationalId = typed;
    }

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

    const record: VerificationRecord = {
      challengeId: binding.challengeId,
      outcome: OUTCOMES[result.status] ?? 'FAILED',
      reasons: result.reasons ?? [],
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
    return this.run(() => this.verifications.record(userId, organizationId, record, photos));
  }

  queue(adminId: string): Promise<PlatformVerification[]> {
    return this.run(() => this.verifications.queue(adminId));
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

function single(files: EkycImage[] | undefined, field: string): EkycImage {
  if (!files || files.length !== 1) throw new BadRequestException(`Send one photo as ${field}`);
  return files[0];
}

function image(photo: EkycImage): void {
  if (!IMAGE_TYPES.has(photo.mimetype)) throw new BadRequestException('Photos must be JPEG, PNG or WebP');
  if (photo.buffer.length > MAX_PHOTO_BYTES) throw new BadRequestException('Each photo must be 8 MB or smaller');
}
