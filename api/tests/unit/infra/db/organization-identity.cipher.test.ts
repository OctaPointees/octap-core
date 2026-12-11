import { createDecipheriv } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { OrganizationIdentityCipher } from '#infra/db/organization-identity.cipher.js';

describe('OrganizationIdentityCipher', () => {
  it('encrypts with a fresh IV and binds the ciphertext to its organization', () => {
    const key = Buffer.alloc(32, 7);
    vi.stubEnv('ORGANIZATION_IDENTITY_ENCRYPTION_KEY', key.toString('base64'));
    const cipher = new OrganizationIdentityCipher();
    const encrypted = cipher.encrypt('000000000001', 'org-1');
    expect(cipher.encrypt('000000000001', 'org-1')).not.toBe(encrypted);
    const [version, iv, tag, value] = encrypted.split('.');
    expect(version).toBe('v1');
    const decode = (orgId: string) => {
      const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(iv, 'base64'));
      decipher.setAAD(Buffer.from(orgId));
      decipher.setAuthTag(Buffer.from(tag, 'base64'));
      return Buffer.concat([decipher.update(Buffer.from(value, 'base64')), decipher.final()]).toString();
    };
    expect(decode('org-1')).toBe('000000000001');
    expect(() => decode('org-2')).toThrow();
  });
  it.each(['', 'bad', Buffer.alloc(16).toString('base64')])('rejects missing or invalid server key %s', (value) => {
    vi.stubEnv('ORGANIZATION_IDENTITY_ENCRYPTION_KEY', value);
    expect(() => new OrganizationIdentityCipher().encrypt('000000000001', 'org')).toThrow(
      'CCCD storage is not configured',
    );
  });
});

describe('OrganizationIdentityCipher: reading back, looking up and sealing photos', () => {
  const useKey = () => vi.stubEnv('ORGANIZATION_IDENTITY_ENCRYPTION_KEY', Buffer.alloc(32, 7).toString('base64'));

  it('decrypts a CCCD only for its own organization', () => {
    useKey();
    const cipher = new OrganizationIdentityCipher();
    const stored = cipher.encrypt('079200001234', 'org-1');
    expect(cipher.decrypt(stored, 'org-1')).toBe('079200001234');
    expect(() => cipher.decrypt(stored, 'org-2')).toThrow();
    expect(() => cipher.decrypt('v2.a.b.c', 'org-1')).toThrow('Unknown CCCD ciphertext');
    expect(() => cipher.decrypt('v1.only', 'org-1')).toThrow('Unknown CCCD ciphertext');
  });

  it('looks a CCCD up the same way whatever the organization, and differently under another key', () => {
    useKey();
    const cipher = new OrganizationIdentityCipher();
    const lookup = cipher.lookup('079200001234');
    expect(cipher.lookup('079200001234')).toBe(lookup);
    expect(cipher.lookup('079200001235')).not.toBe(lookup);
    expect(lookup).not.toContain('079200001234');
    vi.stubEnv('ORGANIZATION_IDENTITY_ENCRYPTION_KEY', Buffer.alloc(32, 8).toString('base64'));
    expect(new OrganizationIdentityCipher().lookup('079200001234')).not.toBe(lookup);
  });

  it('seals photos to one attempt', () => {
    useKey();
    const cipher = new OrganizationIdentityCipher();
    const plain = Buffer.from('photo bytes');
    const sealed = cipher.sealEvidence(plain, 'attempt-1');
    expect(sealed.includes(plain)).toBe(false);
    expect(cipher.openEvidence(sealed, 'attempt-1')).toEqual(plain);
    expect(() => cipher.openEvidence(sealed, 'attempt-2')).toThrow();
  });
});
