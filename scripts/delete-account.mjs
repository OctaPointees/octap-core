// Deletes one console account by its email, and every organization it alone owns, with their data
// and stored files. For test accounts on local and staging; staging runs it from Discord
// (`/infra delete-account`, infra/staging/discord) as a one-off ECS task.
//
//   node --env-file=.env scripts/delete-account.mjs --email you@example.com            # preview only
//   node --env-file=.env scripts/delete-account.mjs --email you@example.com --yes      # delete
//   node --env-file=.env scripts/delete-account.mjs --email you@example.com --json     # one JSON line
//
// What goes:
// - the `system_users` row; what it owns goes with it (memberships, invitations it sent, onboarding,
//   person verifications, notification marks), and its name is taken off what it did elsewhere;
// - every organization where it is an Owner and no other ACTIVE Owner is left, and every organization
//   it applied for that has no Owner yet (an application waiting for a System Admin), with all its rows:
//   the six tables that don't cascade from `organizations` are emptied first, and `audit_log`'s
//   append-only trigger is switched off for this transaction only (the switch rolls back with it);
// - in an organization shared with another Owner, only its membership, and a Google Drive
//   connection it made there (which would otherwise block deleting the account);
// - invitations sent to its email, sign-in codes sent to its email or phone, emails addressed to it;
// - after the commit, the organizations' files in IDENTITY_FILES_BUCKET. Their CSV exports in
//   EXPORTS_BUCKET are only counted: that bucket removes every export within a day by itself.
//
// What stays: records on Sui and Walrus (points, vouchers, sealed days' anchors), copies in an
// Owner's own Google Drive, emails already sent, logs, and a shared organization's own records of
// what the account did there. Refused: a System Admin account, an email that is also a member (end
// user) of any organization, and a database at another migration than SCHEMA_MIGRATION.
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { createInterface } from 'node:readline/promises';
import postgres from 'postgres';
import { DeleteObjectsCommand, S3Client } from '@aws-sdk/client-s3';

export const USAGE = [
  'Usage: node --env-file=.env scripts/delete-account.mjs --email <email> [--yes] [--json]',
  '',
  'Without --yes it only shows what would be deleted.',
  '',
  'Options:',
  '  --email <email>  Google email of the console account to delete (required)',
  '  --yes            Delete, without asking (required when stdin is not a terminal)',
  '  --json           Print one JSON line instead of text (for the Discord command)',
  '  -h, --help       Show this help',
].join('\n');

const EMAIL = /^[^\s@]+@[^\s@]+$/;

export function parseDeleteAccountArgs(argv) {
  const { values } = parseArgs({
    args: argv,
    options: {
      email: { type: 'string' },
      yes: { type: 'boolean', default: false },
      json: { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false },
    },
    strict: true,
    allowPositionals: false,
  });
  if (values.help) return { help: true };
  const email = values.email?.trim();
  if (!email) throw new Error('--email is required');
  if (!EMAIL.test(email)) throw new Error(`Not an email: ${email}`);
  return { help: false, email, yes: values.yes, json: values.json };
}

/** The tables that reference `organizations` without ON DELETE CASCADE: emptied before it. */
export const NON_CASCADING = [
  'assistant_turn_usage',
  'assistant_chats',
  'mcp_tool_calls',
  'evidence_drive_connections',
  'evidence_periods',
  'audit_log',
];

/**
 * The last migration this script (and COVERAGE below) was checked against: its tag and its time in
 * api/db/postgres/migrations/meta/_journal.json. A database at any other migration is refused before
 * anything is read or deleted, since a table this script doesn't know could be left half deleted.
 * The coverage test fails until this matches the newest migration, so a new one means checking
 * COVERAGE again and moving this with it.
 */
export const SCHEMA_MIGRATION = { tag: '0102_retier_plans', when: 1797711658581 };

/** Refuses a database whose latest migration isn't `expected`. */
export async function assertSchemaMigration(sql, expected = SCHEMA_MIGRATION) {
  const [latest] = await sql`
    SELECT created_at::bigint::text AS "when" FROM drizzle.__drizzle_migrations ORDER BY created_at DESC LIMIT 1
  `;
  if (latest?.when !== String(expected.when))
    throw new Error(
      `The database's latest migration (${latest?.when ?? 'none'}) isn't the one this script was checked ` +
        `against (${expected.tag}, ${expected.when}). Deploy the matching image, or update the script; nothing was deleted.`,
    );
}

