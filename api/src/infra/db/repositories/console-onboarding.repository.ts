import { Inject, Injectable } from '@nestjs/common';
import { and, eq, ne } from 'drizzle-orm';
import { ORGANIZATIONS_PER_ACCOUNT, type ConsoleOnboarding } from '@octap/contracts';
import { DRIZZLE_DB, type DrizzleDb } from '../postgres.provider.js';
import { systemUsers } from '../schema/auth.schema.js';
import { organizationsOfAccount } from './onboarding-rules.js';
import { recordAudit } from './audit.repository.js';

/** A console user's own onboarding: their verified phone number and how many organizations they hold. */
@Injectable()
export class ConsoleOnboardingRepository {
  constructor(@Inject(DRIZZLE_DB) private readonly db: DrizzleDb) {}

  async onboarding(userId: string): Promise<ConsoleOnboarding> {
    return this.db.transaction(async (tx) => {
      const [user] = await tx
        .select({ phoneNumber: systemUsers.phoneNumber, phoneVerifiedAt: systemUsers.phoneVerifiedAt })
        .from(systemUsers)
        .where(eq(systemUsers.id, userId));
      return {
        phoneNumber: user?.phoneNumber ?? null,
        phoneVerifiedAt: user?.phoneVerifiedAt?.toISOString() ?? null,
        organizationCount: (await organizationsOfAccount(tx, userId)).length,
        organizationLimit: ORGANIZATIONS_PER_ACCOUNT,
      };
    });
  }

  async phoneNumberOf(userId: string): Promise<string | null> {
    const [user] = await this.db
      .select({ phoneNumber: systemUsers.phoneNumber })
      .from(systemUsers)
      .where(eq(systemUsers.id, userId));
    return user?.phoneNumber ?? null;
  }

  /**
   * Sets the user's verified number, replacing the old one. `TAKEN` when another account has it: one
   * account per number. Recorded in the audit log of each organization the user owns, without the number.
   */
  async setVerifiedPhone(userId: string, phoneNumber: string, verifiedAt: Date): Promise<'SET' | 'TAKEN'> {
    return this.db.transaction(async (tx) => {
      const [other] = await tx
        .select({ id: systemUsers.id })
        .from(systemUsers)
        .where(and(eq(systemUsers.phoneNumber, phoneNumber), ne(systemUsers.id, userId)));
      if (other) return 'TAKEN';
      // Another account taking it between the check and the write fails the unique index (23505).
      await tx
        .update(systemUsers)
        .set({ phoneNumber, phoneVerifiedAt: verifiedAt, updatedAt: verifiedAt })
        .where(eq(systemUsers.id, userId));
      for (const organizationId of await organizationsOfAccount(tx, userId))
        await recordAudit(tx, {
          organizationId,
          action: 'system_user.phone_verified',
          targetType: 'system_user',
          targetId: userId,
          changes: { phoneLast3: phoneNumber.slice(-3) },
        });
      return 'SET';
    });
  }
}
