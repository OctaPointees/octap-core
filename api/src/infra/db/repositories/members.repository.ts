import { Inject, Injectable } from '@nestjs/common';
import { and, asc, eq, gt, ilike, isNotNull, ne, or, sql } from 'drizzle-orm';
import type {
  CustomerGender,
  MemberDirectoryQuery,
  MemberProfile,
  MemberProfilePatch,
  MembershipLevelSource,
  MembershipMode,
} from '@octap/contracts';
import { DRIZZLE_DB, type DrizzleDb } from '../postgres.provider.js';
import { ConsoleNotFoundError, ConsoleOrganizationsRepository } from './console-organizations.repository.js';
import { customers, organizationCustomers } from '../schema/members.schema.js';
import { membershipCustomerLevels, membershipLevels, membershipSettings } from '../schema/membership.schema.js';
import { levelColumns, levelJoins, toCustomerLevel } from './membership.repository.js';
import { recordAudit } from './audit.repository.js';
import { canonicalJson } from './operations.repository.js';
import { activeMemberCount, requireLicenseCapacity } from './license-enforcement.js';

/**
 * A member's phone number and when it was verified, as one business may read them: only when the
 * customer agreed to share the number with that business (OCT-424), otherwise null. Select it with
 * `organization_customers` joined to `customers`, as here and in the members CSV.
 */
export const sharedPhone = {
  phoneNumber: sql<
    string | null
  >`case when ${organizationCustomers.phoneConsentAt} is not null then ${customers.phoneNumber} end`.mapWith(
    customers.phoneNumber,
  ),
  phoneVerifiedAt:
    sql<Date | null>`case when ${organizationCustomers.phoneConsentAt} is not null then ${customers.phoneVerifiedAt} end`.mapWith(
      customers.phoneVerifiedAt,
    ),
};

/**
 * A member's date of birth, gender and address, as one business may read them: each only when the
 * customer shared that detail with that business at sign-up (`shared_profile_fields`), otherwise null.
 * Select it with `organization_customers` joined to `customers`, as here and in the members CSV.
 */
export const sharedProfile = {
  dateOfBirth: sql<
    string | null
  >`case when 'DATE_OF_BIRTH' = any(${organizationCustomers.sharedProfileFields}) then ${customers.dateOfBirth} end`.mapWith(
    customers.dateOfBirth,
  ),
  gender:
    sql<CustomerGender | null>`case when 'GENDER' = any(${organizationCustomers.sharedProfileFields}) then ${customers.gender} end`.mapWith(
      customers.gender,
    ),
  address: sql<
    string | null
  >`case when 'ADDRESS' = any(${organizationCustomers.sharedProfileFields}) then ${customers.address} end`.mapWith(
    customers.address,
  ),
};

