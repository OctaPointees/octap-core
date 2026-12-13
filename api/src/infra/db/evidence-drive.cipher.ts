import { ServiceUnavailableException } from '@nestjs/common';
import { createCipheriv, createDecipheriv, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

/** The key the Owner's Drive tokens are encrypted with, or null while it is not configured. */
export function evidenceDriveKey(): Buffer | null {
  const configured = process.env.EVIDENCE_DRIVE_TOKEN_KEY ?? '';
  if (!/^[A-Za-z0-9+/]{43}=$/.test(configured)) return null;
  const key = Buffer.from(configured, 'base64');
  return key.length === 32 ? key : null;
}

function requireKey(): Buffer {
  const key = evidenceDriveKey();
  if (!key) throw new ServiceUnavailableException('Google Drive copies are not configured');
  return key;
}

/** A Drive refresh token, encrypted for one organization (its id is the associated data). */
export function encryptDriveToken(token: string, organizationId: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', requireKey(), iv);
  cipher.setAAD(Buffer.from(organizationId));
  const encrypted = Buffer.concat([cipher.update(token, 'utf8'), cipher.final()]);
  return ['v1', iv.toString('base64'), cipher.getAuthTag().toString('base64'), encrypted.toString('base64')].join('.');
}

export function decryptDriveToken(ciphertext: string, organizationId: string): string {
  const [version, iv, tag, data] = ciphertext.split('.');
  if (version !== 'v1' || !iv || !tag || !data) throw new Error('Unreadable Drive token');
  const decipher = createDecipheriv('aes-256-gcm', requireKey(), Buffer.from(iv, 'base64'));
  decipher.setAAD(Buffer.from(organizationId));
  decipher.setAuthTag(Buffer.from(tag, 'base64'));
  return Buffer.concat([decipher.update(Buffer.from(data, 'base64')), decipher.final()]).toString('utf8');
}

/** What the Google consent round trip carries, signed so the callback can trust it. */
export interface DriveConnectState {
  organizationId: string;
  userId: string;
  /** The console page to send the Owner back to, on one of CONSOLE_ORIGINS. */
  returnUrl: string;
  expiresAt: number;
}

function stateMac(payload: string): Buffer {
  // A key of its own for signing, derived from the encryption key.
  const signingKey = createHmac('sha256', requireKey()).update('octap.evidence-drive.state').digest();
  return createHmac('sha256', signingKey).update(payload).digest();
}

export function signDriveState(state: DriveConnectState): string {
  const payload = Buffer.from(JSON.stringify(state)).toString('base64url');
  return `${payload}.${stateMac(payload).toString('base64url')}`;
}

/** The state if its signature holds and it has not expired, null otherwise. */
export function readDriveState(signed: string, now = Date.now()): DriveConnectState | null {
  const [payload, mac] = signed.split('.');
  if (!payload || !mac) return null;
  const expected = stateMac(payload);
  const given = Buffer.from(mac, 'base64url');
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
  try {
    const state = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as DriveConnectState;
    if (typeof state.expiresAt !== 'number' || state.expiresAt <= now) return null;
    if (typeof state.organizationId !== 'string' || typeof state.userId !== 'string') return null;
    if (typeof state.returnUrl !== 'string') return null;
    return state;
  } catch {
    return null;
  }
}
