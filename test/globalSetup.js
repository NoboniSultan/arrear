// Runs once before the whole test suite: makes sure arrear_test exists and
// rebuilds its schema from scratch, so every run starts from a known state.
//
// Until migrations land (feature/migrations-baseline), the schema comes from
// db/schema.sql. After that, this file runs the migrations instead.

import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { Client } = require('pg');
const { TEST_DB_NAME, assertTestDatabaseName, testDbConfig } = require('./helpers/testDb.cjs');

const SCHEMA_PATH = path.resolve(import.meta.dirname, '../db/schema.sql');

export default async function setup() {
  assertTestDatabaseName(TEST_DB_NAME);

  // Connect to the maintenance DB to create arrear_test if it's missing.
  const admin = new Client(testDbConfig({ database: 'postgres' }));
  await admin.connect();
  try {
    const { rowCount } = await admin.query('SELECT 1 FROM pg_database WHERE datname = $1', [TEST_DB_NAME]);
    if (rowCount === 0) {
      // Identifiers can't be query parameters; TEST_DB_NAME is a constant
      // that the guard above has already checked.
      await admin.query(`CREATE DATABASE "${TEST_DB_NAME}"`);
    }
  } finally {
    await admin.end();
  }

  const client = new Client(testDbConfig());
  await client.connect();
  try {
    const { rows } = await client.query('SELECT current_database() AS name');
    assertTestDatabaseName(rows[0].name);

    await client.query('DROP SCHEMA public CASCADE');
    await client.query('CREATE SCHEMA public');
    await client.query(fs.readFileSync(SCHEMA_PATH, 'utf8'));
  } finally {
    await client.end();
  }
}
