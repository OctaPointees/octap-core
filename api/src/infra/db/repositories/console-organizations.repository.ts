import { renameSlug, takenSlugs } from './organization-slugs.repository.js';
import { ekycConfigured } from '#infra/clients/ekyc/ekyc.client.js';
import { Inject, Injectable } from '@nestjs/common';
import { createHash, randomUUID } from 'node:crypto';
import { and, count, eq, gt, inArray, lte, desc, ne, or, sql } from 'drizzle-orm';
import { recordAudit, recordChangeRequestAudit, type AuditRecord } from './audit.repository.js';
import { withTenant } from '../rls.js';
import {
  dropUnsentInvitationEmails,
  OutboundEmailsRepository,
  queueEmail,
  type NewOutboundEmail,
} from './outbound-emails.repository.js';
import {
  SLUG_CHANGES_PER_WINDOW,
  SLUG_CHANGE_WINDOW_DAYS,
  type ConsoleIdentity,
  type ConsoleSetupSummary,
  type OrganizationApplicationInput,
  type OrganizationProfileInput,
  type OrganizationSettingsInput,
  type SignInProfileField,
  type OrganizationSlugChange,
  type McpPersonAccess,
  type PriorRejection,
} from '@octap/contracts';
import { DRIZZLE_DB, type DrizzleDb } from '../postgres.provider.js';
import {
  invitations,
  organizationChangeRequests,
  organizationMemberships,
  systemUsers,
} from '../schema/auth.schema.js';
import {
  organizations,
  apiCredentials,
  organizationIdentityDetails,
  organizationSlugHistory,
} from '../schema/organizations.schema.js';
import { OrganizationIdentityCipher } from '../organization-identity.cipher.js';
import { programs } from '../schema/programs.schema.js';
import { programTermsOf } from './organizations.repository.js';

import {
  ConsoleAccessError,
  ConsoleConflictError,
  ConsoleEmailCodeRequiredError,
  ConsoleGoneError,
  ConsoleNotFoundError,
  ConsolePhoneRequiredError,
  ConsoleValidationError,
  requireSystemAdmin,
  withInitialOwners,
} from './console-access.js';
import { grantTrialLicense } from './licenses.repository.js';
import { readSetupSummary } from './setup-summary.js';
import { requireLicenseCapacity, requireLicenseFeature } from './license-enforcement.js';
import { pendingPointValueText } from './program-rule-changes.js';
import {
  applicationReady,
  identityPhotosKept,
  organizationsOfAccount,
  requireApplicantAllowed,
  requireApplicantReady,
  requireClaimsFreeToVerify,
  requireNationalIdFree,
  requireTaxIdFree,
} from './onboarding-rules.js';
import { SYSTEM_ACTOR } from '#observability/request-context.js';
import { organizationRegistrationCertificates, organizationVerifications } from '../schema/organizations.schema.js';
export {
  ConsoleAccessError,
  ConsoleConflictError,
  ConsoleEmailCodeRequiredError,
  ConsoleGoneError,
  ConsoleNotFoundError,
  ConsolePhoneRequiredError,
  ConsoleValidationError,
} from './console-access.js';
type Tx = Parameters<Parameters<DrizzleDb['transaction']>[0]>[0];

/** Refuses with 402 when the license's team (ACTIVE Owners and Business Developers) is full. */
const requireTeamPlace = (tx: Tx, organizationId: string) =>
  requireLicenseCapacity(tx, organizationId, 'teamMembers', async () => {
    const [{ team }] = await tx
      .select({ team: count() })
      .from(organizationMemberships)
      .where(
        and(
          eq(organizationMemberships.organizationId, organizationId),
          eq(organizationMemberships.status, 'ACTIVE'),
          inArray(organizationMemberships.role, ['OWNER', 'BUSINESS_DEVELOPER']),
        ),
      );
    return team;
  });
/** One change to a team member: suspend or restore them, or set their role. */
export type StaffChange = { status: 'ACTIVE' | 'SUSPENDED' } | { role: 'OWNER' | 'BUSINESS_DEVELOPER' };
/** What an invitation email says, from the invitation it was made for. */
export interface InvitationEmailContext {
  invitationId: string;
  organizationId: string;
  organizationName: string;
  inviterName: string;
  /** The role the invitee joins with. */
  role: 'OWNER' | 'BUSINESS_DEVELOPER';
  expiresAt: Date;
}
/** Makes the queued email for an invitation; null sends none (email isn't set up). */
export type ComposeInvitationEmail = ((context: InvitationEmailContext) => NewOutboundEmail) | null;

/** What the applicant's email says once a System Admin decided their application. */
export interface ApplicationEmailContext {
  to: string;
  applicantName: string | null;
  organizationId: string;
  organizationName: string;
  approved: boolean;
}

const hashToken = (token: string) => `sha256:${createHash('sha256').update(token).digest('hex')}`;
function requestedSlug(payload: unknown, fallback: string) {
  const saved =
    payload && typeof payload === 'object' ? (payload as { requestedSlug?: unknown }).requestedSlug : undefined;
  return typeof saved === 'string' && /^[a-z0-9][a-z0-9-]{1,46}[a-z0-9]$/.test(saved) ? saved : fallback;
}
/** The account an application is for: its initial Owner, or whoever sent it. */
const applicantKey = sql<string>`coalesce(${organizationChangeRequests.payload} ->> 'initialOwnerId', ${organizationChangeRequests.requestedById}::text)`;

/** How many earlier rejections an application carries, newest first. */
const PRIOR_REJECTIONS = 10;

/**
 * For each application, the applications sent before it with the same CCCD (its HMAC lookup, never
 * decrypted) or tax ID that a System Admin rejected (decided 2026-12-21): a rejected organization
 * keeps both on file, though it holds neither. Nothing for one whose CCCD and tax ID are new.
 */
export async function priorRejectionsOf(tx: DrizzleDb, requestIds: string[]): Promise<Map<string, PriorRejection[]>> {
  const byRequest = new Map<string, PriorRejection[]>(requestIds.map((id) => [id, []]));
  if (requestIds.length === 0) return byRequest;
  const rows = await tx.execute<{
    for_id: string;
    request_id: string;
    organization_id: string;
    organization_name: string;
    rejected_at: string | Date | null;
    reason: string | null;
    by_national_id: boolean;
    by_tax_id: boolean;
  }>(sql`
    with matched as (
      select a.id as for_id, r.id as request_id, o2.id as organization_id, o2.name as organization_name,
        r.reviewed_at, r.created_at, r.reason,
        -- The person: a household's CCCD on file, and the applicant's own verified CCCD (a company
        -- keeps none, so a person refused for one company is found again behind another tax ID).
        array_remove(array[d1.national_id_lookup, u1.identity_national_id_lookup], null)
          && array_remove(array[d2.national_id_lookup, u2.identity_national_id_lookup], null) as by_national_id,
        coalesce(o1.tax_id = o2.tax_id, false) as by_tax_id
      from organization_change_requests a
      join organizations o1 on o1.id = a.organization_id
      left join organization_identity_details d1 on d1.organization_id = o1.id
      left join system_users u1
        on u1.id::text = coalesce(a.payload ->> 'initialOwnerId', a.requested_by_id::text)
      join organization_change_requests r
        on r.request_type = 'CREATE_ORGANIZATION' and r.status = 'REJECTED'
        and r.id <> a.id and r.created_at < a.created_at
      join organizations o2 on o2.id = r.organization_id and o2.id <> o1.id
      left join organization_identity_details d2 on d2.organization_id = o2.id
      left join system_users u2
        on u2.id::text = coalesce(r.payload ->> 'initialOwnerId', r.requested_by_id::text)
      where a.id in (${sql.join(
        requestIds.map((id) => sql`${id}::uuid`),
        sql`, `,
      )})
    )
    select for_id, request_id, organization_id, organization_name, reviewed_at as rejected_at, reason,
      by_national_id, by_tax_id
    from matched
    where by_national_id or by_tax_id
    order by reviewed_at desc nulls last, created_at desc
  `);
  for (const row of rows) {
    const list = byRequest.get(row.for_id)!;
    if (list.length >= PRIOR_REJECTIONS) continue;
    list.push({
      requestId: row.request_id,
      organizationId: row.organization_id,
      organizationName: row.organization_name,
      rejectedAt: row.rejected_at ? new Date(row.rejected_at).toISOString() : null,
      reason: row.reason,
      matchedBy: [
        ...(row.by_national_id ? (['NATIONAL_ID'] as const) : []),
        ...(row.by_tax_id ? (['TAX_ID'] as const) : []),
      ],
    });
  }
  return byRequest;
}

const applicationFields = {
  requestedById: organizationChangeRequests.requestedById,
  id: organizationChangeRequests.id,
  organizationId: organizations.id,
  name: organizations.name,
  slug: organizations.slug,
  payload: organizationChangeRequests.payload,
  status: organizationChangeRequests.status,
  reason: organizationChangeRequests.reason,
  createdAt: organizationChangeRequests.createdAt,
  applicantEmail: systemUsers.email,
  organizationType: organizations.organizationType,
  representativeName: organizations.representativeName,
  legalName: organizations.legalName,
  taxId: organizations.taxId,
  nationalIdLast4: organizationIdentityDetails.nationalIdLast4,
  verificationStatus: organizations.verificationStatus,
  termsUrl: organizations.termsUrl,
  description: organizations.description,
  address: organizations.address,
  website: organizations.website,
};

