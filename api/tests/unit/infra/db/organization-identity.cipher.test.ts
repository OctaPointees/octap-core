import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { OrganizationIdentityCipher } from '#infra/db/organization-identity.cipher.js';

describe('OrganizationIdentityCipher', () => {
  it('encrypts with a fresh IV and binds the ciphertext to its organization', () => {
    const key = Buffer.alloc(32, 7);
    vi.stubEnv('ORGANIZATION_IDENTITY_ENCRYPTION_KEY', key.toString('base64'));
    const cipher = new OrganizationIdentityCipher();
    const encrypted = cipher.encrypt('000000000001', 'org-1');
    expect(cipher.encrypt('000000000001', 'org-1')).not.toBe(encrypted);
    const [version, id, iv, tag, value] = encrypted.split('.');
    expect(version).toBe('v2');
    expect(id).toMatch(/^[0-9a-f]{8}$/);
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

describe('OrganizationIdentityCipher: rotating the key', () => {
  const key = (n: number) => Buffer.alloc(32, n).toString('base64');
  const legacyV1 = (plain: string, id: string, raw: Buffer) => {
    // What the first version wrote: v1.<iv>.<tag>.<data>, no key id.
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', raw, iv);
    cipher.setAAD(Buffer.from(id));
    const data = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
    return ['v1', iv.toString('base64'), cipher.getAuthTag().toString('base64'), data.toString('base64')].join('.');
  };

  it('reads what an old key wrote while it is listed as previous, and writes with the new one', () => {
    vi.stubEnv('ORGANIZATION_IDENTITY_ENCRYPTION_KEY', key(1));
    vi.stubEnv('ORGANIZATION_IDENTITY_PREVIOUS_KEYS', '');
    const old = new OrganizationIdentityCipher();
    const stored = old.encrypt('079200001234', 'org-1');
    const sealed = old.sealEvidence(Buffer.from('photo'), 'attempt-1');
    const v1 = legacyV1('079200001235', 'org-1', Buffer.alloc(32, 1));

    vi.stubEnv('ORGANIZATION_IDENTITY_ENCRYPTION_KEY', key(2));
    const cipher = new OrganizationIdentityCipher();
    expect(() => cipher.decrypt(stored, 'org-1')).toThrow('not configured');
    expect(() => cipher.openEvidence(sealed, 'attempt-1')).toThrow('not configured');
    vi.stubEnv('ORGANIZATION_IDENTITY_PREVIOUS_KEYS', ` ${key(1)} `);
    expect(cipher.decrypt(stored, 'org-1')).toBe('079200001234');
    expect(cipher.decrypt(v1, 'org-1')).toBe('079200001235');
    expect(cipher.openEvidence(sealed, 'attempt-1').toString()).toBe('photo');
    expect(cipher.isCurrent(stored)).toBe(false);
    expect(cipher.isCurrentSeal(sealed)).toBe(false);
    expect(cipher.isCurrent(cipher.encrypt('079200001234', 'org-1'))).toBe(true);
    expect(cipher.isCurrentSeal(cipher.sealEvidence(Buffer.from('x'), 'a'))).toBe(true);
    vi.stubEnv('ORGANIZATION_IDENTITY_PREVIOUS_KEYS', 'not-a-key');
    expect(() => cipher.decrypt(stored, 'org-1')).toThrow('ORGANIZATION_IDENTITY_PREVIOUS_KEYS');
  });

  it('keeps lookups stable across a rotation once the lookup key is pinned', () => {
    vi.stubEnv('ORGANIZATION_IDENTITY_ENCRYPTION_KEY', key(1));
    vi.stubEnv('ORGANIZATION_IDENTITY_LOOKUP_KEY', '');
    const before = new OrganizationIdentityCipher().lookup('079200001234');
    vi.stubEnv('ORGANIZATION_IDENTITY_LOOKUP_KEY', key(1));
    vi.stubEnv('ORGANIZATION_IDENTITY_ENCRYPTION_KEY', key(2));
    expect(new OrganizationIdentityCipher().lookup('079200001234')).toBe(before);
    vi.stubEnv('ORGANIZATION_IDENTITY_LOOKUP_KEY', '');
  });

  it('opens a file sealed in the first format, with no key id', () => {
    vi.stubEnv('ORGANIZATION_IDENTITY_ENCRYPTION_KEY', key(3));
    vi.stubEnv('ORGANIZATION_IDENTITY_PREVIOUS_KEYS', '');
    const derived = Buffer.from(hkdfSync('sha256', Buffer.alloc(32, 3), Buffer.alloc(0), 'octap/ekyc-evidence', 32));
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', derived, iv);
    cipher.setAAD(Buffer.from('attempt-1'));
    const body = Buffer.concat([cipher.update(Buffer.from('old photo')), cipher.final()]);
    const sealed = Buffer.concat([iv, cipher.getAuthTag(), body]);
    expect(new OrganizationIdentityCipher().openEvidence(sealed, 'attempt-1').toString()).toBe('old photo');
    expect(() => new OrganizationIdentityCipher().openEvidence(sealed, 'attempt-2')).toThrow('could not be opened');
  });
});
