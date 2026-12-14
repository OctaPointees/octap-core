import { Inject, Injectable, Logger } from '@nestjs/common';
import { DRIZZLE_DB, type DrizzleDb } from '#infra/db/postgres.provider.js';
import { decryptDriveToken } from '#infra/db/evidence-drive.cipher.js';
import { EvidenceRepository } from '#infra/db/repositories/evidence.repository.js';
import {
  EvidenceDriveRepository,
  type SavingDriveConnection,
} from '#infra/db/repositories/evidence-drive.repository.js';
import {
  DriveAccessRevokedError,
  DriveFileMissingError,
  DriveFullError,
  GoogleDriveClient,
} from '#infra/clients/google/google-drive.client.js';
import { EvidenceBuilder } from './evidence-builder.service.js';
import { periodFiles, periodFolderName } from './evidence-drive.files.js';

/** How many periods one organization saves in one run, so a long backlog never holds the others. */
const PERIODS_PER_RUN = 20;
/** How many sealed periods OctaP checks against their seal in one run. */
const CHECKS_PER_RUN = 50;
/** How often each sealed period is checked again. */
const CHECK_EVERY_MS = 86_400_000;

/** Why saving stopped, as the Owner reads it. */
export const DRIVE_PROBLEMS = {
  ownerChanged:
    'The Owner who connected this Drive is no longer the Owner. The new Owner can connect their own Google Drive.',
  accessRemoved: 'Google access was removed. Connect Google Drive again to keep saving your records.',
  folderMissing:
    'The OctaP records folder was deleted, moved to the trash, or is no longer shared with this account. Reconnect to choose a new folder.',
  driveFull: 'Your Google Drive is full. Saving resumes on its own once there is space.',
} as const;

/**
 * In the worker, after each sealing run:
 * - saves each newly sealed period to the Owner's Google Drive, if they connected one;
 * - checks sealed periods against their seals again, each about once a day, so a change made after
 *   sealing shows up on its own, without anyone pressing Verify.
 */
@Injectable()
export class EvidenceDriveDelivery {
  private readonly logger = new Logger(EvidenceDriveDelivery.name);

  constructor(
    @Inject(DRIZZLE_DB) private readonly db: DrizzleDb,
    private readonly evidence: EvidenceRepository,
    private readonly connections: EvidenceDriveRepository,
    private readonly builder: EvidenceBuilder,
    private readonly drive: GoogleDriveClient,
  ) {}

  /** Saves every connected organization's unsaved periods. Returns how many it saved. */
  async saveAll(): Promise<number> {
    if (!this.drive.enabled) return 0;
    let saved = 0;
    for (const connection of await this.connections.connected()) {
      try {
        saved += await this.save(connection);
      } catch (error: unknown) {
        await this.stopOrRetry(connection, error);
      }
    }
    return saved;
  }

