import { Inject, Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { type SQL, and, count, desc, eq, inArray, isNotNull, isNull, lt, ne, or, sql, notInArray } from 'drizzle-orm';
import {
  CERTIFICATE_FILE_RETENTION_DAYS,
  type CertificateCheckReason,
  CLAIM_CONFLICT_REASON,
  IDENTITY_CONSENT_VERSION,
  VERIFICATION_ATTEMPTS,
  VERIFICATION_DETAILS_RETENTION_DAYS,
  type AuthorizationPaperName,
  type AuthorizationPapers,
  type IdentityConsent,
  type IdentityConsentInput,
  type IdentityConsentPurpose,
  type OrganizationVerification,
  type PlatformVerification,
  type PlatformVerificationDetail,
  type RegistrationCertificate,
  type VerificationAttempt,
  type VerificationIdCard,
  type VerificationOutcome,
} from '@octap/contracts';
import { DRIZZLE_DB, type DrizzleDb } from '../postgres.provider.js';
import { organizationChangeRequests, organizationMemberships, systemUsers } from '../schema/auth.schema.js';
import {
  identityConsents,
  organizationAuthorizationPapers,
  organizationIdentityDetails,
  organizationRegistrationCertificates,
  organizationVerificationEvidence,
  organizationVerificationReviews,
  organizationVerifications,
  organizations,
} from '../schema/organizations.schema.js';
import { OrganizationIdentityCipher } from '../organization-identity.cipher.js';
import { IdentityFileStore, certificateKey, papersKey } from '#infra/clients/identity-files/identity-file-store.js';
import type { CertificateReading } from '#infra/clients/ekyc/ekyc.client.js';
import { IdentityAlertsRepository } from './identity-alerts.repository.js';
import { recordAudit, recordPlatformRead } from './audit.repository.js';
import {
  ConsoleAccessError,
  ConsoleConflictError,
  ConsoleNotFoundError,
  ConsoleValidationError,
  UUID_PATTERN,
  requireSystemAdmin,
} from './console-access.js';
import { settleApplication } from './console-organizations.repository.js';
import {
  claimClash,
  organizationsOfAccount,
  requireClaimsFreeToVerify,
  requireNationalIdFree,
} from './onboarding-rules.js';

const DAY_MS = 86_400_000;

/**
 * Core's reason for a company's certificate that names someone else as its legal representative (not
 * the person verifying, by CCCD and name): a failed try. Someone the representative authorized sends
 * the papers instead (`recordAuthorization`), for a System Admin to check.
 */
export const NOT_LEGAL_REPRESENTATIVE: CertificateCheckReason = 'not_legal_representative';

type Tx = Parameters<Parameters<DrizzleDb['transaction']>[0]>[0];
type Organization = typeof organizations.$inferSelect;
type ChangeRequest = typeof organizationChangeRequests.$inferSelect;
type VerificationRow = typeof organizationVerifications.$inferSelect;
type CertificateRow = typeof organizationRegistrationCertificates.$inferSelect;
type PapersRow = typeof organizationAuthorizationPapers.$inferSelect;

/** A certificate file, as uploaded. */
export interface CertificateUpload {
  mimetype: string;
  data: Buffer;
}

/** The order an authorization's files are packed in, and the only names served. */
export const AUTHORIZATION_PAPERS: readonly AuthorizationPaperName[] = [
  'letter',
  'representative-front',
  'representative-back',
];

/** What someone a legal representative authorized sends: the files, and that representative as typed. */
export interface AuthorizationUpload {
  certificate: CertificateUpload;
  /** In `AUTHORIZATION_PAPERS` order. */
  papers: { name: AuthorizationPaperName; mimetype: string; data: Buffer }[];
  representativeName: string;
  representativeNationalId: string;
}

/** What OCR read from the certificate, as kept for the System Admin: no full CCCD. */
const certificateRead = (reading: CertificateReading | null) =>
  reading?.isCertificate
    ? {
        taxId: reading.taxId,
        companyName: reading.companyName,
        representatives: reading.representatives.map((representative) => ({
          fullName: representative.fullName,
          nationalIdLast4: representative.nationalId?.slice(-4) ?? null,
        })),
      }
    : null;

const toAuthorization = (certificate: CertificateRow): AuthorizationPapers => ({
  status: certificate.status === 'REPLACED' ? 'REJECTED' : certificate.status,
  representativeName: certificate.representativeName,
  representativeNationalIdLast4: certificate.representativeNationalIdLast4,
  sentAt: certificate.createdAt.toISOString(),
  reason: certificate.reason,
});

import { comparableName, isListedRepresentative } from './representative-names.js';

export { comparableName };

/**
 * Why a certificate, as read, does not verify the company for `identity`: empty when it does. It must
 * be a business registration certificate with its details readable, carry the company's tax ID, and
 * name the person as one of its legal representatives, by their CCCD and, when their card gave one,
 * their name. Returns the matching representative's name as printed, when there is one.
 *
 * `byHand`: it is the company's and names the person, but gives no 12-digit CCCD for them to compare: a
 * certificate issued under their old 9-digit CMND, or a number OCR couldn't read. A name alone proves
 * nothing, and no new upload would add the number, so a System Admin looks at it instead.
 */
export function certificateCheck(
  reading: CertificateReading,
  taxId: string | null,
  identity: { fullName: string | null; nationalId: string },
): { reasons: CertificateCheckReason[]; representativeName: string | null; byHand: boolean } {
  if (!reading.isCertificate || !reading.taxId || reading.representatives.length === 0)
    return { reasons: ['certificate_unreadable'], representativeName: null, byHand: false };
  const reasons: CertificateCheckReason[] = [];
  if (!taxId || reading.taxId.toUpperCase() !== taxId.toUpperCase()) reasons.push('tax_id_mismatch');
  const representative = reading.representatives.find(
    (candidate) =>
      candidate.nationalId === identity.nationalId &&
      (!identity.fullName || isListedRepresentative(identity.fullName, [candidate.fullName])),
  );
  if (representative) return { reasons, representativeName: representative.fullName, byHand: false };
  const named = reading.representatives.find(
    (candidate) => !candidate.nationalId && isListedRepresentative(identity.fullName, [candidate.fullName]),
  );
  if (named && reasons.length === 0) return { reasons, representativeName: named.fullName, byHand: true };
  reasons.push(NOT_LEGAL_REPRESENTATIVE);
  return { reasons, representativeName: null, byHand: false };
}

/**
 * The account's name from a CCCD's (which prints it in capitals): each word capitalised, the first
 * word as the family name (`lastName`), the rest as the given names (`firstName`), and `fullName`
 * as the card orders it.
 */
export function accountName(cardName: string): { fullName: string; firstName: string; lastName: string | null } {
  const words = cardName
    .trim()
    .split(/\s+/)
    .map((word) => word.charAt(0).toLocaleUpperCase('vi') + word.slice(1).toLocaleLowerCase('vi'));
  if (words.length === 1) return { fullName: words[0], firstName: words[0], lastName: null };
  return { fullName: words.join(' '), firstName: words.slice(1).join(' '), lastName: words[0] };
}

const toCertificate = (row: CertificateRow): RegistrationCertificate => ({
  status: row.status === 'REPLACED' ? 'PENDING' : row.status,
  taxId: row.taxId,
  representativeName: row.representativeName,
  nationalIdLast4: row.representativeNationalIdLast4,
  uploadedAt: row.createdAt.toISOString(),
  reason: row.reason,
});

/** What deleting a certificate's file sets. */
const certificateFilesGone = (now: Date) => ({ fileEncrypted: null, fileKey: null, fileDeletedAt: now });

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
  /**
   * A company: eKYC checks the person's own card, against the CCCD they type. Their certificate,
   * uploaded next, must name them as its legal representative.
   */
  ownCard: boolean;
}