/**
 * How every link to an account or an organization that the database won't follow by itself is
 * handled. api/tests/integration/delete-account-coverage.integration.test.ts reads the schema and
 * fails when a table or column is added that isn't listed here, so this script is updated with it.
 */
export const COVERAGE = {
  /** Foreign keys to `system_users` that would block deleting the account. */
  accountBlockers: {
    'evidence_drive_connections.connected_by_user_id': 'deleted: its Drive connections, in every organization',
    'platform_announcements.created_by_id': 'refused: only a System Admin makes one, and one is never deleted',
  },
  /**
   * Uuid columns with no foreign key. `account`: the account's own rows, deleted by its id.
   * `organization`: an account id on an organization's record, which goes with the organization and
   * stays as that organization's record when it is kept. `other`: not an account id.
   */
  unlinkedIds: {
    'api_request_logs.request_id': 'other',
    'assistant_chats.chat_id': 'other',
    'assistant_chats.user_id': 'organization',
    'assistant_turn_usage.request_id': 'other',
    'assistant_turn_usage.user_id': 'organization',
    'audit_log.actor_id': 'organization',
    'audit_log.request_id': 'other',
    'documents.user_id': 'account',
    'founder_change_documents.uploaded_by_id': 'organization',
    'identity_consents.user_id': 'organization',
    'identity_data_alerts.actor_id': 'organization',
    'identity_data_alerts.resolved_by_id': 'organization',
    'loyalty_transactions.level_id': 'other',
    'mcp_tool_calls.call_id': 'other',
    'mcp_tool_calls.request_id': 'other',
    'mcp_tool_calls.user_id': 'organization',
    'membership_customer_levels.reversed_transaction_id': 'other',
    'membership_level_changes.actor_id': 'organization',
    'membership_level_changes.from_level_id': 'other',
    'membership_level_changes.to_level_id': 'other',
    'organization_authorization_papers.user_id': 'organization',
    'organization_registration_certificates.reviewer_id': 'organization',
    'organization_registration_certificates.user_id': 'organization',
    'organization_verification_reviews.reviewer_id': 'organization',
    'organization_verifications.user_id': 'organization',
    'organizations.founding_owner_id': 'organization',
    'program_rule_changes.change_request_id': 'other',
    'unrecognised_activities.refund_transaction_id': 'other',
    'unrecognised_activities.replacement_ownership_id': 'other',
    'unrecognised_activities.taken_transaction_id': 'other',
    'unrecognised_activities.voucher_ownership_id': 'other',
    'voucher_ownerships.pending_operation_id': 'other',
    'voucher_refund_policies.created_by_credential_id': 'other',
    'voucher_refund_policies.created_by_user_id': 'organization',
  },
  /** Text columns holding an email or a phone number. */
  contacts: {
    'customers.email': "members': not a console account",
    'evidence_drive_connections.account_email': 'deleted with its Drive connection',
    'invitations.email': 'deleted: invitations sent to it',
    'one_time_codes.destination': 'deleted: sign-in codes sent to its email or phone',
    'organization_customers.phone_number': "members': not a console account",
    'outbound_emails.to_address': 'deleted: emails addressed to it',
    'system_users.email': 'deleted: the account',
    'system_users.phone_number': 'deleted: the account',
  },
};

/** The account's own rows in tables with no foreign key to it (`COVERAGE.unlinkedIds`, `account`). */
const ACCOUNT_ROWS = Object.entries(COVERAGE.unlinkedIds)
  .filter(([, handling]) => handling === 'account')
  .map(([column]) => column.split('.'));

/** Files kept outside Postgres, per bucket: the table and the column naming the object. */
const FILES = {
  identity: [
    ['organization_verification_evidence', 'object_key'],
    ['organization_registration_certificates', 'file_key'],
    ['organization_authorization_papers', 'file_key'],
    ['founder_change_documents', 'file_key'],
  ],
  exports: [['export_jobs', 'object_key']],
};

/** Every table with an `organization_id`, so the preview names each one an organization has rows in. */
async function organizationTables(sql) {
  const rows = await sql`
    SELECT c.table_name AS name
    FROM information_schema.columns c
    JOIN information_schema.tables t ON t.table_schema = c.table_schema AND t.table_name = c.table_name
    WHERE c.table_schema = 'public' AND c.column_name = 'organization_id' AND t.table_type = 'BASE TABLE'
    ORDER BY c.table_name
  `;
  return rows.map((row) => row.name);
}

