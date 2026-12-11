import { Inject, Injectable } from '@nestjs/common';
import { and, count, desc, eq, inArray, lt } from 'drizzle-orm';
import {
  VERIFICATION_ATTEMPTS,
  VERIFICATION_EVIDENCE_RETENTION_DAYS,
  type OrganizationVerification,
  type PlatformVerification,
  type VerificationAttempt,
  type VerificationIdCard,
  type VerificationOutcome,
} from '@octap/contracts';
import { DRIZZLE_DB, type DrizzleDb } from '../postgres.provider.js';
import { organizationChangeRequests, organizationMemberships, systemUsers } from '../schema/auth.schema.js';
import {
  organizationIdentityDetails,
  organizationVerificationEvidence,
  organizationVerificationReviews,
  organizationVerifications,
  organizations,
} from '../schema/organizations.schema.js';
import { OrganizationIdentityCipher } from '../organization-identity.cipher.js';
import { recordAudit } from './audit.repository.js';
import {
  ConsoleAccessError,
  ConsoleConflictError,
  ConsoleNotFoundError,
  UUID_PATTERN,
  requireSystemAdmin,
} from './console-access.js';
import { settleApplication } from './console-organizations.repository.js';

type Tx = Parameters<Parameters<DrizzleDb['transaction']>[0]>[0];
type Organization = typeof organizations.$inferSelect;
type ChangeRequest = typeof organizationChangeRequests.$inferSelect;
type VerificationRow = typeof organizationVerifications.$inferSelect;

/** One photo of an attempt: `front`, `back` or `frame-N`. */
export interface EvidencePhoto {
  name: string;
  mimetype: string;
  data: Buffer;
}

/** What the eKYC service answered, as Core keeps it: never the full CCCD or the address. */
export interface VerificationRecord {
  challengeId: string;
  outcome: VerificationOutcome;
  reasons: string[];
  idCard: VerificationIdCard | null;
  faceMatchScore: number | null;
  liveScore: number | null;
  actions: string[];
  frameCount: number;
}

/** Who may verify an organization, and what is checked against the card. */
export interface VerificationSubject {
  org: Organization;
  /** The PENDING application, while the organization waits for approval. */
  application: ChangeRequest | null;
  /** The CCCD on file (households), decrypted, to compare with the card. */
  nationalId: string | null;
}

const toAttempt = (row: VerificationRow): VerificationAttempt => ({
  id: row.id,
  outcome: row.outcome,
  reasons: row.reasons,
  idCard: (row.idCard as VerificationIdCard | null) ?? null,
  faceMatchScore: row.faceMatchScore,
  liveScore: row.liveScore,
  createdAt: row.createdAt.toISOString(),
});

/** The photos as one buffer: a JSON header of names, types and sizes, then the bytes in order. */
export function packPhotos(photos: EvidencePhoto[]): Buffer {
  const header = Buffer.from(
    JSON.stringify(photos.map((photo) => ({ name: photo.name, mimetype: photo.mimetype, size: photo.data.length }))),
  );
  const length = Buffer.alloc(4);
  length.writeUInt32BE(header.length);
  return Buffer.concat([length, header, ...photos.map((photo) => photo.data)]);
}

export function unpackPhotos(packed: Buffer): EvidencePhoto[] {
  const headerLength = packed.readUInt32BE(0);
  const header = JSON.parse(packed.subarray(4, 4 + headerLength).toString('utf8')) as {
    name: string;
    mimetype: string;
    size: number;
  }[];
  let offset = 4 + headerLength;
  return header.map((entry) => {
    const data = packed.subarray(offset, offset + entry.size);
    offset += entry.size;
    return { name: entry.name, mimetype: entry.mimetype, data };
  });
}

/**
 * The eKYC check of the person behind an organization. The person who applied may verify while
 * the organization waits for approval; its Owner afterwards. A passed check makes it `VERIFIED` and
 * approves a waiting application; an unsure one, or the last failed one, goes to a System Admin with
 * its photos, encrypted, until they decide or `VERIFICATION_EVIDENCE_RETENTION_DAYS` pass.
 */
@Injectable()
export class OrganizationVerificationsRepository {
  constructor(
    @Inject(DRIZZLE_DB) private readonly db: DrizzleDb,
    private readonly cipher: OrganizationIdentityCipher,
  ) {}

