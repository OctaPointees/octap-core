import { Inject, Injectable } from '@nestjs/common';
import { and, desc, eq, inArray } from 'drizzle-orm';
import { ORGANIZATION_SUSPENSION_REASONS, type ConsoleIdentity, type SuspendedOrganization } from '@octap/contracts';
import { DRIZZLE_DB, type DrizzleDb } from '../postgres.provider.js';
import { organizationChangeRequests, organizationMemberships, systemUsers } from '../schema/auth.schema.js';
import { organizations } from '../schema/organizations.schema.js';
import { withRls } from '../rls.js';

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
    return withRls(this.db, { userId: systemUserId }, async (tx) => {
      const rows = await tx
        .select({
          organizationId: organizations.id,
          name: organizations.name,
          slug: organizations.slug,
          organizationType: organizations.organizationType,
          representativeName: organizations.representativeName,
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
      }));
    });
  }

  /**
   * The user's organizations that OctaP suspended (OCT-439), with when and why, from the latest
   * approved SUSPEND request. Read on the server's own connection, scoped to the user's memberships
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
    const requests = await this.db
      .select({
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
        ),
      )
      .orderBy(desc(organizationChangeRequests.reviewedAt));
    return rows.map((row) => {
      const latest = requests.find((request) => request.organizationId === row.organizationId);
      const payload = (latest?.payload ?? {}) as { reasonCode?: unknown; notice?: unknown };
      const reasonCode = ORGANIZATION_SUSPENSION_REASONS.find((code) => code === payload.reasonCode) ?? null;
      return {
        organizationId: row.organizationId,
        name: row.name,
        slug: row.slug,
        persona: row.role === 'OWNER' ? 'BUSINESS_OWNER' : 'BUSINESS_DEVELOPER',
        suspendedAt: (latest?.reviewedAt ?? row.updatedAt).toISOString(),
        reasonCode,
        notice: typeof payload.notice === 'string' && payload.notice ? payload.notice : null,
      };
    });
  }
}