/**
 * What deleting the account would do, read inside `sql` (a transaction when deleting). Throws when
 * there is no such account, or it is a System Admin.
 */
export async function planAccountDeletion(sql, email) {
  await assertSchemaMigration(sql);
  const [user] = await sql`
    SELECT id, email, full_name AS "fullName", phone_number AS "phoneNumber", system_role AS "systemRole"
    FROM system_users
    WHERE lower(email) = lower(${email})
  `;
  if (!user) throw new Error(`No console account has the email ${email}`);
  if (user.systemRole !== 'SYSTEM_USER')
    throw new Error(`${user.email} is a ${user.systemRole}: this script never deletes one`);
  // A member (end user) of any organization is refused: their points and history belong to that
  // organization's program too, and the shopper side is not this script's to delete.
  const memberOf = await sql`
    SELECT DISTINCT o.slug
    FROM customers c
    JOIN organization_customers oc ON oc.customer_id = c.id
    JOIN organizations o ON o.id = oc.organization_id
    WHERE lower(c.email) = lower(${user.email})
    ORDER BY o.slug
  `;
  if (memberOf.length > 0)
    throw new Error(
      `${user.email} is also a member (end user) of ${memberOf.map((org) => org.slug).join(', ')}: ` +
        'this script never deletes one; nothing was deleted',
    );

  const memberships = await sql`
    SELECT
      o.id, o.slug, o.name, o.status, m.role,
      (SELECT count(*)::int FROM organization_memberships other
        WHERE other.organization_id = o.id AND other.system_user_id <> ${user.id}
          AND other.role = 'OWNER' AND other.status = 'ACTIVE') AS "otherOwners",
      (SELECT count(*)::int FROM organization_memberships other
        WHERE other.organization_id = o.id AND other.system_user_id <> ${user.id}) AS "otherMembers"
    FROM organization_memberships m
    JOIN organizations o ON o.id = m.organization_id
    WHERE m.system_user_id = ${user.id}
    ORDER BY o.created_at
  `;
  // An organization it applied for has no membership until a System Admin approves it: only the
  // CREATE_ORGANIZATION request names it (`initialOwnerId`, or the requester when a person applied
  // for themselves). That request goes with the account, so the organization must go too, unless an
  // Owner has joined it since.
  const applications = await sql`
    SELECT DISTINCT ON (o.id)
      o.id, o.slug, o.name, o.status, 'APPLICANT' AS role, 0 AS "otherOwners",
      (SELECT count(*)::int FROM organization_memberships other
        WHERE other.organization_id = o.id AND other.system_user_id <> ${user.id}) AS "otherMembers"
    FROM organization_change_requests r
    JOIN organizations o ON o.id = r.organization_id
    WHERE r.request_type = 'CREATE_ORGANIZATION'
      AND (r.payload->>'initialOwnerId' = ${user.id}::text
        OR (r.requested_by_id = ${user.id} AND r.payload->>'initialOwnerId' IS NULL))
      AND NOT EXISTS (SELECT 1 FROM organization_memberships m
        WHERE m.organization_id = o.id AND m.system_user_id = ${user.id})
      AND NOT EXISTS (SELECT 1 FROM organization_memberships m
        WHERE m.organization_id = o.id AND m.role = 'OWNER' AND m.status = 'ACTIVE')
    ORDER BY o.id
  `;
  const doomed = [...memberships.filter((m) => m.role === 'OWNER' && m.otherOwners === 0), ...applications];
  const kept = memberships.filter((m) => !doomed.includes(m));
  const ids = doomed.map((org) => org.id);

  // Every row each doomed organization has, table by table (those with any).
  const tables = await organizationTables(sql);
  for (const org of doomed) {
    org.rows = {};
    for (const table of tables) {
      const [{ count }] = await sql`SELECT count(*)::int AS count FROM ${sql(table)} WHERE organization_id = ${org.id}`;
      if (count > 0) org.rows[table] = count;
    }
  }

  const files = { identity: [], exports: [] };
  if (ids.length > 0)
    for (const [bucket, sources] of Object.entries(FILES))
      for (const [table, column] of sources) {
        const rows = await sql`
          SELECT ${sql(column)} AS key FROM ${sql(table)}
          WHERE organization_id = ANY(${ids}::uuid[]) AND ${sql(column)} IS NOT NULL
        `;
        files[bucket].push(...rows.map((row) => row.key));
      }

  const destinations = [user.email, user.phoneNumber].filter(Boolean);
  const [personal] = await sql`
    SELECT
      (SELECT count(*)::int FROM invitations WHERE lower(email) = lower(${user.email})) AS "invitationsToIt",
      (SELECT count(*)::int FROM one_time_codes WHERE destination = ANY(${destinations}::text[])) AS "signInCodes",
      (SELECT count(*)::int FROM outbound_emails WHERE lower(to_address) = lower(${user.email})) AS "emailsToIt",
      (SELECT count(*)::int FROM evidence_drive_connections
        WHERE connected_by_user_id = ${user.id} AND NOT (organization_id = ANY(${ids}::uuid[]))) AS "driveConnectionsElsewhere"
  `;

  const accountRows = {};
  for (const [table, column] of ACCOUNT_ROWS) {
    const [{ count }] = await sql`SELECT count(*)::int AS count FROM ${sql(table)} WHERE ${sql(column)} = ${user.id}`;
    if (count > 0) accountRows[table] = count;
  }

  return {
    user: { id: user.id, email: user.email, fullName: user.fullName },
    deleteOrganizations: doomed.map(({ id, slug, name, status, otherMembers, rows }) => ({
      id,
      slug,
      name,
      status,
      otherMembers,
      rows,
    })),
    keepOrganizations: kept.map(({ id, slug, name, role, otherOwners }) => ({ id, slug, name, role, otherOwners })),
    personal: { ...personal, accountRows },
    files: { identity: files.identity.length, exports: files.exports.length },
    fileKeys: files,
  };
}

