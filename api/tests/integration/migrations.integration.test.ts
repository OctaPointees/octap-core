import { randomUUID } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import postgres from 'postgres';
import { drizzle } from 'drizzle-orm/postgres-js';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import { describe, expect, it } from 'vitest';
import { SYSTEM_ROLES } from '@octap/contracts';
import { eq } from 'drizzle-orm';
import { withRls } from '#infra/db/rls.js';
import { schema } from './support/db.js';

const migrations = fileURLToPath(new URL('../../db/postgres/migrations', import.meta.url));
const compat = fileURLToPath(new URL('../../../docker/postgres-init/01-supabase-compat.sql', import.meta.url));

async function removeFixture(folder: string) {
  if (dirname(resolve(folder)) !== resolve(tmpdir()) || !basename(folder).startsWith('octap-migration-')) {
    throw new Error('Refusing cleanup outside the temporary migration fixture');
  }
  await rm(folder, { recursive: true, force: true });
}

/**
 * Runs `check` against a disposable database migrated up to and including migration `upTo`.
 * `migrateTo(n)` applies the migrations after it up to and including `n`, so a test can stop at its
 * own migration and later ones don't change what it checks.
 */
async function withDatabaseAt(
  upTo: number,
  check: (client: postgres.Sql, migrateTo: (upTo: number) => Promise<void>) => Promise<void>,
) {
  const url = new URL(process.env.DATABASE_URL!);
  const name = `octap_migration_${randomUUID().replaceAll('-', '')}_test`;
  const admin = postgres(url.toString(), { max: 1, onnotice: () => {} });
  let client: postgres.Sql | undefined;
  const folder = await mkdtemp(join(tmpdir(), 'octap-migration-'));
  try {
    await admin`create database ${admin(name)}`;
    url.pathname = `/${name}`;
    client = postgres(url.toString(), { max: 1, onnotice: () => {} });
    await client.unsafe(await readFile(compat, 'utf8'));
    await mkdir(join(folder, 'meta'));
    const migrateTo = async (last: number) => {
      const journal = JSON.parse(await readFile(join(migrations, 'meta/_journal.json'), 'utf8'));
      journal.entries = journal.entries.filter((entry: { idx: number }) => entry.idx <= last);
      for (const entry of journal.entries) {
        await copyFile(join(migrations, `${entry.tag}.sql`), join(folder, `${entry.tag}.sql`));
      }
      await writeFile(join(folder, 'meta/_journal.json'), JSON.stringify(journal));
      await migrate(drizzle(client!), { migrationsFolder: folder });
    };
    await migrateTo(upTo);
    await check(client, migrateTo);
  } finally {
    await client?.end();
    // The name is generated here and this connection is the disposable integration database.
    await admin`drop database if exists ${admin(name)}`;
    await admin.end();
    await removeFixture(folder);
  }
}

describe('0012_voucher_claim_reserve_command_type', () => {
  it('moves existing paid voucher claims, and only them, to their own command type', async () => {
    await withDatabaseAt(11, async (client) => {
      const db = drizzle(client, { schema });
      const [org] =
        await client`insert into organizations (slug, name) values (${randomUUID()}, 'Legacy org') returning id`;
      // Plain SQL: the current schema names columns later migrations add.
      await client`insert into operations (tenant_id, idempotency_key, command_type, payload) values
        (${org.id}, 'claim', 'CREDIT_POS_REDEEM_RESERVE', ${JSON.stringify({ voucherOwnershipId: 'coupon', pointsAmount: 25 })}::jsonb),
        (${org.id}, 'pos', 'CREDIT_POS_REDEEM_RESERVE', ${JSON.stringify({ pointsAmount: 25 })}::jsonb),
        (${org.id}, 'free', 'VOUCHER_CLAIM', ${JSON.stringify({})}::jsonb)`;

      await migrate(db, { migrationsFolder: migrations });

      const rows = await db.select().from(schema.operations);
      expect(Object.fromEntries(rows.map((row) => [row.idempotencyKey, row.commandType]))).toEqual({
        claim: 'VOUCHER_CLAIM_RESERVE',
        pos: 'CREDIT_POS_REDEEM_RESERVE',
        free: 'VOUCHER_CLAIM',
      });
    });
  });
});

