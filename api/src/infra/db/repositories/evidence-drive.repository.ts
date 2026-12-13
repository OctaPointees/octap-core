import { Inject, Injectable } from '@nestjs/common';
import { and, eq } from 'drizzle-orm';
import { DRIZZLE_DB, type DrizzleDb } from '../postgres.provider.js';
import { evidenceDriveConnections, evidencePeriods } from '../schema/evidence.schema.js';
import { organizationMemberships } from '../schema/auth.schema.js';
import { organizations } from '../schema/organizations.schema.js';
import { withTenant } from '../rls.js';
import { recordAudit } from './audit.repository.js';
import type { AuditActor } from '#observability/request-context.js';

export type EvidenceDriveConnectionRow = typeof evidenceDriveConnections.$inferSelect;

export interface NewEvidenceDriveConnection {
  organizationId: string;
  accountEmail: string;
  refreshTokenCiphertext: string;
  rootFolderId: string;
  connectedByUserId: string;
}

/**
 * The Owner's Google Drive each organization's sealed periods are saved to. Connecting and
 * disconnecting are audited, and so is saving stopping on its own: OctaP can't quietly stop the
 * Owner's copy.
 */
@Injectable()
export class EvidenceDriveRepository {
  constructor(@Inject(DRIZZLE_DB) private readonly db: DrizzleDb) {}

  /** The organization's connection, read under its tenant context. */
  async get(tx: DrizzleDb, organizationId: string): Promise<EvidenceDriveConnectionRow | null> {
    return withTenant(tx, organizationId, async (t) => {
      const [row] = await t
        .select()
        .from(evidenceDriveConnections)
        .where(eq(evidenceDriveConnections.organizationId, organizationId));
      return row ?? null;
    });
  }

  /** Every connection still saving. */
  connected(): Promise<EvidenceDriveConnectionRow[]> {
    return this.db.select().from(evidenceDriveConnections).where(eq(evidenceDriveConnections.state, 'CONNECTED'));
  }

  /**
   * Connects a Drive, replacing any earlier one, and clears every period's saved state so all of
   * them are saved into the new folder. Returns the replaced connection, whose grant the caller
   * revokes.
   */
  async connect(connection: NewEvidenceDriveConnection, actor: AuditActor): Promise<EvidenceDriveConnectionRow | null> {
    return this.db.transaction(async (tx) => {
      const [previous] = await tx
        .select()
        .from(evidenceDriveConnections)
        .where(eq(evidenceDriveConnections.organizationId, connection.organizationId))
        .for('update');
      const now = new Date();
      const values = { ...connection, state: 'CONNECTED' as const, historyFileId: null, problem: null };
      await tx
        .insert(evidenceDriveConnections)
        .values({ ...values, connectedAt: now, updatedAt: now })
        .onConflictDoUpdate({
          target: evidenceDriveConnections.organizationId,
          set: { ...values, connectedAt: now, updatedAt: now },
        });
      await clearSaved(tx, connection.organizationId);
      await recordAudit(tx, {
        organizationId: connection.organizationId,
        action: 'evidence_drive.connected',
        targetType: 'organization',
        targetId: connection.organizationId,
        changes: { accountEmail: connection.accountEmail },
        actor,
      });
      return previous ?? null;
    });
  }

  /** Disconnects the Drive. The files already saved stay in it: they are the Owner's. */
  async disconnect(organizationId: string, actor: AuditActor): Promise<EvidenceDriveConnectionRow | null> {
    return this.db.transaction(async (tx) => {
      const [removed] = await tx
        .delete(evidenceDriveConnections)
        .where(eq(evidenceDriveConnections.organizationId, organizationId))
        .returning();
      if (!removed) return null;
      await clearSaved(tx, organizationId);
      await recordAudit(tx, {
        organizationId,
        action: 'evidence_drive.disconnected',
        targetType: 'organization',
        targetId: organizationId,
        changes: { accountEmail: removed.accountEmail },
        actor,
      });
      return removed;
    });
  }

  /** Saving stopped for good until the Owner connects again; `problem` tells them why. */
  async markBroken(organizationId: string, problem: string): Promise<void> {
    await this.db.transaction(async (tx) => {
      const [updated] = await tx
        .update(evidenceDriveConnections)
        .set({ state: 'BROKEN', problem, updatedAt: new Date() })
        .where(
          and(
            eq(evidenceDriveConnections.organizationId, organizationId),
            eq(evidenceDriveConnections.state, 'CONNECTED'),
          ),
        )
        .returning({ email: evidenceDriveConnections.accountEmail });
      if (!updated) return;
      await recordAudit(tx, {
        organizationId,
        action: 'evidence_drive.stopped',
        targetType: 'organization',
        targetId: organizationId,
        changes: { accountEmail: updated.email, problem },
        actor: { type: 'SYSTEM', id: null },
      });
    });
  }

  /** A passing problem while still connected (null clears it). */
  async setProblem(organizationId: string, problem: string | null): Promise<void> {
    await this.db
      .update(evidenceDriveConnections)
      .set({ problem, updatedAt: new Date() })
      .where(eq(evidenceDriveConnections.organizationId, organizationId));
  }

  async setHistoryFile(organizationId: string, historyFileId: string): Promise<void> {
    await this.db
      .update(evidenceDriveConnections)
      .set({ historyFileId, updatedAt: new Date() })
      .where(eq(evidenceDriveConnections.organizationId, organizationId));
  }

  /** Whether the user is still an active Owner of the organization. */
  async isOwner(organizationId: string, userId: string): Promise<boolean> {
    const [row] = await this.db
      .select({ id: organizationMemberships.id })
      .from(organizationMemberships)
      .where(
        and(
          eq(organizationMemberships.organizationId, organizationId),
          eq(organizationMemberships.systemUserId, userId),
          eq(organizationMemberships.status, 'ACTIVE'),
          eq(organizationMemberships.role, 'OWNER'),
        ),
      );
    return Boolean(row);
  }

  async organizationName(organizationId: string): Promise<string> {
    const [row] = await this.db
      .select({ name: organizations.name })
      .from(organizations)
      .where(eq(organizations.id, organizationId));
    return row?.name ?? organizationId;
  }
}

async function clearSaved(tx: DrizzleDb, organizationId: string): Promise<void> {
  await tx
    .update(evidencePeriods)
    .set({ driveFolderId: null, driveSavedAt: null, updatedAt: new Date() })
    .where(eq(evidencePeriods.organizationId, organizationId));
}
