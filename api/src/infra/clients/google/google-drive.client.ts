import { Injectable } from '@nestjs/common';
import { evidenceDriveKey } from '#infra/db/evidence-drive.cipher.js';

const AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const FILES_URL = 'https://www.googleapis.com/drive/v3/files';
const UPLOAD_URL = 'https://www.googleapis.com/upload/drive/v3/files';
const FOLDER = 'application/vnd.google-apps.folder';
/** Every call also reaches shared drives (a company's), where an Owner may choose to save. */
const ALL_DRIVES = 'supportsAllDrives=true';

/** Only files OctaP makes: OctaP never sees anything else in the Owner's Drive. */
export const DRIVE_FILE_SCOPE = 'https://www.googleapis.com/auth/drive.file';
const SCOPES = ['openid', 'email', DRIVE_FILE_SCOPE];

/** Google no longer accepts the stored token (access removed, password changed, app disconnected). */
export class DriveAccessRevokedError extends Error {}

/** A file or folder OctaP made is gone or in the trash. */
export class DriveFileMissingError extends Error {}
/** The Owner's Drive has no space left. Saving resumes on its own once space is freed. */
export class DriveFullError extends Error {}

/** A folder the Owner chose in Google's picker. */
export interface DriveFolder {
  id: string;
  name: string;
  /** The shared drive it is in, null in the account's own My Drive. */
  driveId: string | null;
  /** Whether the account may add files to it. */
  canAddChildren: boolean;
}

/** What the console's Google picker needs: `appId` is the Google Cloud project number. */
export interface DrivePickerConfig {
  apiKey: string;
  appId: string;
}

export interface DriveGrant {
  refreshToken: string;
  accessToken: string;
  accountEmail: string;
  scopes: string[];
}

/** The redirect URI registered on the console's Google client for the Drive connection. */
export function driveRedirectUri(): string | null {
  const base = process.env.PUBLIC_API_URL?.trim();
  return base ? `${base.replace(/\/$/, '')}/v1/evidence-drive/callback` : null;
}

export function driveFolderUrl(folderId: string): string {
  return `https://drive.google.com/drive/folders/${encodeURIComponent(folderId)}`;
}

/**
 * Google Drive for the Owner's own copy of each sealed period, over Drive's REST API with the
 * console's Google client (the one console sign-in uses). Off unless the client id and secret and
 * `EVIDENCE_DRIVE_TOKEN_KEY` are all set.
 */
@Injectable()
export class GoogleDriveClient {
  get enabled(): boolean {
    return Boolean(
      process.env.CONSOLE_GOOGLE_CLIENT_ID?.trim() &&
      process.env.CONSOLE_GOOGLE_CLIENT_SECRET?.trim() &&
      evidenceDriveKey(),
    );
  }

  /**
   * Google's folder picker, for choosing where to save: its browser key (`EVIDENCE_DRIVE_PICKER_API_KEY`)
   * and the project number, which starts the client id. Null without the key: the Owner can then
   * only save to their My Drive.
   */
  get picker(): DrivePickerConfig | null {
    const apiKey = process.env.EVIDENCE_DRIVE_PICKER_API_KEY?.trim();
    const appId = process.env.CONSOLE_GOOGLE_CLIENT_ID?.trim().split('-')[0];
    return apiKey && appId && /^\d+$/.test(appId) ? { apiKey, appId } : null;
  }

  /** The Google consent page. `prompt=consent` so Google always returns a refresh token. */
  authorizationUrl(state: string): string {
    const redirectUri = driveRedirectUri();
    if (!redirectUri) throw new Error('PUBLIC_API_URL is not set');
    const params = new URLSearchParams({
      client_id: this.clientId(),
      redirect_uri: redirectUri,
      response_type: 'code',
      scope: SCOPES.join(' '),
      access_type: 'offline',
      prompt: 'consent',
      include_granted_scopes: 'true',
      state,
    });
    return `${AUTH_URL}?${params.toString()}`;
  }

  async exchangeCode(code: string): Promise<DriveGrant> {
    const redirectUri = driveRedirectUri();
    if (!redirectUri) throw new Error('PUBLIC_API_URL is not set');
    const body = await this.token({ grant_type: 'authorization_code', code, redirect_uri: redirectUri });
    const refreshToken = typeof body.refresh_token === 'string' ? body.refresh_token : null;
    const accessToken = typeof body.access_token === 'string' ? body.access_token : null;
    if (!refreshToken || !accessToken) throw new Error('Google returned no refresh token');
    return {
      refreshToken,
      accessToken,
      accountEmail: emailOf(body.id_token),
      scopes: typeof body.scope === 'string' ? body.scope.split(' ') : [],
    };
  }

  /** A short-lived access token. Throws `DriveAccessRevokedError` once Google refuses the grant. */
  async accessToken(refreshToken: string): Promise<string> {
    const body = await this.token({ grant_type: 'refresh_token', refresh_token: refreshToken });
    if (typeof body.access_token !== 'string') throw new Error('Google returned no access token');
    return body.access_token;
  }