/** An organization's MCP settings (OCT-437). */
export interface McpSettingsRow {
  enabled: boolean;
  writesEnabled: boolean;
}

/** The organization's MCP settings and one person's own access there (OCT-437). */
export interface McpAccessRow extends McpSettingsRow {
  person: McpPersonAccess;
}

/** A team member who could use MCP, for the Owner's People list (OCT-437). */
export interface McpPersonRow {
  userId: string;
  label: string;
  role: 'OWNER' | 'BUSINESS_DEVELOPER';
  access: McpPersonAccess;
}

const MCP_ROLES: Array<'OWNER' | 'BUSINESS_DEVELOPER'> = ['OWNER', 'BUSINESS_DEVELOPER'];

type ChangeRequest = typeof organizationChangeRequests.$inferSelect;
type Organization = typeof organizations.$inferSelect;

/**
 * Decides a PENDING `CREATE_ORGANIZATION` request on the caller's transaction, with both rows locked
 * by the caller: approval activates the organization, makes the applicant its Owner and starts the
 * trial; rejection archives it, frees its slug and drops the photos kept for an eKYC review.
 * `reviewerId` is the System Admin, or null when eKYC approved it.
 */
export async function settleApplication(
  tx: Tx,
  request: ChangeRequest,
  org: Organization,
  approve: boolean,
  reviewerId: string | null,
  reason: string | null,
) {
  // An application whose tax ID or CCCD another account's verified organization holds is not
  // approved: the System Admin rejects it (B1, no squatting).
  if (approve) await requireClaimsFreeToVerify(tx, org.id);
  await tx
    .update(organizations)
    .set({
      status: approve ? 'ACTIVE' : 'ARCHIVED',
      // A rejected application's eKYC review is decided with it: it leaves the review queue.
      ...(!approve ? { slug: `rejected-${randomUUID()}` } : {}),
      ...(!approve && org.verificationStatus === 'IN_REVIEW' ? { verificationStatus: 'REJECTED' as const } : {}),
      updatedAt: new Date(),
    })
    .where(eq(organizations.id, org.id));
  if (approve) {
    const initialOwnerId = (request.payload as { initialOwnerId?: string }).initialOwnerId ?? request.requestedById;
    const owner = await tx.query.systemUsers.findFirst({ where: eq(systemUsers.id, initialOwnerId) });
    if (!owner?.googleSubject) throw new ConsoleConflictError('Initial Owner must have a verified Google account');
    await tx
      .insert(organizationMemberships)
      .values({ organizationId: org.id, systemUserId: initialOwnerId, role: 'OWNER' });
    // The founder: the only Owner who may change another Owner's access.
    await tx.update(organizations).set({ foundingOwnerId: initialOwnerId }).where(eq(organizations.id, org.id));
    // An approved organization starts on the trial (OCT-329).
    await grantTrialLicense(tx, org.id);
  }
  // A rejected organization's eKYC review has nothing left to decide; its passed check's photos stay
  // their `VERIFICATION_EVIDENCE_RETENTION_DAYS`. An approved one's stays open (one waiting for a
  // System Admin is approved with it first: `approveApplicationInReview`).
  if (!approve) {
    // Its certificate is decided with it, so the retention sweep deletes the file in time.
    await tx
      .update(organizationRegistrationCertificates)
      .set({
        status: 'REJECTED',
        reviewerId: reviewerId,
        reason: reason ?? 'The application was rejected',
        decidedAt: new Date(),
      })
      .where(
        and(
          eq(organizationRegistrationCertificates.organizationId, org.id),
          eq(organizationRegistrationCertificates.status, 'PENDING'),
        ),
      );
  }
  await tx
    .update(organizationChangeRequests)
    .set({
      status: approve ? 'APPROVED' : 'REJECTED',
      reviewedById: reviewerId,
      payload: {
        ...(request.payload as Record<string, unknown>),
        requestedSlug: requestedSlug(request.payload, org.slug),
      },
      reviewedAt: new Date(),
      reason,
      updatedAt: new Date(),
    })
    .where(eq(organizationChangeRequests.id, request.id));
  await recordChangeRequestAudit(tx, {
    organizationId: org.id,
    changeRequestId: request.id,
    requestType: 'CREATE_ORGANIZATION',
    outcome: approve ? 'approved' : 'rejected',
    reason,
    ...(reviewerId === null ? { actor: SYSTEM_ACTOR } : {}),
  });
}

/**
 * Of these organizations, those whose application can no longer be changed by its applicant
 * (decided 2026-12-21): a passed eKYC try, or a business registration certificate sent. Its details
 * are what was verified from then on.
 */
async function lockedApplications(tx: Tx, organizationIds: string[]): Promise<Set<string>> {
  if (organizationIds.length === 0) return new Set();
  const passed = await tx
    .selectDistinct({ id: organizationVerifications.organizationId })
    .from(organizationVerifications)
    .where(
      and(
        inArray(organizationVerifications.organizationId, organizationIds),
        eq(organizationVerifications.outcome, 'PASSED'),
      ),
    );
  const sent = await tx
    .selectDistinct({ id: organizationRegistrationCertificates.organizationId })
    .from(organizationRegistrationCertificates)
    .where(inArray(organizationRegistrationCertificates.organizationId, organizationIds));
  return new Set([...passed, ...sent].map((row) => row.id));
}

@Injectable()
export class ConsoleOrganizationsRepository {
  constructor(
    @Inject(DRIZZLE_DB) private readonly db: DrizzleDb,
    private readonly identityCipher: OrganizationIdentityCipher,
    private readonly outbound: OutboundEmailsRepository,
  ) {}

  /** Privileged workflows deliberately use the server connection, with actor checks inside each transaction. */
  private async member(
    tx: Tx,
    userId: string,
    organizationId: string,
    ownerOnly = false,
    mutating = true,
    archivedToo = false,
  ) {
    const lock = mutating ? 'update' : 'share';
    const [org] = await tx.select().from(organizations).where(eq(organizations.id, organizationId)).for(lock);
    const [membership] = await tx
      .select()
      .from(organizationMemberships)
      .where(
        and(
          eq(organizationMemberships.organizationId, organizationId),
          eq(organizationMemberships.systemUserId, userId),
          eq(organizationMemberships.status, 'ACTIVE'),
          inArray(organizationMemberships.role, ownerOnly ? ['OWNER'] : ['OWNER', 'BUSINESS_DEVELOPER']),
        ),
      )
      .for(lock);
    const open = org?.status === 'ACTIVE' || (archivedToo && org?.status === 'ARCHIVED');
    if (!open || !membership) throw new ConsoleAccessError();
    return { org, membership };
  }
  private admin = requireSystemAdmin;

  /** The account with this email (any case), or null when there is none. */
  private async accountByEmail(tx: Tx, email: string): Promise<string | null> {
    const [user] = await tx
      .select({ id: systemUsers.id })
      .from(systemUsers)
      .where(sql`lower(${systemUsers.email}) = lower(${email.trim()})`);
    return user?.id ?? null;
  }
  /**
   * The Enterprise plan is for companies OctaP verified (eKYC). Throws `ConsoleConflictError` otherwise.
   * On the caller's transaction, after its access check.
   */
  async requireVerifiedCompany(tx: Tx, organizationId: string): Promise<void> {
    const [org] = await tx
      .select({ type: organizations.organizationType, verification: organizations.verificationStatus })
      .from(organizations)
      .where(eq(organizations.id, organizationId));
    if (org?.type !== 'COMPANY' || org.verification !== 'VERIFIED')
      throw new ConsoleConflictError('The Enterprise plan is for verified companies: verify the organization first');
  }
  /**
   * Before `apply` fetches the website and terms pages: the account may apply at all (a verified
   * phone unless a System Admin applies for them, room under its limit). `apply` checks it again.
   */
  async requireApplicantReady(userId: string, requirePhone: boolean): Promise<void> {
    await this.db.transaction(async (tx) => {
      await requireApplicantReady(tx, userId, requirePhone, false);
    });
  }
  /**
   * The application form's early check: a tax ID or CCCD no other account has, and a household CCCD
   * that is the person's own once their identity is verified. Applying checks the same again.
   */
  async requireIdentifiersFree(userId: string, input: { taxId?: string; nationalId?: string }): Promise<void> {
    await this.db.transaction(async (tx) => {
      // Only an account with room under its limit compares identifiers. Not its phone or name yet:
      // the application form asks those after this step, and applying requires them.
      const own = await requireApplicantReady(tx, userId, false, false);
      if (input.taxId) await requireTaxIdFree(tx, own, input.taxId);
      if (!input.nationalId) return;
      const [person] = await tx
        .select({ encrypted: systemUsers.identityNationalIdEncrypted })
        .from(systemUsers)
        .where(eq(systemUsers.id, userId));
      if (person?.encrypted && this.identityCipher.decrypt(person.encrypted, userId) !== input.nationalId)
        throw new ConsoleConflictError(
          'A household business is verified by its owner: use your own CCCD, the one your identity was verified with',
        );
      await requireNationalIdFree(tx, own, [userId], this.identityCipher.lookup(input.nationalId));
    });
  }

