import { Inject, Injectable } from '@nestjs/common';
import { and, asc, desc, eq, gt, ilike, inArray, ne, or, sql } from 'drizzle-orm';
import type {
  MemberDirectoryQuery,
  MemberProfile,
  MemberProfilePatch,
  MembershipLevelSource,
  MembershipMode,
  PlatformPerson,
} from '@octap/contracts';
import { DRIZZLE_DB, type DrizzleDb } from '../postgres.provider.js';

type Tx = Parameters<Parameters<DrizzleDb['transaction']>[0]>[0];
import { ConsoleNotFoundError, ConsoleOrganizationsRepository } from './console-organizations.repository.js';
import { customers, organizationCustomers } from '../schema/members.schema.js';
import { organizations } from '../schema/organizations.schema.js';
import { membershipCustomerLevels, membershipLevels, membershipSettings } from '../schema/membership.schema.js';
import { levelColumns, levelJoins, toCustomerLevel } from './membership.repository.js';
import { recordAudit, recordPlatformRead } from './audit.repository.js';
import { canonicalJson } from './operations.repository.js';
import { activeMemberCount, requireLicenseCapacity } from './license-enforcement.js';

/**
 * What a member told one business: the number they gave it and verified, and the sign-up details its
 * page asked for. Each business has its own; another business's never shows. Spread into a select on
 * `organization_customers`, as here and in the members CSV.
 */
export const memberDetails = {
  phoneNumber: organizationCustomers.phoneNumber,
  phoneVerifiedAt: organizationCustomers.phoneVerifiedAt,
  dateOfBirth: organizationCustomers.dateOfBirth,
  gender: organizationCustomers.gender,
  address: organizationCustomers.address,
  occupation: organizationCustomers.occupation,
  monthlyIncome: organizationCustomers.monthlyIncome,
  maritalStatus: organizationCustomers.maritalStatus,
  emailMarketingConsentAt: organizationCustomers.emailMarketingConsentAt,
  smsMarketingConsentAt: organizationCustomers.smsMarketingConsentAt,
  zaloMarketingConsentAt: organizationCustomers.zaloMarketingConsentAt,
};