describe('0014_system_user_roles', () => {
  it('preserves legacy admins, regular users, identities and organization roles on upgrade', async () => {
    await withDatabaseAt(13, async (client) => {
      const adminId = randomUUID();
      const userId = randomUUID();
      const defaultId = randomUUID();
      await client`insert into system_users (id, email, full_name, is_super_admin, metadata) values
        (${adminId}, 'admin@example.com', 'Existing admin', true, '{"preserve":true}'::jsonb),
        (${userId}, 'user@example.com', 'Existing user', false, '{}'::jsonb)`;
      await client`insert into system_users (id, email, full_name) values (${defaultId}, 'default@example.com', 'Default user')`;
      const db = drizzle(client, { schema });
      const [org] =
        await client`insert into organizations (slug, name) values (${randomUUID()}, 'Legacy org') returning id`;
      // Raw SQL: the table as it stood before 0014, not as today's schema has it (later columns).
      await client`insert into organization_memberships (organization_id, system_user_id, role) values
        (${org.id}, ${adminId}, 'OWNER'), (${org.id}, ${userId}, 'MANAGER')`;

      await migrate(db, { migrationsFolder: migrations });

      const rows = await db.select().from(schema.systemUsers);
      expect(Object.fromEntries(rows.map((row) => [row.id, row.systemRole]))).toEqual({
        [adminId]: 'SYSTEM_ADMIN',
        [userId]: 'SYSTEM_USER',
        [defaultId]: 'SYSTEM_USER',
      });
      expect(rows.find((row) => row.id === adminId)).toMatchObject({
        fullName: 'Existing admin',
        email: 'admin@example.com',
        metadata: { preserve: true },
      });
      const memberships = await db.select().from(schema.organizationMemberships);
      expect(Object.fromEntries(memberships.map((row) => [row.systemUserId, row.role]))).toEqual({
        [adminId]: 'OWNER',
        [userId]: 'MANAGER',
      });
      const oldColumn =
        await client`select column_name from information_schema.columns where table_schema = 'public' and table_name = 'system_users' and column_name = 'is_super_admin'`;
      expect(oldColumn).toHaveLength(0);
      const labels =
        await client`select e.enumlabel from pg_enum e join pg_type t on t.oid = e.enumtypid join pg_namespace n on n.oid = t.typnamespace where n.nspname = 'public' and t.typname = 'system_user_role' order by e.enumsortorder`;
      expect(labels.map((row) => row.enumlabel)).toEqual([...SYSTEM_ROLES]);
      // The migration journal makes running the migrator again safe.
      await migrate(db, { migrationsFolder: migrations });
      expect((await db.select().from(schema.systemUsers)).map((row) => row.id).sort()).toEqual(
        [adminId, userId, defaultId].sort(),
      );
    });
  });

  it('defaults new users to SYSTEM_USER and rejects legacy, null and unknown roles', async () => {
    await withDatabaseAt(14, async (client) => {
      const [created] =
        await client`insert into system_users (email, full_name) values ('new@example.com', 'New user') returning system_role`;
      expect(created.system_role).toBe('SYSTEM_USER');
      for (const role of ['SUPER_ADMIN', 'ADMIN', 'USER', 'OWNER', 'unknown', null]) {
        await expect(
          client`insert into system_users (email, full_name, system_role) values (${`${role}@example.com`}, 'Invalid user', ${role})`,
        ).rejects.toThrow();
      }
    });
  });

  it('does not allow authenticated users to promote themselves or read another user', async () => {
    await withDatabaseAt(14, async (client) => {
      const db = drizzle(client, { schema });
      await migrate(db, { migrationsFolder: migrations });
      const [user, admin] = await db
        .insert(schema.systemUsers)
        .values([
          { email: 'user@example.com', fullName: 'User' },
          { email: 'admin@example.com', fullName: 'Admin', systemRole: 'SYSTEM_ADMIN' },
        ])
        .returning();
      await withRls(db, { userId: user.id }, async (tx) => {
        expect(await tx.select().from(schema.systemUsers)).toMatchObject([{ id: user.id, systemRole: 'SYSTEM_USER' }]);
        expect(
          await tx
            .update(schema.systemUsers)
            .set({ systemRole: 'SYSTEM_ADMIN' })
            .where(eq(schema.systemUsers.id, user.id))
            .returning(),
        ).toEqual([]);
      });
      expect((await db.select().from(schema.systemUsers).where(eq(schema.systemUsers.id, user.id)))[0].systemRole).toBe(
        'SYSTEM_USER',
      );
      expect(
        (await db.select().from(schema.systemUsers).where(eq(schema.systemUsers.id, admin.id)))[0].systemRole,
      ).toBe('SYSTEM_ADMIN');
    });
  });
});

