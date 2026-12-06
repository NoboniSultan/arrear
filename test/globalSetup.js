// Runs once before the whole test suite: makes sure arrear_test exists and
// rebuilds it from scratch by running every migration, so each run starts
// from a known state and tests exercise the same migrations production runs.

import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { Client } = require('pg');
const { TEST_DB_NAME, assertTestDatabaseName, testDbConfig, ensureDatabase } = require('./helpers/testDb.cjs');
const { runMigrations } = require('../db/migrate.js');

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
}
