import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BadRequestException,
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
import { DRIVE_FILE_SCOPE, GoogleDriveClient } from '#infra/clients/google/google-drive.client.js';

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
  // Exchanging the code and making the folder are the only calls to Google; anything else, such as
  // a revoke, would reach fetch.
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
  vi.stubEnv('CONSOLE_GOOGLE_CLIENT_ID', 'client-id');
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
  it('connects the Drive in a new OctaP folder and goes back connected, revoking nothing at Google', async () => {
    const { service, connections, drive, google } = setup();
    const to = await service.callback({ code: 'code', state: state() });
    expect(to).toBe(`${AUDIT_PAGE}?drive=connected`);
    expect(drive.createFolder).toHaveBeenCalledWith('access', 'OctaP records – Sáng Coffee');
    expect(connections.connect).toHaveBeenCalledWith(
      expect.objectContaining({ organizationId: ORG, accountEmail: 'owner@example.com', rootFolderId: 'new-root' }),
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

  it('goes back failed, and keeps no grant, when Google or the folder fails', async () => {
    const { service, drive, connections, google } = setup();
    vi.mocked(drive.createFolder).mockRejectedValueOnce(new Error('quota'));
    await expect(service.callback({ code: 'c', state: state() })).resolves.toBe(`${AUDIT_PAGE}?drive=failed`);
    expect(connections.connect).not.toHaveBeenCalled();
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
      folderUrl: 'https://drive.google.com/drive/folders/root',
      connectedAt: '2026-12-13T01:00:00.000Z',
      lastSavedPeriodStart: '2026-12-12T00:00:00.000Z',
      lastSavedAt: '2026-12-13T00:15:00.000Z',
      pendingCount: 2,
      problem: null,
    });
    await expect(setup({ connection: null }).service.status('user-1', ORG)).resolves.toMatchObject({
      state: 'NOT_CONNECTED',
      folderUrl: null,
    });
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
