import { Inject, Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { and, count, desc, eq, inArray, isNotNull, isNull, lt, ne, or, sql } from 'drizzle-orm';
import {
  AUTHORIZATION_RENEWAL_WINDOW_DAYS,
  CERTIFICATE_FILE_RETENTION_DAYS,
  CLAIM_CONFLICT_REASON,
  IDENTITY_CONSENT_VERSION,
  VERIFICATION_ATTEMPTS,
  VERIFICATION_DETAILS_RETENTION_DAYS,
  VERIFICATION_EVIDENCE_RETENTION_DAYS,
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
  organizationIdentityDetails,
  organizationRegistrationCertificates,
  organizationVerificationEvidence,
  organizationVerificationReviews,
  organizationVerifications,
  organizations,
} from '../schema/organizations.schema.js';
import { OrganizationIdentityCipher } from '../organization-identity.cipher.js';
import {
  IdentityFileStore,
  authorizationKey,
  certificateKey,
  evidenceKey,
  representativePhotosKey,
} from '#infra/clients/identity-files/identity-file-store.js';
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
 * Whether a company verified through an authorization letter may send the next one now: in the last
 * `AUTHORIZATION_RENEWAL_WINDOW_DAYS` before it expires. It stays verified while that one is reviewed.
 */
export const renewalOpen = (org: Pick<Organization, 'verificationStatus' | 'authorizedUntil'>, now: Date) =>
  org.verificationStatus === 'VERIFIED' &&
  !!org.authorizedUntil &&
  org.authorizedUntil.getTime() > now.getTime() &&
  org.authorizedUntil.getTime() - now.getTime() <= AUTHORIZATION_RENEWAL_WINDOW_DAYS * 86_400_000;

/**
 * A company's founder changed: its authorization follows the new founder's papers, which a System Admin
 * just checked. The certificates of the old founder (in force, or waiting for review) are `REPLACED` and
 * their files go; `authorized_until` is the new letter's expiry, or null when the new founder is the
 * legal representative. A company whose old founder's letter was waiting for review goes back to
 * `NOT_VERIFIED`, for the new founder to verify. In the caller's transaction, under the organization's
 * lock; returns the bucket keys to delete once it commits.
 */
export async function followFounder(
  tx: Tx,
  org: Organization,
  until: Date | null,
  now: Date,
): Promise<(string | null)[]> {
  const c = organizationRegistrationCertificates;
  // Read first: the update clears the keys it would return.
  const held = await tx
    .select({
      id: c.id,
      status: c.status,
      fileKey: c.fileKey,
      authorizationFileKey: c.authorizationFileKey,
      representativePhotosKey: c.representativePhotosKey,
    })
    .from(c)
    .where(and(eq(c.organizationId, org.id), inArray(c.status, ['PENDING', 'ACCEPTED'])));
  if (held.length)
    await tx
      .update(c)
      .set({ status: 'REPLACED', ...certificateFilesGone(now) })
      .where(
        inArray(
          c.id,
          held.map((row) => row.id),
        ),
      );
  const keys = held.flatMap(certificateFileKeys);
  const waited = org.verificationStatus === 'IN_REVIEW' && held.some((row) => row.status === 'PENDING');
  if (waited) {
    const photos = await tx
      .delete(organizationVerificationEvidence)
      .where(eq(organizationVerificationEvidence.organizationId, org.id))
      .returning({ key: organizationVerificationEvidence.objectKey });
    keys.push(...photos.map((row) => row.key));
  }
  await tx
    .update(organizations)
    .set({
      ...(waited ? { verificationStatus: 'NOT_VERIFIED' as const, verifiedAt: null } : {}),
      authorizedUntil: until,
      updatedAt: now,
    })
    .where(eq(organizations.id, org.id));
  return keys;
}

/**
 * Core's reason for a company whose card is not the legal representative's its certificate names: the
 * attempt fails (and counts toward `VERIFICATION_ATTEMPTS`), and the Owner sends the certificate again
 * with an authorization letter.
 */
export const NOT_LEGAL_REPRESENTATIVE = 'not_legal_representative';

type Tx = Parameters<Parameters<DrizzleDb['transaction']>[0]>[0];
type Organization = typeof organizations.$inferSelect;
type ChangeRequest = typeof organizationChangeRequests.$inferSelect;
type VerificationRow = typeof organizationVerifications.$inferSelect;
type CertificateRow = typeof organizationRegistrationCertificates.$inferSelect;

/** What the person typed from a company's business registration certificate, and the file. */
export interface CertificateUpload {
  taxId: string;
  representativeName: string;
  nationalId: string;
  file: { mimetype: string; data: Buffer };
  /**
   * When the Owner is not the legal representative: the authorization letter the representative
   * signed, photos of the representative's CCCD, and the letter's dates (checked by the service).
   */
  authorization?: {
    letter: { mimetype: string; data: Buffer };
    representativeFront: { mimetype: string; data: Buffer };
    representativeBack: { mimetype: string; data: Buffer };
    signedOn: string;
    expiresOn: string;
  };
}

/**
 * Whether `userId` may put the company under their own name: its founder, once it is active (the
 * applicant, before that: `subject`). Another Owner becomes the founder first, through a System Admin.
 */
const mayAuthorize = (org: Organization, userId: string) =>
  org.status !== 'ACTIVE' || !org.foundingOwnerId || org.foundingOwnerId === userId;

function requireFounder(org: Organization, userId: string) {
  if (!mayAuthorize(org, userId))
    throw new ConsoleConflictError(
      'Only the founder sends this company’s certificate and authorization letter. If someone else acts for it now, change the founder first',
    );
}

/** A certificate sent with an authorization letter: its Owner is not the legal representative. */
const isAuthorized = (row: CertificateRow | null) => !!row?.authorizationExpiresOn;

import { authorizedUntil, comparableName, isListedRepresentative } from './authorization-letter.js';

export { comparableName };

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
  authorization:
    row.authorizationSignedOn && row.authorizationExpiresOn
      ? { signedOn: row.authorizationSignedOn, expiresOn: row.authorizationExpiresOn }
      : null,
});