/** The organization's verification, before Core adds where to email documents. */
export type VerificationView = Omit<OrganizationVerification, 'reviewEmail'>;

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
 * The eKYC check of the person behind an organization. The person who applied may verify while the
 * organization waits for approval; its Owner afterwards. A household is `VERIFIED` by a passing check
 * of its owner; a company by the person's passing check and then its certificate naming them as legal
 * representative. Either approves a waiting application. Every other outcome is a failed try; after
 * `VERIFICATION_ATTEMPTS` the person emails their documents and a System Admin decides by hand.
 */
@Injectable()
export class OrganizationVerificationsRepository {
  constructor(
    @Inject(DRIZZLE_DB) private readonly db: DrizzleDb,
    private readonly cipher: OrganizationIdentityCipher,
    private readonly files: IdentityFileStore,
    private readonly alerts: IdentityAlertsRepository,
  ) {}

  /** Stores a sealed file: in the identity-files bucket when one is set up (its key), else in the row. */
  private async store(key: string, sealed: Buffer): Promise<{ inline: Buffer | null; key: string | null }> {
    if (!this.files.configured) return { inline: sealed, key: null };
    await this.files.put(key, sealed);
    return { inline: null, key };
  }

  private async load(inline: Buffer | null, key: string | null): Promise<Buffer | null> {
    if (inline) return inline;
    return key ? this.files.get(key) : null;
  }

  /** Deletes objects from the bucket after the rows went; a failure leaves them to its lifecycle rule. */
  private async discard(keys: (string | null)[]) {
    const present = keys.filter((key): key is string => !!key);
    if (present.length === 0 || !this.files.configured) return;
    try {
      await this.files.delete(present);
    } catch {
      // The bucket's lifecycle deletes evidence/ and certificates/ objects in any case.
    }
  }

  /** The consents in force for one person and organization: the newest row per purpose, if a grant to this wording. */
  private async consents(tx: Tx, userId: string, organizationId: string) {
    const rows = await tx
      .select()
      .from(identityConsents)
      .where(and(eq(identityConsents.userId, userId), eq(identityConsents.organizationId, organizationId)))
      .orderBy(desc(identityConsents.createdAt));
    const result: Record<IdentityConsentPurpose, IdentityConsent | null> = {
      BIOMETRIC_CHECK: null,
      REVIEW_PHOTOS: null,
      CERTIFICATE: null,
    };
    const seen = new Set<string>();
    for (const row of rows) {
      if (seen.has(row.purpose)) continue;
      seen.add(row.purpose);
      if (row.granted && row.version === IDENTITY_CONSENT_VERSION)
        result[row.purpose] = { version: row.version, givenAt: row.createdAt.toISOString() };
    }
    return result;
  }

  private async requireConsent(tx: Tx, userId: string, organizationId: string, purpose: IdentityConsentPurpose) {
    if (!(await this.consents(tx, userId, organizationId))[purpose])
      throw new ConsoleConflictError(
        purpose === 'CERTIFICATE'
          ? 'Agree to OctaP keeping the certificate and the CCCD it names first'
          : 'Agree to the face and liveness check first',
      );
  }

  /**
   * Gives or withdraws consents, each a new row with the wording's version. Withdrawing deletes what the
   * purpose covered: `REVIEW_PHOTOS` or `BIOMETRIC_CHECK`, the photos kept for review; `CERTIFICATE`,
   * the certificates' files, and a certificate not yet decided (upload it again to go on).
   */
  async setConsents(
    userId: string,
    organizationId: string,
    input: IdentityConsentInput,
    now = new Date(),
  ): Promise<VerificationView> {
    if (input.version !== IDENTITY_CONSENT_VERSION)
      throw new ConsoleValidationError(`The consent wording has changed: read version ${IDENTITY_CONSENT_VERSION}`);
    const purposes = (['BIOMETRIC_CHECK', 'REVIEW_PHOTOS', 'CERTIFICATE'] as const).filter(
      (purpose) => typeof input[purpose] === 'boolean',
    );
    if (purposes.length === 0) throw new ConsoleValidationError('Give or withdraw at least one consent');
    const removed: (string | null)[] = [];
    const view = await this.db.transaction(async (tx) => {
      const { org } = await this.subject(tx, userId, organizationId, 'update');
      const before = await this.consents(tx, userId, organizationId);
      const changed = purposes.filter((purpose) => !!before[purpose] !== input[purpose]);
      for (const purpose of changed)
        await tx.insert(identityConsents).values({
          userId,
          organizationId,
          purpose,
          granted: input[purpose]!,
          version: input.version,
          createdAt: now,
        });
      const withdrawn = changed.filter((purpose) => !input[purpose]);
      if (withdrawn.includes('REVIEW_PHOTOS') || withdrawn.includes('BIOMETRIC_CHECK')) {
        const gone = await tx
          .delete(organizationVerificationEvidence)
          .where(eq(organizationVerificationEvidence.organizationId, organizationId))
          .returning({ key: organizationVerificationEvidence.objectKey });
        removed.push(...gone.map((row) => row.key));
      }
      if (withdrawn.includes('CERTIFICATE')) {
        const c = organizationRegistrationCertificates;
        const held = and(eq(c.organizationId, organizationId), isNull(c.fileDeletedAt));
        const gone = await tx.select({ fileKey: c.fileKey }).from(c).where(held);
        await tx.update(c).set(certificateFilesGone(now)).where(held);
        removed.push(...gone.map((row) => row.fileKey));
        removed.push(
          ...(await this.dropPapers(tx, eq(organizationAuthorizationPapers.organizationId, organizationId), now)),
        );
        // A certificate (with papers or alone) waiting for a System Admin can't be checked without its file:
        // it is withdrawn too.
        const waiting = await this.certificate(tx, organizationId);
        const reviewing = org.verificationStatus === 'IN_REVIEW' && waiting?.status === 'PENDING';
        if (reviewing)
          await tx
            .update(organizations)
            .set({ verificationStatus: 'NOT_VERIFIED', updatedAt: now })
            .where(eq(organizations.id, organizationId));
        if (org.verificationStatus === 'NOT_VERIFIED' || reviewing)
          await tx
            .update(c)
            .set({ status: 'REPLACED' })
            .where(and(eq(c.organizationId, organizationId), eq(c.status, 'PENDING')));
      }
      if (changed.length > 0)
        await recordAudit(tx, {
          organizationId,
          action: 'organization.identity_consent',
          targetType: 'organization',
          targetId: organizationId,
          changes: {
            version: input.version,
            ...Object.fromEntries(changed.map((purpose) => [purpose, input[purpose]])),
          },
        });
      const [current] = await tx.select().from(organizations).where(eq(organizations.id, organizationId));
      return this.view(tx, current, userId);
    });
    await this.discard(removed);
    return view;
  }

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

  /** Whether no try is left until a System Admin decides (`VERIFICATION_ATTEMPTS`). */
  private async attemptsUsedUp(tx: Tx, organizationId: string): Promise<boolean> {
    return (await this.failures(tx, organizationId)) >= VERIFICATION_ATTEMPTS;
  }

  /**
   * The failed tries that count toward `VERIFICATION_ATTEMPTS`: every `FAILED` or `REVIEW` eKYC try and
   * every certificate that didn't verify (kept as `FAILED` attempts), over the organization's life since
   * the last System Admin decision.
   */
  private async failures(tx: Tx, organizationId: string): Promise<number> {
    const [{ failed }] = await tx
      .select({ failed: count() })
      .from(organizationVerifications)
      .where(
        and(
          eq(organizationVerifications.organizationId, organizationId),
          inArray(organizationVerifications.outcome, ['FAILED', 'REVIEW']),
          sql`${organizationVerifications.createdAt} > coalesce(
            (select max(r.created_at) from organization_verification_reviews r where r.organization_id = ${organizationId}),
            '-infinity'::timestamptz)`,
        ),
      );
    return failed;
  }