const fields = {
  id: organizationCustomers.id,
  endUserId: organizationCustomers.customerId,
  displayName: organizationCustomers.displayName,
  email: customers.email,
  ...memberDetails,
  status: organizationCustomers.status,
  metadata: organizationCustomers.metadata,
  joinedAt: organizationCustomers.joinedAt,
  levelId: levelColumns.id,
  levelName: levelColumns.name,
  levelSource: levelColumns.source,
  levelReachedAt: levelColumns.reachedAt,
  levelMultiplierBps: levelColumns.multiplierBps,
  levelMode: levelColumns.mode,
};
type Row = Omit<MemberProfile, 'joinedAt' | 'phoneVerifiedAt' | 'level' | 'marketingConsent'> & {
  joinedAt: Date;
  emailMarketingConsentAt: Date | null;
  smsMarketingConsentAt: Date | null;
  zaloMarketingConsentAt: Date | null;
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
  emailMarketingConsentAt,
  smsMarketingConsentAt,
  zaloMarketingConsentAt,
  ...row
}: Row): MemberProfile {
  return {
    ...row,
    marketingConsent: {
      email: emailMarketingConsentAt?.toISOString() ?? null,
      sms: smsMarketingConsentAt?.toISOString() ?? null,
      zalo: zaloMarketingConsentAt?.toISOString() ?? null,
    },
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
    return this.access.withAccess(userId, organizationId, false, (tx) => this.page(tx, organizationId, query));
  }
  /**
   * Platform: any organization's members, in any status (suspended and closed too), read-only, as its
   * console lists them. Recorded in that organization's audit log (`platform.members.read`).
   */
  platformList(userId: string, organizationId: string, query: MemberDirectoryQuery) {
    return this.access.withPlatformAdmin(userId, organizationId, async (tx) => {
      const page = await this.page(tx, organizationId, query);
      await recordPlatformRead(tx as unknown as DrizzleDb, organizationId, 'platform.members.read', {
        view: 'list',
        // Never the search text itself: a name, an email or a phone number is personal.
        filters: { status: query.status ?? null, levelId: query.levelId ?? null, search: Boolean(query.q) },
      });
      return page;
    });
  }
  /**
   * Platform: one member of any organization, read-only, and what `read` reads of them (their balance,
   * their points history). Recorded in that organization's audit log after the read succeeds, with
   * `view` saying what was read; a read that fails records nothing.
   */
  platformMember<T>(
    userId: string,
    organizationId: string,
    memberId: string,
    view: 'detail' | 'transactions',
    filters: Record<string, unknown>,
    read: (member: MemberProfile) => Promise<T>,
  ) {
    return this.access.withPlatformAdmin(userId, organizationId, async (tx) => {
      const result = await read(await this.one(tx, organizationId, memberId));
      await recordPlatformRead(tx as unknown as DrizzleDb, organizationId, 'platform.members.read', {
        view,
        memberId,
        ...(view === 'transactions' ? { filters } : {}),
      });
      return result;
    });
  }
  /**
   * Platform: the people with this exact email (their OctaP account) or this exact phone number (one
   * they gave a business), each with every organization they are a member of. Each organization in
   * the answer records the lookup in its audit log, never the email or number itself.
   */
  platformPeople(userId: string, match: { email?: string; phoneNumber?: string }): Promise<PlatformPerson[]> {
    return this.access.withPlatformAdmin(userId, null, async (tx) => {
      const byEmail = match.email
        ? await tx
            .select({ id: customers.id })
            .from(customers)
            .where(sql`lower(${customers.email}) = ${match.email}`)
        : [];
      const byPhone = match.phoneNumber
        ? await tx
            .selectDistinct({ id: organizationCustomers.customerId })
            .from(organizationCustomers)
            .where(eq(organizationCustomers.phoneNumber, match.phoneNumber))
        : [];
      const ids = [...new Set([...byEmail, ...byPhone].map((row) => row.id))];
      if (!ids.length) return [];
      const rows = await tx
        .select({
          customerId: customers.id,
          email: customers.email,
          customerStatus: customers.status,
          createdAt: customers.createdAt,
          organizationId: organizations.id,
          organizationName: organizations.name,
          organizationStatus: organizations.status,
          memberId: organizationCustomers.id,
          displayName: organizationCustomers.displayName,
          status: organizationCustomers.status,
          joinedAt: organizationCustomers.joinedAt,
        })
        .from(customers)
        .leftJoin(organizationCustomers, eq(organizationCustomers.customerId, customers.id))
        .leftJoin(organizations, eq(organizations.id, organizationCustomers.organizationId))
        .where(inArray(customers.id, ids))
        .orderBy(asc(customers.createdAt), desc(organizationCustomers.joinedAt));
      const people = new Map<string, PlatformPerson>();
      for (const row of rows) {
        const person =
          people.get(row.customerId) ??
          people
            .set(row.customerId, {
              customerId: row.customerId,
              email: row.email,
              status: row.customerStatus,
              createdAt: row.createdAt.toISOString(),
              memberships: [],
            })
            .get(row.customerId)!;
        if (row.memberId && row.organizationId)
          person.memberships.push({
            organizationId: row.organizationId,
            organizationName: row.organizationName ?? '',
            organizationStatus: row.organizationStatus ?? '',
            memberId: row.memberId,
            displayName: row.displayName,
            status: row.status ?? '',
            joinedAt: row.joinedAt!.toISOString(),
          });
      }
      const found = [...people.values()];
      // Every organization that learns OctaP looked: which of its members, never what was searched.
      const seen = new Map<string, string[]>();
      for (const person of found)
        for (const membership of person.memberships)
          seen.set(membership.organizationId, [...(seen.get(membership.organizationId) ?? []), membership.memberId]);
      for (const [organizationId, memberIds] of seen)
        await recordPlatformRead(tx as unknown as DrizzleDb, organizationId, 'platform.members.read', {
          view: 'lookup',
          memberIds,
        });
      return found;
    });
  }
  private async page(tx: Tx, organizationId: string, query: MemberDirectoryQuery) {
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
          query.levelId
            ? and(eq(membershipCustomerLevels.levelId, query.levelId), ne(membershipSettings.mode, 'OFF'))
            : undefined,
          pattern
            ? or(
                ilike(organizationCustomers.displayName, pattern),
                ilike(customers.email, pattern),
                // Only the number the customer gave this business finds them.
                ilike(organizationCustomers.phoneNumber, pattern),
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
  }
  detail(userId: string, organizationId: string, memberId: string) {
    return this.access.withAccess(userId, organizationId, false, (tx) => this.one(tx, organizationId, memberId));
  }
  private async one(tx: Tx, organizationId: string, memberId: string) {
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
  /**
   * Blocking or unblocking alone is an Owner's or a Business Developer's (role gaps, Hiếu 2026-12-21);
   * any change to metadata stays the Owner's. Both under the same locks.
   */
  patch(userId: string, organizationId: string, memberId: string, input: MemberProfilePatch) {
    const statusOnly = Object.keys(input).every((key) => key === 'status');
    const access = statusOnly
      ? <T>(action: (tx: Tx) => Promise<T>) => this.access.withEditorWriteAccess(userId, organizationId, action)
      : <T>(action: (tx: Tx) => Promise<T>) => this.access.withAccess(userId, organizationId, true, action);
    return access(async (tx) => {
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