/** Deletes the S3 objects, 1000 a request. No bucket set: nothing to delete there (local). */
async function deleteObjects(bucketEnv, endpointEnv, keys, env) {
  const bucket = env[bucketEnv]?.trim();
  const present = [...new Set(keys.filter(Boolean))];
  if (!bucket || present.length === 0) return { deleted: 0, skipped: present.length };
  const endpoint = env[endpointEnv]?.trim() || undefined;
  const client = new S3Client({
    region: env.AWS_REGION?.trim() || 'ap-southeast-1',
    ...(endpoint ? { endpoint, forcePathStyle: true } : {}),
  });
  for (let start = 0; start < present.length; start += 1000)
    await client.send(
      new DeleteObjectsCommand({
        Bucket: bucket,
        Delete: { Objects: present.slice(start, start + 1000).map((Key) => ({ Key })), Quiet: true },
      }),
    );
  return { deleted: present.length, skipped: 0 };
}

/** The identity files; exports are left to the exports bucket's one-day lifecycle rule. */
export async function deleteStoredFiles(fileKeys, env = process.env) {
  return {
    identity: await deleteObjects('IDENTITY_FILES_BUCKET', 'IDENTITY_FILES_S3_ENDPOINT', fileKeys.identity, env),
  };
}

/**
 * Deletes the account as `planAccountDeletion` describes it, in one transaction: either all of it
 * goes or none of it. The files go after the commit; a failure there is reported, not thrown.
 */
export async function deleteAccount(sql, email, deps = {}) {
  const plan = await sql.begin(async (tx) => {
    // Lock the account first, so a second run waits instead of deleting the same rows.
    await tx`SELECT id FROM system_users WHERE lower(email) = lower(${email}) FOR UPDATE`;
    const plan = await planAccountDeletion(tx, email);
    const { id: userId } = plan.user;
    const ids = plan.deleteOrganizations.map((org) => org.id);
    const [{ phone }] = await tx`SELECT phone_number AS phone FROM system_users WHERE id = ${userId}`;

    await tx`DELETE FROM invitations WHERE lower(email) = lower(${plan.user.email})`;
    await tx`DELETE FROM one_time_codes WHERE destination = ANY(${[plan.user.email, phone].filter(Boolean)}::text[])`;
    await tx`DELETE FROM outbound_emails WHERE lower(to_address) = lower(${plan.user.email})`;
    // Its own Drive connection in a shared organization would block deleting the account.
    await tx`DELETE FROM evidence_drive_connections WHERE connected_by_user_id = ${userId}`;
    for (const [table, column] of ACCOUNT_ROWS) await tx`DELETE FROM ${tx(table)} WHERE ${tx(column)} = ${userId}`;

    if (ids.length > 0) {
      for (const table of NON_CASCADING.filter((t) => t !== 'audit_log'))
        await tx`DELETE FROM ${tx(table)} WHERE organization_id = ANY(${ids}::uuid[])`;
      // Append-only for everyone else: off for this transaction only, and back on before it ends.
      // Needs the database user that owns audit_log (the one migrations run as).
      await tx`ALTER TABLE audit_log DISABLE TRIGGER audit_log_append_only`;
      await tx`DELETE FROM audit_log WHERE organization_id = ANY(${ids}::uuid[])`;
      await tx`ALTER TABLE audit_log ENABLE TRIGGER audit_log_append_only`;
      await tx`DELETE FROM organizations WHERE id = ANY(${ids}::uuid[])`;
    }
    await tx`DELETE FROM system_users WHERE id = ${userId}`;
    return plan;
  });

  let files;
  try {
    files = { ...(await (deps.deleteFiles ?? deleteStoredFiles)(plan.fileKeys)), error: null };
  } catch (error) {
    files = { error: error instanceof Error ? error.message : String(error) };
  }
  return { ...plan, deleted: true, storedFiles: files };
}