describe('0019_earn_purchase_amount', () => {
  it('moves earn commands to the purchase payload and leaves other commands alone', async () => {
    await withDatabaseAt(18, async (client) => {
      const db = drizzle(client, { schema });
      const [org] =
        await client`insert into organizations (slug, name) values (${randomUUID()}, 'Queued org') returning id`;
      // Plain SQL: the current schema names columns later migrations add.
      const insert = (commandType: string, key: string, payload: Record<string, unknown>) =>
        client`insert into operations (tenant_id, command_type, idempotency_key, payload, payload_hash, status)
          values (${org.id}, ${commandType}, ${key}, ${JSON.stringify(payload)}::jsonb, 'old-hash', 'PENDING')`;
      await insert('CREDIT_EARN_CHAIN_SUBMIT', 'earn', { loyaltyTransactionId: 'tx', pointsAmount: 100000 });
      await insert('POS_REDEEM_RESERVE', 'pos', { organizationEndUserId: 'member', pointsAmount: 40 });

      await migrate(db, { migrationsFolder: migrations });

      const rows = await db.select().from(schema.operations);
      expect(rows.find((row) => row.idempotencyKey === 'earn')).toMatchObject({
        payload: { loyaltyTransactionId: 'tx', purchaseAmount: 100000 },
        payloadHash: null,
      });
      expect(rows.find((row) => row.idempotencyKey === 'pos')).toMatchObject({
        payload: { organizationEndUserId: 'member', pointsAmount: 40 },
        payloadHash: 'old-hash',
      });
    });
  });
});

describe('0033_voucher_approval_snapshot_and_actors', () => {
  it("backfills a batch voucher's creator and an approved voucher's activator, and leaves the rest unknown", async () => {
    await withDatabaseAt(32, async (client) => {
      const [org] = await client`insert into organizations (slug, name) values (${randomUUID()}, 'Org') returning id`;
      const [developer] =
        await client`insert into system_users (email, full_name) values ('bd@example.com', 'BD') returning id`;
      const [owner] =
        await client`insert into system_users (email, full_name) values ('owner@example.com', 'Owner') returning id`;
      const [batch] = await client`insert into voucher_import_batches (organization_id, source, created_by_user_id)
        values (${org.id}, 'CONSOLE', ${developer.id}) returning id`;
      const voucher = async (code: string, extra: { batch?: string; publishStatus?: string } = {}) =>
        (
          await client`insert into vouchers (organization_id, code, title, import_batch_id, publish_status)
            values (${org.id}, ${code}, ${code}, ${extra.batch ?? null}, ${extra.publishStatus ?? 'NOT_PUBLISHED'})
            returning id`
        )[0].id as string;
      await voucher('IMPORTED', { batch: batch.id });
      const approved = await voucher('APPROVED', { publishStatus: 'PUBLISHED' });
      const rejected = await voucher('REJECTED');
      const reviewedAt = new Date('2026-11-20T10:00:00Z');
      for (const [id, status] of [
        [approved, 'APPROVED'],
        [rejected, 'REJECTED'],
      ] as const) {
        await client`insert into voucher_approval_requests
          (organization_id, voucher_id, status, submitted_by_user_id, reviewed_by_id, reviewed_at)
          values (${org.id}, ${id}, ${status}, ${developer.id}, ${owner.id}, ${reviewedAt.toISOString()})`;
      }

      await migrate(drizzle(client), { migrationsFolder: migrations });

      const rows = await client`select code, created_by_user_id, created_by_credential_id, activated_by_user_id,
        activated_at from vouchers order by code`;
      expect(
        rows.map((r) => ({ ...r, activated_at: r.activated_at && new Date(r.activated_at).toISOString() })),
      ).toEqual([
        {
          code: 'APPROVED',
          created_by_user_id: null,
          created_by_credential_id: null,
          activated_by_user_id: owner.id,
          activated_at: reviewedAt.toISOString(),
        },
        {
          code: 'IMPORTED',
          created_by_user_id: developer.id,
          created_by_credential_id: null,
          activated_by_user_id: null,
          activated_at: null,
        },
        {
          code: 'REJECTED',
          created_by_user_id: null,
          created_by_credential_id: null,
          activated_by_user_id: null,
          activated_at: null,
        },
      ]);
      const [request] = await client`select snapshot from voucher_approval_requests where voucher_id = ${approved}`;
      expect(request.snapshot).toBeNull();
    });
  });
});

