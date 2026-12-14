import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DRIVE_FILE_SCOPE,
  DriveAccessRevokedError,
  DriveFileMissingError,
  DriveFullError,
  GoogleDriveClient,
  driveFolderUrl,
  driveRedirectUri,
} from '#infra/clients/google/google-drive.client.js';

const KEY = Buffer.alloc(32, 7).toString('base64');

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

const idToken = (claims: Record<string, unknown>) => `h.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.s`;

let fetchMock: ReturnType<typeof vi.fn>;
const drive = new GoogleDriveClient();

beforeEach(() => {
  vi.stubEnv('CONSOLE_GOOGLE_CLIENT_ID', 'client-id');
  vi.stubEnv('CONSOLE_GOOGLE_CLIENT_SECRET', 'client-secret');
  vi.stubEnv('EVIDENCE_DRIVE_TOKEN_KEY', KEY);
  vi.stubEnv('PUBLIC_API_URL', 'https://api.octap.test/');
  fetchMock = vi.fn();
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe('GoogleDriveClient setup', () => {
  it('is on only with the client id, the secret and the token key', () => {
    expect(drive.enabled).toBe(true);
    vi.stubEnv('CONSOLE_GOOGLE_CLIENT_SECRET', '');
    expect(drive.enabled).toBe(false);
  });

  it('builds the redirect URI and folder links', () => {
    expect(driveRedirectUri()).toBe('https://api.octap.test/v1/evidence-drive/callback');
    expect(driveFolderUrl('a/b')).toBe('https://drive.google.com/drive/folders/a%2Fb');
    vi.stubEnv('PUBLIC_API_URL', '');
    expect(driveRedirectUri()).toBeNull();
  });

  it('asks Google for drive.file only, offline, with consent so a refresh token always comes back', () => {
    const url = new URL(drive.authorizationUrl('signed-state'));
    expect(url.origin + url.pathname).toBe('https://accounts.google.com/o/oauth2/v2/auth');
    expect(url.searchParams.get('scope')).toBe(`openid email ${DRIVE_FILE_SCOPE}`);
    expect(url.searchParams.get('access_type')).toBe('offline');
    expect(url.searchParams.get('prompt')).toBe('consent');
    expect(url.searchParams.get('state')).toBe('signed-state');
    expect(url.searchParams.get('client_id')).toBe('client-id');
  });

  it('refuses to build Google URLs without PUBLIC_API_URL or the client id', async () => {
    vi.stubEnv('PUBLIC_API_URL', '');
    expect(() => drive.authorizationUrl('s')).toThrow(/PUBLIC_API_URL/);
    await expect(drive.exchangeCode('c')).rejects.toThrow(/PUBLIC_API_URL/);
    vi.stubEnv('PUBLIC_API_URL', 'https://api.octap.test');
    vi.stubEnv('CONSOLE_GOOGLE_CLIENT_ID', '');
    expect(() => drive.authorizationUrl('s')).toThrow(/CONSOLE_GOOGLE_CLIENT_ID/);
  });
});

describe('GoogleDriveClient picker', () => {
  it("gives the picker's browser key and the project number that starts the client id", () => {
    expect(drive.picker).toBeNull();
    vi.stubEnv('EVIDENCE_DRIVE_PICKER_API_KEY', 'picker-key');
    expect(drive.picker).toBeNull(); // 'client-id' starts with no project number
    vi.stubEnv('CONSOLE_GOOGLE_CLIENT_ID', '526926893299-abc.apps.googleusercontent.com');
    expect(drive.picker).toEqual({ apiKey: 'picker-key', appId: '526926893299' });
  });
});

describe('GoogleDriveClient tokens', () => {
  it('exchanges the code for a grant, with the account email from the ID token and the scopes granted', async () => {
    fetchMock.mockResolvedValueOnce(
      json(200, {
        refresh_token: 'refresh',
        access_token: 'access',
        id_token: idToken({ email: 'Owner@Example.com' }),
        scope: `openid ${DRIVE_FILE_SCOPE}`,
      }),
    );
    await expect(drive.exchangeCode('code')).resolves.toEqual({
      refreshToken: 'refresh',
      accessToken: 'access',
      accountEmail: 'owner@example.com',
      scopes: ['openid', DRIVE_FILE_SCOPE],
    });
    const body = fetchMock.mock.calls[0]![1].body as URLSearchParams;
    expect(body.get('grant_type')).toBe('authorization_code');
    expect(body.get('client_secret')).toBe('client-secret');
  });

  it('refuses a grant without a refresh token, an ID token or an email', async () => {
    fetchMock.mockResolvedValueOnce(json(200, { access_token: 'a' }));
    await expect(drive.exchangeCode('c')).rejects.toThrow(/no refresh token/);
    fetchMock.mockResolvedValueOnce(json(200, { access_token: 'a', refresh_token: 'r' }));
    await expect(drive.exchangeCode('c')).rejects.toThrow(/no ID token/);
    fetchMock.mockResolvedValueOnce(json(200, { access_token: 'a', refresh_token: 'r', id_token: idToken({}) }));
    await expect(drive.exchangeCode('c')).rejects.toThrow(/no email/);
  });

  it('reads no scopes when Google names none', async () => {
    fetchMock.mockResolvedValueOnce(
      json(200, { access_token: 'a', refresh_token: 'r', id_token: idToken({ email: 'o@x.com' }) }),
    );
    await expect(drive.exchangeCode('c')).resolves.toMatchObject({ scopes: [] });
  });

  it('refreshes an access token, and says when Google no longer accepts the grant', async () => {
    fetchMock.mockResolvedValueOnce(json(200, { access_token: 'fresh' }));
    await expect(drive.accessToken('refresh')).resolves.toBe('fresh');
    fetchMock.mockResolvedValueOnce(json(400, { error: 'invalid_grant' }));
    await expect(drive.accessToken('refresh')).rejects.toBeInstanceOf(DriveAccessRevokedError);
    fetchMock.mockResolvedValueOnce(json(500, { error: 'backend' }));
    await expect(drive.accessToken('refresh')).rejects.toThrow(/token request failed \(500\): backend/);
    fetchMock.mockResolvedValueOnce(new Response('not json', { status: 503 }));
    await expect(drive.accessToken('refresh')).rejects.toThrow(/token request failed \(503\)/);
    fetchMock.mockResolvedValueOnce(json(200, {}));
    await expect(drive.accessToken('refresh')).rejects.toThrow(/no access token/);
  });
});

describe('GoogleDriveClient files', () => {
  it('creates a folder, inside a parent when given', async () => {
    fetchMock.mockResolvedValueOnce(json(200, { id: 'root' })).mockResolvedValueOnce(json(200, { id: 'day' }));
    await expect(drive.createFolder('access', 'OctaP records')).resolves.toBe('root');
    await expect(drive.createFolder('access', '2026-12-12', 'root')).resolves.toBe('day');
    expect(JSON.parse(fetchMock.mock.calls[0]![1].body as string)).not.toHaveProperty('parents');
    expect(JSON.parse(fetchMock.mock.calls[1]![1].body as string)).toMatchObject({ parents: ['root'] });
    expect(fetchMock.mock.calls[0]![1].headers).toMatchObject({ Authorization: 'Bearer access' });
  });

  it('finds a folder present, and says when it is gone or in the trash', async () => {
    fetchMock.mockResolvedValueOnce(json(200, { id: 'root', trashed: false }));
    await expect(drive.assertPresent('access', 'root')).resolves.toBeUndefined();
    fetchMock.mockResolvedValueOnce(json(404, {}));
    await expect(drive.assertPresent('access', 'root')).rejects.toBeInstanceOf(DriveFileMissingError);
    fetchMock.mockResolvedValueOnce(json(200, { id: 'root', trashed: true }));
    await expect(drive.assertPresent('access', 'root')).rejects.toThrow(new DriveFileMissingError('root'));
  });

  it('trashes a folder, and takes one already gone as done', async () => {
    fetchMock.mockResolvedValueOnce(json(200, { id: 'half' })).mockResolvedValueOnce(json(404, {}));
    await expect(drive.trash('access', 'half')).resolves.toBeUndefined();
    await expect(drive.trash('access', 'half')).resolves.toBeUndefined();
    expect(JSON.parse(fetchMock.mock.calls[0]![1].body as string)).toEqual({ trashed: true });
  });

  it('uploads a file as one multipart request naming its folder', async () => {
    fetchMock.mockResolvedValueOnce(json(200, { id: 'file' }));
    await expect(
      drive.upload('access', 'day', 'summary.json', 'application/json', new TextEncoder().encode('{"a":1}')),
    ).resolves.toBe('file');
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toContain('uploadType=multipart');
    const sent = (init.body as Buffer).toString('utf8');
    expect(sent).toContain('{"name":"summary.json","parents":["day"]}');
    expect(sent).toContain('{"a":1}');
  });

  it('replaces a file, and says when it is gone', async () => {
    fetchMock.mockResolvedValueOnce(json(200, { id: 'history' })).mockResolvedValueOnce(json(404, {}));
    await expect(drive.replace('access', 'history', 'application/json', new Uint8Array([1]))).resolves.toBeUndefined();
    await expect(drive.replace('access', 'history', 'application/json', new Uint8Array([1]))).rejects.toBeInstanceOf(
      DriveFileMissingError,
    );
  });

  it('tells apart a refused grant, a full Drive and any other failure', async () => {
    fetchMock.mockResolvedValueOnce(json(401, {}));
    await expect(drive.createFolder('access', 'x')).rejects.toBeInstanceOf(DriveAccessRevokedError);
    fetchMock.mockResolvedValueOnce(
      json(403, { error: { message: 'quota', errors: [{ reason: 'storageQuotaExceeded' }] } }),
    );
    await expect(drive.createFolder('access', 'x')).rejects.toBeInstanceOf(DriveFullError);
    fetchMock.mockResolvedValueOnce(
      json(403, { error: { message: 'rate limited', errors: [{ reason: 'rateLimitExceeded' }] } }),
    );
    await expect(drive.createFolder('access', 'x')).rejects.toThrow(
      'Could not create a folder in Google Drive (403): rate limited',
    );
    fetchMock.mockResolvedValueOnce(new Response('oops', { status: 502 }));
    await expect(drive.createFolder('access', 'x')).rejects.toThrow('Could not create a folder in Google Drive (502):');
  });
});

describe('GoogleDriveClient shared drives and picked folders', () => {
  it('reaches shared drives on every call', async () => {
    fetchMock.mockImplementation(async () => json(200, { id: 'x', trashed: false }));
    await drive.createFolder('t', 'n');
    await drive.assertPresent('t', 'x');
    await drive.trash('t', 'x');
    await drive.upload('t', 'p', 'a.json', 'application/json', new Uint8Array([1]));
    await drive.replace('t', 'x', 'application/json', new Uint8Array([1]));
    for (const [url] of fetchMock.mock.calls) expect(String(url)).toContain('supportsAllDrives=true');
  });

  it('reads a picked folder: its name, its shared drive and whether files can be added', async () => {
    fetchMock.mockResolvedValueOnce(
      json(200, {
        id: 'f',
        name: 'Kế toán',
        mimeType: 'application/vnd.google-apps.folder',
        driveId: 'd1',
        capabilities: { canAddChildren: true },
      }),
    );
    await expect(drive.folder('t', 'f')).resolves.toEqual({
      id: 'f',
      name: 'Kế toán',
      driveId: 'd1',
      canAddChildren: true,
    });
    fetchMock.mockResolvedValueOnce(json(200, { id: 'f', mimeType: 'application/vnd.google-apps.folder' }));
    await expect(drive.folder('t', 'f')).resolves.toEqual({ id: 'f', name: '', driveId: null, canAddChildren: false });
  });

  it('says a picked folder is missing when gone, trashed, or not a folder', async () => {
    fetchMock.mockResolvedValueOnce(json(404, {}));
    await expect(drive.folder('t', 'f')).rejects.toBeInstanceOf(DriveFileMissingError);
    fetchMock.mockResolvedValueOnce(
      json(200, { id: 'f', mimeType: 'application/vnd.google-apps.folder', trashed: true }),
    );
    await expect(drive.folder('t', 'f')).rejects.toBeInstanceOf(DriveFileMissingError);
    fetchMock.mockResolvedValueOnce(json(200, { id: 'f', mimeType: 'text/plain' }));
    await expect(drive.folder('t', 'f')).rejects.toBeInstanceOf(DriveFileMissingError);
  });
});
