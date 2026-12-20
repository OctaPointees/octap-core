import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type postgres from 'postgres';
import { connectTestDb } from './support/db.js';

// scripts/delete-account.mjs knows which tables to empty and which columns name an account. This reads
// the migrated schema and fails when a migration adds a link the script doesn't list, so the script is
// updated in the same change instead of failing (or leaving rows behind) on staging later.
const scriptUrl = pathToFileURL(fileURLToPath(new URL('../../../scripts/delete-account.mjs', import.meta.url))).href;

type Handling = 'account' | 'organization' | 'other';
interface Script {
  SCHEMA_MIGRATION: { tag: string; when: number };
  assertSchemaMigration(sql: postgres.Sql, expected?: { tag: string; when: number }): Promise<void>;
  NON_CASCADING: string[];
  COVERAGE: {
    accountBlockers: Record<string, string>;
    unlinkedIds: Record<string, Handling>;
    contacts: Record<string, string>;
  };
}

describe('what scripts/delete-account.mjs covers', () => {
  let client: postgres.Sql;
  let script: Script;

  beforeAll(async () => {
    ({ client } = connectTestDb());
    script = (await import(scriptUrl)) as Script;
  });
  afterAll(async () => {
    await client.end();
  });

  /** Foreign keys to `target` that neither cascade nor set null: deleting the row would fail. */
  const blockingKeys = async (target: string) =>
    (
      await client<{ name: string }[]>`
        SELECT c.conrelid::regclass::text || '.' || a.attname AS name
        FROM pg_constraint c
        JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = ANY(c.conkey)
        WHERE c.contype = 'f' AND c.confrelid = ${target}::regclass AND c.confdeltype NOT IN ('c', 'n')
        ORDER BY 1`
    ).map((row) => row.name);

  const sorted = (values: Iterable<string>) => [...values].sort();

  it('was checked against the newest migration, and refuses a database at any other', async () => {
    const journal = JSON.parse(
      readFileSync(new URL('../../db/postgres/migrations/meta/_journal.json', import.meta.url), 'utf8'),
    ) as { entries: { tag: string; when: number }[] };
    const newest = journal.entries.at(-1)!;
    // A new migration: check COVERAGE (the tests below do) and move SCHEMA_MIGRATION to it.
    expect(script.SCHEMA_MIGRATION).toEqual({ tag: newest.tag, when: newest.when });
    await expect(script.assertSchemaMigration(client)).resolves.toBeUndefined();
    await expect(script.assertSchemaMigration(client, { tag: '0101_older', when: newest.when - 1 })).rejects.toThrow(
      /nothing was deleted/,
    );
  });

  it('empties exactly the tables whose link to an organization would block deleting it', async () => {
    const tables = (await blockingKeys('organizations')).map((name) => name.split('.')[0]);
    expect(sorted(new Set(tables))).toEqual(sorted(script.NON_CASCADING));
  });

  it('handles every link to an account that would block deleting it', async () => {
    expect(await blockingKeys('system_users')).toEqual(sorted(Object.keys(script.COVERAGE.accountBlockers)));
  });

  it('classifies every uuid column with no foreign key', async () => {
    const columns = await client<{ name: string }[]>`
      SELECT cl.table_name || '.' || cl.column_name AS name
      FROM information_schema.columns cl
      JOIN information_schema.tables tb ON tb.table_schema = cl.table_schema AND tb.table_name = cl.table_name
      WHERE cl.table_schema = 'public' AND tb.table_type = 'BASE TABLE' AND cl.data_type = 'uuid'
        AND cl.column_name <> 'id'
        AND NOT EXISTS (
          SELECT 1 FROM pg_constraint c JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = ANY(c.conkey)
          WHERE c.contype = 'f' AND c.conrelid = quote_ident(cl.table_name)::regclass AND a.attname = cl.column_name)
      ORDER BY 1`;
    expect(columns.map((row) => row.name)).toEqual(sorted(Object.keys(script.COVERAGE.unlinkedIds)));
  });

  it("only calls a column the organization's when it goes with an organization", async () => {
    const withOrganization = new Set(
      (
        await client<{ table: string }[]>`
          SELECT table_name AS table FROM information_schema.columns
          WHERE table_schema = 'public' AND column_name = 'organization_id'`
      ).map((row) => row.table),
    );
    for (const [column, handling] of Object.entries(script.COVERAGE.unlinkedIds)) {
      const table = column.split('.')[0];
      if (handling === 'organization' && table !== 'organizations')
        expect(withOrganization, `${column} is on no organization's row`).toContain(table);
    }
  });

  it('handles every column holding an email or a phone number', async () => {
    const columns = await client<{ name: string }[]>`
      SELECT cl.table_name || '.' || cl.column_name AS name
      FROM information_schema.columns cl
      JOIN information_schema.tables tb ON tb.table_schema = cl.table_schema AND tb.table_name = cl.table_name
      WHERE cl.table_schema = 'public' AND tb.table_type = 'BASE TABLE'
        AND cl.data_type IN ('text', 'character varying')
        AND cl.column_name ~ '(email|phone|destination|to_address)'
      ORDER BY 1`;
    expect(columns.map((row) => row.name)).toEqual(sorted(Object.keys(script.COVERAGE.contacts)));
  });
});