describe('0046_licensing', () => {
  it('replaces the billing tables, seeds the plans, and gives working organizations Growth for 12 months', async () => {
    await withDatabaseAt(45, async (client) => {
      const org = async (status: string) =>
        (
          await client`insert into organizations (slug, name, status) values (${randomUUID()}, ${status}, ${status})
            returning id`
        )[0].id as string;
      const active = await org('ACTIVE');
      const suspended = await org('SUSPENDED');
      await org('ARCHIVED');
      // Gets the trial when it is approved, like any new organization; a Growth license now would hide it.
      await org('PENDING_APPROVAL');

      await migrate(drizzle(client), { migrationsFolder: migrations });

      // 0099 later charges token amounts and keeps the seeded prices as the shown ones.
      const plans = await client`select tier, coalesce(list_price_vnd, monthly_price_vnd) as monthly_price_vnd,
        term_months_allowed, duration_days, purchasable
        from license_plans order by 2, tier`;
      expect(plans.map((p) => ({ ...p }))).toEqual([
        { tier: 'TRIAL', monthly_price_vnd: 0, term_months_allowed: [], duration_days: 14, purchasable: false },
        { tier: 'ENTERPRISE', monthly_price_vnd: 0, term_months_allowed: [], duration_days: null, purchasable: false },
        {
          tier: 'STARTER',
          monthly_price_vnd: 990000,
          term_months_allowed: [3, 6, 12],
          duration_days: null,
          purchasable: true,
        },
        {
          tier: 'GROWTH',
          monthly_price_vnd: 2990000,
          term_months_allowed: [3, 6, 12],
          duration_days: null,
          purchasable: true,
        },
      ]);
      const licenses = await client`select organization_id, tier, source, entitlements, monthly_price_vnd,
        replaced_by_license_id, ends_at = starts_at + interval '12 months' as twelve_months
        from licenses order by organization_id`;
      expect(licenses.map((l) => l.organization_id).sort()).toEqual([active, suspended].sort());
      for (const license of licenses) {
        expect(license).toMatchObject({
          tier: 'GROWTH',
          source: 'MIGRATION',
          twelve_months: true,
          // The grant is free, so its remaining days have no upgrade value.
          monthly_price_vnd: 0,
          replaced_by_license_id: null,
        });
        expect(license.entitlements.features).toContain('mcp');
      }
      const [old] = await client`select to_regclass('public.subscriptions') as subscriptions,
        to_regclass('public.billing_plans') as plans`;
      expect(old).toEqual({ subscriptions: null, plans: null });
      // The catalogue is platform-wide: RLS on, no policy, so a tenant can't read or change it.
      const [rls] = await client`select relrowsecurity from pg_class where relname = 'license_plans'`;
      expect(rls.relrowsecurity).toBe(true);
      const [policies] = await client`select count(*)::int as n from pg_policies where tablename = 'license_plans'`;
      expect(policies.n).toBe(0);
    });
  });
});

describe('0061_membership_levels', () => {
  it('clears the default tier, keeps every customer, and starts every organization with levels off', async () => {
    await withDatabaseAt(60, async (client) => {
      const [org] = await client`insert into organizations (slug, name) values (${randomUUID()}, 'Shop') returning id`;
      const [user] = await client`insert into end_users default values returning id`;
      const [member] = await client`insert into organization_end_users (organization_id, end_user_id)
        values (${org.id}, ${user.id}) returning id, tier`;
      expect(member.tier).toBe('BRONZE');

      await migrate(drizzle(client), { migrationsFolder: migrations });

      const members = await client`select id, tier from organization_customers`;
      expect(members.map((m) => ({ ...m }))).toEqual([{ id: member.id, tier: null }]);
      // Still written by the release that is being replaced.
      await client`update organization_customers set tier = 'BRONZE'`;
      for (const table of ['settings', 'levels', 'customer_levels', 'level_changes'])
        expect(await client`select * from ${client(`membership_${table}`)}`).toHaveLength(0);
    });
  });

  it('adds membership levels to the Trial, Growth and Enterprise plans, not Starter', async () => {
    await withDatabaseAt(60, async (client, migrateTo) => {
      await migrateTo(61);
      const plans = await client`select tier, entitlements->'features' as features from license_plans`;
      const has = Object.fromEntries(
        plans.map((p) => [p.tier, (p.features as string[]).filter((f) => f === 'membership.levels').length]),
      );
      expect(has).toEqual({ TRIAL: 1, STARTER: 0, GROWTH: 1, ENTERPRISE: 1 });
    });
  });
});

