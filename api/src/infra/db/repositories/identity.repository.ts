import { Inject, Injectable } from '@nestjs/common';
import type { SignerRefusedRepeatedlyEventData } from '@octap/contracts';
import { and, eq, isNull, ne, sql } from 'drizzle-orm';
import { DRIZZLE_DB, type DrizzleDb } from '../postgres.provider.js';
import { endUsers, organizationEndUsers } from '../schema/members.schema.js';
import { organizations } from '../schema/organizations.schema.js';
import { activeMemberCount, requireLicenseCapacity } from './license-enforcement.js';
import { requestLevelCheck } from './membership.repository.js';
import { recordEvent, recordInternalEvent } from './events.repository.js';
import { withTenant } from '../rls.js';

/** Eligibility changed after the service's early check, so nothing was written. */
export class EnrollmentRefusedError extends Error {
  constructor(readonly reason: 'ORGANIZATION_NOT_ACTIVE' | 'CUSTOMER_NOT_ACTIVE') {
    super(reason);
    this.name = 'EnrollmentRefusedError';
  }
}

/** The profile Google gives at sign-in (OCT-280). */
export interface GoogleProfile {
  email: string | null;
  displayName: string | null;
  avatarUrl: string | null;
}

/**
 * Set in `end_users.metadata` once the customer chose their own name: Google's name stops replacing
 * it at sign-in. Before that, the name follows Google.
 */
const OWN_NAME = 'ownName';

export function hasOwnName(metadata: unknown): boolean {
  return (metadata as Record<string, unknown> | null)?.[OWN_NAME] === true;
}

/** Postgres's unique violation, as postgres.js reports it, possibly wrapped by drizzle. */
type Tx = Parameters<Parameters<DrizzleDb['transaction']>[0]>[0];

/** Records a business's consent to the customer's number; the first consent stays (OCT-424). */
async function shareWith(db: DrizzleDb | Tx, organizationId: string, endUserId: string, at: Date) {
  await db
    .update(organizationEndUsers)
    .set({ phoneConsentAt: at, updatedAt: at })
    .where(
      and(
        eq(organizationEndUsers.organizationId, organizationId),
        eq(organizationEndUsers.endUserId, endUserId),
        isNull(organizationEndUsers.phoneConsentAt),
      ),
    );
}

function isUniqueViolation(err: unknown): boolean {
  const code = (value: unknown) => (value as { code?: unknown } | null)?.code;
  return code(err) === '23505' || code((err as { cause?: unknown } | null)?.cause) === '23505';
}

@Injectable()
export class IdentityRepository {
  constructor(@Inject(DRIZZLE_DB) private readonly db: DrizzleDb) {}

  async findEndUserBySuiAddress(suiAddress: string) {
    return this.db.query.endUsers.findFirst({ where: eq(endUsers.suiAddress, suiAddress) });
  }

  /** Returns undefined when a concurrent request already created this address's end user. */
  async createEndUser(params: { suiAddress: string }) {
    const [created] = await this.db
      .insert(endUsers)
      .values(params)
      .onConflictDoNothing({ target: endUsers.suiAddress })
      .returning();
    return created;
  }

  /**
   * Keeps Google's email, name and picture on the customer, when they changed. An email another
   * customer already has is left out (it should not happen: one Google account gives one address),
   * so a sign-in never fails over it. Then nothing is written unless `otherChanged` (the name or
   * picture changed): `undefined`, the customer as they were.
   */
  async updateGoogleProfile(endUserId: string, profile: GoogleProfile, { otherChanged = true } = {}) {
    const update = async (values: Partial<GoogleProfile>) => {
      const [row] = await this.db
        .update(endUsers)
        .set({ ...values, updatedAt: new Date() })
        .where(eq(endUsers.id, endUserId))
        .returning();
      return row;
    };
    const { email, ...rest } = profile;
    if (email) {
      const [taken] = await this.db
        .select({ id: endUsers.id })
        .from(endUsers)
        .where(and(eq(endUsers.email, email), ne(endUsers.id, endUserId)));
      if (!taken) {
        try {
          return await update({ email, ...rest });
        } catch (err: unknown) {
          if (!isUniqueViolation(err)) throw err;
        }
      }
    }
    return otherChanged ? update(rest) : undefined;
  }

