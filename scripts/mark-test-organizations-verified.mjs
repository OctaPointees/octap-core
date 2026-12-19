// Marks OctaP's own test or demo organizations VERIFIED without eKYC, so they open in the console
// again once eKYC is on (api/src/domain/identity/README.md, "Organizations made before eKYC"). Never
// for a real business: a real Owner verifies with their own CCCD. Each one gets an audit row
// (`organization.verification.marked_for_testing`, by the system, with the reason). Refused on mainnet.
//
//   npm run build
//   npm run identity:mark-test-verified -- --reason "OctaP demo world" demo-cafe 7c9e6679-...
//   npm run identity:mark-test-verified -- --reason "OctaP demo world" --apply demo-cafe 7c9e6679-...
//
// Without --apply it only lists what it would change. Needs DATABASE_URL (the API's own role).
import postgres from 'postgres';
import { drizzle } from 'drizzle-orm/postgres-js';
import { eq, or } from 'drizzle-orm';
import * as schema from '../api/dist/infra/db/schema/index.js';
import { recordAudit } from '../api/dist/infra/db/repositories/audit.repository.js';
import { requireClaimsFreeToVerify } from '../api/dist/infra/db/repositories/onboarding-rules.js';

const ACTION = 'organization.verification.marked_for_testing';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function parse(argv) {
  const options = { apply: false, reason: '', organizations: [] };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--apply') options.apply = true;
    else if (arg === '--reason') options.reason = (argv[(index += 1)] ?? '').trim();
    else if (arg.startsWith('--reason=')) options.reason = arg.slice('--reason='.length).trim();
    else if (arg.startsWith('--')) throw new Error(`Unknown option ${arg}`);
    else options.organizations.push(arg);
  }
  if (options.reason.length < 3) throw new Error('--reason is required: why these are test organizations');
  if (options.organizations.length === 0) throw new Error('Name at least one organization, by slug or id');
  return options;
}

let options;
try {
  options = parse(process.argv.slice(2));
} catch (error) {
  console.error(error.message);
  process.exit(1);
}
if (process.env.SUI_NETWORK === 'mainnet') {
  console.error('Refused on mainnet: a real business verifies with its own CCCD.');
  process.exit(1);
}
if (!process.env.DATABASE_URL) {
  console.error('DATABASE_URL is required');
  process.exit(1);
}

const sql = postgres(process.env.DATABASE_URL, { max: 1, prepare: false, onnotice: () => {} });
const db = drizzle(sql, { schema });
const { organizations } = schema;
try {
  const actor = { type: 'SYSTEM', id: null };
  let changed = 0;
  await db.transaction(async (tx) => {
    for (const name of options.organizations) {
      const [org] = await tx
        .select({
          id: organizations.id,
          slug: organizations.slug,
          status: organizations.status,
          verificationStatus: organizations.verificationStatus,
        })
        .from(organizations)
        .where(
          UUID.test(name) ? or(eq(organizations.id, name), eq(organizations.slug, name)) : eq(organizations.slug, name),
        )
        .for('update');
      if (!org) throw new Error(`No organization ${name}`);
      if (org.verificationStatus === 'VERIFIED') {
        console.log(`${org.slug} (${org.id}): already VERIFIED, left as it is`);
        continue;
      }
      // The same rule as any verification: no tax ID or CCCD another account's organization holds.
      await requireClaimsFreeToVerify(tx, org.id);
      console.log(`${org.slug} (${org.id}): ${org.status}, ${org.verificationStatus} -> VERIFIED`);
      if (!options.apply) continue;
      const now = new Date();
      await tx
        .update(organizations)
        // Not an authorization letter's verification: nothing runs out.
        .set({ verificationStatus: 'VERIFIED', verifiedAt: now, authorizedUntil: null, updatedAt: now })
        .where(eq(organizations.id, org.id));
      await recordAudit(tx, {
        organizationId: org.id,
        action: ACTION,
        targetType: 'organization',
        targetId: org.id,
        changes: { verificationStatus: 'VERIFIED', previous: org.verificationStatus, reason: options.reason },
        actor,
      });
      changed += 1;
    }
  });
  console.log(options.apply ? `Marked ${changed} organizations VERIFIED.` : 'Dry run: add --apply to write.');
} catch (error) {
  console.error(`Nothing changed: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
} finally {
  await sql.end();
}
