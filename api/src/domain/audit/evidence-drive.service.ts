import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import type { EvidenceDriveConnectStart, EvidenceDriveStatus } from '@octap/contracts';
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
  GoogleDriveClient,
  driveFolderUrl,
  driveRedirectUri,
} from '#infra/clients/google/google-drive.client.js';

/** How long the Owner has to finish Google's consent page. */
const CONNECT_WINDOW_MS = 10 * 60_000;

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
        folderUrl: null,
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
      folderUrl: driveFolderUrl(connection.rootFolderId),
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
    // Google lets the Owner untick the Drive box on its consent page.
    if (!grant.scopes.includes(DRIVE_FILE_SCOPE)) {
      await this.drive.revoke(grant.refreshToken);
      return back('no-permission');
    }
    if (!(await this.connections.isOwner(state.organizationId, state.userId))) {
      await this.drive.revoke(grant.refreshToken);
      return back('not-owner');
    }
    try {
      const name = await this.connections.organizationName(state.organizationId);
      const rootFolderId = await this.drive.createFolder(grant.accessToken, `OctaP records – ${name}`);
      const previous = await this.connections.connect(
        {
          organizationId: state.organizationId,
          accountEmail: grant.accountEmail,
          refreshTokenCiphertext: encryptDriveToken(grant.refreshToken, state.organizationId),
          rootFolderId,
          connectedByUserId: state.userId,
        },
        { type: 'USER', id: state.userId },
      );
      if (previous) await this.revokeStored(previous.refreshTokenCiphertext, state.organizationId);
      return back('connected');
    } catch (error: unknown) {
      this.logger.error(`Drive connection failed: ${error instanceof Error ? error.message : String(error)}`);
      await this.drive.revoke(grant.refreshToken);
      return back('failed');
    }
  }

  /** Stops saving. What is already in the Drive stays there: it is the Owner's. */
  async disconnect(userId: string, organizationId: string): Promise<EvidenceDriveStatus> {
    await this.asOwner(userId, organizationId, async () => undefined);
    const removed = await this.connections.disconnect(organizationId, { type: 'USER', id: userId });
    if (!removed) throw new NotFoundException('No Google Drive is connected');
    await this.revokeStored(removed.refreshTokenCiphertext, organizationId);
    return this.status(userId, organizationId);
  }

  private async revokeStored(ciphertext: string, organizationId: string): Promise<void> {
    try {
      await this.drive.revoke(decryptDriveToken(ciphertext, organizationId));
    } catch {
      // The grant is gone from OctaP either way; Google drops an unused one in time.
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
