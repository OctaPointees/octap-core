import { and, eq, ne, sql } from 'drizzle-orm';
import { ORGANIZATIONS_PER_ACCOUNT } from '@octap/contracts';
import type { DrizzleDb } from '../postgres.provider.js';
import { organizationChangeRequests, organizationMemberships, systemUsers } from '../schema/auth.schema.js';
import { organizationIdentityDetails, organizations } from '../schema/organizations.schema.js';
import { ConsoleConflictError, ConsoleNotFoundError } from './console-access.js';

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
 * one more organization: a verified phone number (`requirePhone`, false when a System Admin applies
 * for them), fewer than `ORGANIZATIONS_PER_ACCOUNT` organizations, and a CCCD and tax ID that are no
 * other account's. Throws `ConsoleConflictError` with a message the person can act on.
 */
export async function requireApplicantAllowed(
  tx: DrizzleDb,
  userId: string,
  input: { taxId?: string | null; nationalIdLookup?: string | null },
  requirePhone: boolean,
): Promise<void> {
  const [user] = await tx
    .select({ phoneVerifiedAt: systemUsers.phoneVerifiedAt })
    .from(systemUsers)
    .where(eq(systemUsers.id, userId))
    .for('update');
  if (!user) throw new ConsoleNotFoundError('User not found');
  if (requirePhone && !user.phoneVerifiedAt)
    throw new ConsoleConflictError('Verify your phone number before applying for an organization');
  const own = await organizationsOfAccount(tx, userId);
  if (own.length >= ORGANIZATIONS_PER_ACCOUNT)
    throw new ConsoleConflictError(
      `An account can hold at most ${ORGANIZATIONS_PER_ACCOUNT} organizations, counting those waiting for approval`,
    );
  if (input.taxId) {
    const same = await tx
      .select({ id: organizations.id })
      .from(organizations)
      .where(and(sql`upper(${organizations.taxId}) = upper(${input.taxId})`, ne(organizations.status, 'ARCHIVED')));
    if (same.some((org) => !own.includes(org.id)))
      throw new ConsoleConflictError('This tax ID is registered to another account');
  }
  if (input.nationalIdLookup) {
    const same = await tx
      .select({ id: organizationIdentityDetails.organizationId })
      .from(organizationIdentityDetails)
      .innerJoin(organizations, eq(organizations.id, organizationIdentityDetails.organizationId))
      .where(
        and(
          eq(organizationIdentityDetails.nationalIdLookup, input.nationalIdLookup),
          ne(organizations.status, 'ARCHIVED'),
        ),
      );
    if (same.some((org) => !own.includes(org.id)))
      throw new ConsoleConflictError('This CCCD is registered to another account');
  }
}
