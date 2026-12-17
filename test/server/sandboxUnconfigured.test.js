// When the sandbox login isn't configured, preview must be switched off (503).
// It must never quietly fall back to running the query on the app's own,
// fully privileged connection. Its own file, so this process can start with
// the sandbox settings removed.

import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { createRequire } from 'node:module';

process.env.DB_SANDBOX_USER = '';
process.env.DB_SANDBOX_PASSWORD = '';

const require = createRequire(import.meta.url);
const { pool, resetDb, createUser, loginAs, createProgram } = require('../helpers/server.cjs');

afterAll(() => pool.end());

describe('rule preview without a sandbox login', () => {
  let agent;
  let rule;

  beforeAll(async () => {
    await resetDb();
    const program = await createProgram();
    agent = await loginAs(await createUser({ role: 'analyst' }));
    const res = await agent.post('/api/rules').send({ programId: program.public_id, name: 'Rule', sqlQuery: 'SELECT 1' });
    rule = res.body;
  });

  it('returns 503 and never runs the query on the app pool', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const appQuery = vi.spyOn(pool, 'query');

    const res = await agent.post(`/api/rules/${rule.id}/preview`).send({ sqlQuery: "SELECT 'canary-7f3' AS c" });

    expect(res.status).toBe(503);
    expect(res.body.error).toMatch(/unavailable/);
    const ranOnAppPool = appQuery.mock.calls.some((call) => JSON.stringify(call).includes('canary-7f3'));
    expect(ranOnAppPool).toBe(false);
  });
});