  /**
   * The account holder's verified identity, decrypted, when eKYC proved it for one of their
   * organizations before; null otherwise.
   */
  private async personIdentity(tx: Tx, userId: string) {
    const [person] = await tx
      .select({
        verifiedAt: systemUsers.identityVerifiedAt,
        fullName: systemUsers.identityFullName,
        encrypted: systemUsers.identityNationalIdEncrypted,
        lookup: systemUsers.identityNationalIdLookup,
      })
      .from(systemUsers)
      .where(eq(systemUsers.id, userId));
    if (!person?.verifiedAt || !person.encrypted || !person.lookup) return null;
    return {
      fullName: person.fullName,
      nationalId: this.cipher.decrypt(person.encrypted, userId),
      lookup: person.lookup,
    };
  }

  /** A company's certificate in force: the newest one not replaced, or null. */
  private async certificate(tx: Tx, organizationId: string): Promise<CertificateRow | null> {
    const [row] = await tx
      .select()
      .from(organizationRegistrationCertificates)
      .where(
        and(
          eq(organizationRegistrationCertificates.organizationId, organizationId),
          ne(organizationRegistrationCertificates.status, 'REPLACED'),
        ),
      )
      .orderBy(desc(organizationRegistrationCertificates.createdAt))
      .limit(1);
    return row ?? null;
  }

  /** The papers sent with a certificate, when someone a legal representative authorized sent it. */
  private async papers(tx: Tx, certificateId: string): Promise<PapersRow | null> {
    const [row] = await tx
      .select()
      .from(organizationAuthorizationPapers)
      .where(eq(organizationAuthorizationPapers.certificateId, certificateId));
    return row ?? null;
  }

  /** Deletes the files of the papers `where` picks; returns their bucket keys, to discard after the commit. */
  private async dropPapers(tx: Tx, where: SQL, now: Date): Promise<(string | null)[]> {
    const p = organizationAuthorizationPapers;
    const held = and(where, isNull(p.fileDeletedAt));
    const gone = await tx.select({ fileKey: p.fileKey }).from(p).where(held);
    if (gone.length > 0) await tx.update(p).set({ fileEncrypted: null, fileKey: null, fileDeletedAt: now }).where(held);
    return gone.map((row) => row.fileKey);
  }

  /** Whether a System Admin has reason to look at an organization's identity files now. */
  private needsReview(org: Organization | undefined): boolean {
    if (!org) return false;
    return org.verificationStatus === 'IN_REVIEW' || org.status === 'PENDING_APPROVAL';
  }

  /**
   * Whether `identity` counts for `org` without a new check: always for a company (its certificate is
   * checked against it next); for a household when the CCCD on file is theirs (by its lookup), or none is.
   */
  private async identityFits(tx: Tx, org: Organization, identity: { lookup: string }) {
    if (org.organizationType === 'COMPANY') return true;
    const [details] = await tx
      .select({ lookup: organizationIdentityDetails.nationalIdLookup })
      .from(organizationIdentityDetails)
      .where(eq(organizationIdentityDetails.organizationId, org.id));
    // None on file: theirs to set. One on file without its lookup (stored before lookups existed, not
    // yet backfilled by `npm run identity:rotate-key`) can't be compared: verify it with eKYC instead
    // of overwriting what may be someone else's CCCD.
    if (!details) return true;
    return details.lookup !== null && details.lookup === identity.lookup;
  }

  private async view(tx: Tx, org: Organization, userId?: string): Promise<VerificationView> {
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
    const [details] = await tx
      .select({ last4: organizationIdentityDetails.nationalIdLast4 })
      .from(organizationIdentityDetails)
      .where(eq(organizationIdentityDetails.organizationId, org.id));
    const identity = userId && org.verificationStatus === 'NOT_VERIFIED' ? await this.personIdentity(tx, userId) : null;
    const inForce = org.organizationType === 'COMPANY' ? await this.certificate(tx, org.id) : null;
    // A certificate an authorized person sent is theirs to follow as `authorization`, not the person's own.
    const sentWithPapers = inForce ? !!(await this.papers(tx, inForce.id)) : false;
    const certificate = sentWithPapers ? null : inForce;
    return {
      organizationId: org.id,
      organizationType: org.organizationType,
      nationalIdOnFile: !!details?.last4,
      verifiedIdentity:
        identity && (await this.identityFits(tx, org, identity))
          ? { fullName: identity.fullName, nationalIdLast4: identity.nationalId.slice(-4) }
          : null,
      organizationStatus: org.status,
      verificationStatus: org.verificationStatus,
      verifiedAt: org.verifiedAt?.toISOString() ?? null,
      attemptsLeft: Math.max(0, VERIFICATION_ATTEMPTS - (await this.failures(tx, org.id))),
      latest: latest ? toAttempt(latest) : null,
      certificate: certificate ? toCertificate(certificate) : null,
      reviewReason:
        org.verificationStatus === 'VERIFIED' || org.verificationStatus === 'REJECTED'
          ? (review?.reason ?? null)
          : null,
      authorization: inForce && sentWithPapers ? toAuthorization(inForce) : null,
      consents: userId
        ? await this.consents(tx, userId, org.id)
        : { BIOMETRIC_CHECK: null, REVIEW_PHOTOS: null, CERTIFICATE: null },
    };
  }

  /** The organization's verification, for the person who may verify it. */
  async state(userId: string, organizationId: string): Promise<VerificationView> {
    return this.db.transaction(async (tx) => {
      const { org } = await this.subject(tx, userId, organizationId, 'share');
      return this.view(tx, org, userId);
    });
  }

  /**
   * Checks `userId` may start an attempt now, and returns what the card must match: the
   * representative's name, and the CCCD on file for a household. Throws `ConsoleConflictError` when
   * the organization is verified, in review or out of attempts.
   */
  async begin(
    userId: string,
    organizationId: string,
    typedNationalId?: string,
    phase: 'challenge' | 'submit' = typedNationalId === undefined ? 'challenge' : 'submit',
  ): Promise<VerificationSubject> {
    return this.db.transaction(async (tx) => {
      const { org, application } = await this.subject(tx, userId, organizationId, 'share');
      await this.requireOpen(tx, org);
      await this.requireConsent(tx, userId, organizationId, 'BIOMETRIC_CHECK');
      // A tax ID or CCCD another account's verified organization holds won't verify: say so before eKYC.
      await requireClaimsFreeToVerify(tx, org.id);
      // A company: the person's own card, against the CCCD they type (the submit carries it). Their
      // identity once proven, there is nothing to check by eKYC: the certificate is next.
      if (org.organizationType === 'COMPANY') {
        if (await this.personIdentity(tx, userId))
          throw new ConsoleConflictError(
            'Your identity is verified already: upload the business registration certificate that names you',
          );
        if (phase === 'submit') {
          if (!typedNationalId) throw new ConsoleValidationError('Type your own CCCD: 12 digits');
          await this.requireNationalIdFree(tx, userId, typedNationalId);
        }
        return { org, application, nationalId: null, ownCard: true };
      }
      const [details] = await tx
        .select({ encrypted: organizationIdentityDetails.nationalIdEncrypted })
        .from(organizationIdentityDetails)
        .where(eq(organizationIdentityDetails.organizationId, org.id));
      // A CCCD typed for the check is saved when it passes: it must be no other account's already.
      if (typedNationalId) await this.requireNationalIdFree(tx, userId, typedNationalId);
      return {
        org,
        application,
        nationalId: details ? this.cipher.decrypt(details.encrypted, org.id) : null,
        ownCard: false,
      };
    });
  }

  /** One account per CCCD: refuses one that an organization of another account has on file. */
  private async requireNationalIdFree(tx: Tx, userId: string, nationalId: string) {
    const own = await organizationsOfAccount(tx, userId);
    await requireNationalIdFree(tx, own, [userId], this.cipher.lookup(nationalId));
  }