  /** The name the customer chose; Google's name won't replace it from now on. */
  async setCustomerName(endUserId: string, displayName: string) {
    const [row] = await this.db
      .update(endUsers)
      .set({
        displayName,
        metadata: sql`coalesce(${endUsers.metadata}, '{}'::jsonb) || ${JSON.stringify({ [OWN_NAME]: true })}::jsonb`,
        updatedAt: new Date(),
      })
      .where(eq(endUsers.id, endUserId))
      .returning();
    return row;
  }

  /** The optional details a new customer gave at sign-up; a detail left out keeps what was there. */
  async setCustomerProfile(
    endUserId: string,
    profile: { dateOfBirth?: string; gender?: 'MALE' | 'FEMALE' | 'OTHER'; address?: string },
  ) {
    if (!Object.keys(profile).length) return;
    await this.db
      .update(endUsers)
      .set({ ...profile, updatedAt: new Date() })
      .where(eq(endUsers.id, endUserId));
  }

  /** Adds to the details a customer shares with one business, as they join it. */
  async shareProfile(organizationId: string, endUserId: string, fields: string[]): Promise<void> {
    if (!fields.length) return;
    await this.db
      .update(organizationEndUsers)
      .set({
        sharedProfileFields: sql`array(select distinct unnest(${organizationEndUsers.sharedProfileFields} || ${fields}::text[]))`,
        updatedAt: new Date(),
      })
      .where(
        and(eq(organizationEndUsers.organizationId, organizationId), eq(organizationEndUsers.endUserId, endUserId)),
      );
  }

  /** Whether the customer belongs to any business yet: one who does is an existing customer. */
  async hasMembership(endUserId: string): Promise<boolean> {
    const [row] = await this.db
      .select({ id: organizationEndUsers.id })
      .from(organizationEndUsers)
      .where(eq(organizationEndUsers.endUserId, endUserId))
      .limit(1);
    return Boolean(row);
  }

  /** Whether another customer has this number (OCT-280: one number per customer). */
  async phoneTakenByOther(endUserId: string, phoneNumber: string): Promise<boolean> {
    const [row] = await this.db
      .select({ id: endUsers.id })
      .from(endUsers)
      .where(and(eq(endUsers.phoneNumber, phoneNumber), ne(endUsers.id, endUserId)));
    return Boolean(row);
  }

  /**
   * Sets the customer's verified number, replacing (and so releasing) any number they had. `TAKEN`
   * when another customer has it, also when they got it a moment earlier. `consentFor`: the business
   * the customer agreed to share it with, when they are already its member (OCT-424); a business that
   * had their consent before keeps it, for the new number too.
   */
  async setVerifiedPhone(
    endUserId: string,
    phoneNumber: string,
    at: { verifiedAt: Date; consentAt: Date },
    consentFor?: string,
  ): Promise<'SET' | 'TAKEN'> {
    if (await this.phoneTakenByOther(endUserId, phoneNumber)) return 'TAKEN';
    try {
      await this.db.transaction(async (tx) => {
        await tx
          .update(endUsers)
          .set({
            phoneNumber,
            phoneVerifiedAt: at.verifiedAt,
            phoneConsentAt: sql`coalesce(${endUsers.phoneConsentAt}, ${at.consentAt.toISOString()}::timestamptz)`,
            updatedAt: at.verifiedAt,
          })
          .where(eq(endUsers.id, endUserId));
        if (consentFor) await shareWith(tx, consentFor, endUserId, at.consentAt);
      });
      return 'SET';
    } catch (err: unknown) {
      if (isUniqueViolation(err)) return 'TAKEN';
      throw err;
    }
  }

  async findEndUserById(endUserId: string) {
    return this.db.query.endUsers.findFirst({ where: eq(endUsers.id, endUserId) });
  }

  /** `signer.refused_repeatedly` (T-L2), for System Admins: the signing frame keeps refusing this store. */
  async recordSignerRefusedRepeatedly(organizationId: string, payload: SignerRefusedRepeatedlyEventData) {
    await withTenant(this.db, organizationId, (tx) =>
      recordInternalEvent(tx, { organizationId, type: 'signer.refused_repeatedly', payload }),
    );
  }