describe('0098_trial_without_assistant', () => {
  it('takes the AI assistant off the Trial plan only, and leaves licenses already granted alone', async () => {
    await withDatabaseAt(97, async (client, migrateTo) => {
      const [org] = await client`insert into organizations (slug, name) values (${randomUUID()}, 'Shop') returning id`;
      const [trial] = await client`select id, tier, name, entitlements from license_plans where tier = 'TRIAL'`;
      expect(trial.entitlements.features).toContain('assistant');
      await client`insert into licenses (organization_id, plan_id, tier, plan_name, entitlements, monthly_price_vnd, source, starts_at, ends_at)
        values (${org.id}, ${trial.id}, 'TRIAL', ${trial.name}, ${JSON.stringify(trial.entitlements)}::jsonb, 0, 'TRIAL', now(), now() + interval '14 days')`;

      await migrateTo(98);

      const plans = await client`select tier, entitlements->'features' as features from license_plans`;
      const has = Object.fromEntries(
        plans.map((p) => [p.tier, (p.features as string[]).filter((f) => f === 'assistant').length]),
      );
      expect(has).toEqual({ TRIAL: 0, STARTER: 0, GROWTH: 1, ENTERPRISE: 1 });
      const [granted] =
        await client`select entitlements->'features' as features from licenses where organization_id = ${org.id}`;
      expect(granted.features).toContain('assistant');
    });
  });
});

describe('0099_plan_list_price', () => {
  it('charges 9,000 for Starter and 19,000 for Growth, and shows the price each had', async () => {
    await withDatabaseAt(98, async (client) => {
      await client`update license_plans set monthly_price_vnd = 1200000 where tier = 'GROWTH'`;
      await migrate(drizzle(client), { migrationsFolder: migrations });
      const plans = await client`select tier, monthly_price_vnd, list_price_vnd from license_plans order by tier`;
      expect(plans.map((p) => ({ ...p }))).toEqual([
        { tier: 'TRIAL', monthly_price_vnd: 0, list_price_vnd: null },
        { tier: 'STARTER', monthly_price_vnd: 9000, list_price_vnd: 990000 },
        { tier: 'GROWTH', monthly_price_vnd: 19000, list_price_vnd: 1200000 },
        { tier: 'ENTERPRISE', monthly_price_vnd: 0, list_price_vnd: null },
      ]);
    });
  });
});

describe('0100_assistant_token_allowance', () => {
  it('gives Growth and Enterprise a monthly AI token allowance, licenses included, and the others none', async () => {
    await withDatabaseAt(99, async (client, migrateTo) => {
      const [org] = await client`insert into organizations (slug, name) values (${randomUUID()}, 'Shop') returning id`;
      const [growth] = await client`select id, name, entitlements from license_plans where tier = 'GROWTH'`;
      await client`insert into licenses (organization_id, plan_id, tier, plan_name, entitlements, monthly_price_vnd, source, starts_at, ends_at)
        values (${org.id}, ${growth.id}, 'GROWTH', ${growth.name}, ${JSON.stringify(growth.entitlements)}::jsonb, 0, 'MIGRATION', now(), now() + interval '12 months')`;

      await migrateTo(100);

      const plans =
        await client`select tier, entitlements->'limits'->'assistantTokensMonthly' as tokens from license_plans order by tier`;
      expect(plans.map((p) => ({ ...p }))).toEqual([
        { tier: 'TRIAL', tokens: null },
        { tier: 'STARTER', tokens: null },
        { tier: 'GROWTH', tokens: 2000000 },
        { tier: 'ENTERPRISE', tokens: 10000000 },
      ]);
      const [license] = await client`select entitlements->'limits'->'assistantTokensMonthly' as tokens from licenses`;
      expect(license.tokens).toBe(2000000);
      const [usage] = await client`select column_default from information_schema.columns
        where table_name = 'license_usage' and column_name = 'assistant_tokens'`;
      expect(usage.column_default).toBe('0');
    });
  });
});

