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

module.exports = { TEST_DB_NAME, assertTestDatabaseName, testDbConfig };
