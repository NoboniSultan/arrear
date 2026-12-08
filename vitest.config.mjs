import { defineConfig } from 'vitest/config';
import { createRequire } from 'node:module';

// createRequire (not import) because the config bundler can't inline this
// CommonJS helper, which itself requires dotenv.
const require = createRequire(import.meta.url);
const { TEST_DB_NAME, SANDBOX_TEST_ROLE, SANDBOX_TEST_PASSWORD } = require('./test/helpers/testDb.cjs');

export default defineConfig({
  test: {
    include: ['test/**/*.test.js'],
    environment: 'node',
    // Creates arrear_test (if missing) and rebuilds its schema once per run.
    globalSetup: ['test/globalSetup.js'],
    // Applied to process.env in every test process BEFORE any server module
    // loads. dotenv never overrides variables that are already set, so these
    // win over anything in .env: the server can only ever see the test DB.
    env: {
      NODE_ENV: 'test',
      DB_NAME: TEST_DB_NAME,
      DATABASE_URL: '',
      ALLOWED_ORIGIN: '',
      OLLAMA_URL: 'http://127.0.0.1:9', // nothing listens here; tests never call a real model
      SESSION_SECRET: 'test-only-session-secret-not-used-anywhere-else',
      // Rule preview connects as the test sandbox login (created in globalSetup).
      SANDBOX_DATABASE_URL: '',
      DB_SANDBOX_USER: SANDBOX_TEST_ROLE,
      DB_SANDBOX_PASSWORD: SANDBOX_TEST_PASSWORD,
      // resetDb restarts ids, so the same user id repeats across tests in a
      // file; the default of 20/min would trip mid-file. previewLimits.test.js
      // sets its own low limit.
      PREVIEW_RATE_LIMIT_PER_MINUTE: '1000',
    },
    // Every test file shares one database, so files run one at a time. Each
    // file still gets its own process (fresh module cache, pool, rate limiter).
    pool: 'forks',
    fileParallelism: false,
  },
});
