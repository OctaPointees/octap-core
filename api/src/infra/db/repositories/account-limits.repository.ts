import { Inject, Injectable } from '@nestjs/common';
import { desc, eq, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import type { PlatformAccountLimit } from '@octap/contracts';
import { DRIZZLE_DB, type DrizzleDb } from '../postgres.provider.js';
import { systemUsers } from '../schema/auth.schema.js';
import { accountOrganizationLimitChanges } from '../schema/onboarding.schema.js';
import { ConsoleNotFoundError, ConsoleValidationError, requireSystemAdmin } from './console-access.js';
import { defaultOrganizationLimit, organizationLimitOf, organizationsOfAccount } from './onboarding-rules.js';

const HISTORY = 20;
const changer = alias(systemUsers, 'changer');

/** A System Admin's view and change of one account's organization limit. */
@Injectable()
export class AccountLimitsRepository {
  constructor(@Inject(DRIZZLE_DB) private readonly db: DrizzleDb) {}

  /** The account with this email (any case), or `ConsoleNotFoundError`. */
  async byEmail(adminId: string, email: string): Promise<PlatformAccountLimit> {
    return this.db.transaction(async (tx) => {
      await requireSystemAdmin(tx, adminId);
      const [user] = await tx
        .select({ id: systemUsers.id })
        .from(systemUsers)
        .where(eq(sql`lower(${systemUsers.email})`, email.trim().toLowerCase()));
      if (!user) throw new ConsoleNotFoundError('No account with this email');
      return this.view(tx, user.id);
    });
  }

  /**
   * Gives the account its own limit, or (`null`) the default back, keeping why. Its own limit can't be
   * below what it holds now: it would hold more than it may. Locks the account, as applying does, so
   * an application at the same moment counts.
   */
  async setLimit(adminId: string, userId: string, limit: number | null, reason: string) {
    return this.db.transaction(async (tx) => {
      await requireSystemAdmin(tx, adminId);
      const [user] = await tx
        .select({ id: systemUsers.id, organizationLimit: systemUsers.organizationLimit })
        .from(systemUsers)
        .where(eq(systemUsers.id, userId))
        .for('update');
      if (!user) throw new ConsoleNotFoundError('No such account');
      const held = (await organizationsOfAccount(tx, userId)).length;
      if (limit !== null && limit < held)
        throw new ConsoleValidationError(
          `This account holds ${held} organizations already: its limit can't be lower than that`,
        );
      if (limit === user.organizationLimit) return this.view(tx, userId);
      await tx
        .update(systemUsers)
        .set({ organizationLimit: limit, updatedAt: new Date() })
        .where(eq(systemUsers.id, userId));
      await tx.insert(accountOrganizationLimitChanges).values({
        userId,
        fromLimit: user.organizationLimit,
        toLimit: limit,
        reason,
        changedById: adminId,
      });
      return this.view(tx, userId);
    });
  }

  private async view(tx: DrizzleDb, userId: string): Promise<PlatformAccountLimit> {
    const [user] = await tx
      .select({
        id: systemUsers.id,
        email: systemUsers.email,
        fullName: systemUsers.fullName,
        organizationLimit: systemUsers.organizationLimit,
      })
      .from(systemUsers)
      .where(eq(systemUsers.id, userId));
    const history = await tx
      .select({
        from: accountOrganizationLimitChanges.fromLimit,
        to: accountOrganizationLimitChanges.toLimit,
        reason: accountOrganizationLimitChanges.reason,
        changedBy: changer.email,
        changedAt: accountOrganizationLimitChanges.createdAt,
      })
      .from(accountOrganizationLimitChanges)
      .leftJoin(changer, eq(changer.id, accountOrganizationLimitChanges.changedById))
      .where(eq(accountOrganizationLimitChanges.userId, userId))
      .orderBy(desc(accountOrganizationLimitChanges.createdAt))
      .limit(HISTORY);
    return {
      userId: user.id,
      email: user.email,
      fullName: user.fullName,
      organizationCount: (await organizationsOfAccount(tx, userId)).length,
      organizationLimit: organizationLimitOf(user.organizationLimit),
      customLimit: user.organizationLimit,
      defaultLimit: defaultOrganizationLimit(),
      history: history.map((row) => ({ ...row, changedAt: row.changedAt.toISOString() })),
    };
  }
}
