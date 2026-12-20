import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { pathToFileURL } from 'node:url';
import { fileURLToPath } from 'node:url';
import type postgres from 'postgres';
import type { DrizzleDb } from '#infra/db/postgres.provider.js';
import { connectTestDb, resetDb, schema, seedMember, seedOrganization } from './support/db.js';

// scripts/delete-account.mjs (the Discord `/infra delete-account` runs it on staging), against a real
// Postgres: what it deletes, what it keeps, and that it is all or nothing.
const scriptUrl = pathToFileURL(fileURLToPath(new URL('../../../scripts/delete-account.mjs', import.meta.url))).href;

interface Plan {
  user: { id: string; email: string };
  deleteOrganizations: { id: string; slug: string; otherMembers: number; rows: Record<string, number> }[];
  keepOrganizations: { id: string; role: string; otherOwners: number }[];
  personal: {
    invitationsToIt: number;
    signInCodes: number;
    emailsToIt: number;
    driveConnectionsElsewhere: number;
    accountRows: Record<string, number>;
  };
  files: { identity: number; exports: number };
  fileKeys: { identity: string[]; exports: string[] };
}
interface Script {
  planAccountDeletion(sql: postgres.Sql, email: string): Promise<Plan>;
  deleteAccount(
    sql: postgres.Sql,
    email: string,
    deps?: { deleteFiles?: (keys: Plan['fileKeys']) => Promise<unknown> },
  ): Promise<Plan & { deleted: boolean; storedFiles: { error: string | null } }>;
  formatPlan(plan: Plan): string;
  parseDeleteAccountArgs(argv: string[]): { email?: string; yes?: boolean; json?: boolean; help: boolean };
}

