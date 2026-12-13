// Rewrites every CCCD and identity file (eKYC photos, certificates) under the current
// ORGANIZATION_IDENTITY_ENCRYPTION_KEY, reading old ones with ORGANIZATION_IDENTITY_PREVIOUS_KEYS, and
// recomputes the CCCD lookups. Run after `npm run build`, with the API's environment (DATABASE_URL, the
// keys, IDENTITY_FILES_BUCKET when set). The steps are in api/src/domain/identity/README.md.
import postgres from 'postgres';
import { drizzle } from 'drizzle-orm/postgres-js';
import * as schema from '../api/dist/infra/db/schema/index.js';
import { OrganizationIdentityCipher } from '../api/dist/infra/db/organization-identity.cipher.js';
import { S3IdentityFileStore } from '../api/dist/infra/clients/identity-files/identity-file-store.js';
import { rotateIdentityKey } from '../api/dist/infra/db/identity-key-rotation.js';

if (!process.env.DATABASE_URL) {
  console.error('DATABASE_URL is required');
  process.exit(1);
}
const sql = postgres(process.env.DATABASE_URL, { max: 1, prepare: false, onnotice: () => {} });
try {
  const count = await rotateIdentityKey(
    drizzle(sql, { schema }),
    new OrganizationIdentityCipher(),
    new S3IdentityFileStore(),
  );
  console.log(
    `Rewrote ${count.nationalIds} CCCDs and ${count.files} files under the current key; recomputed ${count.lookups} lookups.`,
  );
} catch (error) {
  console.error(
    `Rotation stopped: ${error instanceof Error ? error.message : String(error)}. Run it again once fixed.`,
  );
  process.exitCode = 1;
} finally {
  await sql.end();
}