  async apply(userId: string, input: OrganizationApplicationInput, adminActorId?: string) {
    return this.db.transaction(async (tx) => {
      // A slug still redirecting for a renamed organization is taken too (OCT-367); the unique slug
      // below only covers current ones.
      if ((await takenSlugs(tx, [input.slug])).size)
        throw new ConsoleConflictError('That organization slug is already reserved');
      if (adminActorId) {
        await this.admin(tx, adminActorId);
        const owner = await tx.query.systemUsers.findFirst({ where: eq(systemUsers.id, userId) });
        if (!owner?.googleSubject) throw new ConsoleValidationError('Initial Owner must first sign in with Google');
      }
      const { nationalId: typedNationalId, ...publicDetails } = input;
      // The account holder is who eKYC checks: a household's owner, a company's legal representative.
      // Once eKYC proved who they are, their identity verifies this organization too.
      const [person] = await tx
        .select({
          fullName: systemUsers.fullName,
          identityVerifiedAt: systemUsers.identityVerifiedAt,
          identityFullName: systemUsers.identityFullName,
          identityNationalIdEncrypted: systemUsers.identityNationalIdEncrypted,
        })
        .from(systemUsers)
        .where(eq(systemUsers.id, userId));
      const ownNationalId =
        person?.identityVerifiedAt && person.identityNationalIdEncrypted
          ? this.identityCipher.decrypt(person.identityNationalIdEncrypted, userId)
          : null;
      const household = input.organizationType === 'INDIVIDUAL_HOUSEHOLD';
      let nationalId = typedNationalId;
      if (household && ownNationalId) {
        if (nationalId && nationalId !== ownNationalId)
          throw new ConsoleConflictError(
            'A household business is verified by its owner: use your own CCCD, the one your identity was verified with',
          );
        nationalId = ownNationalId;
      }
      if (household && !nationalId) throw new ConsoleValidationError('The owner’s CCCD is required: 12 digits');
      // A company's representative is who its certificate names, on file once checked; until then the
      // verified name of the account holder, never their Google name.
      const representativeName =
        (ownNationalId ? person?.identityFullName : null) ?? (household ? publicDetails.representativeName : null);
      // A System Admin applying for someone skips the phone: it is the person's own step.
      await requireApplicantAllowed(
        tx,
        userId,
        { taxId: input.taxId, nationalIdLookup: nationalId ? this.identityCipher.lookup(nationalId) : null },
        !adminActorId,
      );
      const [org] = await tx
        .insert(organizations)
        .values({ ...publicDetails, representativeName, status: 'PENDING_APPROVAL' })
        .onConflictDoNothing()
        .returning();
      if (!org) throw new ConsoleConflictError('That organization slug is already reserved');
      // A household's CCCD is its owner's; a company keeps its representative's, once proven.
      // A company's legal representative goes on file from its certificate, once a System Admin accepts it.
      if (household && nationalId) await this.saveNationalId(tx, org.id, nationalId);
      const [request] = await tx
        .insert(organizationChangeRequests)
        .values({
          organizationId: org.id,
          requestedById: adminActorId ?? userId,
          requestType: 'CREATE_ORGANIZATION',
          payload: { initialOwnerId: userId, requestedSlug: input.slug },
        })
        .returning();
      await recordChangeRequestAudit(tx, {
        organizationId: org.id,
        changeRequestId: request.id,
        requestType: 'CREATE_ORGANIZATION',
        outcome: 'proposed',
        reason: null,
      });
      // A verified owner's household is verified at once, while the photos of their passed try are
      // kept for the System Admin (rule 3, 2026-12-21); past that, they verify it with eKYC again. Its
      // application waits for a System Admin either way; a company waits for its certificate.
      if (!ownNationalId || !household || !(await identityPhotosKept(tx, userId)))
        return { id: request.id, organizationId: org.id, verificationStatus: org.verificationStatus };
      const now = new Date();
      await tx
        .update(organizations)
        .set({ verificationStatus: 'VERIFIED', verifiedAt: now, updatedAt: now })
        .where(eq(organizations.id, org.id));
      await recordAudit(tx, {
        organizationId: org.id,
        action: 'organization.verified_by_owner_identity',
        targetType: 'organization',
        targetId: org.id,
        changes: { verificationStatus: 'VERIFIED' },
      });
      return { id: request.id, organizationId: org.id, verificationStatus: 'VERIFIED' as const };
    });
  }
  /**
   * The applicant's own waiting application, locked, with its organization: one they applied for
   * themselves (`ConsoleNotFoundError` otherwise), still `PENDING` (`ConsoleConflictError`).
   */
  private async ownWaitingApplication(tx: Tx, userId: string, requestId: string) {
    const [row] = await tx
      .select({ request: organizationChangeRequests, org: organizations })
      .from(organizationChangeRequests)
      .innerJoin(organizations, eq(organizations.id, organizationChangeRequests.organizationId))
      .where(
        and(
          eq(organizationChangeRequests.id, requestId),
          eq(organizationChangeRequests.requestType, 'CREATE_ORGANIZATION'),
          eq(organizationChangeRequests.requestedById, userId),
          sql`${applicantKey} = ${userId}`,
        ),
      )
      .for('update');
    if (!row) throw new ConsoleNotFoundError('Application not found');
    if (row.request.status !== 'PENDING') throw new ConsoleConflictError('This application was already decided');
    return row;
  }
  /**
   * The applicant changes their waiting application in place (decided 2026-12-21): same request,
   * same organization, so its slug, its place under the limit and its failed eKYC tries stay. Every
   * detail but its type, checked like a new application; a household's CCCD kept when none is sent.
   * Refused once its eKYC passed or a certificate was sent: from then on its details are what was
   * verified. Not audited (decided 2026-12-21): before a decision nothing is OctaP's yet, and keeping
   * an earlier CCCD typed would keep a number that may not even be the person's.
   */
  async editApplication(userId: string, requestId: string, input: OrganizationApplicationInput) {
    return this.db.transaction(async (tx) => {
      const { request, org } = await this.ownWaitingApplication(tx, userId, requestId);
      if (org.status !== 'PENDING_APPROVAL' || org.verificationStatus !== 'NOT_VERIFIED')
        throw new ConsoleConflictError('Your identity check has passed: this application can no longer be changed');
      if ((await lockedApplications(tx, [org.id])).size)
        throw new ConsoleConflictError('Your identity check has passed: this application can no longer be changed');
      if (input.organizationType !== org.organizationType)
        throw new ConsoleValidationError(
          'The organization type cannot be changed: withdraw this application and send a new one',
        );
      if (input.slug !== org.slug && (await takenSlugs(tx, [input.slug], org.id)).size)
        throw new ConsoleConflictError('That organization slug is already reserved');
      const own = [...(await organizationsOfAccount(tx, userId)), org.id];
      const household = input.organizationType === 'INDIVIDUAL_HOUSEHOLD';
      if (input.taxId && input.taxId !== org.taxId) await requireTaxIdFree(tx, own, input.taxId);
      if (household && input.nationalId) {
        const [person] = await tx
          .select({ encrypted: systemUsers.identityNationalIdEncrypted })
          .from(systemUsers)
          .where(eq(systemUsers.id, userId));
        if (person?.encrypted && this.identityCipher.decrypt(person.encrypted, userId) !== input.nationalId)
          throw new ConsoleConflictError(
            'A household business is verified by its owner: use your own CCCD, the one your identity was verified with',
          );
        await requireNationalIdFree(tx, own, [userId], this.identityCipher.lookup(input.nationalId));
      }
      const now = new Date();
      const [updated] = await tx
        .update(organizations)
        .set({
          name: input.name,
          slug: input.slug,
          termsUrl: input.termsUrl,
          description: input.description,
          website: input.website,
          legalName: input.legalName ?? null,
          taxId: household ? null : (input.taxId ?? null),
          address: input.address ?? null,
          ...(household ? { representativeName: input.representativeName ?? org.representativeName } : {}),
          updatedAt: now,
        })
        .where(eq(organizations.id, org.id))
        .returning({ verificationStatus: organizations.verificationStatus })
        .catch((error: unknown) => {
          // Taken between the check and the write.
          if ((error as { code?: string }).code === '23505')
            throw new ConsoleConflictError('That organization slug is already reserved');
          throw error;
        });
      if (household && input.nationalId) await this.saveNationalId(tx, org.id, input.nationalId);
      await tx
        .update(organizationChangeRequests)
        .set({ payload: { ...(request.payload as Record<string, unknown>), requestedSlug: input.slug } })
        .where(eq(organizationChangeRequests.id, request.id));
      return {
        id: request.id,
        organizationId: org.id,
        verificationStatus: updated.verificationStatus as 'NOT_VERIFIED',
      };
    });
  }
  /**
   * The applicant withdraws their waiting application (decided 2026-12-21): it is `CANCELLED`, its
   * organization archived under a placeholder slug, so the slug and its place under the limit are
   * free again. A certificate waiting for a System Admin is closed with it, so the retention sweep
   * deletes the file in time. Its failed eKYC tries still count for the person
   * (`OrganizationVerificationsRepository`): withdrawing doesn't start the tries over.
   */
  async withdrawApplication(userId: string, requestId: string) {
    return this.db.transaction(async (tx) => {
      const { request, org } = await this.ownWaitingApplication(tx, userId, requestId);
      const now = new Date();
      await tx
        .update(organizations)
        .set({ status: 'ARCHIVED', slug: `withdrawn-${randomUUID()}`, updatedAt: now })
        .where(eq(organizations.id, org.id));
      await tx
        .update(organizationRegistrationCertificates)
        .set({ status: 'REJECTED', reason: 'The application was withdrawn', decidedAt: now })
        .where(
          and(
            eq(organizationRegistrationCertificates.organizationId, org.id),
            eq(organizationRegistrationCertificates.status, 'PENDING'),
          ),
        );
      await tx
        .update(organizationChangeRequests)
        .set({
          status: 'CANCELLED',
          reviewedAt: now,
          updatedAt: now,
          payload: {
            ...(request.payload as Record<string, unknown>),
            requestedSlug: requestedSlug(request.payload, org.slug),
            cancelReason: 'Withdrawn by the applicant',
          },
        })
        .where(eq(organizationChangeRequests.id, request.id));
      await recordChangeRequestAudit(tx, {
        organizationId: org.id,
        changeRequestId: request.id,
        requestType: 'CREATE_ORGANIZATION',
        outcome: 'withdrawn',
        reason: null,
      });
      return { id: request.id, organizationId: org.id, status: 'CANCELLED' as const };
    });
  }
  /**
   * A System Admin's platform read (OCT-352): one transaction on the connection's own role, after
   * checking the role. With `organizationId`, that organization must exist, in any status (a System
   * Admin also looks at suspended ones), and reads of it still go through `withTenant`. Without,
   * `action` reads across organizations. Throws `ConsoleAccessError` or `ConsoleNotFoundError`.
   */
  async withPlatformAdmin<T>(userId: string, organizationId: string | null, action: (tx: Tx) => Promise<T>) {
    return this.db.transaction(async (tx) => {
      await this.admin(tx, userId);
      if (organizationId) {
        const [org] = await tx
          .select({ id: organizations.id })
          .from(organizations)
          .where(eq(organizations.id, organizationId));
        if (!org) throw new ConsoleNotFoundError('Organization not found');
      }
      return action(tx);
    });
  }
  async withAccess<T>(userId: string, organizationId: string, mutating: boolean, action: (tx: Tx) => Promise<T>) {
    return this.db.transaction(async (tx) => {
      await this.member(tx, userId, organizationId, mutating, mutating);
      return action(tx);
    });
  }
  /**
   * Active Owner of an ACTIVE organization, holding the organization and membership rows FOR SHARE
   * until `action` commits: the Owner cannot be removed, nor the organization suspended, in between.
   * FOR SHARE, not FOR UPDATE, so `action` may lock a voucher afterwards. A claim locks the voucher
   * first and the organization FOR SHARE second; an update lock here would deadlock with it.
   */
  async withOwnerAccess<T>(userId: string, organizationId: string, action: (tx: Tx) => Promise<T>) {
    return this.db.transaction(async (tx) => {
      await this.member(tx, userId, organizationId, true, false);
      return action(tx);
    });
  }
  /**
   * `withOwnerAccess`, also for an organization that closed (#19, `ARCHIVED`): its Owners keep reading
   * its sealed records (list, check, export) and nothing else, so only those reads use it.
   */
  async withSealedRecordsAccess<T>(userId: string, organizationId: string, action: (tx: Tx) => Promise<T>) {
    return this.db.transaction(async (tx) => {
      await this.member(tx, userId, organizationId, true, false, true);
      return action(tx);
    });
  }
  /**
   * `withOwnerAccess`'s check on the caller's own transaction, for a repository that must take its own
   * locks first (see `VoucherRefundPoliciesRepository.publish`). Throws `ConsoleAccessError`.
   */
  async assertOwner(tx: Tx, userId: string, organizationId: string) {
    await this.member(tx, userId, organizationId, true, false);
  }
  /**
   * `withAccess(…, true)`'s locks (the organization and membership rows FOR UPDATE) for an Owner or a
   * Business Developer: a change both may make, such as blocking a member.
   */
  async withEditorWriteAccess<T>(userId: string, organizationId: string, action: (tx: Tx) => Promise<T>) {
    return this.db.transaction(async (tx) => {
      await this.member(tx, userId, organizationId, false, true);
      return action(tx);
    });
  }
  /**
   * Owner or Business Developer, holding the organization and membership rows FOR SHARE until
   * `action` commits, like `withOwnerAccess` and for the same reason: `action` may lock a voucher
   * afterwards. `action` gets the caller's role, for rules that differ between the two.
   */
  async withEditorAccess<T>(
    userId: string,
    organizationId: string,
    action: (tx: Tx, role: 'OWNER' | 'BUSINESS_DEVELOPER') => Promise<T>,
  ) {
    return this.db.transaction(async (tx) => {
      const { membership } = await this.member(tx, userId, organizationId, false, false);
      return action(tx, membership.role as 'OWNER' | 'BUSINESS_DEVELOPER');
    });
  }
  /**
   * Owner or Business Developer, locking the organization and membership rows for update, so `action`
   * commits only while the caller still has access (unlike `withAccess`, whose writes are Owner-only).
   * `action` gets the caller's role, for rules that differ between the two.
   */
  async withDeveloperAccess<T>(
    userId: string,
    organizationId: string,
    action: (tx: Tx, role: 'OWNER' | 'BUSINESS_DEVELOPER') => Promise<T>,
  ) {
    return this.db.transaction(async (tx) => {
      const { membership } = await this.member(tx, userId, organizationId, false, true);
      return action(tx, membership.role as 'OWNER' | 'BUSINESS_DEVELOPER');
    });
  }
  /**
   * Applications: the user's own, or (`platform`) every account's for a System Admin, each with the
   * earlier rejected applications that share its CCCD or tax ID (`priorRejections`), and only one
   * account's when `applicant` (an email) is given.
   */
  async applications(userId: string, platform = false, applicant?: string) {
    return this.db.transaction(async (tx) => {
      if (platform) await this.admin(tx, userId);
      const applicantId = platform && applicant ? await this.accountByEmail(tx, applicant) : undefined;
      if (applicantId === null) return [];
      const rows = await tx
        .select(applicationFields)
        .from(organizationChangeRequests)
        .innerJoin(organizations, eq(organizations.id, organizationChangeRequests.organizationId))
        .innerJoin(systemUsers, eq(systemUsers.id, organizationChangeRequests.requestedById))
        .leftJoin(organizationIdentityDetails, eq(organizationIdentityDetails.organizationId, organizations.id))
        .where(
          and(
            eq(organizationChangeRequests.requestType, 'CREATE_ORGANIZATION'),
            platform ? undefined : eq(organizationChangeRequests.requestedById, userId),
            applicantId
              ? or(sql`${applicantKey} = ${applicantId}`, eq(organizationChangeRequests.requestedById, applicantId))
              : undefined,
            // A System Admin sees a waiting application once eKYC passed; decided ones always. One
            // account's history shows every application, waiting ones too.
            platform && ekycConfigured() && !applicantId
              ? or(ne(organizationChangeRequests.status, 'PENDING'), applicationReady)
              : undefined,
          ),
        )
        .orderBy(desc(organizationChangeRequests.createdAt))
        .limit(100);
      const withOwners = await withInitialOwners(tx, rows);
      const prior = platform
        ? await priorRejectionsOf(
            tx,
            withOwners.map((row) => row.id),
          )
        : null;
      const waiting = withOwners.filter((row) => row.status === 'PENDING' && row.verificationStatus === 'NOT_VERIFIED');
      const locked = platform
        ? null
        : await lockedApplications(
            tx,
            waiting.map((row) => row.organizationId),
          );
      return withOwners.map(({ payload, ...row }) => ({
        ...row,
        ...(prior ? { priorRejections: prior.get(row.id)! } : {}),
        // The applicant's own list: whether they may still change it (`editApplication`).
        ...(locked
          ? {
              editable:
                row.status === 'PENDING' &&
                row.verificationStatus === 'NOT_VERIFIED' &&
                !locked.has(row.organizationId),
            }
          : {}),
        // A rejection's reason is for System Admins; the applicant is told in general words.
        reason: !platform && row.status === 'REJECTED' ? null : row.reason,
        slug: requestedSlug(payload, row.slug),
      }));
    });
  }
  /**
   * Queues the email for a decided application (`compose` builds it) to its initial Owner; returns its
   * id, or null when the request isn't a decided application or the applicant has no email.
   */
  async queueApplicationEmail(
    requestId: string,
    compose: (context: ApplicationEmailContext) => NewOutboundEmail,
  ): Promise<string | null> {
    return this.db.transaction(async (tx) => {
      const [row] = await tx
        .select({
          request: organizationChangeRequests,
          organizationName: organizations.name,
        })
        .from(organizationChangeRequests)
        .innerJoin(organizations, eq(organizations.id, organizationChangeRequests.organizationId))
        .where(
          and(
            eq(organizationChangeRequests.id, requestId),
            eq(organizationChangeRequests.requestType, 'CREATE_ORGANIZATION'),
            inArray(organizationChangeRequests.status, ['APPROVED', 'REJECTED']),
          ),
        );
      if (!row?.request.organizationId) return null;
      const [{ initialOwnerName, initialOwnerEmail }] = await withInitialOwners(tx, [row.request]);
      if (!initialOwnerEmail) return null;
      const email = compose({
        to: initialOwnerEmail,
        applicantName: initialOwnerName,
        organizationId: row.request.organizationId,
        organizationName: row.organizationName,
        approved: row.request.status === 'APPROVED',
      });
      await queueEmail(tx, email);
      return email.id;
    });
  }
  async decide(userId: string, requestId: string, approve: boolean, reason?: string) {
    return this.db.transaction(async (tx) => {
      await this.admin(tx, userId);
      const [request] = await tx
        .select()
        .from(organizationChangeRequests)
        .where(
          and(
            eq(organizationChangeRequests.id, requestId),
            eq(organizationChangeRequests.requestType, 'CREATE_ORGANIZATION'),
          ),
        )
        .for('update');
      if (!request || !request.organizationId) throw new ConsoleNotFoundError();
      if (request.status !== 'PENDING') throw new ConsoleConflictError('This request has already been decided');
      const [org] = await tx
        .select()
        .from(organizations)
        .where(eq(organizations.id, request.organizationId))
        .for('update');
      if (org.status !== 'PENDING_APPROVAL')
        throw new ConsoleConflictError('Organization is no longer pending approval');
      // Only once eKYC passed (decided 2026-12-21): a failed try is the person's to retry, never a
      // System Admin's. Without eKYC set up (local runs) nothing can pass, so it isn't asked.
      if (approve && org.verificationStatus === 'NOT_VERIFIED' && ekycConfigured())
        throw new ConsoleConflictError(
          'This organization’s identity check has not passed yet: it can be approved once the person passes eKYC',
        );
      // Applied while the register was down: its legal name and address must come from it first.
      if (approve && org.organizationType === 'COMPANY' && !org.legalName)
        throw new ConsoleConflictError(
          'This company’s legal name and address are not filled in from the national business register yet: look it up again before approving',
        );
      await settleApplication(tx, request, org, approve, userId, reason ?? null);
      return { organizationId: org.id };
    });
  }
  async organization(userId: string, organizationId: string) {
    return this.db.transaction(async (tx) => {
      const { org, membership } = await this.member(tx, userId, organizationId, false, false);
      const masked =
        membership.role === 'OWNER'
          ? await tx
              .select({ last4: organizationIdentityDetails.nationalIdLast4 })
              .from(organizationIdentityDetails)
              .where(eq(organizationIdentityDetails.organizationId, organizationId))
          : [];
      const program = await tx.query.programs.findFirst({ where: eq(programs.organizationId, organizationId) });
      return {
        id: org.id,
        name: org.name,
        slug: org.slug,
        legalName: org.legalName,
        taxId: org.taxId,
        organizationType: org.organizationType,
        representativeName: org.representativeName,
        logoUrl: org.logoUrl,
        termsUrl: org.termsUrl,
        description: org.description,
        address: org.address,
        website: org.website,
        verificationStatus: org.verificationStatus,
        voucherApprovalRequired: org.voucherApprovalRequired,
        timeZone: org.timeZone,
        currency: org.currency,
        ...(membership.role === 'OWNER' ? { nationalIdLast4: masked[0]?.last4 ?? null } : {}),
        status: org.status,
        persona: membership.role === 'OWNER' ? ('BUSINESS_OWNER' as const) : ('BUSINESS_DEVELOPER' as const),
        program: programTermsOf(
          program ? { ...program, pendingPointValue: await pendingPointValueText(tx, program.organizationId) } : null,
        ),
      };
    });
  }
  private async saveNationalId(tx: Tx, organizationId: string, nationalId: string) {
    const details = {
      nationalIdEncrypted: this.identityCipher.encrypt(nationalId, organizationId),
      nationalIdLast4: nationalId.slice(-4),
      nationalIdLookup: this.identityCipher.lookup(nationalId),
      updatedAt: new Date(),
    };
    await tx
      .insert(organizationIdentityDetails)
      .values({ organizationId, ...details })
      .onConflictDoUpdate({ target: organizationIdentityDetails.organizationId, set: details });
  }
  /**
   * Owner-only display update. `legal` holds any legal fields the caller re-sent: each must equal
   * the stored value (the console form sends the whole profile). A CCCD, a type, or a changed value
   * is refused, because legal details change only through an approved `UPDATE_IDENTITY` request.
   */
  async profile(
    userId: string,
    organizationId: string,
    display: OrganizationProfileInput,
    legal: Record<string, unknown> = {},
  ) {
    return this.db.transaction(async (tx) => {
      const { org } = await this.member(tx, userId, organizationId, true);
      const stored: Record<string, string | null> = {
        legalName: org.legalName,
        taxId: org.taxId,
        representativeName: org.representativeName,
        organizationType: org.organizationType,
      };
      const changed = Object.entries(legal).some(
        ([key, value]) =>
          key === 'nationalId' || !(key in stored) || typeof value !== 'string' || value.trim() !== (stored[key] ?? ''),
      );
      if (changed)
        throw new ConsoleValidationError(
          `Legal details change through a change request: POST /v1/console/organizations/${organizationId}/change-requests with requestType UPDATE_IDENTITY`,
        );
      const fields = (['name', 'logoUrl', 'termsUrl', 'description', 'website'] as const).filter(
        (key) => display[key] !== undefined,
      );
      if (fields.length === 0) return;
      await tx
        .update(organizations)
        .set({ ...Object.fromEntries(fields.map((key) => [key, display[key]])), updatedAt: new Date() })
        .where(eq(organizations.id, organizationId));
      await recordAudit(tx, {
        organizationId,
        action: 'organization.profile_updated',
        targetType: 'organization',
        targetId: organizationId,
        changes: Object.fromEntries(fields.map((key) => [key, { from: org[key], to: display[key] }])),
      });
    });
  }
  /**
   * Owner-only slug change (OCT-367), applied at once with no review. `slug` is normalized and its
   * rules checked already. The organization row is locked, so two changes can't race. Refused when
   * unchanged, taken (another organization's slug, or an old one still redirecting), or past
   * `SLUG_CHANGES_PER_WINDOW` changes in `SLUG_CHANGE_WINDOW_DAYS` days. The old slug redirects for
   * `SLUG_REDIRECT_DAYS` days and stays taken meanwhile.
   */
  async changeSlug(userId: string, organizationId: string, slug: string): Promise<OrganizationSlugChange> {
    return this.db.transaction(async (tx) => {
      const { org } = await this.member(tx, userId, organizationId, true);
      if (slug === org.slug) throw new ConsoleValidationError('The organization already has that slug');
      if ((await takenSlugs(tx, [slug], organizationId)).size)
        throw new ConsoleConflictError('That organization slug is already taken');
      const since = new Date(Date.now() - SLUG_CHANGE_WINDOW_DAYS * 86_400_000);
      const [recent] = await tx
        .select({ n: count() })
        .from(organizationSlugHistory)
        .where(
          and(eq(organizationSlugHistory.organizationId, organizationId), gt(organizationSlugHistory.createdAt, since)),
        );
      if ((recent?.n ?? 0) >= SLUG_CHANGES_PER_WINDOW)
        throw new ConsoleConflictError(
          `The slug can change at most ${SLUG_CHANGES_PER_WINDOW} times in ${SLUG_CHANGE_WINDOW_DAYS} days`,
        );
      const { redirectUntil } = await renameSlug(tx, { organizationId, oldSlug: org.slug, newSlug: slug });
      await recordAudit(tx, {
        organizationId,
        action: 'organization.slug_changed',
        targetType: 'organization',
        targetId: organizationId,
        changes: { from: org.slug, to: slug, redirectUntil: redirectUntil.toISOString() },
      });
      return { slug, previousSlug: org.slug, redirectUntil: redirectUntil.toISOString() };
    });
  }
  /**
   * Owner-only. The organization row is locked for update, so a voucher write in progress (which
   * reads the setting FOR SHARE) finishes under the old value first.
   */
  async settings(userId: string, organizationId: string, input: OrganizationSettingsInput) {
    return this.db.transaction(async (tx) => {
      const { org } = await this.member(tx, userId, organizationId, true);
      // Turning approval on needs the feature (OCT-329). Turning it off never does, and vouchers
      // already waiting can still be decided either way.
      if (input.voucherApprovalRequired) await requireLicenseFeature(tx, organizationId, 'voucher.approval');
      await tx
        .update(organizations)
        .set({ ...input, updatedAt: new Date() })
        .where(eq(organizations.id, organizationId));
      const changes: Record<string, { from: unknown; to: unknown }> = {};
      for (const key of ['voucherApprovalRequired', 'timeZone', 'currency'] as const)
        if (input[key] !== undefined) changes[key] = { from: org[key], to: input[key] };
      await recordAudit(tx, {
        organizationId,
        action: 'organization.settings_updated',
        targetType: 'organization',
        targetId: organizationId,
        changes,
      });
    });
  }
  /** Whether MCP hosts may use the organization (OCT-437). Owner or Business Developer. */
  async mcpSettings(userId: string, organizationId: string): Promise<McpAccessRow> {
    return this.db.transaction(async (tx) => {
      const { org, membership } = await this.member(tx, userId, organizationId, false, false);
      return { enabled: org.mcpEnabled, writesEnabled: org.mcpWritesEnabled, person: membership.mcpAccess };
    });
  }
  /** Owner only. Records the change in the audit log; returns the settings as they now are. */
  async setMcpSettings(
    userId: string,
    organizationId: string,
    input: Partial<McpSettingsRow>,
  ): Promise<McpSettingsRow> {
    return this.db.transaction(async (tx) => {
      const { org } = await this.member(tx, userId, organizationId, true);
      const next = {
        enabled: input.enabled ?? org.mcpEnabled,
        writesEnabled: input.writesEnabled ?? org.mcpWritesEnabled,
      };
      const changes: Record<string, { from: boolean; to: boolean }> = {};
      if (next.enabled !== org.mcpEnabled) changes.enabled = { from: org.mcpEnabled, to: next.enabled };
      if (next.writesEnabled !== org.mcpWritesEnabled)
        changes.writesEnabled = { from: org.mcpWritesEnabled, to: next.writesEnabled };
      if (Object.keys(changes).length === 0) return next;
      await tx
        .update(organizations)
        .set({ mcpEnabled: next.enabled, mcpWritesEnabled: next.writesEnabled, updatedAt: new Date() })
        .where(eq(organizations.id, organizationId));
      await recordAudit(tx, {
        organizationId,
        action: 'organization.mcp_settings_updated',
        targetType: 'organization',
        targetId: organizationId,
        changes,
      });
      return next;
    });
  }
  /**
   * Records audit rows about the organization's MCP connections (OCT-437): a sign-in or a sign-out.
   * The tokens live in Redis, so these rows are their only lasting trace, and the day's seal holds them.
   */
  async recordMcpAudit(organizationId: string, records: AuditRecord[]): Promise<void> {
    if (!records.length) return;
    await withTenant(this.db, organizationId, async (tx) => {
      for (const record of records) await recordAudit(tx, record);
    });
  }