/** The preview (or the outcome) as text: everything that goes, side by side, then what stays. */
export function formatPlan(plan) {
  const lines = [`Account: ${plan.user.email} (${plan.user.fullName})`];
  if (plan.deleteOrganizations.length === 0) lines.push('Organizations deleted: none');
  for (const org of plan.deleteOrganizations) {
    lines.push(`Organization deleted: ${org.name} (${org.slug}, ${org.status})`);
    if (org.otherMembers > 0) lines.push(`  ${org.otherMembers} other team member(s) lose access`);
    const rows = Object.entries(org.rows);
    lines.push(rows.length ? `  ${rows.map(([table, count]) => `${table} ${count}`).join(', ')}` : '  no rows');
  }
  for (const org of plan.keepOrganizations)
    lines.push(`Organization kept: ${org.name} (${org.slug}): only its ${org.role.toLowerCase()} membership goes`);
  const p = plan.personal;
  lines.push(
    `Also: ${p.invitationsToIt} invitation(s) to it, ${p.signInCodes} sign-in code(s), ${p.emailsToIt} email(s) to it` +
      (p.driveConnectionsElsewhere
        ? `, ${p.driveConnectionsElsewhere} Google Drive connection(s) in kept organizations`
        : '') +
      Object.entries(p.accountRows ?? {})
        .map(([table, count]) => `, ${table} ${count}`)
        .join(''),
    `Stored files: ${plan.files.identity} identity file(s) deleted; ${plan.files.exports} export file(s), which the bucket removes within a day`,
    "Stays: records on Sui and Walrus, copies in an Owner's Google Drive, emails already sent, logs.",
  );
  return lines.join('\n');
}

/** The JSON line for the Discord command: the plan without the file keys. */
export function toJson(result) {
  return JSON.stringify({ ok: true, ...result, fileKeys: undefined });
}

async function confirm(email) {
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  try {
    const answer = await rl.question(`Type "${email}" to delete this account and everything above: `);
    if (answer.trim().toLowerCase() !== email.toLowerCase()) throw new Error('Not confirmed; nothing was deleted');
  } finally {
    rl.close();
  }
}

async function main() {
  let options;
  try {
    options = parseDeleteAccountArgs(process.argv.slice(2));
  } catch (error) {
    console.error(`${error.message}\n\n${USAGE}`);
    process.exit(1);
  }
  if (options.help) return console.log(USAGE);
  if (!process.env.DATABASE_URL) {
    console.error('DATABASE_URL is required');
    process.exit(1);
  }

  const sql = postgres(process.env.DATABASE_URL, { max: 1, prepare: false, onnotice: () => {} });
  try {
    if (!options.yes) {
      const plan = await planAccountDeletion(sql, options.email);
      if (options.json) return console.log(toJson({ ...plan, deleted: false }));
      console.log(formatPlan(plan));
      if (!process.stdin.isTTY) return console.log('\nPreview only. Run again with --yes to delete.');
      await confirm(plan.user.email);
    }
    const result = await deleteAccount(sql, options.email);
    if (options.json) return console.log(toJson(result));
    console.log(`${formatPlan(result)}\n\nDeleted.`);
    if (result.storedFiles.error)
      console.warn(`The rows are gone, but deleting the stored files failed: ${result.storedFiles.error}`);
  } catch (error) {
    if (options.json) console.log(JSON.stringify({ ok: false, error: error.message }));
    else console.error(error.message);
    process.exitCode = 1;
  } finally {
    await sql.end();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