describe('0101_test_messages_emailed', () => {
  it('marks the test messages kept before as kept instead of sending, not emailed', async () => {
    await withDatabaseAt(100, async (client) => {
      const [code] = await client`insert into one_time_codes (channel, destination, purpose, code_hash, expires_at)
        values ('SMS', '+84912345678', 'TEST', 'hash', now() + interval '5 minutes') returning id`;
      await client`insert into test_messages (one_time_code_id, body, code) values (${code.id}, 'Your code is 123456', '123456')`;

      await migrate(drizzle(client), { migrationsFolder: migrations });

      const [message] = await client`select emailed from test_messages`;
      expect(message.emailed).toBe(false);
    });
  });
});

describe('0066_organization_phone_consent', () => {
  it('backfills the consent a customer gave at sign-up onto the first business they joined', async () => {
    await withDatabaseAt(65, async (client) => {
      const shop = async () =>
        (await client`insert into organizations (slug, name) values (${randomUUID()}, 'Shop') returning id`)[0]
          .id as string;
      const [first, later] = [await shop(), await shop()];
      const consentAt = new Date('2026-01-02T03:04:05Z');
      const at = consentAt.toISOString();
      const [user] = await client`insert into end_users (sui_address, phone_number, phone_verified_at, phone_consent_at)
        values ('0xold', '+84912345678', ${at}::timestamptz, ${at}::timestamptz) returning id`;
      await client`insert into organization_end_users (organization_id, end_user_id, joined_at)
        values (${first}, ${user.id}, now() - interval '1 minute'), (${later}, ${user.id}, now())`;

      // Only 0066 itself, on the tables as they were then.
      const journal = JSON.parse(await readFile(join(migrations, 'meta/_journal.json'), 'utf8'));
      const consent = journal.entries.find((entry: { idx: number }) => entry.idx === 66).tag as string;
      const sql = await readFile(join(migrations, `${consent}.sql`), 'utf8');
      for (const statement of sql.split('--> statement-breakpoint')) await client.unsafe(statement);

      const rows = await client`select organization_id, phone_consent_at from organization_end_users`;
      const byShop = Object.fromEntries(rows.map((row) => [row.organization_id, row.phone_consent_at]));
      expect(new Date(byShop[first]).toISOString()).toBe(at);
      expect(byShop[later]).toBeNull();
    });
  });
});

describe('0072_voucher_copy_issued_via', () => {
  it('records how each existing copy was issued where its rows tell, and leaves a free voucher’s copies unknown', async () => {
    await withDatabaseAt(71, async (client) => {
      const [org] = await client`insert into organizations (slug, name) values (${randomUUID()}, 'Org') returning id`;
      const [endUser] = await client`insert into end_users default values returning id`;
      const [member] = await client`insert into organization_end_users (organization_id, end_user_id)
        values (${org.id}, ${endUser.id}) returning id`;
      const voucher = async (code: string, pointsCost: number) =>
        (
          await client`insert into vouchers (organization_id, code, title, points_cost)
            values (${org.id}, ${code}, ${code}, ${pointsCost}) returning id`
        )[0].id as string;
      const paidVoucher = await voucher('PAID', 50);
      const freeVoucher = await voucher('FREE', 0);
      const [claim] = await client`insert into loyalty_transactions
        (organization_id, organization_end_user_id, transaction_type, points_amount, idempotency_key, status)
        values (${org.id}, ${member.id}, 'REDEEM', 50, 'claim', 'CONFIRMED') returning id`;
      const copy = async (serial: string, voucherId: string, extra: { tx?: string; from?: string } = {}) =>
        (
          await client`insert into voucher_ownerships
            (voucher_id, organization_end_user_id, serial_code, status, loyalty_transaction_id,
             reissued_from_ownership_id, reissue_reason)
            values (${voucherId}, ${member.id}, ${serial}, 'REDEEMED', ${extra.tx ?? null}, ${extra.from ?? null},
              ${extra.from ? 'Booking cancelled' : null})
            returning id`
        )[0].id as string;
      const paid = await copy('PAID-1', paidVoucher, { tx: claim.id });
      await copy('REISSUE-1', paidVoucher, { from: paid });
      // A paid voucher held without a points transaction was granted.
      await copy('GRANT-1', paidVoucher);
      // A free voucher's copy: a grant and a free claim leave the same rows.
      await copy('FREE-1', freeVoucher);

      await migrate(drizzle(client), { migrationsFolder: migrations });

      const rows = await client`select serial_code, issued_via from voucher_ownerships order by serial_code`;
      expect(Object.fromEntries(rows.map((row) => [row.serial_code, row.issued_via]))).toEqual({
        'FREE-1': null,
        'GRANT-1': 'GRANT',
        'PAID-1': 'PAID_CLAIM',
        'REISSUE-1': 'REISSUE',
      });
    });
  });
});

