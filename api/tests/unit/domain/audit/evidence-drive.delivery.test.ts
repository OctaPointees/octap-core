import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DRIVE_PROBLEMS, EvidenceDriveDelivery } from '#domain/audit/evidence-drive.delivery.js';
import { encryptDriveToken } from '#infra/db/evidence-drive.cipher.js';
import {
  DriveAccessRevokedError,
  DriveFileMissingError,
  DriveFullError,
  type GoogleDriveClient,
} from '#infra/clients/google/google-drive.client.js';
import type {
  SavingDriveConnection,
  EvidenceDriveRepository,
} from '#infra/db/repositories/evidence-drive.repository.js';
import type { EvidencePeriodRow, EvidenceRepository } from '#infra/db/repositories/evidence.repository.js';
import { ORG, sealedPeriod } from './evidence-drive.fixtures.js';

const KEY = Buffer.alloc(32, 9).toString('base64');

async function setup(
  options: { periods?: EvidencePeriodRow[]; owner?: boolean; connection?: Partial<SavingDriveConnection> } = {},
) {
  const { builder, period } = await sealedPeriod();
  const periods = options.periods ?? [period];
  const connection: SavingDriveConnection = {
    organizationId: ORG,
    state: 'CONNECTED',
    accountEmail: 'owner@example.com',
    refreshTokenCiphertext: encryptDriveToken('refresh-1', ORG),
    rootFolderId: 'root',
    locationName: 'My Drive',
    inSharedDrive: false,
    historyFileId: null,
    connectedByUserId: 'user-1',
    connectedAt: new Date(),
    problem: null,
    updatedAt: new Date(),
    ...options.connection,
  };
  const evidence = {
    unsavedToDrive: vi.fn(async () => periods),
    setDriveFolder: vi.fn(async () => true),
    markDriveSaved: vi.fn(async () => undefined),
    recordCheck: vi.fn(async () => undefined),
    sealedPeriods: vi.fn(async () => periods),
    dueForCheck: vi.fn(async () => periods),
  };
  const connections = {
    connected: vi.fn(async () => [connection]),
    isOwner: vi.fn(async () => options.owner ?? true),
    markBroken: vi.fn(async () => undefined),
    setProblem: vi.fn(async () => undefined),
    setHistoryFile: vi.fn(async () => undefined),
    organizationName: vi.fn(async () => 'Sáng Coffee'),
  };
  let folders = 0;
  const drive = {
    enabled: true,
    accessToken: vi.fn(async () => 'access-1'),
    assertPresent: vi.fn(async () => undefined),
    createFolder: vi.fn(async () => `folder-${++folders}`),
    trash: vi.fn(async () => undefined),
    upload: vi.fn(async (_t: string, _p: string, name: string) => `file-${name}`),
    replace: vi.fn(async () => undefined),
  };
  const delivery = new EvidenceDriveDelivery(
    {} as never,
    evidence as unknown as EvidenceRepository,
    connections as unknown as EvidenceDriveRepository,
    builder,
    drive as unknown as GoogleDriveClient,
  );
  return { delivery, evidence, connections, drive, period, connection };
}

beforeEach(() => vi.stubEnv('EVIDENCE_DRIVE_TOKEN_KEY', KEY));
afterEach(() => vi.unstubAllEnvs());