  /** What the hosted sign-in needs to know about an organization (OCT-394). */
  async findSignInOrganization(organizationId: string) {
    const [row] = await this.db
      .select({
        name: organizations.name,
        logoUrl: organizations.logoUrl,
        status: organizations.status,
        signInOrigins: organizations.signInOrigins,
        signInProfileFields: organizations.signInProfileFields,
      })
      .from(organizations)
      .where(eq(organizations.id, organizationId));
    return row;
  }

  /**
   * Which of `origins` another organization also lists: left over from before one website, one
   * organization.
   */
  async findSignInOriginsListedElsewhere(organizationId: string, origins: string[]): Promise<Set<string>> {
    if (!origins.length) return new Set();
    const rows = await this.db
      .select({ origins: organizations.signInOrigins })
      .from(organizations)
      .where(
        and(
          ne(organizations.id, organizationId),
          // An archived organization's websites are free again (T4).
          ne(organizations.status, 'ARCHIVED'),
          sql`${organizations.signInOrigins} && array[${sql.join(
            origins.map((origin) => sql`${origin}`),
            sql`, `,
          )}]::text[]`,
        ),
      );
    return new Set(rows.flatMap((row) => row.origins.filter((origin) => origins.includes(origin))));
  }

  async findOrganizationStatus(organizationId: string) {
    const [row] = await this.db
      .select({ status: organizations.status })
      .from(organizations)
      .where(eq(organizations.id, organizationId));
    return row?.status;
  }

  async findEnrollment(organizationId: string, endUserId: string) {
    return this.db.query.organizationEndUsers.findFirst({
      where: and(
        eq(organizationEndUsers.organizationId, organizationId),
        eq(organizationEndUsers.endUserId, endUserId),
      ),
    });
  }

  /**
   * Returns undefined when a concurrent request already enrolled this end user in this organization.
   * The share locks serialize against a suspension or block: whichever commits first, the other sees
   * it, so a membership can never be created after one of them has committed.
   */
  /** The customer agrees to share their number with a business they are already a member of (OCT-424). */
  async sharePhone(organizationId: string, endUserId: string, at: Date): Promise<void> {
    await shareWith(this.db, organizationId, endUserId, at);
  }

  /**
   * `phoneConsentAt`: the customer shares their number with this business as they join it (OCT-424).
   * `sharedProfileFields`: the details from the sign-up form they share with it too.
   */
  async enroll(params: {
    organizationId: string;
    endUserId: string;
    phoneConsentAt?: Date;
    sharedProfileFields?: string[];
  }) {
    return this.db.transaction(async (tx) => {
      const [organization] = await tx
        .select({ status: organizations.status })
        .from(organizations)
        .where(eq(organizations.id, params.organizationId))
        .for('share');
      if (organization?.status !== 'ACTIVE') throw new EnrollmentRefusedError('ORGANIZATION_NOT_ACTIVE');

      const [endUser] = await tx
        .select({ status: endUsers.status })
        .from(endUsers)
        .where(eq(endUsers.id, params.endUserId))
        .for('share');
      if (endUser?.status !== 'ACTIVE') throw new EnrollmentRefusedError('CUSTOMER_NOT_ACTIVE');

      // A new member counts against the license (OCT-329); one already enrolled doesn't.
      const enrolled = await tx
        .select({ id: organizationEndUsers.id })
        .from(organizationEndUsers)
        .where(
          and(
            eq(organizationEndUsers.organizationId, params.organizationId),
            eq(organizationEndUsers.endUserId, params.endUserId),
          ),
        );
      if (!enrolled.length)
        await requireLicenseCapacity(tx, params.organizationId, 'members', () =>
          activeMemberCount(tx, params.organizationId),
        );

      const [created] = await tx
        .insert(organizationEndUsers)
        .values(params)
        .onConflictDoNothing({ target: [organizationEndUsers.organizationId, organizationEndUsers.endUserId] })
        .returning();
      if (created) {
        // The lowest level may be open to a customer who has bought nothing yet (OCT-408).
        await requestLevelCheck(tx, params.organizationId, created.id);
        await withTenant(tx, params.organizationId, (inTenant) =>
          recordEvent(inTenant, {
            organizationId: params.organizationId,
            type: 'member.created',
            payload: {
              organizationEndUserId: created.id,
              externalMemberId: created.externalMemberId,
              phoneShared: created.phoneConsentAt !== null,
              joinedAt: created.joinedAt.toISOString(),
            },
          }),
        );
      }
      return created;
    });
  }
}
