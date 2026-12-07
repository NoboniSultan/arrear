// Tests for the migration setup (D1). Each test gets a fresh, separate
// database (arrear_migrations_test) so nothing here can disturb arrear_test,
// which the other test files share.

import { describe, it, expect, beforeEach, afterEach, afterAll } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { Client } = require('pg');
const { testDbConfig, recreateDatabase, dropDatabase } = require('../helpers/testDb.cjs');
const { runMigrations, MIGRATIONS_DIR, MIGRATIONS_TABLE } = require('../../db/migrate.js');

const SCRATCH_DB = 'arrear_migrations_test';
const scratchConfig = testDbConfig({ database: SCRATCH_DB });

// Every table the 1.0 schema defines. (connect-pg-simple creates its own
// "session" table at runtime, so it is deliberately not in this list.)
const BASELINE_TABLES = [
  'audit_events',
  'criteria_checklist',
  'flagged_items',
  'internal_notes',
  'login_attempts',
  'programs',
  'recovery_summary',
  'review_log',
  'rule_reviews',
  'rule_set_changes',
  'rule_versions',
  'rules',
  'users',
];

// Every migration file, in order, e.g. ['001_baseline', '002_readonly_role'].
const ALL_MIGRATIONS = fs
  .readdirSync(MIGRATIONS_DIR)
  .filter((f) => /^\d+_.+\.sql$/.test(f))
  .sort()
  .map((f) => f.replace(/\.sql$/, ''));

// The only tables sandboxed SQL (rule preview) may read: migration 002.
const READONLY_ALLOWLIST = ['flagged_items', 'programs'];

let client;

async function tableNames() {
  const { rows } = await client.query(
    "SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename"
  );
  return rows.map((r) => r.tablename);
}

async function appliedMigrations() {
  const { rows } = await client.query(`SELECT name FROM ${MIGRATIONS_TABLE} ORDER BY run_on, id`);
  return rows.map((r) => r.name);
}

const migrate = (options = {}) => runMigrations({ databaseUrl: scratchConfig, silent: true, ...options });

beforeEach(async () => {
  await recreateDatabase(SCRATCH_DB);
  client = new Client(scratchConfig);
  await client.connect();
});

afterEach(async () => {
  await client.end();
});

afterAll(() => dropDatabase(SCRATCH_DB));

describe('migrate up', () => {
  it('starts with the baseline and the read-only role migrations', () => {
    expect(ALL_MIGRATIONS.slice(0, 2)).toEqual(['001_baseline', '002_readonly_role']);
  });

  it('builds the full schema on an empty database and records every migration', async () => {
    const ran = await migrate();

    expect(ran).toEqual(ALL_MIGRATIONS);
    expect(await tableNames()).toEqual([...BASELINE_TABLES, MIGRATIONS_TABLE].sort());
    expect(await appliedMigrations()).toEqual(ALL_MIGRATIONS);
  });

  it('is a no-op the second time', async () => {
    await migrate();
    expect(await migrate()).toEqual([]);
    expect(await appliedMigrations()).toEqual(ALL_MIGRATIONS);
  });

  it('adopts a database that already has the 1.0 schema (local dev, Neon) without touching its data', async () => {
    // Simulate a pre-migrations database: the old schema.sql applied by hand,
    // with real rows in it, and no migrations table.
    const baselineSql = fs.readFileSync(path.join(MIGRATIONS_DIR, '001_baseline.sql'), 'utf8');
    const upSection = baselineSql.split(/^-- Down Migration$/m)[0];
    await client.query(upSection);
    await client.query("INSERT INTO programs (name, full_name) VALUES ('MIPS', 'Existing program')");

    const ran = await migrate();

    expect(ran).toEqual(ALL_MIGRATIONS);
    expect(await appliedMigrations()).toEqual(ALL_MIGRATIONS);
    const { rows } = await client.query('SELECT name, full_name FROM programs');
    expect(rows).toEqual([{ name: 'MIPS', full_name: 'Existing program' }]);
  });
});

describe('migrate down', () => {
  it('refuses to roll back the baseline and leaves every table in place', async () => {
    await migrate({ count: 1 });
    expect(await appliedMigrations()).toEqual(['001_baseline']);

    await expect(migrate({ direction: 'down' })).rejects.toThrow(/Refusing to roll back 001_baseline/);

    expect(await tableNames()).toEqual([...BASELINE_TABLES, MIGRATIONS_TABLE].sort());
    expect(await appliedMigrations()).toEqual(['001_baseline']);
  });
});

