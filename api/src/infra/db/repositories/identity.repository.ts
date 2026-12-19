import { Inject, Injectable } from '@nestjs/common';
import type { SignerRefusedRepeatedlyEventData } from '@octap/contracts';
import { and, eq, inArray, ne, sql } from 'drizzle-orm';
import { DRIZZLE_DB, type DrizzleDb } from '../postgres.provider.js';
import { customers, organizationCustomers } from '../schema/members.schema.js';
import { organizations } from '../schema/organizations.schema.js';
import { voucherOwnerships, vouchers } from '../schema/rewards.schema.js';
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

/** The profile Google gives at sign-in (OCT-280): kept on the customer, the same at every business. */
export interface GoogleProfile {
  email: string | null;
  avatarUrl: string | null;
}

/** What a customer gives one business as they join it: a name, a verified number, and its sign-up details. */
export interface MemberDetails extends Partial<
  Pick<
    typeof organizationCustomers.$inferInsert,
    | 'dateOfBirth'
    | 'gender'
    | 'address'
    | 'occupation'
    | 'monthlyIncome'
    | 'maritalStatus'
    | 'emailMarketingConsentAt'
    | 'smsMarketingConsentAt'
    | 'zaloMarketingConsentAt'
  >
> {
  displayName: string | null;
  phoneNumber: string;
  phoneVerifiedAt: Date;
  /** When they agreed to give this business their details. */
  infoConsentAt: Date;
}

/** Another member of this business already has the number. */
export class PhoneTakenError extends Error {
  constructor() {
    super('PHONE_TAKEN');
    this.name = 'PhoneTakenError';
  }
}

function isUniqueViolation(err: unknown): boolean {
  const code = (value: unknown) => (value as { code?: unknown } | null)?.code;
  return code(err) === '23505' || code((err as { cause?: unknown } | null)?.cause) === '23505';
}

const memberOf = (organizationId: string, customerId: string) =>
  and(eq(organizationCustomers.organizationId, organizationId), eq(organizationCustomers.customerId, customerId));

@Injectable()
export class IdentityRepository {
  constructor(@Inject(DRIZZLE_DB) private readonly db: DrizzleDb) {}

  async findCustomerBySuiAddress(suiAddress: string) {
    return this.db.query.customers.findFirst({ where: eq(customers.suiAddress, suiAddress) });
  }

  /** Returns undefined when a concurrent request already created this address's customer. */
  async createCustomer(params: { suiAddress: string }) {
    const [created] = await this.db
      .insert(customers)
      .values(params)
      .onConflictDoNothing({ target: customers.suiAddress })
      .returning();
    return created;
  }

