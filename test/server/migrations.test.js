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
  it('builds the full baseline schema on an empty database and records 001', async () => {
    const ran = await migrate();

    expect(ran).toEqual(['001_baseline']);
    expect(await tableNames()).toEqual([...BASELINE_TABLES, MIGRATIONS_TABLE].sort());
    expect(await appliedMigrations()).toEqual(['001_baseline']);
  });

  it('is a no-op the second time', async () => {
    await migrate();
    expect(await migrate()).toEqual([]);
    expect(await appliedMigrations()).toEqual(['001_baseline']);
  });

  it('adopts a database that already has the 1.0 schema (local dev, Neon) without touching its data', async () => {
    // Simulate a pre-migrations database: the old schema.sql applied by hand,
    // with real rows in it, and no migrations table.
    const baselineSql = fs.readFileSync(path.join(MIGRATIONS_DIR, '001_baseline.sql'), 'utf8');
    const upSection = baselineSql.split(/^-- Down Migration$/m)[0];
    await client.query(upSection);
    await client.query("INSERT INTO programs (name, full_name) VALUES ('MIPS', 'Existing program')");

    const ran = await migrate();

    expect(ran).toEqual(['001_baseline']);
    expect(await appliedMigrations()).toEqual(['001_baseline']);
    const { rows } = await client.query('SELECT name, full_name FROM programs');
    expect(rows).toEqual([{ name: 'MIPS', full_name: 'Existing program' }]);
  });
});

describe('migrate down', () => {
  it('refuses to roll back the baseline and leaves every table in place', async () => {
    await migrate();

    await expect(migrate({ direction: 'down' })).rejects.toThrow(/Refusing to roll back 001_baseline/);

    expect(await tableNames()).toEqual([...BASELINE_TABLES, MIGRATIONS_TABLE].sort());
    expect(await appliedMigrations()).toEqual(['001_baseline']);
  });
});
