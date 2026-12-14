import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { EvidenceDriveService } from '#domain/audit/evidence-drive.service.js';
import { ConsoleAccessError } from '#infra/db/repositories/console-access.js';
import type { ConsoleOrganizationsRepository } from '#infra/db/repositories/console-organizations.repository.js';
import type {
  EvidenceDriveConnectionRow,
  EvidenceDriveRepository,
} from '#infra/db/repositories/evidence-drive.repository.js';
import type { EvidenceRepository } from '#infra/db/repositories/evidence.repository.js';
import { encryptDriveToken, readDriveState, signDriveState } from '#infra/db/evidence-drive.cipher.js';
import {
  DRIVE_FILE_SCOPE,
  DriveAccessRevokedError,
  DriveFileMissingError,
  GoogleDriveClient,
} from '#infra/clients/google/google-drive.client.js';

const ORG = '0b6c2f1e-1111-4222-8333-444455556666';
const AUDIT_PAGE = 'https://dash.octap.example/organizations/sang/audit';

function setup(
  options: { denied?: boolean; owner?: boolean; connection?: Partial<EvidenceDriveConnectionRow> | null } = {},
) {
  const connection: EvidenceDriveConnectionRow | null =
    options.connection === null
      ? null
      : {
          organizationId: ORG,
          state: 'CONNECTED',
          accountEmail: 'owner@example.com',
          refreshTokenCiphertext: encryptDriveToken('old-refresh', ORG),
          rootFolderId: 'root',
          locationName: 'My Drive',
          inSharedDrive: false,
          historyFileId: null,
          connectedByUserId: 'user-1',
          connectedAt: new Date('2026-12-13T01:00:00Z'),
          problem: null,
          updatedAt: new Date(),
          ...options.connection,
        };
  const organizations = {
    withOwnerAccess: vi.fn(async (_u: string, _o: string, action: (tx: unknown) => Promise<unknown>) => {
      if (options.denied) throw new ConsoleAccessError('not owner');
      return action({});
    }),
  };
  const evidence = {
    driveProgress: vi.fn(async () => ({
      pendingCount: 2,
      lastSavedPeriodStart: new Date('2026-12-12T00:00:00Z'),
      lastSavedAt: new Date('2026-12-13T00:15:00Z'),
    })),
  };
  const connections = {
    get: vi.fn(async () => connection),
    isOwner: vi.fn(async () => options.owner ?? true),
    organizationName: vi.fn(async () => 'Sáng Coffee'),
    connect: vi.fn(async () => connection),
    chooseFolder: vi.fn(async () => true),
    disconnect: vi.fn(async () => connection),
  };
  const drive = new GoogleDriveClient();
  vi.spyOn(drive, 'exchangeCode').mockResolvedValue({
    refreshToken: 'new-refresh',
    accessToken: 'access',
    accountEmail: 'owner@example.com',
    scopes: ['openid', 'email', DRIVE_FILE_SCOPE],
  });
  vi.spyOn(drive, 'createFolder').mockResolvedValue('new-root');
  vi.spyOn(drive, 'accessToken').mockResolvedValue('access');
  vi.spyOn(drive, 'folder').mockResolvedValue({
    id: 'picked',
    name: 'Kế toán',
    driveId: 'shared-1',
    canAddChildren: true,
  });
  // These are the only calls to Google; anything else, such as a revoke, would reach fetch.
  const google = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('unexpected call to Google'));
  const service = new EvidenceDriveService(
    organizations as unknown as ConsoleOrganizationsRepository,
    evidence as unknown as EvidenceRepository,
    connections as unknown as EvidenceDriveRepository,
    drive,
  );
  return {
    google,
    organizations,
    service,
    connections,
    drive,
  };
}

const state = (overrides: Record<string, unknown> = {}) =>
  signDriveState({
    organizationId: ORG,
    userId: 'user-1',
    returnUrl: AUDIT_PAGE,
    expiresAt: Date.now() + 60_000,
    ...overrides,
  } as never);

