import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import type { EvidenceDriveConnectStart, EvidenceDrivePickerSession, EvidenceDriveStatus } from '@octap/contracts';
import type { DrizzleDb } from '#infra/db/postgres.provider.js';
import { ConsoleAccessError } from '#infra/db/repositories/console-access.js';
import { ConsoleOrganizationsRepository } from '#infra/db/repositories/console-organizations.repository.js';
import { EvidenceRepository } from '#infra/db/repositories/evidence.repository.js';
import { EvidenceDriveRepository } from '#infra/db/repositories/evidence-drive.repository.js';
import {
  decryptDriveToken,
  encryptDriveToken,
  readDriveState,
  signDriveState,
} from '#infra/db/evidence-drive.cipher.js';
import {
  DRIVE_FILE_SCOPE,
  DriveAccessRevokedError,
  DriveFileMissingError,
  GoogleDriveClient,
  driveFolderUrl,
  driveRedirectUri,
} from '#infra/clients/google/google-drive.client.js';

/** How long the Owner has to finish Google's consent page. */
const CONNECT_WINDOW_MS = 10 * 60_000;

/** Where the copy goes when the Owner doesn't pick a folder. */
const MY_DRIVE = 'My Drive';

/** What the console reads from `?drive=` when the Owner comes back from Google. */
export type DriveConnectOutcome = 'connected' | 'cancelled' | 'no-permission' | 'not-owner' | 'failed';

/**
 * The Owner's own copy in Google Drive: connecting, disconnecting, and where it stands. The worker
 * does the saving (`EvidenceDriveDelivery`). Owner only, like the evidence it copies.
 */
@Injectable()
export class EvidenceDriveService {
  private readonly logger = new Logger(EvidenceDriveService.name);

  constructor(
    private readonly organizations: ConsoleOrganizationsRepository,
    private readonly evidence: EvidenceRepository,
    private readonly connections: EvidenceDriveRepository,
    private readonly drive: GoogleDriveClient,
  ) {}

  get available(): boolean {
    return this.drive.enabled && driveRedirectUri() !== null;
  }

  async status(userId: string, organizationId: string): Promise<EvidenceDriveStatus> {
    const { connection, progress } = await this.asOwner(userId, organizationId, async (tx) => ({
      connection: await this.connections.get(tx, organizationId),
      progress: await this.evidence.driveProgress(tx, organizationId),
    }));
    if (!connection) {
      return {
        available: this.available,
        state: 'NOT_CONNECTED',
        accountEmail: null,
        folderPicker: this.drive.picker !== null,
        folderUrl: null,
        locationName: null,
        inSharedDrive: false,
        connectedAt: null,
        lastSavedPeriodStart: null,
        lastSavedAt: null,
        pendingCount: progress.pendingCount,
        problem: null,
      };
    }
    return {
      available: this.available,
      state: connection.state,
      accountEmail: connection.accountEmail,
      folderPicker: this.drive.picker !== null,
      folderUrl: connection.rootFolderId ? driveFolderUrl(connection.rootFolderId) : null,
      locationName: connection.locationName,
      inSharedDrive: connection.inSharedDrive,
      connectedAt: connection.connectedAt.toISOString(),
      lastSavedPeriodStart: progress.lastSavedPeriodStart?.toISOString() ?? null,
      lastSavedAt: progress.lastSavedAt?.toISOString() ?? null,
      pendingCount: progress.pendingCount,
      problem: connection.problem,
    };
  }

  /**
   * Where to send the Owner to allow OctaP to save to their Drive. `returnUrl` is the console page to
   * come back to; it must be on a console origin.
   */
  async connect(userId: string, organizationId: string, returnUrl: unknown): Promise<EvidenceDriveConnectStart> {
    if (!this.available) throw new ServiceUnavailableException('Saving to Google Drive is not available');
    const back = this.consoleUrl(returnUrl);
    if (!back) throw new BadRequestException('returnUrl must be a page of the console');
    await this.asOwner(userId, organizationId, async () => undefined);
    const state = signDriveState({
      organizationId,
      userId,
      returnUrl: back.toString(),
      expiresAt: Date.now() + CONNECT_WINDOW_MS,
    });
    return { url: this.drive.authorizationUrl(state) };
  }

  /**
   * Google sends the Owner back here. Returns the console page to redirect to, with `?drive=` set
   * to how it went; null when the state is not one OctaP signed (or it expired), so there is no
   * console page to trust.
   */
  async callback(query: { code?: unknown; state?: unknown; error?: unknown }): Promise<string | null> {
    const state = typeof query.state === 'string' ? readDriveState(query.state) : null;
    if (!state || !this.consoleUrl(state.returnUrl)) return null;
    const back = (outcome: DriveConnectOutcome) => {
      const url = new URL(state.returnUrl);
      url.searchParams.set('drive', outcome);
      return url.toString();
    };
    if (typeof query.code !== 'string' || !query.code) return back(query.error ? 'cancelled' : 'failed');

    let grant;
    try {
      grant = await this.drive.exchangeCode(query.code);
    } catch (error: unknown) {
      this.logger.error(`Drive connection failed: ${error instanceof Error ? error.message : String(error)}`);
      return back('failed');
    }
    // OctaP never revokes a grant at Google: Google's revoke removes every scope the account gave
    // OctaP's project, for every client, so it would also end the same account's console sign-in
    // and its copy for another organization. A grant OctaP doesn't keep is simply not stored; the
    // account removes OctaP at myaccount.google.com/permissions if it wants to.
    // Google lets the Owner untick the Drive box on its consent page.
    if (!grant.scopes.includes(DRIVE_FILE_SCOPE)) return back('no-permission');
    if (!(await this.connections.isOwner(state.organizationId, state.userId))) return back('not-owner');
    // Nothing is made in the Drive yet: the Owner chooses where first (`chooseFolder`).
    try {
      await this.connections.connect(
        {
          organizationId: state.organizationId,
          accountEmail: grant.accountEmail,
          refreshTokenCiphertext: encryptDriveToken(grant.refreshToken, state.organizationId),
          connectedByUserId: state.userId,
        },
        { type: 'USER', id: state.userId },
      );
      return back('connected');
    } catch (error: unknown) {
      this.logger.error(`Drive connection failed: ${error instanceof Error ? error.message : String(error)}`);
      return back('failed');
    }
  }

