// Per-user limits on rule preview (middleware/previewLimits.js,
// services/previewSlots.js). Its own file so this process can start with a
// low per-minute limit; the rest of the suite runs with a high one.

import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest';
import { createRequire } from 'node:module';

process.env.PREVIEW_RATE_LIMIT_PER_MINUTE = '3';

const require = createRequire(import.meta.url);
const { pool, resetDb, createUser, loginAs, createProgram } = require('../helpers/server.cjs');
const { endDefaultSandbox } = require('../../server/services/sqlSandbox.js');
const { perMinuteLimit } = require('../../server/middleware/previewLimits.js');
const { previewSlots } = require('../../server/services/previewSlots.js');

let rule;
let agent;
let user;

// The database is reset once for the whole file (not per test), so ids never
// repeat and every test's fresh user starts with an empty limit.
beforeAll(async () => {
  await resetDb();
  const program = await createProgram();
  const author = await loginAs(await createUser({ role: 'analyst' }));
  const res = await author.post('/api/rules').send({ programId: program.public_id, name: 'Rule', sqlQuery: 'SELECT 1' });
  rule = res.body;
});

beforeEach(async () => {
  user = await createUser({ role: 'analyst' });
  agent = await loginAs(user);
});

afterAll(async () => {
  await endDefaultSandbox();
  await pool.end();
});

const preview = (sqlQuery, as = agent) => as.post(`/api/rules/${rule.id}/preview`).send({ sqlQuery });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

describe('per-minute limit', () => {
  it('allows the limit, then answers 429 with rate-limit headers', async () => {
    for (let i = 0; i < 3; i += 1) expect((await preview('SELECT 1 AS ok')).status).toBe(200);

    const blocked = await preview('SELECT 1 AS ok');
    expect(blocked.status).toBe(429);
    expect(blocked.body.error).toMatch(/Too many previews/);
    expect(blocked.headers['ratelimit-limit']).toBe('3');
  });

  it('counts each user separately', async () => {
    for (let i = 0; i < 4; i += 1) await preview('SELECT 1 AS ok');
    expect((await preview('SELECT 1 AS ok')).status).toBe(429);

    const other = await loginAs(await createUser({ role: 'analyst' }));
    expect((await preview('SELECT 1 AS ok', other)).status).toBe(200);
  });

  it('counts rejected queries too (they still cost a round trip)', async () => {
    for (let i = 0; i < 3; i += 1) expect((await preview('SELECT * FROM users')).status).toBe(400);
    expect((await preview('SELECT 1 AS ok')).status).toBe(429);
  });

  it('reads the limit from the environment and refuses nonsense', () => {
    const limit = (value) => perMinuteLimit({ PREVIEW_RATE_LIMIT_PER_MINUTE: value });
    expect(perMinuteLimit({})).toBe(20);
    expect(limit('')).toBe(20);
    expect(limit('7')).toBe(7);
    expect(() => limit('0')).toThrow(/positive whole number/);
    expect(() => limit('ten')).toThrow(/positive whole number/);
  });
});

describe('one preview running at a time', () => {
  it('refuses a second preview while the first runs, without using up the per-minute budget', async () => {
    const slow = preview('SELECT pg_sleep(1) AS slept').then((res) => res); // .then() sends it now
    await sleep(300);

    const second = await preview('SELECT 1 AS ok');
    expect(second.status).toBe(429);
    expect(second.body.error).toMatch(/already running/);

    expect((await slow).status).toBe(200);
    // 1 used by the slow preview; the refused one didn't count, so 2 are left.
    expect((await preview('SELECT 1 AS ok')).status).toBe(200);
    expect((await preview('SELECT 1 AS ok')).status).toBe(200);
    expect((await preview('SELECT 1 AS ok')).status).toBe(429);
  });

  it('refuses the second of two requests sent at the same moment, before it is counted', async () => {
    // No pause between them: the slot is taken before anything awaits, so
    // exactly one gets through, and the refused one never reaches the limiter.
    const [a, b] = await Promise.all([preview('SELECT pg_sleep(0.5) AS s'), preview('SELECT pg_sleep(0.5) AS s')]);
    const statuses = [a.status, b.status].sort();
    expect(statuses).toEqual([200, 429]);
    const refused = a.status === 429 ? a : b;
    expect(refused.body.error).toMatch(/already running/);
    expect(refused.headers['ratelimit-remaining']).toBeUndefined();

    // Only the one that ran was counted: 2 of 3 left.
    expect((await preview('SELECT 1 AS ok')).status).toBe(200);
    expect((await preview('SELECT 1 AS ok')).status).toBe(200);
    expect((await preview('SELECT 1 AS ok')).status).toBe(429);
  });

  it('frees the slot when the request ends before any database work', async () => {
    expect((await agent.post('/api/rules/999999/preview').send({ sqlQuery: 'SELECT 1' })).status).toBe(404);
    expect(previewSlots.isFull(user.id)).toBe(false);

    for (let i = 0; i < 3; i += 1) await preview('SELECT 1 AS ok');
    expect((await preview('SELECT 1 AS ok')).body.error).toMatch(/Too many previews/);
    expect(previewSlots.isFull(user.id)).toBe(false);
  });

  it('frees the slot after a rejected query and after a sandbox failure', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    expect((await preview('SELECT * FROM users')).status).toBe(400);
    expect((await preview('SELECT pg_terminate_backend(pg_backend_pid())')).status).toBe(503);
    expect((await preview('SELECT 1 AS ok')).status).toBe(200);
    vi.restoreAllMocks();
  });

  it('keeps the slot until the query finishes, even if the client gives up first', async () => {
    const started = Date.now();
    // The client stops waiting after 300 ms; the query keeps running for 2 s.
    await preview('SELECT pg_sleep(2) AS slept').timeout(300).catch(() => {});

    const meanwhile = await preview('SELECT 1 AS ok');
    expect(meanwhile.status).toBe(429);
    expect(meanwhile.body.error).toMatch(/already running/);

    // Once the abandoned query has finished, the slot is free again.
    let after;
    do {
      await sleep(200);
      after = await preview('SELECT 1 AS ok');
    } while (after.status === 429 && /already running/.test(after.body.error) && Date.now() - started < 6000);
    expect(after.status).toBe(200);
    expect(Date.now() - started).toBeGreaterThanOrEqual(1900);
  }, 15000);
});
