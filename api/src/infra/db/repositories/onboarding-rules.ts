import { and, eq, gt, inArray, isNull, ne, or, sql } from 'drizzle-orm';
import { MAX_ORGANIZATIONS_PER_ACCOUNT, ORGANIZATIONS_PER_ACCOUNT } from '@octap/contracts';
import type { DrizzleDb } from '../postgres.provider.js';
import { organizationChangeRequests, organizationMemberships, systemUsers } from '../schema/auth.schema.js';
import {
  organizationIdentityDetails,
  organizations,
  organizationVerificationEvidence,
  organizationVerifications,
} from '../schema/organizations.schema.js';
import { ConsoleConflictError, ConsoleNotFoundError } from './console-access.js';

/**
 * A request a System Admin can decide, for a query joining `organizations`: any change request, and an
 * application only once eKYC passed (`VERIFIED`, or `IN_REVIEW` for papers, a certificate with no CCCD
 * or a claim clash). An application still trying stays the person's (decided 2026-12-21).
 */
export const applicationReady = or(
  ne(organizationChangeRequests.requestType, 'CREATE_ORGANIZATION'),
  inArray(organizations.verificationStatus, ['VERIFIED', 'IN_REVIEW']),
);

/** Every account's organization limit: Core's `ORGANIZATIONS_PER_ACCOUNT` setting, 6 unless set. */
export function defaultOrganizationLimit(): number {
  const value = Number(process.env.ORGANIZATIONS_PER_ACCOUNT?.trim() || NaN);
  return Number.isInteger(value) && value >= 1 && value <= MAX_ORGANIZATIONS_PER_ACCOUNT
    ? value
    : ORGANIZATIONS_PER_ACCOUNT;
}

/** The limit that applies to an account: its own, given by a System Admin, or the default. */
export const organizationLimitOf = (own: number | null | undefined) => own ?? defaultOrganizationLimit();

/**
 * The organizations an account holds: the ones it owns (an ACTIVE Owner membership of an organization
 * that isn't archived), and the ones it applied for that wait for approval (the initial Owner of a
 * PENDING `CREATE_ORGANIZATION` request). The phone, CCCD and tax ID rules and the limit count these.
 */
export async function organizationsOfAccount(tx: DrizzleDb, userId: string): Promise<string[]> {
  const owned = await tx
    .select({ id: organizationMemberships.organizationId })
    .from(organizationMemberships)
    .innerJoin(organizations, eq(organizations.id, organizationMemberships.organizationId))
    .where(
      and(
        eq(organizationMemberships.systemUserId, userId),
        eq(organizationMemberships.role, 'OWNER'),
        eq(organizationMemberships.status, 'ACTIVE'),
        ne(organizations.status, 'ARCHIVED'),
      ),
    );
  const pending = await tx
    .select({ id: organizationChangeRequests.organizationId })
    .from(organizationChangeRequests)
    .where(
      and(
        eq(organizationChangeRequests.requestType, 'CREATE_ORGANIZATION'),
        eq(organizationChangeRequests.status, 'PENDING'),
        sql`coalesce(${organizationChangeRequests.payload} ->> 'initialOwnerId', ${organizationChangeRequests.requestedById}::text) = ${userId}`,
      ),
    );
  return [...new Set([...owned, ...pending].map((row) => row.id).filter((id): id is string => !!id))];
}

/**
 * Checks the account may apply for one more organization at all: a verified phone number and the
 * person's own name (`requirePhone`, false when a System Admin applies for them), and fewer than its
 * organization limit (`organizationLimitOf`). With `lock`, locks the account (FOR UPDATE, so two
 * applications at once queue up). Returns the account's organizations. Runs before anything that
 * fetches a page or compares a CCCD or tax ID; the form's early checks (the details step, the
 * register lookup) pass `requirePhone` false, since the form asks the phone and name after them.
 */
export async function requireApplicantReady(
  tx: DrizzleDb,
  userId: string,
  requirePhone: boolean,
  lock: boolean,
): Promise<string[]> {
  const query = tx
    .select({
      phoneVerifiedAt: systemUsers.phoneVerifiedAt,
      firstName: systemUsers.firstName,
      organizationLimit: systemUsers.organizationLimit,
    })
    .from(systemUsers)
    .where(eq(systemUsers.id, userId));
  const [user] = lock ? await query.for('update') : await query;
  if (!user) throw new ConsoleNotFoundError('User not found');
  if (requirePhone && !user.phoneVerifiedAt)
    throw new ConsoleConflictError('Verify your phone number before applying for an organization');
  if (requirePhone && !user.firstName)
    throw new ConsoleConflictError('Add your first and last name before applying for an organization');
  const own = await organizationsOfAccount(tx, userId);
  const limit = organizationLimitOf(user.organizationLimit);
  if (own.length >= limit)
    throw new ConsoleConflictError(
      `This account can hold at most ${limit} organizations, counting those waiting for approval`,
    );
  return own;
}

