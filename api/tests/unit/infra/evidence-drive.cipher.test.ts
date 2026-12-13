import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  decryptDriveToken,
  encryptDriveToken,
  readDriveState,
  signDriveState,
} from '#infra/db/evidence-drive.cipher.js';

const ORG = '0b6c2f1e-1111-4222-8333-444455556666';

describe('evidence Drive cipher', () => {
  beforeEach(() => vi.stubEnv('EVIDENCE_DRIVE_TOKEN_KEY', Buffer.alloc(32, 3).toString('base64')));
  afterEach(() => vi.unstubAllEnvs());

  it("encrypts a token for one organization: another organization's id cannot open it", () => {
    const sealed = encryptDriveToken('refresh-token', ORG);
    expect(sealed).not.toContain('refresh-token');
    expect(decryptDriveToken(sealed, ORG)).toBe('refresh-token');
    expect(() => decryptDriveToken(sealed, '11111111-1111-4111-8111-111111111111')).toThrow();
  });

  it('refuses to work without a 32-byte key', () => {
    vi.stubEnv('EVIDENCE_DRIVE_TOKEN_KEY', 'short');
    expect(() => encryptDriveToken('t', ORG)).toThrow(/not configured/);
  });

  it('reads back a state it signed, and nothing tampered with or expired', () => {
    const state = { organizationId: ORG, userId: 'u', returnUrl: 'https://dash.example/audit', expiresAt: 2_000 };
    const signed = signDriveState(state);
    expect(readDriveState(signed, 1_000)).toEqual(state);
    expect(readDriveState(signed, 2_000)).toBeNull();
    const [payload, mac] = signed.split('.');
    const forged = Buffer.from(JSON.stringify({ ...state, organizationId: 'other' })).toString('base64url');
    expect(readDriveState(`${forged}.${mac}`, 1_000)).toBeNull();
    expect(readDriveState(`${payload}.x${mac}`, 1_000)).toBeNull();
    expect(readDriveState('nonsense', 1_000)).toBeNull();
  });
});