describe('scripts/delete-account.mjs', () => {
  let db: DrizzleDb;
  let client: postgres.Sql;
  let script: Script;

  beforeAll(async () => {
    ({ db, client } = connectTestDb());
    script = (await import(scriptUrl)) as Script;
  });
  afterAll(async () => {
    await client.end();
  });
  beforeEach(async () => {
    await resetDb(db);
  });

  const user = async (email: string, extra: Partial<typeof schema.systemUsers.$inferInsert> = {}) =>
    (
      await db
        .insert(schema.systemUsers)
        .values({ email, fullName: email, ...extra })
        .returning()
    )[0];
  const member = (organizationId: string, systemUserId: string, role: 'OWNER' | 'BUSINESS_DEVELOPER' = 'OWNER') =>
    db.insert(schema.organizationMemberships).values({ organizationId, systemUserId, role });
  const audit = (organizationId: string) =>
    client`insert into audit_log (organization_id, actor_type, action, target_type) values (${organizationId}, 'SYSTEM', 'test', 'test')`;
  const count = async (table: string, where = client`true`) =>
    (await client`select count(*)::int as n from ${client(table)} where ${where}`)[0].n as number;

  /** One account owning `solo` alone, `shared` with Ben, and a developer in Cara's `other`. */
  async function scene() {
    const ana = await user('ana@example.com', { phoneNumber: '+84900000001' });
    const ben = await user('ben@example.com');
    const cara = await user('cara@example.com');
    const solo = await seedOrganization(db, { slug: 'solo' });
    const shared = await seedOrganization(db, { slug: 'shared' });
    const other = await seedOrganization(db, { slug: 'other' });
    await member(solo.id, ana.id);
    await member(solo.id, cara.id, 'BUSINESS_DEVELOPER');
    await member(shared.id, ana.id);
    await member(shared.id, ben.id);
    await member(other.id, cara.id);
    await member(other.id, ana.id, 'BUSINESS_DEVELOPER');
    await seedMember(db, solo.id);
    await seedMember(db, solo.id);
    await audit(solo.id);
    await audit(shared.id);
    // A row in each of the tables that don't cascade from organizations.
    await client`insert into evidence_drive_connections (organization_id, account_email, refresh_token_ciphertext, connected_by_user_id)
      values (${solo.id}, 'ana@example.com', 'x', ${ana.id}), (${shared.id}, 'ana@example.com', 'x', ${ana.id})`;
    // A stored file: an export kept in EXPORTS_BUCKET.
    await client`insert into export_jobs (organization_id, dataset, filters, time_zone, filename, status, row_count, object_key)
      values (${solo.id}, 'members', '{}', 'Asia/Ho_Chi_Minh', 'members.csv', 'READY', 2, 'exports/solo/members.csv')`;
    await client`insert into invitations (organization_id, invited_by_id, email, token, expires_at)
      values (${other.id}, ${cara.id}, 'ANA@example.com', 'token-1', now() + interval '1 day')`;
    // A row of its own in a table with no foreign key to it.
    await client`insert into documents (user_id, title) values (${ana.id}, 'Notes')`;
    await client`insert into one_time_codes (channel, destination, purpose, code_hash, expires_at)
      values ('SMS', '+84900000001', 'PHONE', 'h', now() + interval '5 minutes'), ('EMAIL', 'ben@example.com', 'X', 'h', now() + interval '5 minutes')`;
    return { ana, ben, cara, solo, shared, other };
  }

  it('shows everything it would delete, and deletes nothing', async () => {
    const { solo, shared, other } = await scene();
    const plan = await script.planAccountDeletion(client, 'Ana@Example.com');

    expect(plan.deleteOrganizations.map((org) => org.slug)).toEqual(['solo']);
    expect(plan.deleteOrganizations[0]).toMatchObject({ otherMembers: 1 });
    expect(plan.deleteOrganizations[0].rows).toMatchObject({
      organization_memberships: 2,
      organization_customers: 2,
      audit_log: 1,
      evidence_drive_connections: 1,
      export_jobs: 1,
    });
    expect(plan.files).toEqual({ identity: 0, exports: 1 });
    expect(plan.keepOrganizations.map((org) => [org.id, org.role, org.otherOwners])).toEqual([
      [shared.id, 'OWNER', 1],
      [other.id, 'BUSINESS_DEVELOPER', 1],
    ]);
    expect(plan.personal).toEqual({
      invitationsToIt: 1,
      signInCodes: 1,
      emailsToIt: 0,
      driveConnectionsElsewhere: 1,
      accountRows: { documents: 1 },
    });
    expect(script.formatPlan(plan)).toContain('Organization deleted: ');
    expect(await count('organizations')).toBe(3);
    expect(await count('system_users')).toBe(3);
    // The preview names its organizations; nothing changed.
    expect(await count('organizations', client`id = ${solo.id}`)).toBe(1);
  });

  it('deletes the account and the organization it owns alone, and keeps the shared ones running', async () => {
    const { ana, ben, cara, solo, shared, other } = await scene();
    const deleted: Plan['fileKeys'][] = [];
    const result = await script.deleteAccount(client, 'ana@example.com', {
      deleteFiles: async (keys) => {
        deleted.push(keys);
        return {};
      },
    });

    expect(result.deleted).toBe(true);
    expect(result.storedFiles.error).toBeNull();
    expect(deleted).toEqual([{ identity: [], exports: ['exports/solo/members.csv'] }]);
    expect(result.files).toEqual({ identity: 0, exports: 1 });
    expect(await count('system_users', client`id = ${ana.id}`)).toBe(0);
    expect(await count('organizations', client`id = ${solo.id}`)).toBe(0);
    for (const table of [
      'organization_customers',
      'audit_log',
      'evidence_drive_connections',
      'organization_memberships',
    ])
      expect(await count(table, client`organization_id = ${solo.id}`)).toBe(0);
    // Shared: still there with Ben as its Owner, its audit kept, Ana's Drive connection gone.
    expect(await count('organizations', client`id in (${shared.id}, ${other.id})`)).toBe(2);
    expect(await count('organization_memberships', client`organization_id = ${shared.id}`)).toBe(1);
    expect(await count('audit_log', client`organization_id = ${shared.id}`)).toBe(1);
    expect(await count('evidence_drive_connections')).toBe(0);
    expect(await count('system_users', client`id in (${ben.id}, ${cara.id})`)).toBe(2);
    // What was sent to Ana goes; Ben's code stays.
    expect(await count('invitations')).toBe(0);
    expect(await count('one_time_codes')).toBe(1);
    expect(await count('documents')).toBe(0);

    // audit_log is append-only again for everyone else.
    await expect(client`delete from audit_log where organization_id = ${shared.id}`).rejects.toThrow(/append-only/);
  });

  it('deletes an organization it applied for, which has no membership until it is approved', async () => {
    const dan = await user('dan@example.com');
    const applied = await seedOrganization(db, { slug: 'applied', status: 'PENDING_APPROVAL' });
    await client`insert into organization_change_requests (organization_id, requested_by_id, request_type, payload)
      values (${applied.id}, ${dan.id}, 'CREATE_ORGANIZATION', ${JSON.stringify({ initialOwnerId: dan.id, requestedSlug: 'applied' })}::jsonb)`;
    // Its eKYC try and consent there name the account without a foreign key: they go with the organization.
    await client`insert into identity_consents (user_id, organization_id, purpose, granted, version)
      values (${dan.id}, ${applied.id}, 'BIOMETRIC_CHECK', true, 'v1')`;
    await client`insert into organization_verifications (organization_id, user_id, challenge_id, outcome, reasons, actions, frame_count)
      values (${applied.id}, ${dan.id}, 'challenge-1', 'REVIEW', '{}', '{}', 0)`;
    await audit(applied.id);

    const plan = await script.planAccountDeletion(client, 'dan@example.com');
    expect(plan.deleteOrganizations.map((org) => org.slug)).toEqual(['applied']);
    expect(plan.deleteOrganizations[0].rows).toMatchObject({ identity_consents: 1, organization_verifications: 1 });

    await script.deleteAccount(client, 'dan@example.com', { deleteFiles: async () => ({}) });
    expect(await count('organizations', client`id = ${applied.id}`)).toBe(0);
    expect(await count('identity_consents', client`user_id = ${dan.id}`)).toBe(0);
    expect(await count('organization_verifications', client`user_id = ${dan.id}`)).toBe(0);
    expect(await count('audit_log', client`organization_id = ${applied.id}`)).toBe(0);
  });

  it('keeps an organization it applied for once an Owner has joined it', async () => {
    const dan = await user('dan@example.com');
    const erin = await user('erin@example.com');
    const applied = await seedOrganization(db, { slug: 'applied' });
    await client`insert into organization_change_requests (organization_id, requested_by_id, request_type, payload)
      values (${applied.id}, ${dan.id}, 'CREATE_ORGANIZATION', ${JSON.stringify({ initialOwnerId: dan.id })}::jsonb)`;
    await member(applied.id, erin.id);

    const plan = await script.planAccountDeletion(client, 'dan@example.com');
    expect(plan.deleteOrganizations).toEqual([]);
  });

  it('deletes nothing when it fails halfway', async () => {
    const { ana, solo } = await scene();
    // A row that blocks deleting the account, after the organization is gone: an announcement it
    // made (only a System Admin makes them; its foreign key doesn't cascade).
    await client`insert into platform_announcements (title, severity, all_organizations, target_count, created_by_id)
      values ('t', 'INFO', true, 1, ${ana.id})`;
    await expect(script.deleteAccount(client, 'ana@example.com')).rejects.toThrow();
    expect(await count('system_users', client`id = ${ana.id}`)).toBe(1);
    expect(await count('organizations', client`id = ${solo.id}`)).toBe(1);
    expect(await count('audit_log', client`organization_id = ${solo.id}`)).toBe(1);
    await expect(client`delete from audit_log where organization_id = ${solo.id}`).rejects.toThrow(/append-only/);
  });

  it('refuses an account whose email is also a member (end user) of an organization', async () => {
    const { ana, other } = await scene();
    const [shopper] = await db.insert(schema.customers).values({ email: 'Ana@Example.com' }).returning();
    await db.insert(schema.organizationCustomers).values({ organizationId: other.id, customerId: shopper.id });
    await expect(script.planAccountDeletion(client, 'ana@example.com')).rejects.toThrow(
      /also a member \(end user\) of other/,
    );
    await expect(script.deleteAccount(client, 'ana@example.com')).rejects.toThrow(/nothing was deleted/);
    expect(await count('system_users', client`id = ${ana.id}`)).toBe(1);
    expect(await count('organizations')).toBe(3);

    // A shopper of no organization is no one's member: the account can go.
    await db.delete(schema.organizationCustomers);
    await expect(script.planAccountDeletion(client, 'ana@example.com')).resolves.toMatchObject({
      user: { email: 'ana@example.com' },
    });
  });

  it('refuses a System Admin and an unknown email', async () => {
    await user('admin@example.com', { systemRole: 'SYSTEM_ADMIN' });
    await expect(script.planAccountDeletion(client, 'admin@example.com')).rejects.toThrow(/SYSTEM_ADMIN/);
    await expect(script.planAccountDeletion(client, 'nobody@example.com')).rejects.toThrow(/No console account/);
  });

  it('reads its arguments', () => {
    expect(script.parseDeleteAccountArgs(['--email', ' a@b.co ', '--yes'])).toMatchObject({
      email: 'a@b.co',
      yes: true,
      json: false,
    });
    expect(() => script.parseDeleteAccountArgs([])).toThrow(/--email is required/);
    expect(() => script.parseDeleteAccountArgs(['--email', 'nope'])).toThrow(/Not an email/);
  });
});
