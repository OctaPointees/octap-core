import { Inject, Injectable } from '@nestjs/common';
import { and, desc, eq, inArray, max, sql } from 'drizzle-orm';
import type { ArchivedOrganization, ConsoleIdentity, SuspendedOrganization } from '@octap/contracts';
import { DRIZZLE_DB, type DrizzleDb } from '../postgres.provider.js';
import { organizationChangeRequests, organizationMemberships, systemUsers } from '../schema/auth.schema.js';
import { organizations } from '../schema/organizations.schema.js';
import { auditLog } from '../schema/audit.schema.js';
import { ekycConfigured } from '#infra/clients/ekyc/ekyc.client.js';
import { withRls } from '../rls.js';
import { scheduledSuspensions, supportEmail } from './organization-suspensions.repository.js';
import { scheduledClosures } from './organization-closures.repository.js';

export class GoogleAccountLinkRequiredError extends Error {}

@Injectable()
export class ConsoleUsersRepository {
  constructor(@Inject(DRIZZLE_DB) private readonly db: DrizzleDb) {}

  async resolveGoogleUser(identity: { subject: string; email: string; fullName: string; avatarUrl: string | null }) {
    // Identity bootstrap uses the trusted server connection. Never auto-link by email:
    // legacy platform administrators must be linked by a controlled administrator operation.
    const existing = await this.db.query.systemUsers.findFirst({
      where: eq(systemUsers.googleSubject, identity.subject),
    });
    if (existing) return existing;
    const [created] = await this.db
      .insert(systemUsers)
      .values({
        googleSubject: identity.subject,
        email: identity.email,
        fullName: identity.fullName,
        avatarUrl: identity.avatarUrl,
      })
      .onConflictDoNothing()
      .returning();
    if (created) return created;
    const concurrent = await this.db.query.systemUsers.findFirst({
      where: eq(systemUsers.googleSubject, identity.subject),
    });
    if (concurrent) return concurrent;
    throw new GoogleAccountLinkRequiredError();
  }

  /** The account behind an already-verified credential, or null when it no longer exists. */
  async findById(systemUserId: string) {
    return (await this.db.query.systemUsers.findFirst({ where: eq(systemUsers.id, systemUserId) })) ?? null;
  }

  async memberships(systemUserId: string): Promise<ConsoleIdentity['organizations']> {
    const organizationsOf = await withRls(this.db, { userId: systemUserId }, async (tx) => {
      const rows = await tx
        .select({
          organizationId: organizations.id,
          name: organizations.name,
          slug: organizations.slug,
          organizationType: organizations.organizationType,
          representativeName: organizations.representativeName,
          logoUrl: organizations.logoUrl,
          closesAt: organizations.closesAt,
          verificationStatus: organizations.verificationStatus,
          role: organizationMemberships.role,
        })
        .from(organizationMemberships)
        .innerJoin(organizations, eq(organizations.id, organizationMemberships.organizationId))
        .where(
          and(
            eq(organizationMemberships.systemUserId, systemUserId),
            eq(organizationMemberships.status, 'ACTIVE'),
            eq(organizations.status, 'ACTIVE'),
            inArray(organizationMemberships.role, ['OWNER', 'BUSINESS_DEVELOPER']),
          ),
        )
        .orderBy(organizations.name, organizations.id);
      return rows.map((row) => ({
        organizationId: row.organizationId,
        name: row.name,
        slug: row.slug,
        persona: row.role === 'OWNER' ? 'BUSINESS_OWNER' : 'BUSINESS_DEVELOPER',
        organizationType: row.organizationType,
        representativeName: row.representativeName,
        logoUrl: row.logoUrl,
        // Closing (#19): the whole team sees the date coming.
        ...(row.closesAt ? { scheduledClosure: { closesAt: row.closesAt.toISOString(), paused: false } } : {}),
        verificationStatus: row.verificationStatus,
        verificationRequired: row.verificationStatus !== 'VERIFIED' && ekycConfigured(),
      })) satisfies ConsoleIdentity['organizations'];
    });
    if (organizationsOf.length === 0) return organizationsOf;
    // A suspension OctaP scheduled (OCT-439), so the team sees it coming. Read on the server's own
    // connection, for these organizations only: change requests aren't the team's to read here.
    const scheduled = await this.db
      .select({
        organizationId: organizationChangeRequests.organizationId,
        payload: organizationChangeRequests.payload,
      })
      .from(organizationChangeRequests)
      .where(
        scheduledSuspensions(
          inArray(
            organizationChangeRequests.organizationId,
            organizationsOf.map((org) => org.organizationId),
          ),
        ),
      );
    return organizationsOf.map((org) => {
      const payload = scheduled.find((row) => row.organizationId === org.organizationId)?.payload as
        { effectiveAt: string; notice?: string | null } | undefined;
      return payload
        ? {
            ...org,
            scheduledSuspension: {
              effectiveAt: payload.effectiveAt,
              notice: payload.notice || null,
              contactEmail: supportEmail(),
            },
          }
        : org;
    });
  }