/**
 * Locks the account and checks it may apply for one more organization (`requireApplicantReady`), with
 * a CCCD and tax ID no other account's approved or verified organization holds. Throws `ConsoleConflictError` with
 * a message the person can act on.
 */
export async function requireApplicantAllowed(
  tx: DrizzleDb,
  userId: string,
  input: { taxId?: string | null; nationalIdLookup?: string | null },
  requirePhone: boolean,
): Promise<void> {
  const own = await requireApplicantReady(tx, userId, requirePhone, true);
  if (input.taxId) await requireTaxIdFree(tx, own, input.taxId);
  if (input.nationalIdLookup) await requireNationalIdFree(tx, own, [userId], input.nationalIdLookup);
}

/**
 * Holds, to the end of the transaction, the right to claim this tax ID or CCCD: two accounts that
 * claim the same one at once queue up, and the second sees the first. A unique index can't say "one
 * account's organizations may share it", so the lock and the check below stand in for one.
 */
async function lockClaim(tx: DrizzleDb, kind: 'tax-id' | 'cccd', value: string) {
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtextextended(${`onboarding:${kind}:${value.toUpperCase()}`}, 0))`,
  );
}

/**
 * The organizations of the account that holds `orgId`: those of each of its active Owners, and the
 * organization itself. A tax ID or CCCD these share is the same account's, not a clash.
 */
export async function organizationsOfOwners(
  tx: DrizzleDb,
  orgId: string,
): Promise<{ owners: string[]; own: string[] }> {
  const owners = (
    await tx
      .select({ id: organizationMemberships.systemUserId })
      .from(organizationMemberships)
      .where(
        and(
          eq(organizationMemberships.organizationId, orgId),
          eq(organizationMemberships.role, 'OWNER'),
          eq(organizationMemberships.status, 'ACTIVE'),
        ),
      )
  ).map((row) => row.id);
  const own = new Set([orgId]);
  for (const owner of owners) for (const id of await organizationsOfAccount(tx, owner)) own.add(id);
  return { owners, own: [...own] };
}

/**
 * An organization whose tax ID and CCCD are its own, against other accounts: one OctaP accepted,
 * approved (active or suspended) or verified. An application still waiting and not verified holds
 * nothing, so nobody can squat a company's tax ID or a person's CCCD by applying with it and stopping
 * there; the clash is settled when one of them is approved or verified (`requireClaimsFreeToVerify`).
 */
const holdsClaims = () =>
  and(
    ne(organizations.status, 'ARCHIVED'),
    or(ne(organizations.status, 'PENDING_APPROVAL'), eq(organizations.verificationStatus, 'VERIFIED')),
  );

/** Whether an organization outside `own` holds this tax ID (`holdsClaims`). Case is ignored. No lock. */
async function taxIdHeldElsewhere(tx: DrizzleDb, own: string[], taxId: string): Promise<boolean> {
  const same = await tx
    .select({ id: organizations.id })
    .from(organizations)
    .where(and(sql`upper(${organizations.taxId}) = upper(${taxId})`, holdsClaims()));
  return same.some((org) => !own.includes(org.id));
}

/**
 * A tax ID may be shared by one account's organizations, never by two accounts': refuses one that an
 * organization outside `own` holds (`holdsClaims`). Case is ignored.
 */
export async function requireTaxIdFree(tx: DrizzleDb, own: string[], taxId: string): Promise<void> {
  await lockClaim(tx, 'tax-id', taxId);
  if (await taxIdHeldElsewhere(tx, own, taxId))
    throw new ConsoleConflictError('This tax ID is registered to another account');
}

/**
 * Whether this CCCD (by its lookup) is another account's: on an organization outside `own` that holds
 * claims (`holdsClaims`), or the verified identity of a person other than `people`. No lock.
 */
/**
 * Whether the person's proven identity can stand for a new organization without a new eKYC: the photos
 * of one of their passed tries are still kept (`VERIFICATION_EVIDENCE_RETENTION_DAYS`, deleted with
 * their row once past), so a System Admin has a face to compare with. Past that, the person verifies
 * again (Hiếu's rule 3, 2026-12-21).
 */
export async function identityPhotosKept(tx: DrizzleDb, userId: string, now = new Date()): Promise<boolean> {
  const [kept] = await tx
    .select({ id: organizationVerificationEvidence.verificationId })
    .from(organizationVerificationEvidence)
    .innerJoin(
      organizationVerifications,
      eq(organizationVerifications.id, organizationVerificationEvidence.verificationId),
    )
    .where(
      and(
        eq(organizationVerifications.userId, userId),
        eq(organizationVerifications.outcome, 'PASSED'),
        gt(organizationVerificationEvidence.expiresAt, now),
      ),
    )
    .limit(1);
  return !!kept;
}

async function nationalIdHeldElsewhere(
  tx: DrizzleDb,
  own: string[],
  people: string[],
  nationalIdLookup: string,
): Promise<boolean> {
  const same = await tx
    .select({ id: organizationIdentityDetails.organizationId })
    .from(organizationIdentityDetails)
    .innerJoin(organizations, eq(organizations.id, organizationIdentityDetails.organizationId))
    .where(
      and(
        eq(organizationIdentityDetails.nationalIdLookup, nationalIdLookup),
        holdsClaims(),
        // A company holds no CCCD (rule 7): one filed for an older company claims nothing.
        or(isNull(organizations.organizationType), ne(organizations.organizationType, 'COMPANY')),
      ),
    );
  if (same.some((org) => !own.includes(org.id))) return true;
  const persons = await tx
    .select({ id: systemUsers.id })
    .from(systemUsers)
    .where(eq(systemUsers.identityNationalIdLookup, nationalIdLookup));
  return persons.some((person) => !people.includes(person.id));
}

/** The same for a CCCD: refuses one another account holds (`nationalIdHeldElsewhere`). */
export async function requireNationalIdFree(
  tx: DrizzleDb,
  own: string[],
  people: string[],
  nationalIdLookup: string,
): Promise<void> {
  await lockClaim(tx, 'cccd', nationalIdLookup);
  if (await nationalIdHeldElsewhere(tx, own, people, nationalIdLookup))
    throw new ConsoleConflictError('This CCCD is registered to another account');
}

/**
 * What of an organization's tax ID and CCCD on file another account's approved or verified organization
 * holds (or another verified person's CCCD), or null. The account is the organization's active Owners,
 * and the initial Owner of its pending application (not yet a member). With `lock`, holds the claims
 * to the end of the transaction (`lockClaim`) before looking; without it, only reads (the review queue).
 */
export async function claimClash(
  tx: DrizzleDb,
  orgId: string,
  lock: boolean,
): Promise<'TAX_ID' | 'NATIONAL_ID' | null> {
  const [org] = await tx
    .select({
      taxId: organizations.taxId,
      lookup: organizationIdentityDetails.nationalIdLookup,
      organizationType: organizations.organizationType,
    })
    .from(organizations)
    .leftJoin(organizationIdentityDetails, eq(organizationIdentityDetails.organizationId, organizations.id))
    .where(eq(organizations.id, orgId));
  // A company is unique by its tax ID alone (rule 7, 2026-12-21): its representative's CCCD is kept
  // with the papers for the System Admin, and each CCCD is one person's on their account instead.
  if (org?.organizationType === 'COMPANY') org.lookup = null;
  if (!org || (!org.taxId && !org.lookup)) return null;
  const { owners, own } = await organizationsOfOwners(tx, orgId);
  const [application] = await tx
    .select({
      applicant: sql<string>`coalesce(${organizationChangeRequests.payload} ->> 'initialOwnerId', ${organizationChangeRequests.requestedById}::text)`,
    })
    .from(organizationChangeRequests)
    .where(
      and(
        eq(organizationChangeRequests.organizationId, orgId),
        eq(organizationChangeRequests.requestType, 'CREATE_ORGANIZATION'),
        eq(organizationChangeRequests.status, 'PENDING'),
      ),
    );
  const people = new Set(owners);
  const all = new Set(own);
  if (application?.applicant) {
    people.add(application.applicant);
    for (const id of await organizationsOfAccount(tx, application.applicant)) all.add(id);
  }
  if (org.taxId) {
    if (lock) await lockClaim(tx, 'tax-id', org.taxId);
    if (await taxIdHeldElsewhere(tx, [...all], org.taxId)) return 'TAX_ID';
  }
  if (org.lookup) {
    if (lock) await lockClaim(tx, 'cccd', org.lookup);
    if (await nationalIdHeldElsewhere(tx, [...all], [...people], org.lookup)) return 'NATIONAL_ID';
  }
  return null;
}

/**
 * Before an organization becomes VERIFIED, or its application is approved: its tax ID and CCCD on file
 * must be no other account's (`claimClash`). An application that squatted a company's tax ID can't be
 * verified or approved once the real one is; a System Admin rejects it.
 */
export async function requireClaimsFreeToVerify(tx: DrizzleDb, orgId: string): Promise<void> {
  const clash = await claimClash(tx, orgId, true);
  if (clash === 'TAX_ID') throw new ConsoleConflictError('This tax ID is registered to another account');
  if (clash === 'NATIONAL_ID') throw new ConsoleConflictError('This CCCD is registered to another account');
}
