import { Injectable, ServiceUnavailableException } from '@nestjs/common';
import { createCipheriv, createDecipheriv, createHmac, hkdfSync, randomBytes } from 'node:crypto';

/** The CCCD encryption key, or 503 when it is not set up. */
function identityKey(): Buffer {
  const configured = process.env.ORGANIZATION_IDENTITY_ENCRYPTION_KEY ?? '';
  if (!/^[A-Za-z0-9+/]{43}=$/.test(configured) || Buffer.from(configured, 'base64').length !== 32) {
    throw new ServiceUnavailableException('CCCD storage is not configured');
  }
  return Buffer.from(configured, 'base64');
}

/** A key for one use, derived from the CCCD key, so no other secret has to be set up. */
function derivedKey(info: string): Buffer {
  return Buffer.from(hkdfSync('sha256', identityKey(), Buffer.alloc(0), info, 32));
}

/**
 * The CCCD and the eKYC photos at rest. A CCCD is encrypted with AES-256-GCM, a fresh IV and the
 * organization id as associated data; `lookup` is an HMAC of it, to find the same CCCD on another
 * organization without decrypting. eKYC photos use their own derived key and the attempt's id.
 */
@Injectable()
export class OrganizationIdentityCipher {
  encrypt(nationalId: string, organizationId: string): string {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', identityKey(), iv);
    cipher.setAAD(Buffer.from(organizationId));
    const encrypted = Buffer.concat([cipher.update(nationalId, 'utf8'), cipher.final()]);
    return ['v1', iv.toString('base64'), cipher.getAuthTag().toString('base64'), encrypted.toString('base64')].join(
      '.',
    );
  }

  /** The CCCD `encrypt` stored for this organization. Throws when it was not, or was changed. */
  decrypt(stored: string, organizationId: string): string {
    const [version, iv, tag, data] = stored.split('.');
    if (version !== 'v1' || !iv || !tag || data === undefined) throw new Error('Unknown CCCD ciphertext');
    const decipher = createDecipheriv('aes-256-gcm', identityKey(), Buffer.from(iv, 'base64'));
    decipher.setAAD(Buffer.from(organizationId));
    decipher.setAuthTag(Buffer.from(tag, 'base64'));
    return Buffer.concat([decipher.update(Buffer.from(data, 'base64')), decipher.final()]).toString('utf8');
  }

  /** The same for the same CCCD, whatever the organization. */
  lookup(nationalId: string): string {
    return createHmac('sha256', derivedKey('octap/national-id-lookup')).update(nationalId).digest('base64url');
  }

  sealEvidence(plain: Buffer, verificationId: string): Buffer {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', derivedKey('octap/ekyc-evidence'), iv);
    cipher.setAAD(Buffer.from(verificationId));
    const encrypted = Buffer.concat([cipher.update(plain), cipher.final()]);
    return Buffer.concat([iv, cipher.getAuthTag(), encrypted]);
  }

  openEvidence(sealed: Buffer, verificationId: string): Buffer {
    const decipher = createDecipheriv('aes-256-gcm', derivedKey('octap/ekyc-evidence'), sealed.subarray(0, 12));
    decipher.setAAD(Buffer.from(verificationId));
    decipher.setAuthTag(sealed.subarray(12, 28));
    return Buffer.concat([decipher.update(sealed.subarray(28)), decipher.final()]);
  }
}