describe('EvidenceDriveDelivery.saveAll', () => {
  it("saves each sealed period into its own folder under the Owner's OctaP folder, then history.json", async () => {
    const { delivery, evidence, connections, drive, period } = await setup();
    await expect(delivery.saveAll()).resolves.toBe(1);
    expect(drive.accessToken).toHaveBeenCalledWith('refresh-1');
    expect(drive.createFolder).toHaveBeenCalledWith('access-1', '2026-12-12', 'root');
    expect(evidence.setDriveFolder).toHaveBeenCalledWith(period.id, 'folder-1', 'root');
    const names = drive.upload.mock.calls.map((call) => call[2]);
    expect(names).toContain('summary.json');
    expect(names).toContain('points.csv');
    expect(names.at(-1)).toBe('history.json');
    expect(drive.upload.mock.calls.at(-1)![1]).toBe('root');
    expect(evidence.markDriveSaved).toHaveBeenCalledWith(period.id, 'folder-1', expect.any(Date));
    expect(connections.setHistoryFile).toHaveBeenCalledWith(ORG, 'root', 'file-history.json');
  });

  it('stops the run, writing nothing more, once the Owner changed folder during it', async () => {
    const { period: second } = await sealedPeriod({ id: 'second-period' });
    const { delivery, evidence, connections, drive } = await setup({
      periods: [(await sealedPeriod()).period, second],
    });
    vi.mocked(evidence.setDriveFolder).mockResolvedValueOnce(false);
    await expect(delivery.saveAll()).resolves.toBe(0);
    expect(drive.upload).not.toHaveBeenCalled();
    expect(evidence.markDriveSaved).not.toHaveBeenCalled();
    expect(connections.setHistoryFile).not.toHaveBeenCalled();
    expect(drive.createFolder).toHaveBeenCalledTimes(1);
  });

  it('rewrites history.json in place once it exists, and starts a new one if it was deleted', async () => {
    const kept = await setup({ connection: { historyFileId: 'hist' } });
    await kept.delivery.saveAll();
    expect(kept.drive.replace).toHaveBeenCalledWith('access-1', 'hist', 'application/json', expect.any(Uint8Array));
    expect(kept.connections.setHistoryFile).not.toHaveBeenCalled();

    const gone = await setup({ connection: { historyFileId: 'hist' } });
    gone.drive.replace.mockRejectedValueOnce(new DriveFileMissingError('hist'));
    await gone.delivery.saveAll();
    expect(gone.connections.setHistoryFile).toHaveBeenCalledWith(ORG, 'root', 'file-history.json');
  });

  it('never saves a period whose data changed after sealing, and marks it changed instead', async () => {
    const { period: base } = await sealedPeriod();
    const changed = { ...base, manifestHash: 'cd'.repeat(32) };
    const { delivery, evidence, drive } = await setup({ periods: [changed] });
    await expect(delivery.saveAll()).resolves.toBe(0);
    expect(drive.createFolder).not.toHaveBeenCalled();
    expect(evidence.recordCheck).toHaveBeenCalledWith(changed.id, false, expect.any(Date));
  });

  it('moves a half-saved folder from an interrupted run to the trash before saving again', async () => {
    const { period: base } = await sealedPeriod();
    const { delivery, drive } = await setup({ periods: [{ ...base, driveFolderId: 'half' }] });
    await delivery.saveAll();
    expect(drive.trash).toHaveBeenCalledWith('access-1', 'half');
  });

  it('stops saving, with a reason for the Owner, once the Owner who connected it is no longer the Owner', async () => {
    const { delivery, connections, drive } = await setup({ owner: false });
    await delivery.saveAll();
    expect(connections.markBroken).toHaveBeenCalledWith(ORG, 'root', DRIVE_PROBLEMS.ownerChanged);
    expect(drive.accessToken).not.toHaveBeenCalled();
  });

  it('stops saving when Google access was removed, or the OctaP folder was deleted', async () => {
    const revoked = await setup();
    revoked.drive.accessToken.mockRejectedValueOnce(new DriveAccessRevokedError('gone'));
    await revoked.delivery.saveAll();
    expect(revoked.connections.markBroken).toHaveBeenCalledWith(ORG, 'root', DRIVE_PROBLEMS.accessRemoved);

    const deleted = await setup();
    deleted.drive.assertPresent.mockRejectedValueOnce(new DriveFileMissingError('root'));
    await deleted.delivery.saveAll();
    expect(deleted.connections.markBroken).toHaveBeenCalledWith(ORG, 'root', DRIVE_PROBLEMS.folderMissing);
  });

  it('keeps the connection and tries again next run after a passing failure', async () => {
    const { delivery, connections, drive } = await setup();
    drive.upload.mockRejectedValueOnce(new Error('Could not save README.txt in Google Drive (503)'));
    await expect(delivery.saveAll()).resolves.toBe(0);
    expect(connections.markBroken).not.toHaveBeenCalled();
    expect(connections.setProblem).toHaveBeenCalledWith(ORG, 'root', expect.stringMatching(/try again shortly/));
  });

  it('says the Drive is full, and keeps the connection so saving resumes once there is space', async () => {
    const { delivery, connections, drive } = await setup();
    drive.upload.mockRejectedValueOnce(new DriveFullError('Google Drive is full'));
    await expect(delivery.saveAll()).resolves.toBe(0);
    expect(connections.markBroken).not.toHaveBeenCalled();
    expect(connections.setProblem).toHaveBeenCalledWith(ORG, 'root', DRIVE_PROBLEMS.driveFull);
  });

  it('does nothing when this deployment cannot save to Google Drive', async () => {
    const { delivery, drive, connections } = await setup();
    (drive as { enabled: boolean }).enabled = false;
    await expect(delivery.saveAll()).resolves.toBe(0);
    expect(connections.connected).not.toHaveBeenCalled();
  });
});

describe('EvidenceDriveDelivery.checkDue', () => {
  it('records whether each period due for its daily check still matches its seal', async () => {
    const { period: good } = await sealedPeriod();
    const changed = { ...good, id: 'changed', manifestHash: 'cd'.repeat(32) };
    const { delivery, evidence } = await setup({ periods: [good, changed] });
    const now = new Date('2026-12-14T02:00:00Z');
    await expect(delivery.checkDue(now)).resolves.toBe(1);
    expect(evidence.dueForCheck).toHaveBeenCalledWith(new Date('2026-12-13T02:00:00Z'), 50);
    expect(evidence.recordCheck).toHaveBeenCalledWith(good.id, true, now);
    expect(evidence.recordCheck).toHaveBeenCalledWith('changed', false, now);
  });

  it('goes on to the next period when one check fails, and counts it as neither', async () => {
    const { period: first } = await sealedPeriod();
    const second = { ...first, id: 'second' };
    const { delivery, evidence } = await setup({ periods: [first, second] });
    evidence.recordCheck.mockRejectedValueOnce(new Error('database away'));
    await expect(delivery.checkDue()).resolves.toBe(0);
    expect(evidence.recordCheck).toHaveBeenCalledTimes(2);
  });
});

describe('EvidenceDriveDelivery when everything is saved', () => {
  it('clears an earlier delay notice once nothing is left to save', async () => {
    const { delivery, connections, drive } = await setup({ periods: [], connection: { problem: 'delayed' } });
    await expect(delivery.saveAll()).resolves.toBe(0);
    expect(connections.setProblem).toHaveBeenCalledWith(ORG, 'root', null);
    expect(drive.accessToken).not.toHaveBeenCalled();
  });
});
