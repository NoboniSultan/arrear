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