describe('0075_program_rule_changes', () => {
  it('backfills a version-1 SET_UP row for every ACTIVE program, and none for one still PROVISIONING', async () => {
    await withDatabaseAt(74, async (client) => {
      const [active] =
        await client`insert into organizations (slug, name) values (${randomUUID()}, 'Active org') returning id`;
      const [provisioning] =
        await client`insert into organizations (slug, name) values (${randomUUID()}, 'Provisioning org') returning id`;
      const insertProgram = async (organizationId: string, status: string) =>
        (
          await client`insert into programs
            (organization_id, status, policy_version, earn_bps, expiry_ms, shard_count, total_budget, budget_cap)
            values (${organizationId}, ${status}, 1, 100, 15552000000, 0, 0, 0) returning id`
        )[0].id as string;
      await insertProgram(active.id, 'ACTIVE');
      await insertProgram(provisioning.id, 'PROVISIONING');

      await migrate(drizzle(client), { migrationsFolder: migrations });

      const rows = await client`select organization_id, version, change, status from program_rule_changes`;
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ organization_id: active.id, version: 1, change: 'SET_UP', status: 'APPLIED' });
    });
  });
});

describe('0084_customer_details_per_business', () => {
  it('gives every business the name, and the number only to a business the customer shared it with', async () => {
    await withDatabaseAt(83, async (client) => {
      const shop = async () =>
        (await client`insert into organizations (slug, name) values (${randomUUID()}, 'Shop') returning id`)[0]
          .id as string;
      const [shared, notShared] = [await shop(), await shop()];
      const at = '2026-01-02T03:04:05.000Z';
      const [lan] =
        await client`insert into customers (sui_address, display_name, phone_number, phone_verified_at, phone_consent_at)
        values ('0xlan', 'Lan', '+84912345678', ${at}::timestamptz, ${at}::timestamptz) returning id`;
      const [minh] =
        await client`insert into customers (sui_address, display_name) values ('0xminh', 'Minh') returning id`;
      await client`insert into organization_customers (organization_id, customer_id, phone_consent_at)
        values (${shared}, ${lan.id}, ${at}::timestamptz), (${notShared}, ${lan.id}, null), (${shared}, ${minh.id}, null)`;

      await migrate(drizzle(client), { migrationsFolder: migrations });

      const rows =
        await client`select organization_id, customer_id, display_name, phone_number, phone_verified_at, info_consent_at
        from organization_customers`;
      const of = (organizationId: string, customerId: string) => {
        const row = rows.find((r) => r.organization_id === organizationId && r.customer_id === customerId)!;
        return {
          name: row.display_name,
          phone: row.phone_number,
          verified: row.phone_verified_at && new Date(row.phone_verified_at).toISOString(),
          consent: row.info_consent_at && new Date(row.info_consent_at).toISOString(),
        };
      };
      expect(of(shared, lan.id)).toEqual({ name: 'Lan', phone: '+84912345678', verified: at, consent: at });
      expect(of(notShared, lan.id)).toEqual({ name: 'Lan', phone: null, verified: null, consent: null });
      expect(of(shared, minh.id)).toEqual({ name: 'Minh', phone: null, verified: null, consent: null });

      const left = await client`select column_name from information_schema.columns
        where table_name = 'customers' and column_name in ('display_name', 'phone_number', 'phone_verified_at', 'phone_consent_at')`;
      expect(left).toHaveLength(0);
      // Nobody agreed to offers before there was a way to: every member starts with none.
      const [{ agreed }] = await client`select count(*)::int as agreed from organization_customers
        where email_marketing_consent_at is not null or sms_marketing_consent_at is not null
          or zalo_marketing_consent_at is not null`;
      expect(agreed).toBe(0);
      // One member per number in a business; another business may have the same number.
      await expect(
        client`update organization_customers set phone_number = '+84912345678' where customer_id = ${minh.id}`,
      ).rejects.toThrow(/org_customer_phone_idx/);
      await client`update organization_customers set phone_number = '+84912345678'
        where organization_id = ${notShared} and customer_id = ${lan.id}`;
    });
  });
});