  /**
   * The MCP settings of any organization, for MCP sign-in and every MCP token use: no membership
   * check, the caller already has one. `null` for an unknown organization.
   */
  async mcpAccess(organizationId: string, userId?: string): Promise<McpAccessRow | null> {
    const [row] = await this.db
      .select({
        enabled: organizations.mcpEnabled,
        writesEnabled: organizations.mcpWritesEnabled,
        person: organizationMemberships.mcpAccess,
      })
      .from(organizations)
      .leftJoin(
        organizationMemberships,
        and(
          eq(organizationMemberships.organizationId, organizations.id),
          eq(organizationMemberships.systemUserId, userId ?? sql`null`),
        ),
      )
      .where(eq(organizations.id, organizationId));
    return row ? { enabled: row.enabled, writesEnabled: row.writesEnabled, person: row.person ?? 'ALLOWED' } : null;
  }
  /**
   * Everyone who could use MCP in the organization (active Owners and Business Developers), with
   * their own MCP access (OCT-437). Owner only. Owners first, then by name.
   */
  async mcpPeople(ownerId: string, organizationId: string): Promise<McpPersonRow[]> {
    return this.db.transaction(async (tx) => {
      await this.member(tx, ownerId, organizationId, true, false);
      const rows = await tx
        .select({
          userId: organizationMemberships.systemUserId,
          fullName: systemUsers.fullName,
          email: systemUsers.email,
          role: organizationMemberships.role,
          access: organizationMemberships.mcpAccess,
        })
        .from(organizationMemberships)
        .innerJoin(systemUsers, eq(systemUsers.id, organizationMemberships.systemUserId))
        .where(
          and(
            eq(organizationMemberships.organizationId, organizationId),
            eq(organizationMemberships.status, 'ACTIVE'),
            inArray(organizationMemberships.role, MCP_ROLES),
          ),
        );
      return rows
        .map((row) => ({
          userId: row.userId,
          label: row.fullName || row.email,
          role: row.role as McpPersonRow['role'],
          access: row.access,
        }))
        .sort((a, b) => (a.role === b.role ? a.label.localeCompare(b.label) : a.role === 'OWNER' ? -1 : 1));
    });
  }
  /**
   * An Owner sets another person's own MCP access (OCT-437), recorded in the audit log. Not their
   * own: an Owner can't lock themselves out. A user who isn't an active Owner or Business Developer
   * here is a `ConsoleNotFoundError`. Returns the access before and after.
   */
  async setMcpPersonAccess(
    ownerId: string,
    organizationId: string,
    userId: string,
    access: McpPersonAccess,
  ): Promise<{ from: McpPersonAccess; to: McpPersonAccess }> {
    return this.db.transaction(async (tx) => {
      await this.member(tx, ownerId, organizationId, true);
      if (userId === ownerId) throw new ConsoleValidationError('You cannot change your own MCP access');
      const [membership] = await tx
        .select()
        .from(organizationMemberships)
        .where(
          and(
            eq(organizationMemberships.organizationId, organizationId),
            eq(organizationMemberships.systemUserId, userId),
            eq(organizationMemberships.status, 'ACTIVE'),
            inArray(organizationMemberships.role, MCP_ROLES),
          ),
        )
        .for('update');
      if (!membership) throw new ConsoleNotFoundError('No such Owner or Business Developer in this organization');
      const from = membership.mcpAccess;
      if (from === access) return { from, to: access };
      await tx
        .update(organizationMemberships)
        .set({ mcpAccess: access, updatedAt: new Date() })
        .where(eq(organizationMemberships.id, membership.id));
      await recordAudit(tx, {
        organizationId,
        action: 'organization.member_mcp_access_updated',
        targetType: 'organization_membership',
        targetId: membership.id,
        changes: { userId, access: { from, to: access } },
      });
      return { from, to: access };
    });
  }
  /** What the organization has set up so far (`readSetupSummary`). Owner or Business Developer. */
  async setupSummary(userId: string, organizationId: string): Promise<ConsoleSetupSummary> {
    return this.db.transaction(async (tx) => {
      const { org } = await this.member(tx, userId, organizationId, false, false);
      return readSetupSummary(tx, org);
    });
  }
  /** The origins allowed to receive a customer's sign-in (OCT-394). Owner or Business Developer. */
  async signInOrigins(userId: string, organizationId: string): Promise<string[]> {
    return this.db.transaction(async (tx) => {
      const { org } = await this.member(tx, userId, organizationId, false, false);
      return org.signInOrigins;
    });
  }
  /** Replaces the whole list, recording the change. Owner or Business Developer. */
  async setSignInOrigins(
    userId: string,
    organizationId: string,
    origins: string[],
    /** Origins exempt from "one website, one organization": a developer's own machine. */
    shareable: (origin: string) => boolean = () => false,
    /** OctaP's own pages, such as the member portal: never a store's website. */
    reserved: ReadonlySet<string> = new Set(),
  ): Promise<string[]> {
    return this.db.transaction(async (tx) => {
      const { org } = await this.member(tx, userId, organizationId, false, true);
      const own = origins.find((origin) => reserved.has(origin));
      if (own)
        throw new ConsoleConflictError(`${own} is OctaP's own member portal and can't sign customers in to a store.`);
      // A website signs customers in to one organization only: a session key made on it must serve
      // that organization alone. Saves are serialized so two organizations can't claim one at once.
      // A developer's own machine is exempt: every developer has http://localhost:3000.
      await tx.execute(sql`select pg_advisory_xact_lock(hashtext('organizations.sign_in_origins'))`);
      const websites = origins.filter((origin) => !shareable(origin));
      if (websites.length) {
        const [taken] = await tx
          .select({ origins: organizations.signInOrigins })
          .from(organizations)
          .where(
            and(
              ne(organizations.id, organizationId),
              // An archived organization is gone for good: its websites are free again (T4). A
              // suspended one may come back, so it keeps them.
              ne(organizations.status, 'ARCHIVED'),
              sql`${organizations.signInOrigins} && array[${sql.join(
                websites.map((entry) => sql`${entry}`),
                sql`, `,
              )}]::text[]`,
            ),
          )
          .limit(1);
        const origin = taken && websites.find((entry) => taken.origins.includes(entry));
        if (origin)
          throw new ConsoleConflictError(
            `${origin} already signs customers in to another organization. A website can sign customers in to one organization only.`,
          );
      }
      await tx
        .update(organizations)
        .set({ signInOrigins: origins, updatedAt: new Date() })
        .where(eq(organizations.id, organizationId));
      await recordAudit(tx, {
        organizationId,
        action: 'organization.sign_in_origins_updated',
        targetType: 'organization',
        targetId: organizationId,
        changes: { signInOrigins: { from: org.signInOrigins, to: origins } },
      });
      return origins;
    });
  }
  /** What the sign-in page asks a new customer for besides name and phone. Owner or Business Developer. */
  async signInProfileFields(userId: string, organizationId: string): Promise<SignInProfileField[]> {
    return this.db.transaction(async (tx) => {
      const { org } = await this.member(tx, userId, organizationId, false, false);
      return org.signInProfileFields as SignInProfileField[];
    });
  }
  /** Replaces the whole list, recording the change. Owner or Business Developer. */
  async setSignInProfileFields(
    userId: string,
    organizationId: string,
    fields: SignInProfileField[],
  ): Promise<SignInProfileField[]> {
    return this.db.transaction(async (tx) => {
      const { org } = await this.member(tx, userId, organizationId, false, true);
      await tx
        .update(organizations)
        .set({ signInProfileFields: fields, updatedAt: new Date() })
        .where(eq(organizations.id, organizationId));
      await recordAudit(tx, {
        organizationId,
        action: 'organization.sign_in_profile_fields_updated',
        targetType: 'organization',
        targetId: organizationId,
        changes: { signInProfileFields: { from: org.signInProfileFields, to: fields } },
      });
      return fields;
    });
  }
  async staff(userId: string, organizationId: string) {
    return this.db.transaction(async (tx) => {
      await this.member(tx, userId, organizationId, true, false);
      const [org] = await tx
        .select({ foundingOwnerId: organizations.foundingOwnerId })
        .from(organizations)
        .where(eq(organizations.id, organizationId));
      const rows = await tx
        .select({
          id: systemUsers.id,
          fullName: systemUsers.fullName,
          email: systemUsers.email,
          role: organizationMemberships.role,
          status: organizationMemberships.status,
        })
        .from(organizationMemberships)
        .innerJoin(systemUsers, eq(systemUsers.id, organizationMemberships.systemUserId))
        .where(
          and(
            eq(organizationMemberships.organizationId, organizationId),
            inArray(organizationMemberships.role, ['OWNER', 'BUSINESS_DEVELOPER']),
          ),
        )
        .orderBy(systemUsers.fullName)
        .limit(100);
      return rows.map(({ role, ...row }) => ({
        ...row,
        persona: role === 'OWNER' ? ('BUSINESS_OWNER' as const) : ('BUSINESS_DEVELOPER' as const),
        founder: row.id === org?.foundingOwnerId,
      }));
    });
  }
  /**
   * One change an Owner makes to another team member: suspend or restore them (`status`), or set
   * their role (`role`). Any Owner manages Business Developers and makes them Owners. Only the
   * founder (`organizations.founding_owner_id`) changes another Owner's access, and nobody changes
   * the founder's, nor their own. Suspending an Owner needs an open email-code window
   * (`emailCodeOpen`); the guard asks for it before the other changes that need one.
   */
  async staffAccess(
    userId: string,
    organizationId: string,
    targetId: string,
    change: StaffChange,
    emailCodeOpen: () => Promise<boolean>,
  ) {
    return this.db.transaction(async (tx) => {
      await this.member(tx, userId, organizationId, true);
      const [org] = await tx
        .select({ foundingOwnerId: organizations.foundingOwnerId })
        .from(organizations)
        .where(eq(organizations.id, organizationId));
      const [target] = await tx
        .select()
        .from(organizationMemberships)
        .where(
          and(
            eq(organizationMemberships.organizationId, organizationId),
            eq(organizationMemberships.systemUserId, targetId),
          ),
        )
        .for('update');
      if (!target) throw new ConsoleNotFoundError();
      if (target.role !== 'OWNER' && target.role !== 'BUSINESS_DEVELOPER') throw new ConsoleAccessError();
      if (targetId === userId || targetId === org?.foundingOwnerId) throw new ConsoleAccessError();
      if (target.role === 'OWNER' && userId !== org?.foundingOwnerId) throw new ConsoleAccessError();
      if ('role' in change) {
        if (target.role === change.role) return;
        if (target.status !== 'ACTIVE')
          throw new ConsoleConflictError('Restore this person before changing their role');
        await tx
          .update(organizationMemberships)
          .set({ role: change.role, updatedAt: new Date() })
          .where(eq(organizationMemberships.id, target.id));
        await recordAudit(tx, {
          organizationId,
          action: 'staff.role_changed',
          targetType: 'system_user',
          targetId,
          changes: { role: { from: target.role, to: change.role } },
        });
        return;
      }
      const { status } = change;
      if (
        status === 'SUSPENDED' &&
        target.role === 'OWNER' &&
        target.status !== 'SUSPENDED' &&
        !(await emailCodeOpen())
      )
        throw new ConsoleEmailCodeRequiredError('suspending an Owner');
      // Restoring a suspended member takes a place on the team again (OCT-329).
      if (status === 'ACTIVE' && target.status !== 'ACTIVE') await requireTeamPlace(tx, organizationId);
      await tx
        .update(organizationMemberships)
        .set({ status, updatedAt: new Date() })
        .where(eq(organizationMemberships.id, target.id));
      if (target.status !== status)
        await recordAudit(tx, {
          organizationId,
          action: status === 'SUSPENDED' ? 'staff.suspended' : 'staff.restored',
          targetType: 'system_user',
          targetId: targetId,
          changes: { status: { from: target.status, to: status } },
        });
      // A pending invitation must not restore access after an Owner suspends it.
      if (status === 'SUSPENDED') {
        const [user] = await tx
          .select({ email: systemUsers.email })
          .from(systemUsers)
          .where(eq(systemUsers.id, targetId));
        const revoked = await tx
          .update(invitations)
          .set({ status: 'REVOKED', updatedAt: new Date() })
          .where(
            and(
              eq(invitations.organizationId, organizationId),
              eq(invitations.email, user.email.toLowerCase()),
              eq(invitations.status, 'PENDING'),
            ),
          )
          .returning({ id: invitations.id });
        for (const invitation of revoked)
          await recordAudit(tx, {
            organizationId,
            action: 'invitation.revoked',
            targetType: 'invitation',
            targetId: invitation.id,
            changes: { reason: 'staff_suspended' },
          });
      }
    });
  }
  /** A company the System Admin is filling in from the register: its tax ID, while it may still change. */
  async registerTarget(adminId: string, organizationId: string): Promise<{ taxId: string }> {
    return this.db.transaction(async (tx) => {
      await this.admin(tx, adminId);
      const [org] = await tx.select().from(organizations).where(eq(organizations.id, organizationId));
      if (!org) throw new ConsoleNotFoundError();
      if (org.organizationType !== 'COMPANY' || !org.taxId)
        throw new ConsoleValidationError('Only a company with a tax ID is in the national business register');
      if (org.status !== 'PENDING_APPROVAL')
        throw new ConsoleConflictError('Only a company still applying is filled in from the register here');
      return { taxId: org.taxId };
    });
  }
  /**
   * Writes the register's legal name and address on an application the register couldn't fill when
   * it was sent. Audited, with what it replaced.
   */
  async fillFromRegister(
    adminId: string,
    organizationId: string,
    taxId: string,
    registered: { legalName: string; address: string | null },
  ) {
    return this.db.transaction(async (tx) => {
      await this.admin(tx, adminId);
      const [org] = await tx.select().from(organizations).where(eq(organizations.id, organizationId)).for('update');
      if (!org) throw new ConsoleNotFoundError();
      if (org.status !== 'PENDING_APPROVAL' || org.taxId !== taxId)
        throw new ConsoleConflictError('The application changed while the register was being asked: try again');
      await tx
        .update(organizations)
        .set({ legalName: registered.legalName, address: registered.address, updatedAt: new Date() })
        .where(eq(organizations.id, organizationId));
      await recordAudit(tx, {
        organizationId,
        action: 'organization.register_filled',
        targetType: 'organization',
        targetId: organizationId,
        changes: {
          legalName: { from: org.legalName, to: registered.legalName },
          address: { from: org.address, to: registered.address },
        },
      });
      return { legalName: registered.legalName, address: registered.address };
    });
  }
  async bootstrapOwner(userId: string, organizationId: string, targetId: string) {
    return this.db.transaction(async (tx) => {
      await this.admin(tx, userId);
      const [org] = await tx.select().from(organizations).where(eq(organizations.id, organizationId)).for('update');
      if (!org) throw new ConsoleNotFoundError();
      if (org.status !== 'ACTIVE')
        throw new ConsoleConflictError('Only an active organization can receive its first Owner');
      const existing = await tx.query.organizationMemberships.findFirst({
        where: and(
          eq(organizationMemberships.organizationId, organizationId),
          eq(organizationMemberships.role, 'OWNER'),
        ),
      });
      if (existing)
        throw new ConsoleConflictError(
          'This organization already has an Owner; that Owner makes a Business Developer another Owner',
        );
      const target = await tx.query.systemUsers.findFirst({ where: eq(systemUsers.id, targetId) });
      if (!target?.googleSubject) throw new ConsoleValidationError('The initial Owner must first sign in with Google');
      await tx
        .insert(organizationMemberships)
        .values({ organizationId, systemUserId: targetId, role: 'OWNER' })
        .onConflictDoUpdate({
          target: [organizationMemberships.organizationId, organizationMemberships.systemUserId],
          set: { role: 'OWNER', status: 'ACTIVE', updatedAt: new Date() },
        });
      await tx.update(organizations).set({ foundingOwnerId: targetId }).where(eq(organizations.id, organizationId));
      await recordAudit(tx, {
        organizationId,
        action: 'organization.owner_assigned',
        targetType: 'system_user',
        targetId: targetId,
        changes: { bootstrap: true },
      });
    });
  }
  async credentials(userId: string, organizationId: string) {
    return this.db.transaction(async (tx) => {
      await this.member(tx, userId, organizationId, false, false);
      return tx
        .select({
          id: apiCredentials.id,
          name: apiCredentials.name,
          keyPrefix: apiCredentials.keyPrefix,
          scopes: apiCredentials.scopes,
          status: apiCredentials.status,
          environment: apiCredentials.environment,
          createdAt: apiCredentials.createdAt,
          lastUsedAt: apiCredentials.lastUsedAt,
          blockedAt: apiCredentials.blockedAt,
          blockReasonCode: apiCredentials.blockReasonCode,
        })
        .from(apiCredentials)
        .where(and(eq(apiCredentials.organizationId, organizationId), eq(apiCredentials.status, 'ACTIVE')))
        .orderBy(apiCredentials.createdAt)
        .limit(100);
    });
  }
  async invite(
    userId: string,
    organizationId: string,
    email: string,
    token: string,
    role: 'OWNER' | 'BUSINESS_DEVELOPER',
    compose: ComposeInvitationEmail = null,
  ) {
    return this.db.transaction(async (tx) => {
      await this.member(tx, userId, organizationId, true);
      // Refused while the team is full, so the Owner learns it now, not when the invitation fails.
      await requireTeamPlace(tx, organizationId);
      await tx
        .update(invitations)
        .set({ status: 'EXPIRED', updatedAt: new Date() })
        .where(
          and(
            eq(invitations.organizationId, organizationId),
            eq(invitations.email, email),
            eq(invitations.status, 'PENDING'),
            lte(invitations.expiresAt, new Date()),
          ),
        );
      const [row] = await tx
        .insert(invitations)
        .values({
          organizationId,
          invitedById: userId,
          email,
          role,
          token: hashToken(token),
          expiresAt: new Date(Date.now() + 7 * 86400_000),
        })
        .onConflictDoNothing()
        .returning();
      if (!row) throw new ConsoleConflictError('An invitation for this email is already pending');
      // The invitee's email stays on the invitation, not in the audit log.
      await recordAudit(tx, {
        organizationId,
        action: 'invitation.created',
        targetType: 'invitation',
        targetId: row.id,
        changes: { role: row.role, emailed: !!compose },
      });
      const emailId = await this.queueInvitationEmail(tx, row, compose);
      return { ...row, emailId };
    });
  }
  /**
   * A new link for a pending invitation, emailed again: the old link stops working and its unsent
   * email is dropped. Refused once the invitation is accepted, revoked or expired.
   */
  async resendInvitation(
    userId: string,
    organizationId: string,
    invitationId: string,
    token: string,
    compose: NonNullable<ComposeInvitationEmail>,
  ) {
    return this.db.transaction(async (tx) => {
      await this.member(tx, userId, organizationId, true);
      const [row] = await tx
        .update(invitations)
        .set({ token: hashToken(token), updatedAt: new Date() })
        .where(
          and(
            eq(invitations.id, invitationId),
            eq(invitations.organizationId, organizationId),
            eq(invitations.status, 'PENDING'),
            gt(invitations.expiresAt, new Date()),
          ),
        )
        .returning();
      if (!row) throw new ConsoleConflictError('Invitation is no longer pending');
      await dropUnsentInvitationEmails(tx, invitationId);
      await recordAudit(tx, {
        organizationId,
        action: 'invitation.resent',
        targetType: 'invitation',
        targetId: invitationId,
      });
      const emailId = await this.queueInvitationEmail(tx, row, compose);
      return { ...row, emailId };
    });
  }
  private async queueInvitationEmail(
    tx: Tx,
    invitation: typeof invitations.$inferSelect,
    compose: ComposeInvitationEmail,
  ): Promise<string | null> {
    if (!compose) return null;
    const [organization] = await tx
      .select({ name: organizations.name })
      .from(organizations)
      .where(eq(organizations.id, invitation.organizationId));
    const [inviter] = await tx
      .select({ fullName: systemUsers.fullName })
      .from(systemUsers)
      .where(eq(systemUsers.id, invitation.invitedById));
    const email = compose({
      invitationId: invitation.id,
      organizationId: invitation.organizationId,
      organizationName: organization?.name ?? 'an organization',
      inviterName: inviter?.fullName ?? 'An Owner',
      role: invitation.role === 'OWNER' ? 'OWNER' : 'BUSINESS_DEVELOPER',
      expiresAt: invitation.expiresAt,
    });
    await queueEmail(tx, email);
    return email.id;
  }
  /** The address of an invitation the Owner may send again. */
  async invitationEmail(userId: string, organizationId: string, invitationId: string): Promise<string> {
    return this.db.transaction(async (tx) => {
      await this.member(tx, userId, organizationId, true);
      const [row] = await tx
        .select({ email: invitations.email })
        .from(invitations)
        .where(and(eq(invitations.id, invitationId), eq(invitations.organizationId, organizationId)));
      if (!row) throw new ConsoleNotFoundError();
      return row.email;
    });
  }
  /** The latest email of each invitation. */
  invitationEmailStatus(invitationIds: string[]) {
    return this.outbound.latestForInvitations(invitationIds);
  }
  async invitationList(userId: string, organizationId: string) {
    return this.db.transaction(async (tx) => {
      await this.member(tx, userId, organizationId, true, false);
      return tx
        .select({
          id: invitations.id,
          email: invitations.email,
          role: invitations.role,
          status: invitations.status,
          expiresAt: invitations.expiresAt,
        })
        .from(invitations)
        .where(
          and(
            eq(invitations.organizationId, organizationId),
            inArray(invitations.role, ['OWNER', 'BUSINESS_DEVELOPER']),
          ),
        )
        .orderBy(desc(invitations.createdAt))
        .limit(100);
    });
  }
  async revoke(userId: string, organizationId: string, invitationId: string) {
    return this.db.transaction(async (tx) => {
      await this.member(tx, userId, organizationId, true);
      const [row] = await tx
        .update(invitations)
        .set({ status: 'REVOKED', updatedAt: new Date() })
        .where(
          and(
            eq(invitations.id, invitationId),
            eq(invitations.organizationId, organizationId),
            eq(invitations.status, 'PENDING'),
          ),
        )
        .returning();
      if (!row) throw new ConsoleConflictError('Invitation is no longer pending');
      await dropUnsentInvitationEmails(tx, invitationId);
      await recordAudit(tx, {
        organizationId,
        action: 'invitation.revoked',
        targetType: 'invitation',
        targetId: invitationId,
      });
    });
  }
  async accept(identity: ConsoleIdentity, token: string) {
    return this.db.transaction(async (tx) => {
      // Find the tenant first so all invitation mutations lock org -> membership -> invitation.
      const candidate = await tx.query.invitations.findFirst({ where: eq(invitations.token, hashToken(token)) });
      if (!candidate) throw new ConsoleNotFoundError();
      await this.member(tx, candidate.invitedById, candidate.organizationId, true);
      const [row] = await tx.select().from(invitations).where(eq(invitations.id, candidate.id)).for('update');
      if (row.status !== 'PENDING' || row.expiresAt.getTime() <= Date.now()) throw new ConsoleGoneError();
      if (
        row.email !== identity.user.email.toLowerCase() ||
        (row.role !== 'BUSINESS_DEVELOPER' && row.role !== 'OWNER')
      )
        throw new ConsoleAccessError();
      // The role the invitation names: an Owner's invitation needed the inviting Owner's email code.
      const role = row.role;
      const existing = await tx.query.organizationMemberships.findFirst({
        where: and(
          eq(organizationMemberships.organizationId, row.organizationId),
          eq(organizationMemberships.systemUserId, identity.user.id),
        ),
      });
      // Google may report a newer verified email than the stored account email.
      // Suspension invalidates older invitations even when email-based revocation missed one.
      if (existing?.status === 'SUSPENDED' && row.createdAt.getTime() <= existing.updatedAt.getTime())
        throw new ConsoleGoneError();
      if (existing && (existing.status === 'ACTIVE' || existing.role === 'OWNER'))
        throw new ConsoleConflictError('This account already has organization access');
      // Every team member is tied to a verified phone number; only the first Owner also passes eKYC.
      // The invitation stays pending, so the person verifies one and accepts the same link again.
      const [invitee] = await tx
        .select({ phoneVerifiedAt: systemUsers.phoneVerifiedAt })
        .from(systemUsers)
        .where(eq(systemUsers.id, identity.user.id));
      if (!invitee?.phoneVerifiedAt)
        throw new ConsolePhoneRequiredError('Verify your phone number, then accept the invitation again');
      // The team may have filled up since the invitation was sent (OCT-329).
      await requireTeamPlace(tx, row.organizationId);
      await tx
        .insert(organizationMemberships)
        .values({ organizationId: row.organizationId, systemUserId: identity.user.id, role })
        .onConflictDoUpdate({
          target: [organizationMemberships.organizationId, organizationMemberships.systemUserId],
          set: { role, status: 'ACTIVE', updatedAt: new Date() },
        });
      await tx
        .update(invitations)
        .set({ status: 'ACCEPTED', acceptedAt: new Date(), updatedAt: new Date() })
        .where(eq(invitations.id, row.id));
      await recordAudit(tx, {
        organizationId: row.organizationId,
        action: 'invitation.accepted',
        targetType: 'invitation',
        targetId: row.id,
        actor: { type: 'USER', id: identity.user.id },
        changes: { role },
      });
      return { organizationId: row.organizationId };
    });
  }
}