  /**
   * After a pass: the account holder's identity is what the card proved, the CCCD checked and the
   * name read. Kept on the account (the first one only) so their later organizations need no eKYC.
   */
  private async rememberIdentity(
    tx: Tx,
    userId: string,
    organizationId: string,
    attempt: VerificationRecord,
    typedNationalId: string | undefined,
    representativeName: string | null,
    now: Date,
  ) {
    const [details] = await tx
      .select({ encrypted: organizationIdentityDetails.nationalIdEncrypted })
      .from(organizationIdentityDetails)
      .where(eq(organizationIdentityDetails.organizationId, organizationId));
    const proven = typedNationalId ?? (details ? this.cipher.decrypt(details.encrypted, organizationId) : null);
    if (!proven) return;
    const [person] = await tx
      .select({ lookup: systemUsers.identityNationalIdLookup })
      .from(systemUsers)
      .where(eq(systemUsers.id, userId));
    if (person?.lookup) return;
    const lookup = this.cipher.lookup(proven);
    const [other] = await tx
      .select({ id: systemUsers.id })
      .from(systemUsers)
      .where(and(eq(systemUsers.identityNationalIdLookup, lookup), ne(systemUsers.id, userId)));
    if (other) return;
    // The account's name is the one the card shows from now on, not Google's or a typed one.
    const cardName = attempt.idCard?.fullName?.trim() ? accountName(attempt.idCard.fullName) : null;
    await tx
      .update(systemUsers)
      .set({
        ...(cardName ?? {}),
        identityVerifiedAt: now,
        identityFullName: attempt.idCard?.fullName ?? representativeName,
        identityNationalIdEncrypted: this.cipher.encrypt(proven, userId),
        identityNationalIdLast4: proven.slice(-4),
        identityNationalIdLookup: lookup,
        updatedAt: now,
      })
      .where(eq(systemUsers.id, userId));
  }

  /**
   * Verifies a household with the account holder's identity, proven by eKYC for another of their
   * organizations: no new check. Its CCCD must be theirs. Approves a waiting application. A company is
   * verified by its certificate instead (`recordCertificate`).
   */
  async verifyWithIdentity(userId: string, organizationId: string, now = new Date()): Promise<VerificationView> {
    return this.db.transaction(async (tx) => {
      const { org, application } = await this.subject(tx, userId, organizationId, 'update');
      await this.requireOpen(tx, org);
      if (org.organizationType === 'COMPANY')
        throw new ConsoleConflictError(
          'A company is verified by its business registration certificate: upload the one that names you',
        );
      const identity = await this.personIdentity(tx, userId);
      if (!identity) throw new ConsoleConflictError('Your identity is not verified yet: verify with your CCCD first');
      if (!(await this.identityFits(tx, org, identity)))
        throw new ConsoleConflictError('This household business has another CCCD on file: verify it with eKYC');
      const details = {
        nationalIdEncrypted: this.cipher.encrypt(identity.nationalId, organizationId),
        nationalIdLast4: identity.nationalId.slice(-4),
        nationalIdLookup: identity.lookup,
        updatedAt: now,
      };
      await tx
        .insert(organizationIdentityDetails)
        .values({ organizationId, ...details })
        .onConflictDoUpdate({ target: organizationIdentityDetails.organizationId, set: details });
      await requireClaimsFreeToVerify(tx, organizationId);
      await tx
        .update(organizations)
        .set({
          verificationStatus: 'VERIFIED',
          verifiedAt: now,
          ...(identity.fullName ? { representativeName: identity.fullName } : {}),
          updatedAt: now,
        })
        .where(eq(organizations.id, organizationId));
      await recordAudit(tx, {
        organizationId,
        action: 'organization.verified_by_owner_identity',
        targetType: 'organization',
        targetId: organizationId,
        changes: { verificationStatus: 'VERIFIED' },
      });
      if (application)
        await settleApplication(
          tx,
          application,
          { ...org, verificationStatus: 'VERIFIED' },
          true,
          null,
          'Approved: the owner’s identity was verified by eKYC',
        );
      const [current] = await tx.select().from(organizations).where(eq(organizations.id, organizationId));
      return this.view(tx, current, userId);
    });
  }

  /** The certificate's legal representative on the organization: their name, and their CCCD on file. */
  private async fileRepresentative(
    tx: Tx,
    org: Organization,
    certificate: CertificateRow,
    nationalId: string,
    now: Date,
  ) {
    const details = {
      nationalIdEncrypted: this.cipher.encrypt(nationalId, org.id),
      nationalIdLast4: nationalId.slice(-4),
      nationalIdLookup: certificate.representativeNationalIdLookup,
      updatedAt: now,
    };
    await tx
      .insert(organizationIdentityDetails)
      .values({ organizationId: org.id, ...details })
      .onConflictDoUpdate({ target: organizationIdentityDetails.organizationId, set: details });
    await tx
      .update(organizations)
      .set({ representativeName: certificate.representativeName, updatedAt: now })
      .where(eq(organizations.id, org.id));
  }

  /**
   * What a certificate needs before it is read: a company, open to verification, the person's consent
   * to the certificate, their identity proven by eKYC, and its tax ID and their CCCD no other account's
   * verified claim. Returns the person's identity.
   */
  private async certificateChecks(tx: Tx, userId: string, org: Organization) {
    if (org.organizationType !== 'COMPANY')
      throw new ConsoleConflictError('Only a company is verified with a business registration certificate');
    await this.requireOpen(tx, org);
    await this.requireConsent(tx, userId, org.id, 'CERTIFICATE');
    const identity = await this.personIdentity(tx, userId);
    if (!identity)
      throw new ConsoleConflictError(
        'Verify your identity with eKYC first: the certificate must name you as its legal representative',
      );
    await requireClaimsFreeToVerify(tx, org.id);
    return identity;
  }

  /** Checks a certificate may be sent now, before it is read (`certificateChecks`). */
  async beginCertificate(userId: string, organizationId: string): Promise<void> {
    await this.db.transaction(async (tx) => {
      const { org } = await this.subject(tx, userId, organizationId, 'share');
      await this.certificateChecks(tx, userId, org);
    });
  }

