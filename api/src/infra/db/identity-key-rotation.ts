import { eq, isNotNull } from 'drizzle-orm';
import type { DrizzleDb } from './postgres.provider.js';
import { systemUsers } from './schema/auth.schema.js';
import {
  organizationAuthorizationPapers,
  organizationIdentityDetails,
  organizationRegistrationCertificates,
  organizationVerificationEvidence,
} from './schema/organizations.schema.js';
import type { OrganizationIdentityCipher } from './organization-identity.cipher.js';
import type { IdentityFileStore } from '#infra/clients/identity-files/identity-file-store.js';

export interface RotationCount {
  nationalIds: number;
  files: number;
  lookups: number;
}

/**
 * Rewrites every CCCD and identity file under the current `ORGANIZATION_IDENTITY_ENCRYPTION_KEY`,
 * reading the old ones with `ORGANIZATION_IDENTITY_PREVIOUS_KEYS`, and recomputes each CCCD lookup
 * with the lookup key in force. Rows already under the current key are left; running it twice is
 * harmless. Once it finishes, the previous keys can be removed. `npm run identity:rotate-key`.
 */
export async function rotateIdentityKey(
  db: DrizzleDb,
  cipher: OrganizationIdentityCipher,
  files: IdentityFileStore,
): Promise<RotationCount> {
  const count: RotationCount = { nationalIds: 0, files: 0, lookups: 0 };
  const reseal = async (inline: Buffer | null, key: string | null, aad: string) => {
    const sealed = inline ?? (key ? await files.get(key) : null);
    if (!sealed || cipher.isCurrentSeal(sealed)) return null;
    const fresh = cipher.sealEvidence(cipher.openEvidence(sealed, aad), aad);
    count.files += 1;
    if (inline) return fresh;
    await files.put(key!, fresh);
    return null;
  };

  for (const row of await db
    .select()
    .from(organizationIdentityDetails)
    .where(isNotNull(organizationIdentityDetails.nationalIdEncrypted))) {
    const nationalId = cipher.decrypt(row.nationalIdEncrypted!, row.organizationId);
    const lookup = cipher.lookup(nationalId);
    const current = cipher.isCurrent(row.nationalIdEncrypted!);
    if (current && lookup === row.nationalIdLookup) continue;
    await db
      .update(organizationIdentityDetails)
      .set({
        nationalIdEncrypted: current ? row.nationalIdEncrypted : cipher.encrypt(nationalId, row.organizationId),
        nationalIdLookup: lookup,
      })
      .where(eq(organizationIdentityDetails.organizationId, row.organizationId));
    if (!current) count.nationalIds += 1;
    if (lookup !== row.nationalIdLookup) count.lookups += 1;
  }

  for (const row of await db.select().from(systemUsers).where(isNotNull(systemUsers.identityNationalIdEncrypted))) {
    const nationalId = cipher.decrypt(row.identityNationalIdEncrypted!, row.id);
    const lookup = cipher.lookup(nationalId);
    const current = cipher.isCurrent(row.identityNationalIdEncrypted!);
    if (current && lookup === row.identityNationalIdLookup) continue;
    await db
      .update(systemUsers)
      .set({
        identityNationalIdEncrypted: current ? row.identityNationalIdEncrypted : cipher.encrypt(nationalId, row.id),
        identityNationalIdLookup: lookup,
      })
      .where(eq(systemUsers.id, row.id));
    if (!current) count.nationalIds += 1;
    if (lookup !== row.identityNationalIdLookup) count.lookups += 1;
  }

  for (const row of await db.select().from(organizationRegistrationCertificates)) {
    const nationalId = cipher.decrypt(row.representativeNationalIdEncrypted, row.organizationId);
    const lookup = cipher.lookup(nationalId);
    const current = cipher.isCurrent(row.representativeNationalIdEncrypted);
    const file = await reseal(row.fileEncrypted, row.fileKey, row.id);
    if (current && lookup === row.representativeNationalIdLookup && !file) continue;
    await db
      .update(organizationRegistrationCertificates)
      .set({
        representativeNationalIdEncrypted: current
          ? row.representativeNationalIdEncrypted
          : cipher.encrypt(nationalId, row.organizationId),
        representativeNationalIdLookup: lookup,
        ...(file ? { fileEncrypted: file } : {}),
      })
      .where(eq(organizationRegistrationCertificates.id, row.id));
    if (!current) count.nationalIds += 1;
    if (lookup !== row.representativeNationalIdLookup) count.lookups += 1;
  }

  for (const row of await db.select().from(organizationVerificationEvidence)) {
    const file = await reseal(row.encrypted, row.objectKey, row.verificationId);
    if (file)
      await db
        .update(organizationVerificationEvidence)
        .set({ encrypted: file })
        .where(eq(organizationVerificationEvidence.verificationId, row.verificationId));
  }

  for (const row of await db.select().from(organizationAuthorizationPapers)) {
    const file = await reseal(row.fileEncrypted, row.fileKey, row.id);
    if (file)
      await db
        .update(organizationAuthorizationPapers)
        .set({ fileEncrypted: file })
        .where(eq(organizationAuthorizationPapers.id, row.id));
  }
  return count;
}
