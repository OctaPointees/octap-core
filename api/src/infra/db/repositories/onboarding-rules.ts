import { and, eq, ne, sql } from 'drizzle-orm';
import { MAX_ORGANIZATIONS_PER_ACCOUNT, ORGANIZATIONS_PER_ACCOUNT } from '@octap/contracts';
import type { DrizzleDb } from '../postgres.provider.js';
import { organizationChangeRequests, organizationMemberships, systemUsers } from '../schema/auth.schema.js';
import { organizationIdentityDetails, organizations } from '../schema/organizations.schema.js';
import { ConsoleConflictError, ConsoleNotFoundError } from './console-access.js';

/** Every account's organization limit: Core's `ORGANIZATIONS_PER_ACCOUNT` setting, 5 unless set. */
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
 * Locks the account (FOR UPDATE, so two applications at once queue up) and checks it may apply for
 * one more organization: a verified phone number and the person's own name (`requirePhone`, false
 * when a System Admin applies for them), fewer than its organization limit (`organizationLimitOf`), and a CCCD and tax ID that are no
 * other account's. Throws `ConsoleConflictError` with a message the person can act on.
 */
export async function requireApplicantAllowed(
  tx: DrizzleDb,
  userId: string,
  input: { taxId?: string | null; nationalIdLookup?: string | null },
  requirePhone: boolean,
): Promise<void> {
  const [user] = await tx
    .select({
      phoneVerifiedAt: systemUsers.phoneVerifiedAt,
      firstName: systemUsers.firstName,
      organizationLimit: systemUsers.organizationLimit,
    })
    .from(systemUsers)
    .where(eq(systemUsers.id, userId))
    .for('update');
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
 * A tax ID may be shared by one account's organizations, never by two accounts': refuses one on an
 * organization outside `own` that isn't archived. Case is ignored.
 */
export async function requireTaxIdFree(tx: DrizzleDb, own: string[], taxId: string): Promise<void> {
  await lockClaim(tx, 'tax-id', taxId);
  const same = await tx
    .select({ id: organizations.id })
    .from(organizations)
    .where(and(sql`upper(${organizations.taxId}) = upper(${taxId})`, ne(organizations.status, 'ARCHIVED')));
  if (same.some((org) => !own.includes(org.id)))
    throw new ConsoleConflictError('This tax ID is registered to another account');
}

/**
 * The same for a CCCD, by its lookup: on an organization outside `own`, or as the verified identity of
 * a person other than `people`.
 */
export async function requireNationalIdFree(
  tx: DrizzleDb,
  own: string[],
  people: string[],
  nationalIdLookup: string,
): Promise<void> {
  await lockClaim(tx, 'cccd', nationalIdLookup);
  const same = await tx
    .select({ id: organizationIdentityDetails.organizationId })
    .from(organizationIdentityDetails)
    .innerJoin(organizations, eq(organizations.id, organizationIdentityDetails.organizationId))
    .where(
      and(eq(organizationIdentityDetails.nationalIdLookup, nationalIdLookup), ne(organizations.status, 'ARCHIVED')),
    );
  if (same.some((org) => !own.includes(org.id)))
    throw new ConsoleConflictError('This CCCD is registered to another account');
  const persons = await tx
    .select({ id: systemUsers.id })
    .from(systemUsers)
    .where(eq(systemUsers.identityNationalIdLookup, nationalIdLookup));
  if (persons.some((person) => !people.includes(person.id)))
    throw new ConsoleConflictError('This CCCD is registered to another account');
}