  /**
   * A company's certificate, as read: checked again (`certificateChecks`), then compared with the
   * company and the person (`certificateCheck`). A match keeps it, sealed, as `ACCEPTED` (replacing any
   * earlier one), files the person as the legal representative (their CCCD, and the name as printed),
   * verifies the company and approves a waiting application, with no reviewer. One that names the person
   * with no CCCD to compare (`byHand`) is kept as `PENDING` and the organization goes `IN_REVIEW` for a
   * System Admin, with no try used. Anything else is kept as a `FAILED` attempt with its reasons (the
   * file is not kept), and counts as a try.
   */
  async recordCertificate(
    userId: string,
    organizationId: string,
    upload: CertificateUpload,
    reading: CertificateReading,
    now = new Date(),
  ): Promise<VerificationView> {
    const removed: (string | null)[] = [];
    const result = await this.db.transaction(async (tx) => {
      const { org, application } = await this.subject(tx, userId, organizationId, 'update');
      const identity = await this.certificateChecks(tx, userId, org);
      const { reasons, representativeName, byHand } = certificateCheck(reading, org.taxId, identity);
      if (reasons.length > 0 || !representativeName || !reading.taxId) {
        const [attempt] = await tx
          .insert(organizationVerifications)
          .values({
            organizationId,
            userId,
            challengeId: `certificate:${randomUUID()}`,
            outcome: 'FAILED',
            reasons,
            idCard: null,
            faceMatchScore: null,
            liveScore: null,
            actions: [],
            frameCount: 0,
            createdAt: now,
          })
          .returning({ id: organizationVerifications.id });
        await recordAudit(tx, {
          organizationId,
          action: 'organization.certificate_checked',
          targetType: 'organization_verification',
          targetId: attempt.id,
          changes: { outcome: 'FAILED', reasons, taxIdRead: reading.taxId },
        });
        return this.view(tx, org, userId);
      }
      // The certificate in force before (an earlier one, or one left waiting for review) is replaced.
      const replaced = await tx
        .update(organizationRegistrationCertificates)
        .set({ status: 'REPLACED', ...certificateFilesGone(now) })
        .where(
          and(
            eq(organizationRegistrationCertificates.organizationId, organizationId),
            ne(organizationRegistrationCertificates.status, 'REPLACED'),
          ),
        )
        .returning({ fileKey: organizationRegistrationCertificates.fileKey });
      removed.push(...replaced.map((row) => row.fileKey));
      removed.push(
        ...(await this.dropPapers(tx, eq(organizationAuthorizationPapers.organizationId, organizationId), now)),
      );
      const id = randomUUID();
      const file = await this.store(certificateKey(id), this.cipher.sealEvidence(upload.data, id));
      const [certificate] = await tx
        .insert(organizationRegistrationCertificates)
        .values({
          id,
          organizationId,
          userId,
          taxId: reading.taxId,
          representativeName,
          representativeNationalIdEncrypted: this.cipher.encrypt(identity.nationalId, organizationId),
          representativeNationalIdLast4: identity.nationalId.slice(-4),
          representativeNationalIdLookup: identity.lookup,
          mimetype: upload.mimetype,
          fileEncrypted: file.inline,
          fileKey: file.key,
          ...(byHand
            ? { status: 'PENDING' as const }
            : {
                status: 'ACCEPTED' as const,
                reason: 'Read automatically: it names the verified person as legal representative',
                decidedAt: now,
              }),
          createdAt: now,
        })
        .returning();
      if (byHand) {
        await tx
          .update(organizations)
          .set({ verificationStatus: 'IN_REVIEW', verifiedAt: null, updatedAt: now })
          .where(eq(organizations.id, organizationId));
        await recordAudit(tx, {
          organizationId,
          action: 'organization.certificate_checked',
          targetType: 'organization_registration_certificate',
          targetId: id,
          changes: { outcome: 'REVIEW', verificationStatus: 'IN_REVIEW', taxId: reading.taxId },
        });
        const [waiting] = await tx.select().from(organizations).where(eq(organizations.id, organizationId));
        return this.view(tx, waiting, userId);
      }
      await this.fileRepresentative(tx, org, certificate, identity.nationalId, now);
      await tx
        .update(organizations)
        .set({ verificationStatus: 'VERIFIED', verifiedAt: now, updatedAt: now })
        .where(eq(organizations.id, organizationId));
      await recordAudit(tx, {
        organizationId,
        action: 'organization.certificate_checked',
        targetType: 'organization_registration_certificate',
        targetId: id,
        changes: {
          outcome: 'PASSED',
          verificationStatus: 'VERIFIED',
          taxId: reading.taxId,
          nationalIdLast4: identity.nationalId.slice(-4),
        },
      });
      if (application)
        await settleApplication(
          tx,
          application,
          { ...org, verificationStatus: 'VERIFIED' },
          true,
          null,
          'Approved: the certificate names the person eKYC verified as legal representative',
        );
      const [current] = await tx.select().from(organizations).where(eq(organizations.id, organizationId));
      return this.view(tx, current, userId);
    });
    await this.discard(removed);
    return result;
  }

  /**
   * What an authorized person's papers need before they are read: a company open to verification (its
   * tries don't matter: a System Admin checks the papers), consent to keeping them, the person's own
   * identity proven by eKYC (the letter must name them), a representative who is not the person
   * (they would upload the certificate themselves), and no other account's verified claim on the tax ID.
   */
  private async authorizationChecks(tx: Tx, userId: string, org: Organization, representativeNationalId: string) {
    if (org.organizationType !== 'COMPANY')
      throw new ConsoleConflictError('Only a company is verified with an authorization letter');
    await this.requireOpen(tx, org, false);
    await this.requireConsent(tx, userId, org.id, 'CERTIFICATE');
    const identity = await this.personIdentity(tx, userId);
    if (!identity)
      throw new ConsoleConflictError(
        'Verify your own identity with eKYC first: the authorization letter must name you',
      );
    if (this.cipher.lookup(representativeNationalId) === identity.lookup)
      throw new ConsoleConflictError(
        'That is your own CCCD: as the legal representative, upload the business registration certificate instead',
      );
    await requireClaimsFreeToVerify(tx, org.id);
    return identity;
  }

  /** Checks an authorized person may send the papers now, before the certificate is read. */
  async beginAuthorization(userId: string, organizationId: string, representativeNationalId: string): Promise<void> {
    await this.db.transaction(async (tx) => {
      const { org } = await this.subject(tx, userId, organizationId, 'share');
      await this.authorizationChecks(tx, userId, org, representativeNationalId);
    });
  }

  /**
   * An authorized person's papers, checked again (`authorizationChecks`): the certificate is kept,
   * sealed, as `PENDING` with the representative as typed (replacing any earlier one), the letter and
   * the representative's CCCD photos with it, and the organization goes `IN_REVIEW` for a System Admin
   * (`review`). No try is used. `reading` is what OCR made of the certificate, for the System Admin.
   */
  async recordAuthorization(
    userId: string,
    organizationId: string,
    upload: AuthorizationUpload,
    reading: CertificateReading | null,
    now = new Date(),
  ): Promise<VerificationView> {
    const removed: (string | null)[] = [];
    const stored: string[] = [];
    try {
      const result = await this.db.transaction(async (tx) => {
        const { org } = await this.subject(tx, userId, organizationId, 'update');
        await this.authorizationChecks(tx, userId, org, upload.representativeNationalId);
        const replaced = await tx
          .update(organizationRegistrationCertificates)
          .set({ status: 'REPLACED', ...certificateFilesGone(now) })
          .where(
            and(
              eq(organizationRegistrationCertificates.organizationId, organizationId),
              ne(organizationRegistrationCertificates.status, 'REPLACED'),
            ),
          )
          .returning({ fileKey: organizationRegistrationCertificates.fileKey });
        removed.push(...replaced.map((row) => row.fileKey));
        removed.push(
          ...(await this.dropPapers(tx, eq(organizationAuthorizationPapers.organizationId, organizationId), now)),
        );
        const id = randomUUID();
        const papersId = randomUUID();
        const certificateFile = await this.store(
          certificateKey(id),
          this.cipher.sealEvidence(upload.certificate.data, id),
        );
        if (certificateFile.key) stored.push(certificateFile.key);
        const packed = packPhotos(upload.papers);
        const papersFile = await this.store(papersKey(papersId), this.cipher.sealEvidence(packed, papersId));
        if (papersFile.key) stored.push(papersFile.key);
        const nationalId = upload.representativeNationalId;
        await tx.insert(organizationRegistrationCertificates).values({
          id,
          organizationId,
          userId,
          taxId: reading?.taxId ?? org.taxId ?? '',
          representativeName: upload.representativeName,
          representativeNationalIdEncrypted: this.cipher.encrypt(nationalId, organizationId),
          representativeNationalIdLast4: nationalId.slice(-4),
          representativeNationalIdLookup: this.cipher.lookup(nationalId),
          mimetype: upload.certificate.mimetype,
          fileEncrypted: certificateFile.inline,
          fileKey: certificateFile.key,
          status: 'PENDING',
          createdAt: now,
        });
        await tx.insert(organizationAuthorizationPapers).values({
          id: papersId,
          organizationId,
          certificateId: id,
          userId,
          files: upload.papers.map((paper) => ({ name: paper.name, mimetype: paper.mimetype })),
          fileEncrypted: papersFile.inline,
          fileKey: papersFile.key,
          certificateRead: certificateRead(reading),
          createdAt: now,
        });
        await tx
          .update(organizations)
          .set({ verificationStatus: 'IN_REVIEW', verifiedAt: null, updatedAt: now })
          .where(eq(organizations.id, organizationId));
        await recordAudit(tx, {
          organizationId,
          action: 'organization.authorization_sent',
          targetType: 'organization_registration_certificate',
          targetId: id,
          changes: {
            verificationStatus: 'IN_REVIEW',
            representativeNationalIdLast4: nationalId.slice(-4),
            taxIdRead: reading?.taxId ?? null,
          },
        });
        const [current] = await tx.select().from(organizations).where(eq(organizations.id, organizationId));
        return this.view(tx, current, userId);
      });
      await this.discard(removed);
      return result;
    } catch (error) {
      // Nothing was kept: the objects put for it go too.
      await this.discard(stored);
      throw error;
    }
  }