beforeEach(() => {
  vi.stubEnv('EVIDENCE_DRIVE_TOKEN_KEY', Buffer.alloc(32, 5).toString('base64'));
  vi.stubEnv('CONSOLE_GOOGLE_CLIENT_ID', '526926893299-abc.apps.googleusercontent.com');
  vi.stubEnv('EVIDENCE_DRIVE_PICKER_API_KEY', 'picker-key');
  vi.stubEnv('CONSOLE_GOOGLE_CLIENT_SECRET', 'client-secret');
  vi.stubEnv('PUBLIC_API_URL', 'https://api.octap.example');
  vi.stubEnv('CONSOLE_ORIGINS', 'https://dash.octap.example,https://admin.octap.example');
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('EvidenceDriveService.connect', () => {
  it("sends the Owner to Google's consent page, asking only for files OctaP makes, offline", async () => {
    const { service } = setup();
    const { url } = await service.connect('user-1', ORG, AUDIT_PAGE);
    const consent = new URL(url);
    expect(consent.origin + consent.pathname).toBe('https://accounts.google.com/o/oauth2/v2/auth');
    expect(consent.searchParams.get('scope')).toBe(`openid email ${DRIVE_FILE_SCOPE}`);
    expect(consent.searchParams.get('access_type')).toBe('offline');
    expect(consent.searchParams.get('redirect_uri')).toBe('https://api.octap.example/v1/evidence-drive/callback');
    expect(readDriveState(consent.searchParams.get('state')!)).toMatchObject({
      organizationId: ORG,
      userId: 'user-1',
      returnUrl: AUDIT_PAGE,
    });
  });

  it('refuses a return page off the console, a non-Owner, and a deployment without Drive', async () => {
    await expect(setup().service.connect('user-1', ORG, 'https://evil.example/x')).rejects.toBeInstanceOf(
      BadRequestException,
    );
    await expect(setup({ denied: true }).service.connect('user-1', ORG, AUDIT_PAGE)).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    vi.stubEnv('CONSOLE_GOOGLE_CLIENT_SECRET', '');
    await expect(setup().service.connect('user-1', ORG, AUDIT_PAGE)).rejects.toBeInstanceOf(
      ServiceUnavailableException,
    );
  });
});

describe('EvidenceDriveService.callback', () => {
  it('stores the grant, makes nothing in the Drive yet, and goes back connected, revoking nothing at Google', async () => {
    const { service, connections, drive, google } = setup();
    const to = await service.callback({ code: 'code', state: state() });
    expect(to).toBe(`${AUDIT_PAGE}?drive=connected`);
    // The Owner chooses where before OctaP makes anything there.
    expect(drive.createFolder).not.toHaveBeenCalled();
    expect(connections.connect).toHaveBeenCalledWith(
      expect.objectContaining({ organizationId: ORG, accountEmail: 'owner@example.com', connectedByUserId: 'user-1' }),
      { type: 'USER', id: 'user-1' },
    );
    const stored = (connections.connect.mock.calls[0] as unknown as [{ refreshTokenCiphertext: string }])[0];
    expect(stored.refreshTokenCiphertext).not.toContain('new-refresh');
    // Google's revoke would drop every scope the account gave OctaP: on a reconnect with the same
    // account, the grant just stored; the console sign-in too.
    expect(google).not.toHaveBeenCalled();
  });

  it('returns null, so there is nowhere to redirect, for a state OctaP did not sign or that expired', async () => {
    const { service } = setup();
    await expect(service.callback({ code: 'code', state: 'forged.state' })).resolves.toBeNull();
    await expect(service.callback({ code: 'code', state: state({ expiresAt: Date.now() - 1 }) })).resolves.toBeNull();
    await expect(
      service.callback({ code: 'code', state: state({ returnUrl: 'https://evil.example/' }) }),
    ).resolves.toBeNull();
  });

  it('goes back failed without a code, or when Google refuses the code', async () => {
    const { service, drive, connections } = setup();
    await expect(service.callback({ state: state() })).resolves.toBe(`${AUDIT_PAGE}?drive=failed`);
    vi.mocked(drive.exchangeCode).mockRejectedValueOnce(new Error('invalid_request'));
    await expect(service.callback({ code: 'c', state: state() })).resolves.toBe(`${AUDIT_PAGE}?drive=failed`);
    expect(connections.connect).not.toHaveBeenCalled();
  });

  it('goes back cancelled when the Owner refused on Google', async () => {
    const { service, connections } = setup();
    await expect(service.callback({ error: 'access_denied', state: state() })).resolves.toBe(
      `${AUDIT_PAGE}?drive=cancelled`,
    );
    expect(connections.connect).not.toHaveBeenCalled();
  });

  it('keeps no grant, and revokes nothing, when the Owner unticked Drive or is no longer the Owner', async () => {
    const unticked = setup();
    vi.mocked(unticked.drive.exchangeCode).mockResolvedValueOnce({
      refreshToken: 'r',
      accessToken: 'a',
      accountEmail: 'owner@example.com',
      scopes: ['openid', 'email'],
    });
    await expect(unticked.service.callback({ code: 'c', state: state() })).resolves.toBe(
      `${AUDIT_PAGE}?drive=no-permission`,
    );
    expect(unticked.connections.connect).not.toHaveBeenCalled();
    expect(unticked.google).not.toHaveBeenCalled();

    const former = setup({ owner: false });
    await expect(former.service.callback({ code: 'c', state: state() })).resolves.toBe(`${AUDIT_PAGE}?drive=not-owner`);
    expect(former.connections.connect).not.toHaveBeenCalled();
    expect(former.google).not.toHaveBeenCalled();
  });

  it('goes back failed when the grant cannot be stored', async () => {
    const { service, connections, google } = setup();
    vi.mocked(connections.connect).mockRejectedValueOnce(new Error('database away'));
    await expect(service.callback({ code: 'c', state: state() })).resolves.toBe(`${AUDIT_PAGE}?drive=failed`);
    expect(google).not.toHaveBeenCalled();
  });
});

describe('EvidenceDriveService errors', () => {
  it('passes on a failure that is not about access', async () => {
    const { service, organizations } = setup();
    vi.mocked(organizations.withOwnerAccess).mockRejectedValueOnce(new Error('database away'));
    await expect(service.disconnect('user-1', ORG)).rejects.toThrow('database away');
  });
});

describe('EvidenceDriveService.status and disconnect', () => {
  it('says where saving stands, with a link to the folder', async () => {
    await expect(setup().service.status('user-1', ORG)).resolves.toEqual({
      available: true,
      state: 'CONNECTED',
      accountEmail: 'owner@example.com',
      folderPicker: true,
      folderUrl: 'https://drive.google.com/drive/folders/root',
      locationName: 'My Drive',
      inSharedDrive: false,
      connectedAt: '2026-12-13T01:00:00.000Z',
      lastSavedPeriodStart: '2026-12-12T00:00:00.000Z',
      lastSavedAt: '2026-12-13T00:15:00.000Z',
      pendingCount: 2,
      problem: null,
    });
    await expect(setup({ connection: null }).service.status('user-1', ORG)).resolves.toMatchObject({
      state: 'NOT_CONNECTED',
      folderUrl: null,
      locationName: null,
    });
    await expect(
      setup({ connection: { state: 'CHOOSING_FOLDER', rootFolderId: null, locationName: null } }).service.status(
        'user-1',
        ORG,
      ),
    ).resolves.toMatchObject({ state: 'CHOOSING_FOLDER', folderUrl: null });
    vi.stubEnv('EVIDENCE_DRIVE_PICKER_API_KEY', '');
    await expect(setup().service.status('user-1', ORG)).resolves.toMatchObject({ folderPicker: false });
  });

  it('disconnects by forgetting the grant, without revoking it at Google; a Drive never connected is a 404', async () => {
    const { service, connections, google } = setup();
    await service.disconnect('user-1', ORG);
    expect(connections.disconnect).toHaveBeenCalledWith(ORG, { type: 'USER', id: 'user-1' });
    expect(google).not.toHaveBeenCalled();
    await expect(setup({ connection: null }).service.disconnect('user-1', ORG)).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });
});

describe('EvidenceDriveService.pickerSession', () => {
  it("gives the Owner's picker a token from their own grant, the browser key and the project number", async () => {
    const { service, drive } = setup({ connection: { state: 'CHOOSING_FOLDER', rootFolderId: null } });
    await expect(service.pickerSession('user-1', ORG)).resolves.toEqual({
      accessToken: 'access',
      apiKey: 'picker-key',
      appId: '526926893299',
    });
    expect(drive.accessToken).toHaveBeenCalledWith('old-refresh');
  });

  it("refuses without the picker key, without a connection, with another user's grant, or a removed one", async () => {
    vi.stubEnv('EVIDENCE_DRIVE_PICKER_API_KEY', '');
    await expect(setup().service.pickerSession('user-1', ORG)).rejects.toBeInstanceOf(ServiceUnavailableException);
    vi.stubEnv('EVIDENCE_DRIVE_PICKER_API_KEY', 'picker-key');
    await expect(setup({ connection: null }).service.pickerSession('user-1', ORG)).rejects.toBeInstanceOf(
      NotFoundException,
    );
    await expect(
      setup({ connection: { connectedByUserId: 'user-2' } }).service.pickerSession('user-1', ORG),
    ).rejects.toBeInstanceOf(ConflictException);
    const removed = setup();
    vi.mocked(removed.drive.accessToken).mockRejectedValueOnce(new DriveAccessRevokedError('gone'));
    await expect(removed.service.pickerSession('user-1', ORG)).rejects.toBeInstanceOf(ConflictException);
    await expect(setup({ denied: true }).service.pickerSession('user-1', ORG)).rejects.toBeInstanceOf(
      ForbiddenException,
    );
  });
});

describe('EvidenceDriveService.chooseFolder', () => {
  it('makes the OctaP folder inside a picked shared drive folder and saves there', async () => {
    const { service, drive, connections } = setup({ connection: { state: 'CHOOSING_FOLDER', rootFolderId: null } });
    await service.chooseFolder('user-1', ORG, 'picked');
    expect(drive.folder).toHaveBeenCalledWith('access', 'picked');
    expect(drive.createFolder).toHaveBeenCalledWith('access', 'OctaP records – Sáng Coffee', 'picked');
    expect(connections.chooseFolder).toHaveBeenCalledWith(
      ORG,
      expect.objectContaining({ connectedByUserId: 'user-1', refreshTokenCiphertext: expect.any(String) }),
      { rootFolderId: 'new-root', locationName: 'Kế toán', inSharedDrive: true },
      { type: 'USER', id: 'user-1' },
    );
  });

  it('makes it in My Drive for null', async () => {
    const { service, drive, connections } = setup();
    await service.chooseFolder('user-1', ORG, null);
    expect(drive.folder).not.toHaveBeenCalled();
    expect(drive.createFolder).toHaveBeenCalledWith('access', 'OctaP records – Sáng Coffee', undefined);
    expect(connections.chooseFolder).toHaveBeenCalledWith(
      ORG,
      expect.objectContaining({ connectedByUserId: 'user-1', refreshTokenCiphertext: expect.any(String) }),
      { rootFolderId: 'new-root', locationName: 'My Drive', inSharedDrive: false },
      { type: 'USER', id: 'user-1' },
    );
  });

  it('refuses a malformed id, a folder that is gone, one the account cannot add to, and a lost connection', async () => {
    await expect(setup().service.chooseFolder('user-1', ORG, '../x')).rejects.toBeInstanceOf(BadRequestException);
    await expect(setup().service.chooseFolder('user-1', ORG, 42)).rejects.toBeInstanceOf(BadRequestException);

    const gone = setup();
    vi.mocked(gone.drive.folder).mockRejectedValueOnce(new DriveFileMissingError('picked'));
    await expect(gone.service.chooseFolder('user-1', ORG, 'picked')).rejects.toBeInstanceOf(BadRequestException);

    const failing = setup();
    vi.mocked(failing.drive.folder).mockRejectedValueOnce(new Error('Google away'));
    await expect(failing.service.chooseFolder('user-1', ORG, 'picked')).rejects.toThrow('Google away');

    const readOnly = setup();
    vi.mocked(readOnly.drive.folder).mockResolvedValueOnce({
      id: 'picked',
      name: '',
      driveId: null,
      canAddChildren: false,
    });
    await expect(readOnly.service.chooseFolder('user-1', ORG, 'picked')).rejects.toBeInstanceOf(BadRequestException);
    expect(readOnly.drive.createFolder).not.toHaveBeenCalled();

    vi.stubEnv('CONSOLE_GOOGLE_CLIENT_SECRET', '');
    await expect(setup().service.chooseFolder('user-1', ORG, null)).rejects.toBeInstanceOf(ServiceUnavailableException);
    vi.stubEnv('CONSOLE_GOOGLE_CLIENT_SECRET', 'client-secret');

    const lost = setup();
    vi.mocked(lost.connections.chooseFolder).mockResolvedValueOnce(false);
    await expect(lost.service.chooseFolder('user-1', ORG, null)).rejects.toBeInstanceOf(ConflictException);
  });

  it('names an unnamed My Drive folder "My Drive"', async () => {
    const { service, drive, connections } = setup();
    vi.mocked(drive.folder).mockResolvedValueOnce({ id: 'p', name: '', driveId: null, canAddChildren: true });
    await service.chooseFolder('user-1', ORG, 'p');
    expect(connections.chooseFolder).toHaveBeenCalledWith(
      ORG,
      expect.objectContaining({ connectedByUserId: 'user-1', refreshTokenCiphertext: expect.any(String) }),
      { rootFolderId: 'new-root', locationName: 'My Drive', inSharedDrive: false },
      expect.anything(),
    );
  });
});