describe('002_readonly_role', () => {
  async function readonlyCan(sql, params = []) {
    const { rows } = await client.query(`SELECT (${sql}) AS ok`, params);
    return rows[0].ok;
  }

  // Our own GRANT on schema public (has_schema_privilege would also count the
  // USAGE that the stock public schema gives everyone).
  const explicitSchemaGrant = () =>
    readonlyCan(
      `EXISTS (SELECT 1 FROM pg_namespace n, aclexplode(n.nspacl) a
                WHERE n.nspname = 'public' AND a.grantee = 'arrear_readonly'::regrole AND a.privilege_type = 'USAGE')`
    );

  const fetcherExists = () =>
    readonlyCan("EXISTS (SELECT 1 FROM pg_proc WHERE proname = 'sandbox_fetch_json')");

  it('lets arrear_readonly read exactly the allowlisted tables and nothing else', async () => {
    await migrate();

    // has_any_column_privilege is also true for column-level grants such as
    // GRANT SELECT (password_hash) ON users, which has_table_privilege misses.
    const { rows: tables } = await client.query(
      `SELECT tablename AS t, has_any_column_privilege('arrear_readonly', format('public.%I', tablename), 'SELECT') AS can
         FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename`
    );
    expect(tables.length).toBeGreaterThan(READONLY_ALLOWLIST.length);
    for (const { t, can } of tables) {
      expect({ table: t, readable: can }).toEqual({ table: t, readable: READONLY_ALLOWLIST.includes(t) });
    }

    // No sequence access, so nextval/setval stay denied.
    const { rows: seqs } = await client.query(
      `SELECT sequencename FROM pg_sequences
        WHERE schemaname = 'public'
          AND has_sequence_privilege('arrear_readonly', format('public.%I', sequencename), 'USAGE, SELECT, UPDATE')`
    );
    expect(seqs).toEqual([]);

    expect(await readonlyCan("has_schema_privilege('arrear_readonly', 'public', 'CREATE')")).toBe(false);
    expect(await readonlyCan("has_database_privilege('arrear_readonly', current_database(), 'TEMP')")).toBe(false);
  });

  it('creates arrear_readonly as a password-less group role with no powers or memberships', async () => {
    await migrate();

    const { rows } = await client.query(
      `SELECT rolcanlogin, rolsuper, rolcreaterole, rolcreatedb, rolbypassrls, rolreplication, rolinherit, rolpassword
         FROM pg_authid WHERE rolname = 'arrear_readonly'`
    );
    expect(rows).toEqual([{
      rolcanlogin: false, rolsuper: false, rolcreaterole: false, rolcreatedb: false,
      rolbypassrls: false, rolreplication: false, rolinherit: false, rolpassword: null,
    }]);

    const { rows: memberships } = await client.query(
      `SELECT 1 FROM pg_auth_members m JOIN pg_roles r ON r.oid = m.member WHERE r.rolname = 'arrear_readonly'`
    );
    expect(memberships).toEqual([]);
  });

  it('installs sandbox_fetch_json as SECURITY INVOKER, executable by arrear_readonly but not PUBLIC', async () => {
    await migrate();

    const { rows } = await client.query(
      `SELECT p.prosecdef,
              has_function_privilege('arrear_readonly', p.oid, 'EXECUTE') AS readonly_can,
              EXISTS (SELECT 1 FROM aclexplode(p.proacl) a WHERE a.grantee = 0) AS public_can
         FROM pg_proc p WHERE p.proname = 'sandbox_fetch_json'`
    );
    expect(rows).toEqual([{ prosecdef: false, readonly_can: true, public_can: false }]);
  });

  it('rolls back cleanly (keeping the cluster-wide role) and applies again', async () => {
    await migrate();

    expect(await migrate({ direction: 'down' })).toEqual(['002_readonly_role']);
    expect(await appliedMigrations()).toEqual(['001_baseline']);
    expect(await readonlyCan("has_table_privilege('arrear_readonly', 'public.flagged_items', 'SELECT')")).toBe(false);
    expect(await explicitSchemaGrant()).toBe(false);
    expect(await fetcherExists()).toBe(false);
    expect(await readonlyCan("EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'arrear_readonly')")).toBe(true);

    expect(await migrate()).toEqual(ALL_MIGRATIONS.slice(1));
    expect(await readonlyCan("has_table_privilege('arrear_readonly', 'public.flagged_items', 'SELECT')")).toBe(true);
    expect(await explicitSchemaGrant()).toBe(true);
    expect(await fetcherExists()).toBe(true);
  });

  it('refuses to migrate (fails closed) if arrear_readonly was given extra privileges by hand', async () => {
    await migrate({ count: 1 });
    try {
      await client.query('GRANT pg_read_all_data TO arrear_readonly');
      await expect(migrate()).rejects.toThrow(/arrear_readonly is a member of another role/);
      expect(await appliedMigrations()).toEqual(['001_baseline']);
    } finally {
      await client.query('REVOKE pg_read_all_data FROM arrear_readonly');
    }
    expect(await migrate()).toEqual(ALL_MIGRATIONS.slice(1));
  });
});