  /**
   * Refuses a check on an organization that is verified, rejected, in review, or (`tries`) out of tries.
   */
  private async requireOpen(tx: Tx, org: Organization, tries = true) {
    if (org.verificationStatus === 'VERIFIED') throw new ConsoleConflictError('This organization is already verified');
    if (org.verificationStatus === 'REJECTED')
      throw new ConsoleConflictError('OctaP did not accept this organization’s verification; see the reason given');
    if (org.verificationStatus === 'IN_REVIEW')
      throw new ConsoleConflictError('A System Admin is reviewing this organization’s verification');
    if (tries && (await this.failures(tx, org.id)) >= VERIFICATION_ATTEMPTS)
      throw new ConsoleConflictError(
        'No verification attempts are left: email your documents to OctaP with this organization’s ID, and a System Admin verifies it by hand',
      );
  }

  /**
   * Stores one attempt and applies it, in one transaction with the organization locked: `PASSED`
   * verifies a household and approves a waiting application (no reviewer); for a company it proves the
   * person, whose certificate comes next. `FAILED` and `REVIEW` (the service
   * couldn't decide) are failed tries: nothing goes to a System Admin and no photo is kept. After the
   * `VERIFICATION_ATTEMPTS`th, the person emails their documents (`reviewEmail`) and a System Admin
   * verifies or rejects it by hand (`review`).
   */
  async record(
    userId: string,
    organizationId: string,
    attempt: VerificationRecord,
    typedNationalId?: string,
    now = new Date(),
  ): Promise<VerificationView> {
    return this.db.transaction(async (tx) => {
      const { org, application } = await this.subject(tx, userId, organizationId, 'update');
      await this.requireOpen(tx, org);
      const [row] = await tx
        .insert(organizationVerifications)
        .values({ organizationId, userId, ...attempt })
        .onConflictDoNothing({ target: organizationVerifications.challengeId })
        .returning();
      if (!row) throw new ConsoleConflictError('This liveness check was already used; start a new one');
      // A company's pass proves the person; its certificate, next, verifies it.
      const company = org.organizationType === 'COMPANY';
      let status = attempt.outcome === 'PASSED' && !company ? 'VERIFIED' : org.verificationStatus;
      if (status !== org.verificationStatus)
        await tx
          .update(organizations)
          .set({ verificationStatus: status, verifiedAt: status === 'VERIFIED' ? now : null, updatedAt: now })
          .where(eq(organizations.id, organizationId));
      // The CCCD the person typed is the one the card proved: kept, as a household's is at applying.
      // Another account took that CCCD meanwhile: it is still filed (the card proved it), so the queue
      // shows the clash and approving is refused, but not kept as the person's, and the try goes to review.
      let typedTaken = false;
      if (typedNationalId && attempt.outcome === 'PASSED') {
        try {
          await this.requireNationalIdFree(tx, userId, typedNationalId);
        } catch (error) {
          if (!(error instanceof ConsoleConflictError)) throw error;
          typedTaken = true;
        }
      }
      // A company's CCCD on file is its legal representative's: filed with the certificate, not now.
      if (typedNationalId && attempt.outcome === 'PASSED' && !company) {
        const details = {
          nationalIdEncrypted: this.cipher.encrypt(typedNationalId, organizationId),
          nationalIdLast4: typedNationalId.slice(-4),
          nationalIdLookup: this.cipher.lookup(typedNationalId),
          updatedAt: now,
        };
        await tx
          .insert(organizationIdentityDetails)
          .values({ organizationId, ...details })
          .onConflictDoUpdate({ target: organizationIdentityDetails.organizationId, set: details });
      }
      if (attempt.outcome === 'PASSED' && !typedTaken)
        await this.rememberIdentity(
          tx,
          userId,
          organizationId,
          attempt,
          typedNationalId,
          // A company's representative is not known yet: the card's name is the person's.
          company ? null : org.representativeName,
          now,
        );
      // A tax ID or CCCD another account took meanwhile (begin() checked it before eKYC): the passing try
      // is kept and goes to a System Admin, with the reason, instead of verifying.
      const clash = typedTaken
        ? ('NATIONAL_ID' as const)
        : status === 'VERIFIED'
          ? await claimClash(tx, organizationId, true)
          : null;
      let reasons = attempt.reasons;
      if (clash) {
        status = 'IN_REVIEW';
        reasons = [...attempt.reasons, CLAIM_CONFLICT_REASON];
        await tx
          .update(organizations)
          .set({ verificationStatus: 'IN_REVIEW', verifiedAt: null, updatedAt: now })
          .where(eq(organizations.id, organizationId));
        await tx.update(organizationVerifications).set({ reasons }).where(eq(organizationVerifications.id, row.id));
      }
      await recordAudit(tx, {
        organizationId,
        action: 'organization.verification_attempted',
        targetType: 'organization_verification',
        targetId: row.id,
        changes: {
          outcome: attempt.outcome,
          reasons,
          verificationStatus: status,
          ...(clash ? { claimConflict: clash } : {}),
        },
      });
      if (status === 'VERIFIED' && application)
        await settleApplication(tx, application, org, true, null, 'Approved: identity verified by eKYC');
      const [current] = await tx.select().from(organizations).where(eq(organizations.id, organizationId));
      return this.view(tx, current, userId);
    });
  }