  /**
   * The organization, locked, when `userId` may verify it: the initial Owner of its PENDING
   * application, or an ACTIVE Owner of an ACTIVE organization. Throws `ConsoleAccessError`.
   */
  private async subject(tx: Tx, userId: string, organizationId: string, lock: 'update' | 'share') {
    const [org] = await tx.select().from(organizations).where(eq(organizations.id, organizationId)).for(lock);
    if (!org) throw new ConsoleAccessError();
    if (org.status === 'PENDING_APPROVAL') {
      const [application] = await tx
        .select()
        .from(organizationChangeRequests)
        .where(
          and(
            eq(organizationChangeRequests.organizationId, organizationId),
            eq(organizationChangeRequests.requestType, 'CREATE_ORGANIZATION'),
            eq(organizationChangeRequests.status, 'PENDING'),
          ),
        )
        .for(lock);
      const applicant = (application?.payload as { initialOwnerId?: unknown } | undefined)?.initialOwnerId;
      const ownerId =
        typeof applicant === 'string' && UUID_PATTERN.test(applicant) ? applicant : application?.requestedById;
      if (!application || ownerId !== userId) throw new ConsoleAccessError();
      return { org, application };
    }
    if (org.status !== 'ACTIVE') throw new ConsoleAccessError();
    const [owner] = await tx
      .select({ id: organizationMemberships.id })
      .from(organizationMemberships)
      .where(
        and(
          eq(organizationMemberships.organizationId, organizationId),
          eq(organizationMemberships.systemUserId, userId),
          eq(organizationMemberships.role, 'OWNER'),
          eq(organizationMemberships.status, 'ACTIVE'),
        ),
      )
      .for(lock);
    if (!owner) throw new ConsoleAccessError();
    return { org, application: null };
  }

  private async failures(tx: Tx, organizationId: string): Promise<number> {
    const [{ failed }] = await tx
      .select({ failed: count() })
      .from(organizationVerifications)
      .where(
        and(
          eq(organizationVerifications.organizationId, organizationId),
          eq(organizationVerifications.outcome, 'FAILED'),
        ),
      );
    return failed;
  }

  private async view(tx: Tx, org: Organization): Promise<OrganizationVerification> {
    const [latest] = await tx
      .select()
      .from(organizationVerifications)
      .where(eq(organizationVerifications.organizationId, org.id))
      .orderBy(desc(organizationVerifications.createdAt))
      .limit(1);
    const [review] = await tx
      .select({ reason: organizationVerificationReviews.reason })
      .from(organizationVerificationReviews)
      .where(eq(organizationVerificationReviews.organizationId, org.id))
      .orderBy(desc(organizationVerificationReviews.createdAt))
      .limit(1);
    return {
      organizationId: org.id,
      organizationStatus: org.status,
      verificationStatus: org.verificationStatus,
      verifiedAt: org.verifiedAt?.toISOString() ?? null,
      attemptsLeft: Math.max(0, VERIFICATION_ATTEMPTS - (await this.failures(tx, org.id))),
      latest: latest ? toAttempt(latest) : null,
      reviewReason:
        org.verificationStatus === 'VERIFIED' || org.verificationStatus === 'REJECTED'
          ? (review?.reason ?? null)
          : null,
    };
  }

  /** The organization's verification, for the person who may verify it. */
  async state(userId: string, organizationId: string): Promise<OrganizationVerification> {
    return this.db.transaction(async (tx) => {
      const { org } = await this.subject(tx, userId, organizationId, 'share');
      return this.view(tx, org);
    });
  }

  /**
   * Checks `userId` may start an attempt now, and returns what the card must match: the
   * representative's name, and the CCCD on file for a household. Throws `ConsoleConflictError` when
   * the organization is verified, in review or out of attempts.
   */
  async begin(userId: string, organizationId: string): Promise<VerificationSubject> {
    return this.db.transaction(async (tx) => {
      const { org, application } = await this.subject(tx, userId, organizationId, 'share');
      await this.requireOpen(tx, org);
      const [details] = await tx
        .select({ encrypted: organizationIdentityDetails.nationalIdEncrypted })
        .from(organizationIdentityDetails)
        .where(eq(organizationIdentityDetails.organizationId, org.id));
      return {
        org,
        application,
        nationalId: details ? this.cipher.decrypt(details.encrypted, org.id) : null,
      };
    });
  }

  private async requireOpen(tx: Tx, org: Organization) {
    if (org.verificationStatus === 'VERIFIED') throw new ConsoleConflictError('This organization is already verified');
    if (org.verificationStatus === 'IN_REVIEW')
      throw new ConsoleConflictError('A System Admin is reviewing this organization’s verification');
    if ((await this.failures(tx, org.id)) >= VERIFICATION_ATTEMPTS)
      throw new ConsoleConflictError('No verification attempts are left; a System Admin will review it');
  }