  /**
   * A short-lived token for Google's picker in the console, from the Owner's own stored grant. It
   * reaches only what OctaP made or the Owner picks (`drive.file`).
   */
  async pickerSession(userId: string, organizationId: string): Promise<EvidenceDrivePickerSession> {
    const picker = this.drive.picker;
    if (!this.available || !picker) throw new ServiceUnavailableException('Choosing a folder is not available');
    const connection = await this.ownGrant(userId, organizationId);
    return { accessToken: await this.accessToken(connection), apiKey: picker.apiKey, appId: picker.appId };
  }

  /**
   * Saves into the folder or shared drive the Owner picked (null: their My Drive). OctaP makes an
   * "OctaP records" folder there, and every sealed period is saved into it, also when this changes
   * the folder of a copy already saving. The old folder stays as it is: it is the Owner's.
   */
  async chooseFolder(userId: string, organizationId: string, folderId: unknown): Promise<EvidenceDriveStatus> {
    if (folderId !== null && (typeof folderId !== 'string' || !/^[\w-]{1,200}$/.test(folderId)))
      throw new BadRequestException('folderId must be a Google Drive folder id, or null for My Drive');
    if (!this.available) throw new ServiceUnavailableException('Saving to Google Drive is not available');
    const connection = await this.ownGrant(userId, organizationId);
    const token = await this.accessToken(connection);
    let parentId: string | undefined;
    let locationName = MY_DRIVE;
    let inSharedDrive = false;
    if (folderId) {
      let folder;
      try {
        folder = await this.drive.folder(token, folderId);
      } catch (error: unknown) {
        if (error instanceof DriveFileMissingError) throw new BadRequestException('That folder is not in Google Drive');
        throw error;
      }
      if (!folder.canAddChildren)
        throw new BadRequestException('This Google account cannot add files to that folder. Choose another one.');
      parentId = folder.id;
      locationName = folder.name || MY_DRIVE;
      inSharedDrive = folder.driveId !== null;
    }
    const name = await this.connections.organizationName(organizationId);
    const rootFolderId = await this.drive.createFolder(token, `OctaP records – ${name}`, parentId);
    const chosen = await this.connections.chooseFolder(
      organizationId,
      connection,
      { rootFolderId, locationName, inSharedDrive },
      { type: 'USER', id: userId },
    );
    // Disconnected or replaced meanwhile. The empty folder just made stays: OctaP never deletes in the Drive.
    if (!chosen) throw new ConflictException('Connect Google Drive again');
    return this.status(userId, organizationId);
  }

  /**
   * Stops saving and forgets the stored grant. What is already in the Drive stays there: it is the
   * Owner's. Not revoked at Google, for the reason in `callback`.
   */
  async disconnect(userId: string, organizationId: string): Promise<EvidenceDriveStatus> {
    await this.asOwner(userId, organizationId, async () => undefined);
    const removed = await this.connections.disconnect(organizationId, { type: 'USER', id: userId });
    if (!removed) throw new NotFoundException('No Google Drive is connected');
    return this.status(userId, organizationId);
  }

  /** The stored grant, when it is this Owner's own: an Owner never acts with another user's grant. */
  private async ownGrant(userId: string, organizationId: string) {
    const connection = await this.asOwner(userId, organizationId, (tx) => this.connections.get(tx, organizationId));
    if (!connection) throw new NotFoundException('No Google Drive is connected');
    if (connection.connectedByUserId !== userId)
      throw new ConflictException('Another Owner connected this Google Drive. Connect your own Google Drive.');
    return connection;
  }

  private async accessToken(connection: { organizationId: string; refreshTokenCiphertext: string }) {
    try {
      return await this.drive.accessToken(
        decryptDriveToken(connection.refreshTokenCiphertext, connection.organizationId),
      );
    } catch (error: unknown) {
      if (error instanceof DriveAccessRevokedError)
        throw new ConflictException('Google access was removed. Connect Google Drive again.');
      throw error;
    }
  }

  /** The URL if it is on one of the console's own origins, null otherwise. */
  private consoleUrl(value: unknown): URL | null {
    if (typeof value !== 'string' || value.length > 2048) return null;
    try {
      const url = new URL(value);
      const origins = (process.env.CONSOLE_ORIGINS ?? '').split(',').map((origin) => origin.trim().replace(/\/+$/, ''));
      return origins.includes(url.origin) ? url : null;
    } catch {
      return null;
    }
  }

  private async asOwner<T>(userId: string, organizationId: string, action: (tx: DrizzleDb) => Promise<T>): Promise<T> {
    try {
      return await this.organizations.withOwnerAccess(userId, organizationId, (tx) =>
        action(tx as unknown as DrizzleDb),
      );
    } catch (error) {
      if (error instanceof ConsoleAccessError)
        throw new ForbiddenException('Only the active Owner of an active organization can manage its records copy');
      throw error;
    }
  }
}
