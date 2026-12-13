// Runs once before the whole test suite: makes sure arrear_test exists and
// rebuilds it from scratch by running every migration, so each run starts
// from a known state and tests exercise the same migrations production runs.
// Then it creates the sandbox login that rule preview connects as.

import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { Client } = require('pg');
const {
  TEST_DB_NAME,
  SANDBOX_TEST_ROLE,
  SANDBOX_TEST_PASSWORD,
  assertTestDatabaseName,
  testDbConfig,
  ensureDatabase,
} = require('./helpers/testDb.cjs');
const { runMigrations } = require('../db/migrate.js');
const { ensureSandboxLogin } = require('../db/sandboxLogin.js');

export default async function setup() {
  await ensureDatabase(TEST_DB_NAME);

  const client = new Client(testDbConfig());
  await client.connect();
  try {
    const { rows } = await client.query('SELECT current_database() AS name');
    assertTestDatabaseName(rows[0].name);

    // Every non-system schema, not just public: a run killed mid-test can
    // leave behind a schema a test created (sandbox.test.js makes some), and
    // grants on it would make the sandbox guard refuse every later run.
    const { rows: schemas } = await client.query(
      "SELECT nspname FROM pg_namespace WHERE nspname !~ '^pg_' AND nspname NOT IN ('information_schema', 'public')"
    );
    for (const { nspname } of schemas) {
      await client.query(`DROP SCHEMA "${nspname.replaceAll('"', '""')}" CASCADE`);
    }
    await client.query('DROP SCHEMA public CASCADE');
    await client.query('CREATE SCHEMA public');
  } finally {
    await client.end();
  }

  await runMigrations({ databaseUrl: testDbConfig(), silent: true });

  // The rule-preview sandbox login (migration 002 created the group it joins).
  // Roles are cluster-wide, so this also resets the password if a previous run
  // left the role behind.
  const admin = new Client(testDbConfig());
  await admin.connect();
  try {
    await ensureSandboxLogin(admin, { name: SANDBOX_TEST_ROLE, password: SANDBOX_TEST_PASSWORD, connectionLimit: 8 });
  } finally {
    await admin.end();
  }
}
