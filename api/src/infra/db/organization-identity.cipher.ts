import { Injectable, ServiceUnavailableException } from '@nestjs/common';
import { createCipheriv, createDecipheriv, createHash, createHmac, hkdfSync, randomBytes } from 'node:crypto';

const KEY_PATTERN = /^[A-Za-z0-9+/]{43}=$/;

function parseKey(value: string, name: string): Buffer {
  const key = value.trim();
  if (!KEY_PATTERN.test(key) || Buffer.from(key, 'base64').length !== 32)
    throw new ServiceUnavailableException(`${name} is not a 32-byte base64 key`);
  return Buffer.from(key, 'base64');
}

/** The current CCCD encryption key, or 503 when it is not set up. */
function currentKey(): Buffer {
  const configured = process.env.ORGANIZATION_IDENTITY_ENCRYPTION_KEY ?? '';
  if (!KEY_PATTERN.test(configured) || Buffer.from(configured, 'base64').length !== 32)
    throw new ServiceUnavailableException('CCCD storage is not configured');
  return Buffer.from(configured, 'base64');
}

/** Keys rotated out (`ORGANIZATION_IDENTITY_PREVIOUS_KEYS`, comma-separated): read, never written. */
function previousKeys(): Buffer[] {
  return (process.env.ORGANIZATION_IDENTITY_PREVIOUS_KEYS ?? '')
    .split(',')
    .filter((value) => value.trim())
    .map((value) => parseKey(value, 'ORGANIZATION_IDENTITY_PREVIOUS_KEYS'));
}

/** A key's id: the first 4 bytes of its SHA-256, so a ciphertext names the key it needs. */
const keyId = (key: Buffer) => createHash('sha256').update(key).digest().subarray(0, 4);

function derive(key: Buffer, info: string): Buffer {
  return Buffer.from(hkdfSync('sha256', key, Buffer.alloc(0), info, 32));
}

/** Sealed files of the second format start with these 4 bytes, then the key id. */
const SEALED_V2 = Buffer.from('OIK2');

/**
 * The CCCD and identity files (eKYC photos, registration certificates) at rest, with AES-256-GCM.
 *
 * - A CCCD: a fresh IV and the organization's (or user's) id as associated data, written as
 *   `v2.<key id>.<iv>.<tag>.<data>`.
 * - A file: its own derived key, the row's id as associated data, `OIK2` + key id + IV + tag + data.
 *
 * Keys rotate: `ORGANIZATION_IDENTITY_ENCRYPTION_KEY` writes, and it or any of
 * `ORGANIZATION_IDENTITY_PREVIOUS_KEYS` reads, by the key id the ciphertext carries (`v1` and files
 * of the first format carry none, so each key is tried). `scripts`' `identity:rotate-key` rewrites
 * everything with the current key, after which the previous ones can go.
 *
 * `lookup` is an HMAC of a CCCD, to find it on another account without decrypting. Its key must not
 * change when the encryption key does, or no stored lookup would match: it is derived from
 * `ORGANIZATION_IDENTITY_LOOKUP_KEY` when set, else from the current encryption key. Before the first
 * rotation, set the lookup key to the encryption key in use (infra/README.md).
 */
@Injectable()
export class OrganizationIdentityCipher {
  encrypt(nationalId: string, organizationId: string): string {
    const key = currentKey();
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', key, iv);
    cipher.setAAD(Buffer.from(organizationId));
    const encrypted = Buffer.concat([cipher.update(nationalId, 'utf8'), cipher.final()]);
    return [
      'v2',
      keyId(key).toString('hex'),
      iv.toString('base64'),
      cipher.getAuthTag().toString('base64'),
      encrypted.toString('base64'),
    ].join('.');
  }

  /** The CCCD `encrypt` stored for this id. Throws when it was not, was changed, or its key is gone. */
  decrypt(stored: string, organizationId: string): string {
    const parts = stored.split('.');
    const [version] = parts;
    let candidates: Buffer[];
    let iv: string, tag: string, data: string;
    if (version === 'v2' && parts.length === 5) {
      const id = parts[1];
      candidates = this.keys().filter((key) => keyId(key).toString('hex') === id);
      [, , iv, tag, data] = parts;
    } else if (version === 'v1' && parts.length === 4) {
      candidates = this.keys();
      [, iv, tag, data] = parts;
    } else throw new Error('Unknown CCCD ciphertext');
    if (candidates.length === 0) throw new Error('The key this CCCD was encrypted with is not configured');
    for (const key of candidates) {
      try {
        const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(iv, 'base64'));
        decipher.setAAD(Buffer.from(organizationId));
        decipher.setAuthTag(Buffer.from(tag, 'base64'));
        return Buffer.concat([decipher.update(Buffer.from(data, 'base64')), decipher.final()]).toString('utf8');
      } catch {
        // The next key, for a v1 ciphertext.
      }
    }
    throw new Error('CCCD ciphertext could not be decrypted');
  }

  /** Whether a stored CCCD is already under the current key (the rotation skips it then). */
  isCurrent(stored: string): boolean {
    const parts = stored.split('.');
    return parts[0] === 'v2' && parts[1] === keyId(currentKey()).toString('hex');
  }

  /** The same for the same CCCD, whatever the organization, and across encryption key rotations. */
  lookup(nationalId: string): string {
    const configured = process.env.ORGANIZATION_IDENTITY_LOOKUP_KEY;
    const root = configured ? parseKey(configured, 'ORGANIZATION_IDENTITY_LOOKUP_KEY') : currentKey();
    return createHmac('sha256', derive(root, 'octap/national-id-lookup')).update(nationalId).digest('base64url');
  }

  sealEvidence(plain: Buffer, verificationId: string): Buffer {
    const key = currentKey();
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', derive(key, 'octap/ekyc-evidence'), iv);
    cipher.setAAD(Buffer.from(verificationId));
    const encrypted = Buffer.concat([cipher.update(plain), cipher.final()]);
    return Buffer.concat([SEALED_V2, keyId(key), iv, cipher.getAuthTag(), encrypted]);
  }

  openEvidence(sealed: Buffer, verificationId: string): Buffer {
    if (sealed.subarray(0, 4).equals(SEALED_V2)) {
      const id = sealed.subarray(4, 8);
      const key = this.keys().find((candidate) => keyId(candidate).equals(id));
      if (!key) throw new Error('The key this file was sealed with is not configured');
      return this.open(sealed.subarray(8), derive(key, 'octap/ekyc-evidence'), verificationId);
    }
    // The first format: no key id.
    for (const key of this.keys()) {
      try {
        return this.open(sealed, derive(key, 'octap/ekyc-evidence'), verificationId);
      } catch {
        // The next key.
      }
    }
    throw new Error('Sealed file could not be opened');
  }

  /** Whether a sealed file is already under the current key. */
  isCurrentSeal(sealed: Buffer): boolean {
    return sealed.subarray(0, 4).equals(SEALED_V2) && sealed.subarray(4, 8).equals(keyId(currentKey()));
  }

  private open(body: Buffer, key: Buffer, verificationId: string): Buffer {
    const decipher = createDecipheriv('aes-256-gcm', key, body.subarray(0, 12));
    decipher.setAAD(Buffer.from(verificationId));
    decipher.setAuthTag(body.subarray(12, 28));
    return Buffer.concat([decipher.update(body.subarray(28)), decipher.final()]);
  }

  private keys(): Buffer[] {
    return [currentKey(), ...previousKeys()];
  }
}