  /**
   * Stores one attempt and applies it, in one transaction with the organization locked: `PASSED`
   * verifies it and approves a waiting application (no reviewer); `REVIEW`, or the
   * `VERIFICATION_ATTEMPTS`th `FAILED`, sends it to a System Admin with `photos`, encrypted.
   */
  async record(
    userId: string,
    organizationId: string,
    attempt: VerificationRecord,
    photos: EvidencePhoto[],
    now = new Date(),
  ): Promise<OrganizationVerification> {
    return this.db.transaction(async (tx) => {
      const { org, application } = await this.subject(tx, userId, organizationId, 'update');
      await this.requireOpen(tx, org);
      const [row] = await tx
        .insert(organizationVerifications)
        .values({ organizationId, userId, ...attempt })
        .onConflictDoNothing({ target: organizationVerifications.challengeId })
        .returning();
      if (!row) throw new ConsoleConflictError('This liveness check was already used; start a new one');
      const failures = await this.failures(tx, organizationId);
      const toReview =
        attempt.outcome === 'REVIEW' || (attempt.outcome === 'FAILED' && failures >= VERIFICATION_ATTEMPTS);
      const status = attempt.outcome === 'PASSED' ? 'VERIFIED' : toReview ? 'IN_REVIEW' : org.verificationStatus;
      if (status !== org.verificationStatus)
        await tx
          .update(organizations)
          .set({ verificationStatus: status, verifiedAt: status === 'VERIFIED' ? now : null, updatedAt: now })
          .where(eq(organizations.id, organizationId));
      if (toReview)
        await tx.insert(organizationVerificationEvidence).values({
          verificationId: row.id,
          organizationId,
          encrypted: this.cipher.sealEvidence(packPhotos(photos), row.id),
          expiresAt: new Date(now.getTime() + VERIFICATION_EVIDENCE_RETENTION_DAYS * 86_400_000),
        });
      await recordAudit(tx, {
        organizationId,
        action: 'organization.verification_attempted',
        targetType: 'organization_verification',
        targetId: row.id,
        changes: { outcome: attempt.outcome, reasons: attempt.reasons, verificationStatus: status },
      });
      if (attempt.outcome === 'PASSED' && application)
        await settleApplication(tx, application, org, true, null, 'Approved: identity verified by eKYC');
      const [current] = await tx.select().from(organizations).where(eq(organizations.id, organizationId));
      return this.view(tx, current);
    });
  }

  /** Organizations waiting for a System Admin's eKYC review, oldest first. */
  async queue(adminId: string): Promise<PlatformVerification[]> {
    return this.db.transaction(async (tx) => {
      await requireSystemAdmin(tx, adminId);
      const orgs = await tx
        .select()
        .from(organizations)
        .where(eq(organizations.verificationStatus, 'IN_REVIEW'))
        .orderBy(organizations.updatedAt)
        .limit(100);
      const items: PlatformVerification[] = [];
      for (const org of orgs) {
        const item = await this.reviewItem(tx, org);
        if (item) items.push(item);
      }
      return items;
    });
  }

  private async reviewItem(tx: Tx, org: Organization): Promise<PlatformVerification | null> {
    const [attempt] = await tx
      .select()
      .from(organizationVerifications)
      .where(eq(organizationVerifications.organizationId, org.id))
      .orderBy(desc(organizationVerifications.createdAt))
      .limit(1);
    if (!attempt) return null;
    const [evidence] = await tx
      .select({ expiresAt: organizationVerificationEvidence.expiresAt })
      .from(organizationVerificationEvidence)
      .where(eq(organizationVerificationEvidence.verificationId, attempt.id));
    const [person] = await tx
      .select({ fullName: systemUsers.fullName, email: systemUsers.email })
      .from(systemUsers)
      .where(eq(systemUsers.id, attempt.userId));
    const [details] = await tx
      .select({ last4: organizationIdentityDetails.nationalIdLast4 })
      .from(organizationIdentityDetails)
      .where(eq(organizationIdentityDetails.organizationId, org.id));
    const [{ attempts }] = await tx
      .select({ attempts: count() })
      .from(organizationVerifications)
      .where(eq(organizationVerifications.organizationId, org.id));
    return {
      organizationId: org.id,
      organizationName: org.name,
      organizationSlug: org.slug,
      organizationStatus: org.status,
      organizationType: org.organizationType,
      legalName: org.legalName,
      taxId: org.taxId,
      representativeName: org.representativeName,
      nationalIdLast4: details?.last4 ?? null,
      verificationStatus: org.verificationStatus,
      applicantName: person?.fullName ?? '',
      applicantEmail: person?.email ?? '',
      attempt: toAttempt(attempt),
      photos: evidence
        ? ['front', 'back', ...Array.from({ length: attempt.frameCount }, (_, index) => `frame-${index}`)]
        : [],
      actions: attempt.actions,
      photosExpireAt: evidence?.expiresAt.toISOString() ?? null,
      attempts,
    };
  }

