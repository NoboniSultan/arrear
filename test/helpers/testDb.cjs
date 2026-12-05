// Shared test-database settings and the safety guard that every destructive
// test operation goes through. Written as CommonJS so it shares Node's
// module cache with the server code (see test/helpers/server.cjs).

require('dotenv').config();

const TEST_DB_NAME = 'arrear_test';

// Tests drop schemas and TRUNCATE tables. This guard makes it impossible for
// a wrong .env (or a typo) to point that at arrear_dev or the hosted Neon DB.
function assertTestDatabaseName(name) {
  if (typeof name !== 'string' || !name.endsWith('_test')) {
    throw new Error(
      `Refusing to run destructive test setup against database "${name}". ` +
        'Test databases must be named *_test.'
    );
  }
}

// Connection settings for the test DB. Deliberately built from the discrete
// DB_* variables only. DATABASE_URL is never used here, so a production
// connection string in .env can't be picked up by accident.
function testDbConfig({ database = TEST_DB_NAME } = {}) {
  return {
    host: process.env.DB_HOST || 'localhost',
    port: Number(process.env.DB_PORT) || 5432,
    user: process.env.DB_USER || undefined,
    password: process.env.DB_PASSWORD || undefined,
    database,
  };
}

// Identifiers can't be query parameters, so database names are checked by
// the guard (must end in _test) before being placed in SQL.
async function withMaintenanceClient(fn) {
  const { Client } = require('pg');
  const admin = new Client(testDbConfig({ database: 'postgres' }));
  await admin.connect();
  try {
    return await fn(admin);
  } finally {
    await admin.end();
  }
}

// Creates the database if it doesn't exist yet.
async function ensureDatabase(name) {
  assertTestDatabaseName(name);
  await withMaintenanceClient(async (admin) => {
    const { rowCount } = await admin.query('SELECT 1 FROM pg_database WHERE datname = $1', [name]);
    if (rowCount === 0) await admin.query(`CREATE DATABASE "${name}"`);
  });
}

// Drops (closing any open connections) and recreates a database, empty.
async function recreateDatabase(name) {
  assertTestDatabaseName(name);
  await withMaintenanceClient(async (admin) => {
    await admin.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
    await admin.query(`CREATE DATABASE "${name}"`);
  });
}

async function dropDatabase(name) {
  assertTestDatabaseName(name);
  await withMaintenanceClient((admin) => admin.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`));
}

module.exports = {
  TEST_DB_NAME,
  assertTestDatabaseName,
  testDbConfig,
  ensureDatabase,
  recreateDatabase,
  dropDatabase,
};