const fields = {
  id: organizationCustomers.id,
  endUserId: organizationCustomers.customerId,
  displayName: customers.displayName,
  email: customers.email,
  ...sharedPhone,
  ...sharedProfile,
  status: organizationCustomers.status,
  externalMemberId: organizationCustomers.externalMemberId,
  metadata: organizationCustomers.metadata,
  joinedAt: organizationCustomers.joinedAt,
  levelId: levelColumns.id,
  levelName: levelColumns.name,
  levelSource: levelColumns.source,
  levelReachedAt: levelColumns.reachedAt,
  levelMultiplierBps: levelColumns.multiplierBps,
  levelMode: levelColumns.mode,
};
type Row = Omit<MemberProfile, 'joinedAt' | 'phoneVerifiedAt' | 'level'> & {
  joinedAt: Date;
  phoneVerifiedAt: Date | null;
  levelId: string | null;
  levelName: string | null;
  levelSource: MembershipLevelSource | null;
  levelReachedAt: Date | null;
  levelMultiplierBps: number | null;
  levelMode: MembershipMode | null;
};
function toProfile({
  levelId,
  levelName,
  levelSource,
  levelReachedAt,
  levelMultiplierBps,
  levelMode,
  ...row
}: Row): MemberProfile {
  return {
    ...row,
    joinedAt: row.joinedAt.toISOString(),
    phoneVerifiedAt: row.phoneVerifiedAt?.toISOString() ?? null,
    level: toCustomerLevel({
      id: levelId,
      name: levelName,
      source: levelSource,
      reachedAt: levelReachedAt,
      multiplierBps: levelMultiplierBps,
      mode: levelMode,
    }),
  };
}
@Injectable()
export class MembersRepository {
  constructor(
    private readonly access: ConsoleOrganizationsRepository,
    @Inject(DRIZZLE_DB) private readonly db: DrizzleDb,
  ) {}
  list(userId: string, organizationId: string, query: MemberDirectoryQuery) {
    return this.access.withAccess(userId, organizationId, false, async (tx) => {
      const pattern = query.q ? `%${query.q.replace(/[\\%_]/g, '\\$&')}%` : undefined;
      const rows = await tx
        .select(fields)
        .from(organizationCustomers)
        .innerJoin(customers, eq(customers.id, organizationCustomers.customerId))
        .leftJoin(membershipCustomerLevels, levelJoins.customer)
        .leftJoin(membershipLevels, levelJoins.level)
        .leftJoin(membershipSettings, levelJoins.settings)
        .where(
          and(
            eq(organizationCustomers.organizationId, organizationId),
            query.cursor ? gt(organizationCustomers.id, query.cursor) : undefined,
            query.status ? eq(organizationCustomers.status, query.status) : undefined,
            query.externalMemberId ? eq(organizationCustomers.externalMemberId, query.externalMemberId) : undefined,
            query.levelId
              ? and(eq(membershipCustomerLevels.levelId, query.levelId), ne(membershipSettings.mode, 'OFF'))
              : undefined,
            pattern
              ? or(
                  ilike(customers.displayName, pattern),
                  ilike(customers.email, pattern),
                  // Only a number the customer shared with this business finds them (OCT-424).
                  and(isNotNull(organizationCustomers.phoneConsentAt), ilike(customers.phoneNumber, pattern)),
                  ilike(organizationCustomers.externalMemberId, pattern),
                )
              : undefined,
          ),
        )
        .orderBy(asc(organizationCustomers.id))
        .limit((query.limit ?? 25) + 1);
      const more = rows.length > (query.limit ?? 25);
      if (more) rows.pop();
      return {
        items: rows.map(toProfile),
        nextCursor: more ? rows.at(-1)!.id : null,
      };
    });
  }
  detail(userId: string, organizationId: string, memberId: string) {
    return this.access.withAccess(userId, organizationId, false, async (tx) => {
      const [row] = await tx
        .select(fields)
        .from(organizationCustomers)
        .innerJoin(customers, eq(customers.id, organizationCustomers.customerId))
        .leftJoin(membershipCustomerLevels, levelJoins.customer)
        .leftJoin(membershipLevels, levelJoins.level)
        .leftJoin(membershipSettings, levelJoins.settings)
        .where(and(eq(organizationCustomers.organizationId, organizationId), eq(organizationCustomers.id, memberId)));
      if (!row) throw new ConsoleNotFoundError();
      return toProfile(row);
    });
  }
  /**
   * One member's profile for the organization's own server (API key). Reads on the connection's own
   * role, as the console does: the tenant role cannot read `customers`, where the name and email are.
   * The organization filter keeps every other organization's members out. Undefined when the member
   * is not in this organization.
   */
  async profile(organizationId: string, memberId: string): Promise<MemberProfile | undefined> {
    const [row] = await this.db
      .select(fields)
      .from(organizationCustomers)
      .innerJoin(customers, eq(customers.id, organizationCustomers.customerId))
      .leftJoin(membershipCustomerLevels, levelJoins.customer)
      .leftJoin(membershipLevels, levelJoins.level)
      .leftJoin(membershipSettings, levelJoins.settings)
      .where(and(eq(organizationCustomers.organizationId, organizationId), eq(organizationCustomers.id, memberId)));
    return row && toProfile(row);
  }
  patch(userId: string, organizationId: string, memberId: string, input: MemberProfilePatch) {
    return this.access.withAccess(userId, organizationId, true, async (tx) => {
      const ofMember = and(
        eq(organizationCustomers.organizationId, organizationId),
        eq(organizationCustomers.id, memberId),
      );
      const [before] = await tx.select().from(organizationCustomers).where(ofMember).for('update');
      if (!before) throw new ConsoleNotFoundError();
      // Back to ACTIVE takes a place under the license, like a new member does (OCT-329). The member
      // row is locked before the license row, the same order as enrolling one.
      if (input.status === 'ACTIVE' && before.status !== 'ACTIVE')
        await requireLicenseCapacity(tx, organizationId, 'members', () => activeMemberCount(tx, organizationId));
      await tx
        .update(organizationCustomers)
        .set({ ...input, updatedAt: new Date() })
        .where(ofMember);
      // Only what actually changed, `metadata` by content (Postgres reorders jsonb keys). Personal
      // values stay out: field names, and the status itself.
      const previous = before as Record<string, unknown>;
      const changed = Object.entries(input)
        .filter(([key, value]) => canonicalJson(previous[key] ?? null) !== canonicalJson(value ?? null))
        .map(([key]) => key)
        .sort();
      if (changed.length > 0) {
        const statusChanged = changed.includes('status');
        await recordAudit(tx, {
          organizationId,
          action:
            statusChanged && input.status === 'BLOCKED'
              ? 'member.blocked'
              : statusChanged && before.status === 'BLOCKED'
                ? 'member.unblocked'
                : 'member.updated',
          targetType: 'member',
          targetId: memberId,
          changes: {
            fields: changed,
            ...(statusChanged ? { status: { from: before.status, to: input.status } } : {}),
          },
        });
      }
      return { updated: true };
    });
  }
}