  /**
   * One photo kept for review, decrypted, for a System Admin. Each look is in the organization's
   * audit log. Throws `ConsoleNotFoundError` once the photos are gone.
   */
  async photo(adminId: string, organizationId: string, name: string): Promise<EvidencePhoto> {
    return this.db.transaction(async (tx) => {
      await requireSystemAdmin(tx, adminId);
      const [evidence] = await tx
        .select()
        .from(organizationVerificationEvidence)
        .where(eq(organizationVerificationEvidence.organizationId, organizationId))
        .orderBy(desc(organizationVerificationEvidence.createdAt))
        .limit(1);
      if (!evidence) throw new ConsoleNotFoundError('No photos are kept for this organization');
      const photo = unpackPhotos(this.cipher.openEvidence(evidence.encrypted, evidence.verificationId)).find(
        (candidate) => candidate.name === name,
      );
      if (!photo) throw new ConsoleNotFoundError('No such photo');
      await recordAudit(tx, {
        organizationId,
        action: 'platform.verification_photo.read',
        targetType: 'organization_verification',
        targetId: evidence.verificationId,
        changes: { photo: name },
      });
      return photo;
    });
  }

  /**
   * A System Admin's decision on an organization in review, with a reason: approval verifies it
   * (and approves a waiting application), rejection marks it `REJECTED` (and rejects a waiting
   * application). The photos are deleted either way.
   */
  async review(adminId: string, organizationId: string, approve: boolean, reason: string, now = new Date()) {
    return this.db.transaction(async (tx) => {
      await requireSystemAdmin(tx, adminId);
      const [org] = await tx.select().from(organizations).where(eq(organizations.id, organizationId)).for('update');
      if (!org) throw new ConsoleNotFoundError('Organization not found');
      if (org.verificationStatus !== 'IN_REVIEW')
        throw new ConsoleConflictError('This organization’s verification is not waiting for review');
      const [attempt] = await tx
        .select({ id: organizationVerifications.id })
        .from(organizationVerifications)
        .where(eq(organizationVerifications.organizationId, organizationId))
        .orderBy(desc(organizationVerifications.createdAt))
        .limit(1);
      const status = approve ? ('VERIFIED' as const) : ('REJECTED' as const);
      await tx
        .update(organizations)
        .set({ verificationStatus: status, verifiedAt: approve ? now : null, updatedAt: now })
        .where(eq(organizations.id, organizationId));
      await tx.insert(organizationVerificationReviews).values({
        organizationId,
        verificationId: attempt?.id ?? null,
        reviewerId: adminId,
        approved: approve,
        reason,
      });
      await tx
        .delete(organizationVerificationEvidence)
        .where(eq(organizationVerificationEvidence.organizationId, organizationId));
      await recordAudit(tx, {
        organizationId,
        action: 'organization.verification_reviewed',
        targetType: 'organization_verification',
        targetId: attempt?.id ?? null,
        changes: { verificationStatus: status, reason },
      });
      if (org.status === 'PENDING_APPROVAL') {
        const [application] = await tx
          .select()
          .from(organizationChangeRequests)
          .where(
            and(
              eq(organizationChangeRequests.organizationId, organizationId),
              eq(organizationChangeRequests.requestType, 'CREATE_ORGANIZATION'),
              eq(organizationChangeRequests.status, 'PENDING'),
            ),
          )
          .for('update');
        if (application) await settleApplication(tx, application, org, approve, adminId, reason);
      }
      return { organizationId, verificationStatus: status };
    });
  }

  /** Deletes photos past their retention, up to `limit` rows; returns how many. */
  async deleteExpiredEvidence(now: Date, limit: number): Promise<number> {
    const expired = await this.db
      .select({ id: organizationVerificationEvidence.verificationId })
      .from(organizationVerificationEvidence)
      .where(lt(organizationVerificationEvidence.expiresAt, now))
      .limit(limit);
    if (expired.length === 0) return 0;
    const deleted = await this.db
      .delete(organizationVerificationEvidence)
      .where(
        inArray(
          organizationVerificationEvidence.verificationId,
          expired.map((row) => row.id),
        ),
      )
      .returning({ id: organizationVerificationEvidence.verificationId });
    return deleted.length;
  }
}