  /**
   * Active organizations waiting for a System Admin's identity review, oldest first. A new
   * organization's check is not listed: it is reviewed with its application in Requests, where
   * approving decides both (`approveApplicationInReview`) and rejecting rejects both.
   */
  async queue(adminId: string): Promise<PlatformVerification[]> {
    return this.db.transaction(async (tx) => {
      await requireSystemAdmin(tx, adminId);
      const orgs = await tx
        .select()
        .from(organizations)
        .where(
          and(
            notInArray(organizations.status, ['ARCHIVED', 'PENDING_APPROVAL']),
            eq(organizations.verificationStatus, 'IN_REVIEW'),
          ),
        )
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

  /** One organization's identity check, whatever its state: the latest check, every attempt, every decision. */
  async detail(adminId: string, organizationId: string): Promise<PlatformVerificationDetail> {
    return this.db.transaction(async (tx) => {
      await requireSystemAdmin(tx, adminId);
      const [org] = await tx.select().from(organizations).where(eq(organizations.id, organizationId));
      if (!org) throw new ConsoleNotFoundError('Organization not found');
      // The attempts carry the card's name (and date of birth until decided): the organization sees
      // in its audit log that OctaP looked (OCT-352).
      await recordPlatformRead(tx as unknown as DrizzleDb, org.id, 'platform.verification.read', {
        view: 'verification_detail',
      });
      const history = await tx
        .select()
        .from(organizationVerifications)
        .where(eq(organizationVerifications.organizationId, org.id))
        .orderBy(desc(organizationVerifications.createdAt))
        .limit(20);
      const reviews = await tx
        .select({
          approved: organizationVerificationReviews.approved,
          reason: organizationVerificationReviews.reason,
          reviewerEmail: systemUsers.email,
          decidedAt: organizationVerificationReviews.createdAt,
        })
        .from(organizationVerificationReviews)
        .leftJoin(systemUsers, eq(systemUsers.id, organizationVerificationReviews.reviewerId))
        .where(eq(organizationVerificationReviews.organizationId, org.id))
        .orderBy(desc(organizationVerificationReviews.createdAt));
      return {
        organizationId: org.id,
        verificationStatus: org.verificationStatus,
        verifiedAt: org.verifiedAt?.toISOString() ?? null,
        attemptsUsedUp: org.verificationStatus === 'NOT_VERIFIED' && (await this.attemptsUsedUp(tx, org.id)),
        check: await this.reviewItem(tx, org),
        history: history.map(toAttempt),
        reviews: reviews.map((review) => ({
          approved: review.approved,
          reason: review.reason,
          reviewerEmail: review.reviewerEmail ?? null,
          decidedAt: review.decidedAt.toISOString(),
        })),
      };
    });
  }

  private async reviewItem(tx: Tx, org: Organization): Promise<PlatformVerification | null> {
    const [attempt] = await tx
      .select()
      .from(organizationVerifications)
      .where(eq(organizationVerifications.organizationId, org.id))
      .orderBy(desc(organizationVerifications.createdAt))
      .limit(1);
    const certificate = org.organizationType === 'COMPANY' ? await this.certificate(tx, org.id) : null;
    if (!attempt && !certificate) return null;
    const [evidence] = attempt
      ? await tx
          .select({ expiresAt: organizationVerificationEvidence.expiresAt })
          .from(organizationVerificationEvidence)
          .where(eq(organizationVerificationEvidence.verificationId, attempt.id))
      : [];
    const [person] = await tx
      .select({ fullName: systemUsers.fullName, email: systemUsers.email })
      .from(systemUsers)
      .where(eq(systemUsers.id, attempt?.userId ?? certificate!.userId));
    const [details] = await tx
      .select({ last4: organizationIdentityDetails.nationalIdLast4 })
      .from(organizationIdentityDetails)
      .where(eq(organizationIdentityDetails.organizationId, org.id));
    const [{ attempts }] = await tx
      .select({ attempts: count() })
      .from(organizationVerifications)
      .where(eq(organizationVerifications.organizationId, org.id));
    const papers = certificate ? await this.papers(tx, certificate.id) : null;
    const [sender] = papers
      ? await tx
          .select({ fullName: systemUsers.identityFullName, last4: systemUsers.identityNationalIdLast4 })
          .from(systemUsers)
          .where(eq(systemUsers.id, papers.userId))
      : [];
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
      claimConflict: await claimClash(tx, org.id, false),
      applicantName: person?.fullName ?? '',
      applicantEmail: person?.email ?? '',
      attempt: attempt ? toAttempt(attempt) : null,
      certificate: certificate
        ? {
            ...toCertificate(certificate),
            mimetype: certificate.mimetype,
            fileExpiresAt: certificate.decidedAt
              ? new Date(certificate.decidedAt.getTime() + CERTIFICATE_FILE_RETENTION_DAYS * DAY_MS).toISOString()
              : null,
            fileDeletedAt: certificate.fileDeletedAt?.toISOString() ?? null,
          }
        : null,
      authorization:
        certificate && papers
          ? {
              ...toAuthorization(certificate),
              files: papers.files as { name: AuthorizationPaperName; mimetype: string }[],
              filesDeletedAt: papers.fileDeletedAt?.toISOString() ?? null,
              authorizedPerson: { fullName: sender?.fullName ?? null, nationalIdLast4: sender?.last4 ?? null },
              certificateRead: (papers.certificateRead as ReturnType<typeof certificateRead>) ?? null,
            }
          : null,
      photos:
        attempt && evidence
          ? ['front', 'back', ...Array.from({ length: attempt.frameCount }, (_, index) => `frame-${index}`)]
          : [],
      actions: attempt?.actions ?? [],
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
      const [org] = await tx.select().from(organizations).where(eq(organizations.id, organizationId));
      const [evidence] = await tx
        .select()
        .from(organizationVerificationEvidence)
        .where(eq(organizationVerificationEvidence.organizationId, organizationId))
        .orderBy(desc(organizationVerificationEvidence.createdAt))
        .limit(1);
      const sealed = evidence ? await this.load(evidence.encrypted, evidence.objectKey) : null;
      if (!evidence || !sealed) throw new ConsoleNotFoundError('No photos are kept for this organization');
      const photo = unpackPhotos(this.cipher.openEvidence(sealed, evidence.verificationId)).find(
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
      await this.alerts.noteRead(tx, {
        actorId: adminId,
        organizationId,
        file: 'photo',
        inReview: this.needsReview(org),
      });
      return photo;
    });
  }

  /**
   * A company's certificate, decrypted, for a System Admin. Each look is in the organization's audit
   * log. Throws `ConsoleNotFoundError` when it has none.
   */
  async certificateFile(adminId: string, organizationId: string): Promise<{ mimetype: string; data: Buffer }> {
    return this.db.transaction(async (tx) => {
      await requireSystemAdmin(tx, adminId);
      const [org] = await tx.select().from(organizations).where(eq(organizations.id, organizationId));
      const certificate = await this.certificate(tx, organizationId);
      if (!certificate) throw new ConsoleNotFoundError('This organization has no business registration certificate');
      const sealed = await this.load(certificate.fileEncrypted, certificate.fileKey);
      if (!sealed)
        throw new ConsoleNotFoundError(
          'The certificate’s file was deleted: it is kept only for a while after the decision',
        );
      await recordAudit(tx, {
        organizationId,
        action: 'platform.registration_certificate.read',
        targetType: 'organization_registration_certificate',
        targetId: certificate.id,
        changes: {},
      });
      await this.alerts.noteRead(tx, {
        actorId: adminId,
        organizationId,
        file: 'certificate',
        inReview: this.needsReview(org),
      });
      return { mimetype: certificate.mimetype, data: this.cipher.openEvidence(sealed, certificate.id) };
    });
  }

  /**
   * One file of an authorized person's papers (`AUTHORIZATION_PAPERS`), decrypted, for a System Admin.
   * Each look is in the organization's audit log. Throws `ConsoleNotFoundError` when there is none.
   */
  async paperFile(adminId: string, organizationId: string, name: AuthorizationPaperName): Promise<EvidencePhoto> {
    return this.db.transaction(async (tx) => {
      await requireSystemAdmin(tx, adminId);
      const [org] = await tx.select().from(organizations).where(eq(organizations.id, organizationId));
      const certificate = await this.certificate(tx, organizationId);
      const papers = certificate ? await this.papers(tx, certificate.id) : null;
      if (!papers) throw new ConsoleNotFoundError('No authorization papers were sent for this organization');
      const sealed = await this.load(papers.fileEncrypted, papers.fileKey);
      if (!sealed)
        throw new ConsoleNotFoundError(
          'The papers’ files were deleted: they are kept only for a while after the decision',
        );
      const file = unpackPhotos(this.cipher.openEvidence(sealed, papers.id)).find((paper) => paper.name === name);
      if (!file) throw new ConsoleNotFoundError('No such paper');
      await recordAudit(tx, {
        organizationId,
        action: 'platform.authorization_paper.read',
        targetType: 'organization_registration_certificate',
        targetId: papers.certificateId,
        changes: { paper: name },
      });
      await this.alerts.noteRead(tx, {
        actorId: adminId,
        organizationId,
        file: 'certificate',
        inReview: this.needsReview(org),
      });
      return file;
    });
  }

  /**
   * A System Admin's decision, with a reason: on an organization in review (an authorized person's
   * papers, or a claim clash), or by hand on any `NOT_VERIFIED` one whose documents came by email (its
   * tries used up). Approval verifies it (and approves a waiting application), with the certificate's
   * legal representative on file. Rejection marks it `REJECTED` (and rejects a waiting application),
   * except for a waiting certificate, alone or with papers: it is rejected and the organization goes
   * back to `NOT_VERIFIED`, to send a corrected one. Photos kept for a review are deleted either way.
   */
  async review(adminId: string, organizationId: string, approve: boolean, reason: string, now = new Date()) {
    const removed: (string | null)[] = [];
    const result = await this.db.transaction(async (tx) => {
      await requireSystemAdmin(tx, adminId);
      const [org] = await tx.select().from(organizations).where(eq(organizations.id, organizationId)).for('update');
      if (!org) throw new ConsoleNotFoundError('Organization not found');
      const byHand = org.verificationStatus === 'NOT_VERIFIED';
      if (org.verificationStatus !== 'IN_REVIEW' && !byHand)
        throw new ConsoleConflictError('This organization’s verification was decided already');
      const [attempt] = await tx
        .select({ id: organizationVerifications.id })
        .from(organizationVerifications)
        .where(eq(organizationVerifications.organizationId, organizationId))
        .orderBy(desc(organizationVerifications.createdAt))
        .limit(1);
      const certificate = org.organizationType === 'COMPANY' ? await this.certificate(tx, organizationId) : null;
      // A certificate waiting for review (with an authorized person's papers, or alone), rejected, goes
      // back to the person to send a corrected one: not final.
      const waiting = org.verificationStatus === 'IN_REVIEW' && certificate?.status === 'PENDING' ? certificate : null;
      const papers = waiting ? await this.papers(tx, waiting.id) : null;
      const status = approve ? ('VERIFIED' as const) : waiting ? ('NOT_VERIFIED' as const) : ('REJECTED' as const);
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
      const gone = await tx
        .delete(organizationVerificationEvidence)
        .where(eq(organizationVerificationEvidence.organizationId, organizationId))
        .returning({ key: organizationVerificationEvidence.objectKey });
      removed.push(...gone.map((row) => row.key));
      // Decided: the date of birth read from the card is not needed any more.
      await tx
        .update(organizationVerifications)
        .set({ idCard: sql`${organizationVerifications.idCard} - 'dateOfBirth'` })
        .where(
          and(
            eq(organizationVerifications.organizationId, organizationId),
            sql`${organizationVerifications.idCard} ? 'dateOfBirth'`,
          ),
        );
      // A company's certificate left waiting for review (an authorized person's, with their papers) is
      // decided with it: accepted, its legal representative is on file.
      if (certificate?.status === 'PENDING') {
        await tx
          .update(organizationRegistrationCertificates)
          .set({ status: approve ? 'ACCEPTED' : 'REJECTED', reviewerId: adminId, reason, decidedAt: now })
          .where(eq(organizationRegistrationCertificates.id, certificate.id));
        if (approve) {
          const nationalId = this.cipher.decrypt(certificate.representativeNationalIdEncrypted, organizationId);
          await this.fileRepresentative(tx, org, certificate, nationalId, now);
        }
      }
      // Approval can't make a second account's verified claim on a tax ID or CCCD (B1).
      if (approve) await requireClaimsFreeToVerify(tx, organizationId);
      await recordAudit(tx, {
        organizationId,
        action: 'organization.verification_reviewed',
        targetType: 'organization_verification',
        targetId: attempt?.id ?? null,
        changes: {
          verificationStatus: status,
          reason,
          ...(byHand ? { byHand: true } : {}),
          ...(papers ? { authorizationPapers: approve ? 'ACCEPTED' : 'REJECTED' } : {}),
        },
      });
      // A waiting application stays open while a rejected certificate or papers can be sent again.
      if (org.status === 'PENDING_APPROVAL' && status !== 'NOT_VERIFIED') {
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
    await this.discard(removed);
    return result;
  }

  /**
   * Approving an application whose identity check waits for a System Admin (an authorized person's
   * papers, a claim clash) approves the check with it, as Identity checks would: one decision verifies
   * the organization, files its representative and approves the application. Null when the check isn't
   * waiting, for the caller to approve the application alone (its verification stays to be done).
   */
  async approveApplicationInReview(adminId: string, requestId: string, reason: string, now = new Date()) {
    const [waiting] = await this.db
      .select({ organizationId: organizations.id })
      .from(organizationChangeRequests)
      .innerJoin(organizations, eq(organizations.id, organizationChangeRequests.organizationId))
      .where(
        and(
          eq(organizationChangeRequests.id, requestId),
          eq(organizationChangeRequests.requestType, 'CREATE_ORGANIZATION'),
          eq(organizationChangeRequests.status, 'PENDING'),
          eq(organizations.status, 'PENDING_APPROVAL'),
          eq(organizations.verificationStatus, 'IN_REVIEW'),
        ),
      );
    if (!waiting) return null;
    await this.review(adminId, waiting.organizationId, true, reason, now);
    return { organizationId: waiting.organizationId };
  }

  /** Deletes photos past their retention, up to `limit` rows; returns how many. */
  async deleteExpiredEvidence(now: Date, limit: number): Promise<number> {
    const expired = await this.db
      .select({ id: organizationVerificationEvidence.verificationId, key: organizationVerificationEvidence.objectKey })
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
      .returning({
        id: organizationVerificationEvidence.verificationId,
        key: organizationVerificationEvidence.objectKey,
      });
    await this.discard(deleted.map((row) => row.key));
    return deleted.length;
  }

  /**
   * Deletes the files of certificates decided more than `CERTIFICATE_FILE_RETENTION_DAYS` ago, up to
   * `limit`; what was typed from them stays. Returns how many.
   */
  async deleteExpiredCertificateFiles(now: Date, limit: number): Promise<number> {
    const c = organizationRegistrationCertificates;
    const expired = await this.db
      .select({ id: c.id, status: c.status, fileKey: c.fileKey })
      .from(c)
      .where(
        and(
          isNull(c.fileDeletedAt),
          or(isNotNull(c.fileEncrypted), isNotNull(c.fileKey)),
          or(
            eq(c.status, 'REPLACED'),
            and(
              inArray(c.status, ['ACCEPTED', 'REJECTED']),
              lt(c.decidedAt, new Date(now.getTime() - CERTIFICATE_FILE_RETENTION_DAYS * DAY_MS)),
            ),
            // One left waiting, never sent to review (an abandoned application), goes after the
            // same time from its upload; one a System Admin is reviewing stays.
            and(
              eq(c.status, 'PENDING'),
              lt(c.createdAt, new Date(now.getTime() - CERTIFICATE_FILE_RETENTION_DAYS * DAY_MS)),
              sql`not exists (select 1 from ${organizations} where ${organizations.id} = ${c.organizationId} and ${organizations.verificationStatus} = 'IN_REVIEW')`,
            ),
          ),
        ),
      )
      .limit(limit);
    if (expired.length === 0) return 0;
    await this.db
      .update(c)
      .set(certificateFilesGone(now))
      .where(
        inArray(
          c.id,
          expired.map((row) => row.id),
        ),
      );
    // An abandoned one is decided as expired: it can't be reviewed without its file.
    const abandoned = expired.filter((row) => row.status === 'PENDING').map((row) => row.id);
    if (abandoned.length)
      await this.db
        .update(c)
        .set({ status: 'REJECTED', reason: 'Not sent for review within the retention period', decidedAt: now })
        .where(inArray(c.id, abandoned));
    // An authorized person's papers go with their certificate's file.
    const papers = await this.db.transaction((tx) =>
      this.dropPapers(
        tx,
        inArray(
          organizationAuthorizationPapers.certificateId,
          expired.map((row) => row.id),
        ),
        now,
      ),
    );
    await this.discard([...expired.map((row) => row.fileKey), ...papers]);
    return expired.length;
  }

  /**
   * Removes the date of birth from attempts older than `VERIFICATION_DETAILS_RETENTION_DAYS` of
   * organizations no longer in review. Returns how many.
   */
  async stripExpiredDetails(now: Date): Promise<number> {
    const v = organizationVerifications;
    const stripped = await this.db
      .update(v)
      .set({ idCard: sql`${v.idCard} - 'dateOfBirth'` })
      .where(
        and(
          sql`${v.idCard} ? 'dateOfBirth'`,
          lt(v.createdAt, new Date(now.getTime() - VERIFICATION_DETAILS_RETENTION_DAYS * DAY_MS)),
          sql`not exists (select 1 from ${organizations} where ${organizations.id} = ${v.organizationId} and ${organizations.verificationStatus} = 'IN_REVIEW')`,
        ),
      )
      .returning({ id: v.id });
    return stripped.length;
  }
}