  /**
   * Keeps Google's email and picture on the customer, when they changed. An email another customer
   * already has is left out (it should not happen: one Google account gives one address), so a
   * sign-in never fails over it. Then nothing is written unless `otherChanged` (the picture changed):
   * `undefined`, the customer as they were.
   */
  async updateGoogleProfile(customerId: string, profile: GoogleProfile, { otherChanged = true } = {}) {
    const update = async (values: Partial<GoogleProfile>) => {
      const [row] = await this.db
        .update(customers)
        .set({ ...values, updatedAt: new Date() })
        .where(eq(customers.id, customerId))
        .returning();
      return row;
    };
    const { email, ...rest } = profile;
    if (email) {
      const [taken] = await this.db
        .select({ id: customers.id })
        .from(customers)
        .where(and(eq(customers.email, email), ne(customers.id, customerId)));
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

  /** Whether another member of this business has this number: one member per number in a business. */
  async phoneTakenAt(organizationId: string, customerId: string, phoneNumber: string): Promise<boolean> {
    const [row] = await this.db
      .select({ id: organizationCustomers.id })
      .from(organizationCustomers)
      .where(
        and(
          eq(organizationCustomers.organizationId, organizationId),
          eq(organizationCustomers.phoneNumber, phoneNumber),
          ne(organizationCustomers.customerId, customerId),
        ),
      );
    return Boolean(row);
  }

  /**
   * A member's new verified number at this business, replacing (and so releasing) the one it had.
   * `TAKEN` when another member of the business has it, also when they got it a moment earlier;
   * `NOT_MEMBER` when the customer isn't one. The first consent stays.
   */
  async setMemberPhone(
    organizationId: string,
    customerId: string,
    phoneNumber: string,
    at: { verifiedAt: Date; consentAt: Date },
  ): Promise<'SET' | 'TAKEN' | 'NOT_MEMBER'> {
    if (await this.phoneTakenAt(organizationId, customerId, phoneNumber)) return 'TAKEN';
    try {
      const updated = await this.db
        .update(organizationCustomers)
        .set({
          phoneNumber,
          phoneVerifiedAt: at.verifiedAt,
          infoConsentAt: sql`coalesce(${organizationCustomers.infoConsentAt}, ${at.consentAt.toISOString()}::timestamptz)`,
          updatedAt: at.verifiedAt,
        })
        .where(memberOf(organizationId, customerId))
        .returning({ id: organizationCustomers.id });
      return updated.length ? 'SET' : 'NOT_MEMBER';
    } catch (err: unknown) {
      if (isUniqueViolation(err)) return 'TAKEN';
      throw err;
    }
  }

  /**
   * What a customer gave a business they turned out to have joined already (two tabs signing up at
   * once). Throws `PhoneTakenError` when another member has the number.
   */
  async setMemberDetails(organizationId: string, customerId: string, details: MemberDetails): Promise<void> {
    try {
      await this.db
        .update(organizationCustomers)
        .set({ ...details, updatedAt: new Date() })
        .where(memberOf(organizationId, customerId));
    } catch (err: unknown) {
      if (isUniqueViolation(err)) throw new PhoneTakenError();
      throw err;
    }
  }

  async findCustomerById(customerId: string) {
    return this.db.query.customers.findFirst({ where: eq(customers.id, customerId) });
  }

  /** `signer.refused_repeatedly` (T-L2), for System Admins: the signing frame keeps refusing this store. */
  async recordSignerRefusedRepeatedly(organizationId: string, payload: SignerRefusedRepeatedlyEventData) {
    await withTenant(this.db, organizationId, (tx) =>
      recordInternalEvent(tx, { organizationId, type: 'signer.refused_repeatedly', payload }),
    );
  }

  /**
   * The vouchers a transaction waiting for a signature is about, as the signing frame shows them: the
   * voucher a claim buys (`voucherId`) or the vouchers an order uses (`ownershipIds`, in their order).
   * Only this organization's: another organization's ids find nothing.
   */
  async findVouchersToSign(
    organizationId: string,
    target: { voucherId?: string; ownershipIds?: string[] },
  ): Promise<Array<{ title: string; code: string | null }>> {
    return withTenant(this.db, organizationId, async (tx) => {
      if (target.voucherId) {
        return tx
          .select({ title: vouchers.title, code: vouchers.code })
          .from(vouchers)
          .where(and(eq(vouchers.organizationId, organizationId), eq(vouchers.id, target.voucherId)));
      }
      const ids = target.ownershipIds ?? [];
      if (!ids.length) return [];
      const rows = await tx
        .select({ id: voucherOwnerships.id, title: vouchers.title, code: vouchers.code })
        .from(voucherOwnerships)
        .innerJoin(vouchers, eq(vouchers.id, voucherOwnerships.voucherId))
        .where(and(eq(vouchers.organizationId, organizationId), inArray(voucherOwnerships.id, ids)));
      const byId = new Map(rows.map((row) => [row.id, { title: row.title, code: row.code }]));
      return ids.flatMap((id) => byId.get(id) ?? []);
    });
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

  async findEnrollment(organizationId: string, customerId: string) {
    return this.db.query.organizationCustomers.findFirst({
      where: and(
        eq(organizationCustomers.organizationId, organizationId),
        eq(organizationCustomers.customerId, customerId),
      ),
    });
  }

  /**
   * Returns undefined when a concurrent request already enrolled this customer in this organization.
   * The share locks serialize against a suspension or block: whichever commits first, the other sees
   * it, so a membership can never be created after one of them has committed. `details`: what the
   * customer gives the business as they join it. Throws `PhoneTakenError` when another member of the
   * business has the number.
   */
  async enroll(params: { organizationId: string; customerId: string; details?: MemberDetails }) {
    try {
      return await this.enrollOnce(params);
    } catch (err: unknown) {
      if (isUniqueViolation(err) && params.details) throw new PhoneTakenError();
      throw err;
    }
  }

  private async enrollOnce(params: { organizationId: string; customerId: string; details?: MemberDetails }) {
    return this.db.transaction(async (tx) => {
      const [organization] = await tx
        .select({ status: organizations.status })
        .from(organizations)
        .where(eq(organizations.id, params.organizationId))
        .for('share');
      if (organization?.status !== 'ACTIVE') throw new EnrollmentRefusedError('ORGANIZATION_NOT_ACTIVE');

      const [customer] = await tx
        .select({ status: customers.status })
        .from(customers)
        .where(eq(customers.id, params.customerId))
        .for('share');
      if (customer?.status !== 'ACTIVE') throw new EnrollmentRefusedError('CUSTOMER_NOT_ACTIVE');

      // A new member counts against the license (OCT-329); one already enrolled doesn't.
      const enrolled = await tx
        .select({ id: organizationCustomers.id })
        .from(organizationCustomers)
        .where(
          and(
            eq(organizationCustomers.organizationId, params.organizationId),
            eq(organizationCustomers.customerId, params.customerId),
          ),
        );
      if (!enrolled.length)
        await requireLicenseCapacity(tx, params.organizationId, 'members', () =>
          activeMemberCount(tx, params.organizationId),
        );

      const [created] = await tx
        .insert(organizationCustomers)
        .values({ organizationId: params.organizationId, customerId: params.customerId, ...params.details })
        .onConflictDoNothing({ target: [organizationCustomers.organizationId, organizationCustomers.customerId] })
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
              phoneShared: created.phoneNumber !== null,
              joinedAt: created.joinedAt.toISOString(),
            },
          }),
        );
      }
      return created;
    });
  }
}
