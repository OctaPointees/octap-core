import { Inject, Injectable } from '@nestjs/common';
import { and, eq, isNotNull } from 'drizzle-orm';
import { DRIZZLE_DB, type DrizzleDb } from '../postgres.provider.js';
import { evidenceDriveConnections, evidencePeriods } from '../schema/evidence.schema.js';
import { organizationMemberships } from '../schema/auth.schema.js';
import { organizations } from '../schema/organizations.schema.js';
import { withTenant } from '../rls.js';
import { recordAudit } from './audit.repository.js';
import type { AuditActor } from '#observability/request-context.js';

export type EvidenceDriveConnectionRow = typeof evidenceDriveConnections.$inferSelect;
/** A connection with its folder chosen: the only kind the worker saves for. */
export type SavingDriveConnection = EvidenceDriveConnectionRow & { rootFolderId: string };

export interface NewEvidenceDriveConnection {
  organizationId: string;
  accountEmail: string;
  refreshTokenCiphertext: string;
  connectedByUserId: string;
}

/** Where the Owner chose to save: the "OctaP records" folder OctaP made there. */
export interface EvidenceDriveFolder {
  rootFolderId: string;
  locationName: string;
  inSharedDrive: boolean;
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

  /** Every connection saving into a chosen folder. */
  async connected(): Promise<SavingDriveConnection[]> {
    const rows = await this.db
      .select()
      .from(evidenceDriveConnections)
      .where(and(eq(evidenceDriveConnections.state, 'CONNECTED'), isNotNull(evidenceDriveConnections.rootFolderId)));
    return rows as SavingDriveConnection[];
  }

  /**
   * Stores the Owner's grant, replacing any earlier connection; nothing is saved until they choose
   * a folder (`chooseFolder`). Replacing a Drive that was saving is audited as disconnecting it.
   */
  async connect(connection: NewEvidenceDriveConnection, actor: AuditActor): Promise<void> {
    await this.db.transaction(async (tx) => {
      const now = new Date();
      const [previous] = await tx
        .select({ email: evidenceDriveConnections.accountEmail, root: evidenceDriveConnections.rootFolderId })
        .from(evidenceDriveConnections)
        .where(eq(evidenceDriveConnections.organizationId, connection.organizationId))
        .for('update');
      const values = {
        ...connection,
        state: 'CHOOSING_FOLDER' as const,
        rootFolderId: null,
        locationName: null,
        inSharedDrive: false,
        historyFileId: null,
        problem: null,
        connectedAt: now,
        updatedAt: now,
      };
      await tx
        .insert(evidenceDriveConnections)
        .values(values)
        .onConflictDoUpdate({ target: evidenceDriveConnections.organizationId, set: values });
      await clearSaved(tx, connection.organizationId);
      if (previous?.root)
        await recordAudit(tx, {
          organizationId: connection.organizationId,
          action: 'evidence_drive.disconnected',
          targetType: 'organization',
          targetId: connection.organizationId,
          changes: { accountEmail: previous.email },
          actor,
        });
    });
  }

  /**
   * Saves into `folder` from now on: every sealed period is saved there again, so one folder holds
   * the whole history, and saving that had stopped starts again. Audited as connecting, or as
   * changing the folder. False unless `grant` is still the one stored: the folder was made with it,
   * so a grant replaced meanwhile (another account, another user) can't take it over.
   */
  async chooseFolder(
    organizationId: string,
    grant: { connectedByUserId: string; refreshTokenCiphertext: string },
    folder: EvidenceDriveFolder,
    actor: AuditActor,
  ): Promise<boolean> {
    return this.db.transaction(async (tx) => {
      const [current] = await tx
        .select({
          state: evidenceDriveConnections.state,
          email: evidenceDriveConnections.accountEmail,
          by: evidenceDriveConnections.connectedByUserId,
          token: evidenceDriveConnections.refreshTokenCiphertext,
        })
        .from(evidenceDriveConnections)
        .where(eq(evidenceDriveConnections.organizationId, organizationId))
        .for('update');
      if (!current || current.by !== grant.connectedByUserId || current.token !== grant.refreshTokenCiphertext)
        return false;
      await tx
        .update(evidenceDriveConnections)
        .set({ ...folder, state: 'CONNECTED', historyFileId: null, problem: null, updatedAt: new Date() })
        .where(eq(evidenceDriveConnections.organizationId, organizationId));
      await clearSaved(tx, organizationId);
      await recordAudit(tx, {
        organizationId,
        action: current.state === 'CHOOSING_FOLDER' ? 'evidence_drive.connected' : 'evidence_drive.folder_changed',
        targetType: 'organization',
        targetId: organizationId,
        changes: { accountEmail: current.email, location: folder.locationName, sharedDrive: folder.inSharedDrive },
        actor,
      });
      return true;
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
      // A grant never given a folder saved nothing: there is nothing to record stopping.
      if (removed.rootFolderId)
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

  /**
   * Saving stopped for good until the Owner connects again; `problem` tells them why. Only for the
   * folder the worker found it in: a folder chosen since is not stopped over the old one.
   */
  async markBroken(organizationId: string, rootFolderId: string, problem: string): Promise<void> {
    await this.db.transaction(async (tx) => {
      const [updated] = await tx
        .update(evidenceDriveConnections)
        .set({ state: 'BROKEN', problem, updatedAt: new Date() })
        .where(
          and(
            eq(evidenceDriveConnections.organizationId, organizationId),
            eq(evidenceDriveConnections.rootFolderId, rootFolderId),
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

  /** A passing problem while still saving into `rootFolderId` (null clears it). */
  async setProblem(organizationId: string, rootFolderId: string, problem: string | null): Promise<void> {
    await this.db
      .update(evidenceDriveConnections)
      .set({ problem, updatedAt: new Date() })
      .where(sameRoot(organizationId, rootFolderId));
  }

  /** `history.json` of `rootFolderId`, kept only while that is still the folder saved into. */
  async setHistoryFile(organizationId: string, rootFolderId: string, historyFileId: string): Promise<void> {
    await this.db
      .update(evidenceDriveConnections)
      .set({ historyFileId, updatedAt: new Date() })
      .where(sameRoot(organizationId, rootFolderId));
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

function sameRoot(organizationId: string, rootFolderId: string) {
  return and(
    eq(evidenceDriveConnections.organizationId, organizationId),
    eq(evidenceDriveConnections.rootFolderId, rootFolderId),
  );
}

async function clearSaved(tx: DrizzleDb, organizationId: string): Promise<void> {
  await tx
    .update(evidencePeriods)
    .set({ driveFolderId: null, driveSavedAt: null, updatedAt: new Date() })
    .where(eq(evidencePeriods.organizationId, organizationId));
}