  /**
   * The user's organizations that OctaP suspended (OCT-439), with when and the notice written for
   * the team, from the latest approved SUSPEND request. Read on the server's own connection, scoped to the user's memberships
   * here, since the RLS-bound role cannot read an organization that is not active. Only the notice
   * written for the team leaves here, never the System Admin's internal reason.
   */
  async suspendedMemberships(systemUserId: string): Promise<SuspendedOrganization[]> {
    const rows = await this.db
      .select({
        organizationId: organizations.id,
        name: organizations.name,
        slug: organizations.slug,
        role: organizationMemberships.role,
        updatedAt: organizations.updatedAt,
      })
      .from(organizationMemberships)
      .innerJoin(organizations, eq(organizations.id, organizationMemberships.organizationId))
      .where(
        and(
          eq(organizationMemberships.systemUserId, systemUserId),
          eq(organizationMemberships.status, 'ACTIVE'),
          eq(organizations.status, 'SUSPENDED'),
          inArray(organizationMemberships.role, ['OWNER', 'BUSINESS_DEVELOPER']),
        ),
      )
      .orderBy(organizations.name, organizations.id);
    if (rows.length === 0) return [];
    // The suspension in force for each: its latest approved SUSPEND that took effect (one still
    // scheduled is not it), one row per organization.
    const requests = await this.db
      .selectDistinctOn([organizationChangeRequests.organizationId], {
        organizationId: organizationChangeRequests.organizationId,
        payload: organizationChangeRequests.payload,
        reviewedAt: organizationChangeRequests.reviewedAt,
      })
      .from(organizationChangeRequests)
      .where(
        and(
          inArray(
            organizationChangeRequests.organizationId,
            rows.map((row) => row.organizationId),
          ),
          eq(organizationChangeRequests.requestType, 'SUSPEND'),
          eq(organizationChangeRequests.status, 'APPROVED'),
          sql`not (${organizationChangeRequests.payload} ? 'effectiveAt' and ${organizationChangeRequests.payload}->>'appliedAt' is null)`,
        ),
      )
      .orderBy(organizationChangeRequests.organizationId, desc(organizationChangeRequests.reviewedAt));
    // A closing approved before or during the suspension waits for the reinstatement (#19).
    const closings = await this.db
      .select({ organizationId: organizationChangeRequests.organizationId })
      .from(organizationChangeRequests)
      .where(
        scheduledClosures(
          inArray(
            organizationChangeRequests.organizationId,
            rows.map((row) => row.organizationId),
          ),
        ),
      );
    return rows.map((row) => {
      const latest = requests.find((request) => request.organizationId === row.organizationId);
      const closing = closings.some((request) => request.organizationId === row.organizationId);
      const payload = (latest?.payload ?? {}) as { appliedAt?: unknown; notice?: unknown };
      const appliedAt = typeof payload.appliedAt === 'string' ? payload.appliedAt : undefined;
      return {
        organizationId: row.organizationId,
        name: row.name,
        slug: row.slug,
        persona: row.role === 'OWNER' ? 'BUSINESS_OWNER' : 'BUSINESS_DEVELOPER',
        suspendedAt: appliedAt ?? (latest?.reviewedAt ?? row.updatedAt).toISOString(),
        notice: typeof payload.notice === 'string' && payload.notice ? payload.notice : null,
        contactEmail: supportEmail(),
        ...(closing ? { scheduledClosure: { closesAt: null, paused: true } } : {}),
      };
    });
  }

  /**
   * The organizations that closed (#19) where the user is still an active Owner: they read its sealed
   * records, nothing else. When each closed is its `organization.archived` audit row's time, else its
   * last update. Read on the server's own connection, scoped to the user's memberships.
   */
  async archivedMemberships(systemUserId: string): Promise<ArchivedOrganization[]> {
    const rows = await this.db
      .select({
        organizationId: organizations.id,
        name: organizations.name,
        slug: organizations.slug,
        updatedAt: organizations.updatedAt,
      })
      .from(organizationMemberships)
      .innerJoin(organizations, eq(organizations.id, organizationMemberships.organizationId))
      .where(
        and(
          eq(organizationMemberships.systemUserId, systemUserId),
          eq(organizationMemberships.status, 'ACTIVE'),
          eq(organizationMemberships.role, 'OWNER'),
          eq(organizations.status, 'ARCHIVED'),
        ),
      )
      .orderBy(organizations.name, organizations.id);
    if (rows.length === 0) return [];
    const archived = await this.db
      .select({ organizationId: auditLog.organizationId, at: max(auditLog.occurredAt) })
      .from(auditLog)
      .where(
        and(
          inArray(
            auditLog.organizationId,
            rows.map((row) => row.organizationId),
          ),
          eq(auditLog.action, 'organization.archived'),
        ),
      )
      .groupBy(auditLog.organizationId);
    return rows.map((row) => ({
      organizationId: row.organizationId,
      name: row.name,
      slug: row.slug,
      closedAt: (
        archived.find((entry) => entry.organizationId === row.organizationId)?.at ?? row.updatedAt
      ).toISOString(),
    }));
  }
}