describe('0085_drop_external_member_id', () => {
  it("drops the store's own member id, and with it its uniqueness", async () => {
    await withDatabaseAt(84, async (client) => {
      await migrate(drizzle(client), { migrationsFolder: migrations });
      const left = await client`select column_name from information_schema.columns
        where table_name = 'organization_customers' and column_name = 'external_member_id'`;
      expect(left).toHaveLength(0);
      const index = await client`select indexname from pg_indexes where indexname = 'org_external_member_id_idx'`;
      expect(index).toHaveLength(0);
    });
  });
});

describe('0102_retier_plans', () => {
  it("moves each plan down a tier: the trial gets Starter's, Starter gets Growth's, Growth gets more room", async () => {
    await withDatabaseAt(101, async (client) => {
      const before = Object.fromEntries(
        (await client`select id, tier, name, entitlements, monthly_price_vnd, list_price_vnd from license_plans`).map(
          (p) => [p.tier, p],
        ),
      );
      // A System Admin's edit to Starter moves down to the trial with it.
      await client`update license_plans set entitlements = jsonb_set(entitlements, '{limits,members}', '6000') where tier = 'STARTER'`;
      before.STARTER.entitlements.limits.members = 6000;
      const [org] = await client`insert into organizations (slug, name) values (${randomUUID()}, 'Shop') returning id`;
      // Dates from now, in days: started that long ago, ends that far ahead.
      const grant = (tier: string, source: string, startedDaysAgo: number, endsInDays: number) =>
        client`insert into licenses (organization_id, plan_id, tier, plan_name, entitlements, monthly_price_vnd, source, starts_at, ends_at)
          values (${org.id}, ${before[tier].id}, ${tier}, ${before[tier].name}, ${JSON.stringify(before[tier].entitlements)}::jsonb,
            0, ${source}, now() - make_interval(days => ${startedDaysAgo}), now() + make_interval(days => ${endsInDays})) returning id`;
      const [trial] = await grant('TRIAL', 'TRIAL', 2, 12);
      const [oldStarter] = await grant('STARTER', 'PURCHASE', 120, -30);
      const [starter] = await grant('STARTER', 'PURCHASE', 10, 80);
      const [growth] = await grant('GROWTH', 'MIGRATION', 30, 335);
      await client`insert into license_orders (organization_id, plan_id, tier, plan_name, term_months, amount_vnd, monthly_price_vnd, entitlements, payment_code, expires_at)
        values (${org.id}, ${before.STARTER.id}, 'STARTER', 'Starter', 3, 27000, 9000, ${JSON.stringify(before.STARTER.entitlements)}::jsonb,
          'OCTAP12345678', now() + interval '1 day')`;

      await migrate(drizzle(client), { migrationsFolder: migrations });

      const after = Object.fromEntries(
        (await client`select tier, entitlements, monthly_price_vnd, list_price_vnd from license_plans`).map((p) => [
          p.tier,
          p,
        ]),
      );
      expect(after.TRIAL.entitlements).toEqual(before.STARTER.entitlements);
      expect(after.STARTER.entitlements).toEqual(before.GROWTH.entitlements);
      expect(after.STARTER.entitlements.features).toContain('assistant');
      expect(after.GROWTH.entitlements).toEqual({
        features: before.GROWTH.entitlements.features,
        limits: {
          transactionsMonthly: 200000,
          members: 200000,
          apiKeys: 20,
          teamMembers: 20,
          assistantTokensMonthly: 5000000,
        },
      });
      expect(after.ENTERPRISE.entitlements).toEqual(before.ENTERPRISE.entitlements);
      for (const tier of ['TRIAL', 'STARTER', 'GROWTH', 'ENTERPRISE'])
        expect([after[tier].monthly_price_vnd, after[tier].list_price_vnd]).toEqual([
          before[tier].monthly_price_vnd,
          before[tier].list_price_vnd,
        ]);

      const licenses = Object.fromEntries(
        (await client`select id, entitlements from licenses`).map((l) => [l.id, l.entitlements]),
      );
      // Starter and Growth only gain, so the licenses in force move with their plan; the trial and
      // a license long expired keep what they were given.
      expect(licenses[starter.id]).toEqual(after.STARTER.entitlements);
      expect(licenses[growth.id]).toEqual(after.GROWTH.entitlements);
      expect(licenses[trial.id]).toEqual(before.TRIAL.entitlements);
      expect(licenses[oldStarter.id]).toEqual(before.STARTER.entitlements);
      const [order] = await client`select entitlements from license_orders`;
      expect(order.entitlements).toEqual(after.STARTER.entitlements);
    });
  });
});