/** Every sealed file a certificate row holds, by its bucket key (null when kept in the row). */
const certificateFileKeys = (row: {
  fileKey: string | null;
  authorizationFileKey: string | null;
  representativePhotosKey: string | null;
}) => [row.fileKey, row.authorizationFileKey, row.representativePhotosKey];

/** What deleting a certificate's files sets: the certificate's, the letter's and the CCCD photos'. */
const certificateFilesGone = (now: Date) => ({
  fileEncrypted: null,
  fileKey: null,
  authorizationFileEncrypted: null,
  authorizationFileKey: null,
  representativePhotosEncrypted: null,
  representativePhotosKey: null,
  fileDeletedAt: now,
});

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
   * A company's certificate waiting for review: eKYC checks the card against its legal
   * representative, the name and the CCCD (decrypted). Null for a household.
   */
  certificate: { representativeName: string; nationalId: string } | null;
  /**
   * A company whose Owner is not its legal representative (an authorization letter waits for
   * review): eKYC checks the Owner's own card, against the CCCD they type.
   */
  authorizedOwner: boolean;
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
        const gone = await tx
          .select({
            fileKey: c.fileKey,
            authorizationFileKey: c.authorizationFileKey,
            representativePhotosKey: c.representativePhotosKey,
          })
          .from(c)
          .where(held);
        await tx.update(c).set(certificateFilesGone(now)).where(held);
        removed.push(...gone.flatMap(certificateFileKeys));
        if (org.verificationStatus === 'NOT_VERIFIED')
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
      return this.view(tx, org, userId);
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

  /**
   * The failed tries that count toward `VERIFICATION_ATTEMPTS`: every one over the organization's life
   * since the last System Admin decision, `not_legal_representative` ones included. Sending a new
   * certificate gives no more: otherwise failing, re-uploading and failing again would never reach a
   * System Admin, and a wrong name would give unlimited face checks against someone else's CCCD.
   */
  private async failures(tx: Tx, organizationId: string): Promise<number> {
    const [{ failed }] = await tx
      .select({ failed: count() })
      .from(organizationVerifications)
      .where(
        and(
          eq(organizationVerifications.organizationId, organizationId),
          eq(organizationVerifications.outcome, 'FAILED'),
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

  /**
   * A verified company's next certificate and letter, waiting for a System Admin while the current
   * authorization stays in force; null when there is none.
   */
  private async renewal(tx: Tx, org: Organization): Promise<CertificateRow | null> {
    if (org.organizationType !== 'COMPANY' || org.verificationStatus !== 'VERIFIED') return null;
    const certificate = await this.certificate(tx, org.id);
    return certificate?.status === 'PENDING' ? certificate : null;
  }

  /** The certificate in force, under a renewal waiting for review: the accepted one. */
  private async acceptedCertificate(tx: Tx, organizationId: string): Promise<CertificateRow | null> {
    const [row] = await tx
      .select()
      .from(organizationRegistrationCertificates)
      .where(
        and(
          eq(organizationRegistrationCertificates.organizationId, organizationId),
          eq(organizationRegistrationCertificates.status, 'ACCEPTED'),
        ),
      )
      .orderBy(desc(organizationRegistrationCertificates.createdAt))
      .limit(1);
    return row ?? null;
  }

  /** Whether a System Admin has reason to look at an organization's identity files now. */
  private async needsReview(tx: Tx, org: Organization | undefined): Promise<boolean> {
    if (!org) return false;
    if (org.verificationStatus === 'IN_REVIEW' || org.status === 'PENDING_APPROVAL') return true;
    return !!(await this.renewal(tx, org));
  }

  /**
   * Whether `identity` verifies `org` without a new check: a company's when its certificate waiting
   * for review names the person (by CCCD); a household's when the CCCD on file is theirs (by its
   * lookup), or none is.
   */
  private async identityFits(tx: Tx, org: Organization, identity: { lookup: string }) {
    if (org.organizationType === 'COMPANY') {
      const certificate = await this.certificate(tx, org.id);
      // The representative it names, or an Owner the representative authorized (a letter waits for review).
      return (
        certificate?.status === 'PENDING' &&
        (certificate.representativeNationalIdLookup === identity.lookup || isAuthorized(certificate))
      );
    }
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
    const renewal = await this.renewal(tx, org);
    const certificate =
      org.organizationType !== 'COMPANY'
        ? null
        : renewal
          ? await this.acceptedCertificate(tx, org.id)
          : await this.certificate(tx, org.id);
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
      authorizedUntil: org.authorizedUntil?.toISOString() ?? null,
      canRenew: !renewal && renewalOpen(org, new Date()) && (!userId || mayAuthorize(org, userId)),
      renewal: renewal ? toCertificate(renewal) : null,
      attemptsLeft: Math.max(0, VERIFICATION_ATTEMPTS - (await this.failures(tx, org.id))),
      latest: latest ? toAttempt(latest) : null,
      certificate: certificate ? toCertificate(certificate) : null,
      reviewReason:
        org.verificationStatus === 'VERIFIED' || org.verificationStatus === 'REJECTED'
          ? (review?.reason ?? null)
          : null,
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
      // A company's legal representative is who its certificate names: eKYC checks the card against it.
      if (org.organizationType === 'COMPANY') {
        const certificate = await this.certificate(tx, org.id);
        if (certificate?.status !== 'PENDING')
          throw new ConsoleConflictError(
            'Upload the business registration certificate first: eKYC checks the legal representative it names',
          );
        // An Owner the representative authorized proves who they are: their own card, their own CCCD.
        // Starting the liveness check needs no CCCD; the submit (which carries it) does.
        if (isAuthorized(certificate)) {
          requireFounder(org, userId);
          if (phase === 'submit') {
            if (!typedNationalId) throw new ConsoleValidationError('Type your own CCCD: 12 digits');
            await this.requireNationalIdFree(tx, userId, typedNationalId);
          }
          return { org, application, nationalId: null, certificate: null, authorizedOwner: true };
        }
        return {
          org,
          application,
          nationalId: null,
          certificate: {
            representativeName: certificate.representativeName,
            nationalId: this.cipher.decrypt(certificate.representativeNationalIdEncrypted, org.id),
          },
          authorizedOwner: false,
        };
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
        certificate: null,
        authorizedOwner: false,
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
   * Verifies an organization with the account holder's identity, proven by eKYC for another of
   * their organizations: no new check. A company's legal representative becomes the account holder,
   * as on their card; a household's CCCD must be theirs. Approves a waiting application.
   */
  async verifyWithIdentity(userId: string, organizationId: string, now = new Date()): Promise<VerificationView> {
    return this.db.transaction(async (tx) => {
      const { org, application } = await this.subject(tx, userId, organizationId, 'update');
      await this.requireOpen(tx, org);
      const identity = await this.personIdentity(tx, userId);
      if (!identity) throw new ConsoleConflictError('Your identity is not verified yet: verify with your CCCD first');
      const company = org.organizationType === 'COMPANY';
      if (!(await this.identityFits(tx, org, identity)))
        throw new ConsoleConflictError(
          company
            ? 'Upload the business registration certificate first: it must name you as the legal representative, or come with an authorization letter'
            : 'This household business has another CCCD on file: verify it with eKYC',
        );
      // A company's certificate still needs a System Admin to confirm it.
      if (company) {
        const certificate = (await this.certificate(tx, org.id))!;
        // The representative's CCCD goes on file: the Owner's own, or, authorized, the one the certificate names.
        const representativeNationalId = this.cipher.decrypt(certificate.representativeNationalIdEncrypted, org.id);
        await this.toCertificateReview(tx, org, certificate, representativeNationalId, now);
        const [current] = await tx.select().from(organizations).where(eq(organizations.id, organizationId));
        return this.view(tx, current, userId);
      }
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
   * A company's certificate checked as far as Core can: its legal representative goes on file, and
   * it waits for a System Admin (`IN_REVIEW`).
   */
  private async toCertificateReview(
    tx: Tx,
    org: Organization,
    certificate: CertificateRow,
    nationalId: string,
    now: Date,
  ) {
    await this.fileRepresentative(tx, org, certificate, nationalId, now);
    await tx
      .update(organizations)
      .set({ verificationStatus: 'IN_REVIEW', verifiedAt: null, updatedAt: now })
      .where(eq(organizations.id, org.id));
    await recordAudit(tx, {
      organizationId: org.id,
      action: 'organization.certificate_to_review',
      targetType: 'organization_registration_certificate',
      targetId: certificate.id,
      changes: { verificationStatus: 'IN_REVIEW' },
    });
  }

  /**
   * A company's business registration certificate: its tax ID must be the company's, and its legal
   * representative's CCCD no other account's. It replaces one waiting for review. When the person's
   * identity is verified already it must be them (CCCD and name), and the company goes straight to a
   * System Admin; otherwise eKYC checks the card against it next.
   *
   * A company verified through an authorization letter sends the next one in the last
   * `AUTHORIZATION_RENEWAL_WINDOW_DAYS` (`renewalOpen`): it waits for a System Admin while the company
   * stays `VERIFIED`, and needs the Owner's identity verified already (their earlier eKYC).
   */
  async uploadCertificate(
    userId: string,
    organizationId: string,
    upload: CertificateUpload,
    now = new Date(),
  ): Promise<VerificationView> {
    const removed: (string | null)[] = [];
    const result = await this.db.transaction(async (tx) => {
      const { org } = await this.subject(tx, userId, organizationId, 'update');
      if (org.organizationType !== 'COMPANY')
        throw new ConsoleConflictError('Only a company is verified with a business registration certificate');
      requireFounder(org, userId);
      const renewing = renewalOpen(org, now);
      if (!renewing) await this.requireOpen(tx, org);
      await this.requireConsent(tx, userId, organizationId, 'CERTIFICATE');
      if (!org.taxId || org.taxId.toUpperCase() !== upload.taxId.toUpperCase())
        throw new ConsoleValidationError(
          `The tax ID on the certificate must be this company’s: ${org.taxId ?? 'none on file'}`,
        );
      const authorization = upload.authorization;
      // The representative's CCCD is a claim only when the Owner is that representative: with a letter it
      // is someone else's, who may represent other companies too.
      if (!authorization) await this.requireNationalIdFree(tx, userId, upload.nationalId);
      const lookup = this.cipher.lookup(upload.nationalId);
      const identity = await this.personIdentity(tx, userId);
      // A renewal skips eKYC (the company stays verified): the Owner's identity is what it rests on.
      if (renewing && !identity)
        throw new ConsoleConflictError(
          'Your identity is not on file, so the next letter can’t be sent early: send it once this authorization expires',
        );
      if (authorization) {
        // A letter is for an Owner who is not the representative the certificate names.
        if (identity && identity.lookup === lookup)
          throw new ConsoleConflictError(
            'You are the legal representative this certificate names: send it without an authorization letter',
          );
      } else {
        if (identity && identity.lookup !== lookup)
          throw new ConsoleConflictError(
            'The certificate names another legal representative: they verify this company with their own account, or authorize you with a letter',
          );
        if (identity?.fullName && !isListedRepresentative(identity.fullName, [upload.representativeName]))
          throw new ConsoleConflictError(
            `The legal representative’s name must be as on your CCCD: ${identity.fullName}`,
          );
      }
      // A replaced certificate's files are not needed any more: they go at once.
      const replaced = await tx
        .update(organizationRegistrationCertificates)
        .set({ status: 'REPLACED', ...certificateFilesGone(now) })
        .where(
          and(
            eq(organizationRegistrationCertificates.organizationId, organizationId),
            eq(organizationRegistrationCertificates.status, 'PENDING'),
          ),
        )
        .returning({ id: organizationRegistrationCertificates.id });
      removed.push(
        ...replaced.flatMap((row) => [
          certificateKey(row.id),
          authorizationKey(row.id),
          representativePhotosKey(row.id),
        ]),
      );
      const id = randomUUID();
      const file = await this.store(certificateKey(id), this.cipher.sealEvidence(upload.file.data, id));
      const letter = authorization
        ? await this.store(authorizationKey(id), this.cipher.sealEvidence(authorization.letter.data, id))
        : null;
      const representativePhotos = authorization
        ? await this.store(
            representativePhotosKey(id),
            this.cipher.sealEvidence(
              packPhotos([
                { name: 'front', ...authorization.representativeFront },
                { name: 'back', ...authorization.representativeBack },
              ]),
              id,
            ),
          )
        : null;
      const [certificate] = await tx
        .insert(organizationRegistrationCertificates)
        .values({
          id,
          organizationId,
          userId,
          taxId: upload.taxId,
          representativeName: upload.representativeName,
          representativeNationalIdEncrypted: this.cipher.encrypt(upload.nationalId, organizationId),
          representativeNationalIdLast4: upload.nationalId.slice(-4),
          representativeNationalIdLookup: lookup,
          mimetype: upload.file.mimetype,
          fileEncrypted: file.inline,
          fileKey: file.key,
          ...(authorization && letter && representativePhotos
            ? {
                authorizationMimetype: authorization.letter.mimetype,
                authorizationFileEncrypted: letter.inline,
                authorizationFileKey: letter.key,
                representativePhotosEncrypted: representativePhotos.inline,
                representativePhotosKey: representativePhotos.key,
                authorizationSignedOn: authorization.signedOn,
                authorizationExpiresOn: authorization.expiresOn,
              }
            : {}),
          createdAt: now,
        })
        .returning();
      await recordAudit(tx, {
        organizationId,
        action: 'organization.certificate_uploaded',
        targetType: 'organization_registration_certificate',
        targetId: id,
        changes: {
          taxId: upload.taxId,
          nationalIdLast4: upload.nationalId.slice(-4),
          ...(authorization
            ? { authorization: { signedOn: authorization.signedOn, expiresOn: authorization.expiresOn } }
            : {}),
        },
      });
      if (renewing)
        await recordAudit(tx, {
          organizationId,
          action: 'organization.authorization_renewal_to_review',
          targetType: 'organization_registration_certificate',
          targetId: id,
          changes: { authorizedUntil: org.authorizedUntil?.toISOString() ?? null },
        });
      else if (identity) await this.toCertificateReview(tx, org, certificate, upload.nationalId, now);
      const [current] = await tx.select().from(organizations).where(eq(organizations.id, organizationId));
      return this.view(tx, current, userId);
    });
    await this.discard(removed);
    return result;
  }

  private async requireOpen(tx: Tx, org: Organization) {
    if (org.verificationStatus === 'VERIFIED') throw new ConsoleConflictError('This organization is already verified');
    if (org.verificationStatus === 'REJECTED')
      throw new ConsoleConflictError('OctaP did not accept this organization’s verification; see the reason given');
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
      const failures = await this.failures(tx, organizationId);
      // A company's card that is not its legal representative's fails (the service makes it FAILED) and
      // counts: the Owner sends the certificate again with an authorization letter, or the representative verifies.
      const toReview =
        attempt.outcome === 'REVIEW' || (attempt.outcome === 'FAILED' && failures >= VERIFICATION_ATTEMPTS);
      // A company's pass proves its legal representative (or the Owner they authorized); a System Admin
      // still confirms the certificate (and the letter).
      const company = org.organizationType === 'COMPANY';
      let status =
        attempt.outcome === 'PASSED'
          ? company
            ? 'IN_REVIEW'
            : 'VERIFIED'
          : toReview
            ? 'IN_REVIEW'
            : org.verificationStatus;
      if (status !== org.verificationStatus)
        await tx
          .update(organizations)
          .set({ verificationStatus: status, verifiedAt: status === 'VERIFIED' ? now : null, updatedAt: now })
          .where(eq(organizations.id, organizationId));
      // An authorized Owner's CCCD is theirs, not the company's: it stays on their account only.
      const authorizedOwner = company && isAuthorized(await this.certificate(tx, organizationId));
      // The CCCD the person typed is the one the card proved: kept, as a household's is at applying.
      // Another account took that CCCD meanwhile: it is still filed (the card proved it), so the queue
      // shows the clash and approving is refused, but not kept as the person's, and the try goes to review.
      let typedTaken = false;
      if (typedNationalId && attempt.outcome === 'PASSED' && !authorizedOwner) {
        try {
          await this.requireNationalIdFree(tx, userId, typedNationalId);
        } catch (error) {
          if (!(error instanceof ConsoleConflictError)) throw error;
          typedTaken = true;
        }
      }
      if (typedNationalId && attempt.outcome === 'PASSED' && !authorizedOwner) {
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
      // Kept only with the person's consent; without it a System Admin decides from the results alone.
      if (toReview && (await this.consents(tx, userId, organizationId)).REVIEW_PHOTOS) {
        const sealed = await this.store(evidenceKey(row.id), this.cipher.sealEvidence(packPhotos(photos), row.id));
        await tx.insert(organizationVerificationEvidence).values({
          verificationId: row.id,
          organizationId,
          encrypted: sealed.inline,
          objectKey: sealed.key,
          expiresAt: new Date(now.getTime() + VERIFICATION_EVIDENCE_RETENTION_DAYS * 86_400_000),
        });
      }
      if (company && attempt.outcome === 'PASSED') {
        const certificate = await this.certificate(tx, organizationId);
        if (certificate && authorizedOwner)
          await this.fileRepresentative(
            tx,
            org,
            certificate,
            this.cipher.decrypt(certificate.representativeNationalIdEncrypted, organizationId),
            now,
          );
        else if (certificate && typedNationalId)
          await this.fileRepresentative(tx, org, certificate, typedNationalId, now);
      }
      if (attempt.outcome === 'PASSED' && !typedTaken)
        await this.rememberIdentity(
          tx,
          userId,
          organizationId,
          attempt,
          typedNationalId,
          // An authorized Owner is not the representative: never file the representative's name as theirs.
          authorizedOwner ? null : org.representativeName,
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

  /** Organizations waiting for a System Admin's eKYC review, oldest first. */
  async queue(adminId: string): Promise<PlatformVerification[]> {
    return this.db.transaction(async (tx) => {
      await requireSystemAdmin(tx, adminId);
      const orgs = await tx
        .select()
        .from(organizations)
        .where(
          and(
            ne(organizations.status, 'ARCHIVED'),
            or(
              eq(organizations.verificationStatus, 'IN_REVIEW'),
              // A verified company's next authorization letter (`renewal`).
              and(
                eq(organizations.verificationStatus, 'VERIFIED'),
                sql`exists (select 1 from organization_registration_certificates c
                  where c.organization_id = ${organizations.id} and c.status = 'PENDING')`,
              ),
            ),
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
      renewal: !!(await this.renewal(tx, org)),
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
        inReview: await this.needsReview(tx, org),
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
        inReview: await this.needsReview(tx, org),
      });
      return { mimetype: certificate.mimetype, data: this.cipher.openEvidence(sealed, certificate.id) };
    });
  }

  /**
   * A certificate's authorization letter, decrypted, for a System Admin. Each look is in the
   * organization's audit log as a certificate read (`file: 'authorization'`), and counts for alerts.
   */
  async authorizationFile(adminId: string, organizationId: string): Promise<{ mimetype: string; data: Buffer }> {
    return this.db.transaction(async (tx) => {
      await requireSystemAdmin(tx, adminId);
      const [org] = await tx.select().from(organizations).where(eq(organizations.id, organizationId));
      const certificate = await this.certificate(tx, organizationId);
      if (!certificate || !isAuthorized(certificate))
        throw new ConsoleNotFoundError('This organization sent no authorization letter');
      const sealed = await this.load(certificate.authorizationFileEncrypted, certificate.authorizationFileKey);
      if (!sealed || !certificate.authorizationMimetype)
        throw new ConsoleNotFoundError('The letter’s file was deleted: it is kept only for a while after the decision');
      await recordAudit(tx, {
        organizationId,
        action: 'platform.registration_certificate.read',
        targetType: 'organization_registration_certificate',
        targetId: certificate.id,
        changes: { file: 'authorization' },
      });
      await this.alerts.noteRead(tx, {
        actorId: adminId,
        organizationId,
        file: 'authorization',
        inReview: await this.needsReview(tx, org),
      });
      return { mimetype: certificate.authorizationMimetype, data: this.cipher.openEvidence(sealed, certificate.id) };
    });
  }

  /**
   * One photo of the legal representative's CCCD sent with an authorization letter (`front` or
   * `back`), decrypted, for a System Admin: audited as a photo read, and counts for alerts.
   */
  async representativePhoto(adminId: string, organizationId: string, side: 'front' | 'back'): Promise<EvidencePhoto> {
    return this.db.transaction(async (tx) => {
      await requireSystemAdmin(tx, adminId);
      const [org] = await tx.select().from(organizations).where(eq(organizations.id, organizationId));
      const certificate = await this.certificate(tx, organizationId);
      if (!certificate || !isAuthorized(certificate))
        throw new ConsoleNotFoundError('This organization sent no authorization letter');
      const sealed = await this.load(certificate.representativePhotosEncrypted, certificate.representativePhotosKey);
      const photo = sealed
        ? unpackPhotos(this.cipher.openEvidence(sealed, certificate.id)).find((candidate) => candidate.name === side)
        : undefined;
      if (!photo) throw new ConsoleNotFoundError('The representative’s CCCD photos were deleted');
      await recordAudit(tx, {
        organizationId,
        action: 'platform.verification_photo.read',
        targetType: 'organization_registration_certificate',
        targetId: certificate.id,
        changes: { photo: `representative-${side}` },
      });
      await this.alerts.noteRead(tx, {
        actorId: adminId,
        organizationId,
        file: 'photo',
        inReview: await this.needsReview(tx, org),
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
    const removed: (string | null)[] = [];
    const result = await this.db.transaction(async (tx) => {
      await requireSystemAdmin(tx, adminId);
      const [org] = await tx.select().from(organizations).where(eq(organizations.id, organizationId)).for('update');
      if (!org) throw new ConsoleNotFoundError('Organization not found');
      // A verified company's next letter: approving it moves `authorizedUntil`, rejecting it leaves the
      // current one in force (the company stays verified until then).
      const renewing = !!(await this.renewal(tx, org));
      if (org.verificationStatus !== 'IN_REVIEW' && !renewing)
        throw new ConsoleConflictError('This organization’s verification is not waiting for review');
      const [attempt] = await tx
        .select({ id: organizationVerifications.id })
        .from(organizationVerifications)
        .where(eq(organizationVerifications.organizationId, organizationId))
        .orderBy(desc(organizationVerifications.createdAt))
        .limit(1);
      // Its authorization lapsed while the next letter waited (`expireAuthorizations`): a rejection sets it
      // back to NOT_VERIFIED, so the Owner can send another, as a company that sent none can.
      const lapsedRenewal =
        org.verificationStatus === 'IN_REVIEW' &&
        !!org.authorizedUntil &&
        org.authorizedUntil.getTime() <= now.getTime();
      const status =
        approve || renewing ? ('VERIFIED' as const) : lapsedRenewal ? ('NOT_VERIFIED' as const) : ('REJECTED' as const);
      // Verified through an authorization letter: until the letter expires.
      const certificateInForce = org.organizationType === 'COMPANY' ? await this.certificate(tx, organizationId) : null;
      const until =
        approve && certificateInForce?.status === 'PENDING' && certificateInForce.authorizationExpiresOn
          ? authorizedUntil(certificateInForce.authorizationExpiresOn)
          : null;
      if (until && until.getTime() <= now.getTime())
        throw new ConsoleConflictError('The authorization letter has expired: reject it and ask for a new one');
      if (approve || !renewing)
        await tx
          .update(organizations)
          .set({ verificationStatus: status, verifiedAt: approve ? now : null, authorizedUntil: until, updatedAt: now })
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
      // A company's certificate is decided with it: accepted, its legal representative is on file.
      const certificate = org.organizationType === 'COMPANY' ? await this.certificate(tx, organizationId) : null;
      if (certificate?.status === 'PENDING') {
        await tx
          .update(organizationRegistrationCertificates)
          .set({ status: approve ? 'ACCEPTED' : 'REJECTED', reviewerId: adminId, reason, decidedAt: now })
          .where(eq(organizationRegistrationCertificates.id, certificate.id));
        if (approve) {
          const nationalId = this.cipher.decrypt(certificate.representativeNationalIdEncrypted, organizationId);
          await this.fileRepresentative(tx, org, certificate, nationalId, now);
          // The certificate it replaces (and its letter) is not in force any more: its files go at once.
          const replaced = await tx
            .update(organizationRegistrationCertificates)
            .set({ status: 'REPLACED', ...certificateFilesGone(now) })
            .where(
              and(
                eq(organizationRegistrationCertificates.organizationId, organizationId),
                eq(organizationRegistrationCertificates.status, 'ACCEPTED'),
                ne(organizationRegistrationCertificates.id, certificate.id),
              ),
            )
            .returning({ id: organizationRegistrationCertificates.id });
          // Keys from the ids: the update cleared the columns, and `returning` gives the new row.
          removed.push(
            ...replaced.flatMap((row) => [
              certificateKey(row.id),
              authorizationKey(row.id),
              representativePhotosKey(row.id),
            ]),
          );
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
          ...(renewing ? { renewal: approve ? 'ACCEPTED' : 'REJECTED' } : {}),
          ...(until ? { authorizedUntil: until.toISOString() } : {}),
        },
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
    await this.discard(removed);
    return result;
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
      .select({
        id: c.id,
        status: c.status,
        fileKey: c.fileKey,
        authorizationFileKey: c.authorizationFileKey,
        representativePhotosKey: c.representativePhotosKey,
      })
      .from(c)
      .where(
        and(
          isNull(c.fileDeletedAt),
          or(
            isNotNull(c.fileEncrypted),
            isNotNull(c.fileKey),
            isNotNull(c.authorizationFileEncrypted),
            isNotNull(c.authorizationFileKey),
            isNotNull(c.representativePhotosEncrypted),
            isNotNull(c.representativePhotosKey),
          ),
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
              // A verified company's PENDING one is its next letter, waiting for review.
              sql`not exists (select 1 from ${organizations} where ${organizations.id} = ${c.organizationId} and ${organizations.verificationStatus} in ('IN_REVIEW', 'VERIFIED'))`,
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
    await this.discard(expired.flatMap(certificateFileKeys));
    return expired.length;
  }

  /**
   * Companies verified through an authorization letter that expired: back to `NOT_VERIFIED`, so the
   * console asks the Owner for a new letter (`VERIFICATION_REQUIRED`), or to `IN_REVIEW` when the
   * next letter is already waiting for a System Admin. Audited per organization. Returns how many.
   */
  async expireAuthorizations(now: Date): Promise<number> {
    return this.db.transaction(async (tx) => {
      const pendingLetter = sql`exists (select 1 from organization_registration_certificates c
        where c.organization_id = ${organizations.id} and c.status = 'PENDING')`;
      const lapsed = and(
        eq(organizations.verificationStatus, 'VERIFIED'),
        isNotNull(organizations.authorizedUntil),
        lt(organizations.authorizedUntil, now),
      );
      // `authorized_until` stays (in the past): it tells `review` this company renewed on time, so
      // rejecting the letter sets it back to NOT_VERIFIED, as for a company that sent none, not REJECTED.
      const toReview = await tx
        .update(organizations)
        .set({ verificationStatus: 'IN_REVIEW', verifiedAt: null, updatedAt: now })
        .where(and(lapsed, pendingLetter))
        .returning({ id: organizations.id });
      const expired = await tx
        .update(organizations)
        .set({ verificationStatus: 'NOT_VERIFIED', verifiedAt: null, authorizedUntil: null, updatedAt: now })
        .where(lapsed)
        .returning({ id: organizations.id });
      for (const [rows, verificationStatus] of [
        [toReview, 'IN_REVIEW'],
        [expired, 'NOT_VERIFIED'],
      ] as const)
        for (const { id } of rows)
          await recordAudit(tx, {
            organizationId: id,
            action: 'organization.authorization_expired',
            targetType: 'organization',
            targetId: id,
            changes: { verificationStatus },
          });
      return toReview.length + expired.length;
    });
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