  async createFolder(accessToken: string, name: string, parentId?: string): Promise<string> {
    const response = await fetch(`${FILES_URL}?fields=id&${ALL_DRIVES}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, mimeType: FOLDER, ...(parentId ? { parents: [parentId] } : {}) }),
    });
    return (await this.json(response, 'create a folder')).id as string;
  }

  /**
   * A folder the Owner picked (a shared drive's own top folder too). Throws `DriveFileMissingError`
   * when it is gone, in the trash, or not a folder.
   */
  async folder(accessToken: string, folderId: string): Promise<DriveFolder> {
    const fields = 'id,name,mimeType,driveId,trashed,capabilities/canAddChildren';
    const response = await fetch(`${FILES_URL}/${encodeURIComponent(folderId)}?fields=${fields}&${ALL_DRIVES}`, {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    if (response.status === 404) throw new DriveFileMissingError(folderId);
    const body = await this.json(response, 'read a folder');
    if (body.trashed === true || body.mimeType !== FOLDER) throw new DriveFileMissingError(folderId);
    const capabilities = body.capabilities as { canAddChildren?: unknown } | undefined;
    return {
      id: String(body.id),
      name: typeof body.name === 'string' ? body.name : '',
      driveId: typeof body.driveId === 'string' ? body.driveId : null,
      canAddChildren: capabilities?.canAddChildren === true,
    };
  }

  /** Throws `DriveFileMissingError` when the file or folder is gone or in the trash. */
  async assertPresent(accessToken: string, fileId: string): Promise<void> {
    const response = await fetch(`${FILES_URL}/${encodeURIComponent(fileId)}?fields=id,trashed&${ALL_DRIVES}`, {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    if (response.status === 404) throw new DriveFileMissingError(fileId);
    const body = await this.json(response, 'read a folder');
    if (body.trashed === true) throw new DriveFileMissingError(fileId);
  }

  /** Moves a file or folder OctaP made to the trash (a half-saved period's folder, before saving it again). */
  async trash(accessToken: string, fileId: string): Promise<void> {
    const response = await fetch(`${FILES_URL}/${encodeURIComponent(fileId)}?${ALL_DRIVES}`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ trashed: true }),
    });
    if (response.status === 404) return;
    await this.json(response, 'trash a folder');
  }

  async upload(accessToken: string, parentId: string, name: string, mimeType: string, content: Uint8Array) {
    const boundary = `octap-${crypto.randomUUID()}`;
    const head = Buffer.from(
      `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n` +
        `${JSON.stringify({ name, parents: [parentId] })}\r\n` +
        `--${boundary}\r\nContent-Type: ${mimeType}\r\n\r\n`,
    );
    const tail = Buffer.from(`\r\n--${boundary}--`);
    const response = await fetch(`${UPLOAD_URL}?uploadType=multipart&fields=id&${ALL_DRIVES}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': `multipart/related; boundary=${boundary}` },
      body: Buffer.concat([head, Buffer.from(content), tail]),
    });
    return (await this.json(response, `save ${name}`)).id as string;
  }

  /** Replaces a file's content. Throws `DriveFileMissingError` when it is gone. */
  async replace(accessToken: string, fileId: string, mimeType: string, content: Uint8Array): Promise<void> {
    const response = await fetch(
      `${UPLOAD_URL}/${encodeURIComponent(fileId)}?uploadType=media&fields=id&${ALL_DRIVES}`,
      {
        method: 'PATCH',
        headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': mimeType },
        body: Buffer.from(content),
      },
    );
    if (response.status === 404) throw new DriveFileMissingError(fileId);
    await this.json(response, 'update a file');
  }

  private clientId(): string {
    const id = process.env.CONSOLE_GOOGLE_CLIENT_ID?.trim();
    if (!id) throw new Error('CONSOLE_GOOGLE_CLIENT_ID is not set');
    return id;
  }

  private async token(params: Record<string, string>): Promise<Record<string, unknown>> {
    const response = await fetch(TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        ...params,
        client_id: this.clientId(),
        client_secret: process.env.CONSOLE_GOOGLE_CLIENT_SECRET?.trim() ?? '',
      }),
    });
    const body = (await response.json().catch(() => ({}))) as Record<string, unknown>;
    if (body.error === 'invalid_grant') throw new DriveAccessRevokedError('Google refused the stored grant');
    if (!response.ok) throw new Error(`Google token request failed (${response.status}): ${String(body.error ?? '')}`);
    return body;
  }

  private async json(response: Response, what: string): Promise<Record<string, unknown>> {
    const body = (await response.json().catch(() => ({}))) as Record<string, unknown>;
    if (response.status === 401) throw new DriveAccessRevokedError(`Google refused to ${what}`);
    if (!response.ok) {
      const error = body.error as { message?: string; errors?: Array<{ reason?: string }> } | undefined;
      if (response.status === 403 && error?.errors?.some((item) => item.reason === 'storageQuotaExceeded'))
        throw new DriveFullError(`Google Drive is full: could not ${what}`);
      throw new Error(`Could not ${what} in Google Drive (${response.status}): ${error?.message ?? ''}`.trim());
    }
    return body;
  }
}

/**
 * The account's address from the ID token Google's token endpoint returned. It came straight from
 * Google over TLS in answer to OctaP's own client secret, so its signature needs no second check.
 */
function emailOf(idToken: unknown): string {
  if (typeof idToken !== 'string') throw new Error('Google returned no ID token');
  const payload = idToken.split('.')[1];
  const claims = JSON.parse(Buffer.from(payload ?? '', 'base64url').toString('utf8')) as { email?: unknown };
  if (typeof claims.email !== 'string' || !claims.email) throw new Error('Google returned no email');
  return claims.email.toLowerCase();
}