  /** Checks the periods due for their daily check. Returns how many no longer match their seal. */
  async checkDue(now = new Date()): Promise<number> {
    let changed = 0;
    for (const period of await this.evidence.dueForCheck(new Date(now.getTime() - CHECK_EVERY_MS), CHECKS_PER_RUN)) {
      try {
        const built = await this.builder.rebuild(this.db, period);
        const matches = built.manifestHash === period.manifestHash;
        if (!matches) {
          changed++;
          this.logger.error(
            `evidence period ${period.id} of ${period.organizationId} no longer matches its seal (recomputed ${built.manifestHash}, sealed ${period.manifestHash})`,
          );
        }
        await this.evidence.recordCheck(period.id, matches, now);
      } catch (error: unknown) {
        this.logger.error(
          `checking evidence period ${period.id} failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    return changed;
  }

  private async save(connection: SavingDriveConnection): Promise<number> {
    const { organizationId } = connection;
    if (!(await this.connections.isOwner(organizationId, connection.connectedByUserId))) {
      await this.connections.markBroken(organizationId, connection.rootFolderId, DRIVE_PROBLEMS.ownerChanged);
      return 0;
    }
    const periods = await this.evidence.unsavedToDrive(organizationId, PERIODS_PER_RUN);
    if (!periods.length) {
      if (connection.problem) await this.connections.setProblem(organizationId, connection.rootFolderId, null);
      return 0;
    }
    const token = await this.drive.accessToken(decryptDriveToken(connection.refreshTokenCiphertext, organizationId));
    await this.drive.assertPresent(token, connection.rootFolderId);
    const organizationName = await this.connections.organizationName(organizationId);

    let saved = 0;
    for (const period of periods) {
      const built = await this.builder.rebuild(this.db, period);
      if (built.manifestHash !== period.manifestHash) {
        // Never save changed data as if it were sealed. The daily check now shows the change.
        await this.evidence.recordCheck(period.id, false, new Date());
        this.logger.error(`evidence period ${period.id} of ${organizationId} no longer matches its seal; not saved`);
        continue;
      }
      // A folder left half-saved by an interrupted run goes to the trash first.
      if (period.driveFolderId) await this.drive.trash(token, period.driveFolderId);
      const folderId = await this.drive.createFolder(token, periodFolderName(period), connection.rootFolderId);
      if (!(await this.evidence.setDriveFolder(period.id, folderId, connection.rootFolderId))) {
        // The Owner changed folder (or disconnected) during this run: the next run saves into the new one.
        this.logger.log(`saving evidence of ${organizationId} stopped: the Google Drive folder changed`);
        return saved;
      }
      const files = periodFiles({
        organizationName,
        period,
        built,
        manifest: this.builder.sealedManifest(period),
        bundle: this.builder.bundleOf(period, built),
      });
      for (const file of files) await this.drive.upload(token, folderId, file.name, file.mimeType, file.content);
      await this.evidence.markDriveSaved(period.id, folderId, new Date());
      saved++;
    }
    if (saved) await this.saveHistory(connection, token);
    if (connection.problem) await this.connections.setProblem(organizationId, connection.rootFolderId, null);
    this.logger.log(`saved ${saved} evidence periods of ${organizationId} to Google Drive`);
    return saved;
  }

  /** `history.json` in the root folder: every sealed period, for `npx @octap/verify history`. */
  private async saveHistory(connection: SavingDriveConnection, token: string): Promise<void> {
    const periods = await this.evidence.sealedPeriods(this.db, connection.organizationId);
    const content = new TextEncoder().encode(
      `${JSON.stringify(this.builder.historyOf(connection.organizationId, periods), null, 2)}\n`,
    );
    if (connection.historyFileId) {
      try {
        await this.drive.replace(token, connection.historyFileId, 'application/json', content);
        return;
      } catch (error: unknown) {
        if (!(error instanceof DriveFileMissingError)) throw error;
      }
    }
    const id = await this.drive.upload(token, connection.rootFolderId, 'history.json', 'application/json', content);
    await this.connections.setHistoryFile(connection.organizationId, connection.rootFolderId, id);
  }

  /** Stops saving when the Owner must act; otherwise keeps the error and tries again next run. */
  private async stopOrRetry(connection: SavingDriveConnection, error: unknown): Promise<void> {
    const message = error instanceof Error ? error.message : String(error);
    this.logger.error(`saving evidence of ${connection.organizationId} to Google Drive failed: ${message}`);
    if (error instanceof DriveAccessRevokedError) {
      await this.connections.markBroken(
        connection.organizationId,
        connection.rootFolderId,
        DRIVE_PROBLEMS.accessRemoved,
      );
    } else if (error instanceof DriveFileMissingError && error.message === connection.rootFolderId) {
      await this.connections.markBroken(
        connection.organizationId,
        connection.rootFolderId,
        DRIVE_PROBLEMS.folderMissing,
      );
    } else if (error instanceof DriveFullError) {
      await this.connections.setProblem(connection.organizationId, connection.rootFolderId, DRIVE_PROBLEMS.driveFull);
    } else {
      await this.connections.setProblem(
        connection.organizationId,
        connection.rootFolderId,
        'Saving to Google Drive is delayed. OctaP will try again shortly.',
      );
    }
  }
}
