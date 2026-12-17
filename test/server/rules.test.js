// Integration tests for the rule lifecycle and rule preview. Preview runs
// analyst SQL through the sandbox (server/services/sqlSandbox.js); the
// "sandbox blocks" blocks below are the attacks it must stop, including the
// S1-S3 gaps from docs/architecture.md §6.1, which used to succeed.

import { describe, it, expect, beforeEach, afterAll } from 'vitest';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { pool, resetDb, createUser, loginAs, createProgram } = require('../helpers/server.cjs');
const { SANDBOX_TEST_ROLE, testDbConfig } = require('../helpers/testDb.cjs');
const { runMigrations } = require('../../db/migrate.js');
const { RULE_DEFS } = require('../../db/seedRules.js');
const { endDefaultSandbox } = require('../../server/services/sqlSandbox.js');

let program;
let analyst;
let owner;
let analystAgent;
let ownerAgent;

beforeEach(async () => {
  await resetDb();
  program = await createProgram();
  analyst = await createUser({ role: 'analyst' });
  owner = await createUser({ role: 'owner' });
  analystAgent = await loginAs(analyst);
  ownerAgent = await loginAs(owner);
});

afterAll(async () => {
  await endDefaultSandbox();
  await pool.end();
});

async function createDraftRule(agent, sqlQuery = 'SELECT id, name FROM programs') {
  const res = await agent.post('/api/rules').send({ programId: program.public_id, name: 'Test rule', sqlQuery });
  expect(res.status).toBe(201);
  return res.body;
}

async function createRuleInReview(agent) {
  const rule = await createDraftRule(agent);
  const res = await agent.post(`/api/rules/${rule.id}/submit-for-review`);
  expect(res.status).toBe(200);
  expect(res.body.status).toBe('in_review');
  return res.body;
}

describe('rule lifecycle', () => {
  it('attributes a new rule to the logged-in user, not to the request body', async () => {
    const res = await analystAgent
      .post('/api/rules')
      .send({ programId: program.public_id, name: 'Spoof', sqlQuery: 'SELECT 1', createdBy: 'Someone Else' });
    expect(res.status).toBe(201);
    expect(res.body.created_by).toBe(analyst.full_name);
    expect(res.body.status).toBe('draft');
  });

  it('refuses to submit a rule whose SQL fails validation', async () => {
    const rule = await createDraftRule(analystAgent, 'DELETE FROM programs');
    const res = await analystAgent.post(`/api/rules/${rule.id}/submit-for-review`);
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/cannot submit for review/i);
  });

  it('forbids an analyst from approving a rule (403)', async () => {
    const rule = await createRuleInReview(analystAgent);
    const res = await analystAgent.post(`/api/rules/${rule.id}/review`).send({ action: 'approved' });
    expect(res.status).toBe(403);

    const { rows } = await pool.query('SELECT status FROM rules WHERE public_id = $1', [rule.id]);
    expect(rows[0].status).toBe('in_review');
  });

  it('lets an owner approve: the rule goes active and an immutable version is written', async () => {
    const rule = await createRuleInReview(analystAgent);

    const res = await ownerAgent.post(`/api/rules/${rule.id}/review`).send({ action: 'approved', notes: 'LGTM' });

    expect(res.status).toBe(201);
    expect(res.body.rule.status).toBe('active');
    expect(res.body.rule.version).toBe(2);
    expect(res.body.review.reviewer).toBe(owner.full_name);

    const { rows } = await pool.query(
      `SELECT v.version, v.sql_query, v.finalized_by FROM rule_versions v
         JOIN rules r ON r.id = v.rule_id WHERE r.public_id = $1`,
      [rule.id]
    );
    expect(rows).toEqual([{ version: 2, sql_query: rule.sql_query, finalized_by: owner.full_name }]);
  });

  it('requires notes when an owner requests changes, and sends the rule back to draft', async () => {
    const rule = await createRuleInReview(analystAgent);

    const noNotes = await ownerAgent.post(`/api/rules/${rule.id}/review`).send({ action: 'requested_changes' });
    expect(noNotes.status).toBe(400);

    const withNotes = await ownerAgent
      .post(`/api/rules/${rule.id}/review`)
      .send({ action: 'requested_changes', notes: 'Tighten the date range' });
    expect(withNotes.status).toBe(201);
    expect(withNotes.body.rule.status).toBe('draft');
  });

  it('blocks edits once a rule is active', async () => {
    const rule = await createRuleInReview(analystAgent);
    await ownerAgent.post(`/api/rules/${rule.id}/review`).send({ action: 'approved' });

    const res = await analystAgent.put(`/api/rules/${rule.id}`).send({ sqlQuery: 'SELECT 2' });
    expect(res.status).toBe(409);
  });
});

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(check, { timeoutMs = 3000, intervalMs = 50 } = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await check()) return true;
    if (Date.now() > deadline) return false;
    await sleep(intervalMs);
  }
}

describe('rule preview', () => {
  let rule;
  beforeEach(async () => {
    rule = await createDraftRule(analystAgent);
  });
  const preview = (sqlQuery, agent = analystAgent) => agent.post(`/api/rules/${rule.id}/preview`).send({ sqlQuery });

  it('runs a valid query and caps the result at 50 rows', async () => {
    const res = await preview('SELECT g AS n FROM generate_series(1, 500) AS g');

    expect(res.status).toBe(200);
    expect(res.body.rowCount).toBe(50);
    expect(res.body.sampleRows[0]).toEqual({ n: 1 });
  });

  it('falls back to the rule\'s saved query when the body has none', async () => {
    const res = await analystAgent.post(`/api/rules/${rule.id}/preview`).send({});
    expect(res.status).toBe(200);
    expect(res.body.sampleRows).toEqual([{ id: program.id, name: program.name }]);
  });

  it('accepts a trailing comment and a trailing semicolon', async () => {
    expect((await preview('SELECT 1 AS a -- note')).body.sampleRows).toEqual([{ a: 1 }]);
    expect((await preview('SELECT 1 AS a;')).body.sampleRows).toEqual([{ a: 1 }]);
  });

  it.each(Object.keys(RULE_DEFS))('runs the seeded %s rule query', async (programName) => {
    // beforeEach already made a MIPS program; the seeded SQL looks programs up by name.
    const seeded = programName === program.name
      ? program
      : await createProgram({ name: programName, fullName: `${programName} program` });
    await pool.query(
      `INSERT INTO flagged_items (organization_id, patient_ref, program_id, title, criteria_matched, estimated_dollar_value, encounter_date)
       VALUES ($2, 'SYN-0001', $1, 'Test finding', 'criteria', 123.45, '2026-01-15')`,
      [seeded.id, seeded.organization_id]
    );

    const res = await preview(RULE_DEFS[programName].sqlQuery);

    expect(res.status).toBe(200);
    expect(res.body.sampleRows).toEqual([{
      patient_ref: 'SYN-0001',
      title: 'Test finding',
      criteria_matched: 'criteria',
      estimated_dollar_value: 123.45,
      encounter_date: '2026-01-15',
    }]);
  });

  it('rejects a query that fails validation with 400', async () => {
    const res = await preview('DROP TABLE users');
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/disallowed keyword: DROP/);
  });

  it('returns 404 for a rule that does not exist', async () => {
    const res = await analystAgent.post('/api/rules/999999/preview').send({ sqlQuery: 'SELECT 1' });
    expect(res.status).toBe(404);
  });
});

describe('rule preview: sandbox blocks the S1-S3 gaps', () => {
  let rule;
  beforeEach(async () => {
    rule = await createDraftRule(analystAgent);
  });
  const preview = (sqlQuery) => analystAgent.post(`/api/rules/${rule.id}/preview`).send({ sqlQuery });

  it('S1: an analyst cannot read password hashes', async () => {
    const res = await preview('SELECT email, password_hash FROM users ORDER BY id');

    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/permission denied for table users/);
    expect(JSON.stringify(res.body)).not.toContain('$2');
  });

  it('S2: preview runs read-only with a 5-second statement timeout', async () => {
    const res = await preview(
      "SELECT current_setting('statement_timeout') AS t, current_setting('transaction_read_only') AS ro"
    );

    expect(res.status).toBe(200);
    expect(res.body.sampleRows).toEqual([{ t: '5s', ro: 'on' }]);
  });

  it('S3: preview cannot read server files, even though the app itself connects as a superuser', async () => {
    const res = await preview("SELECT pg_read_file('PG_VERSION') AS contents");
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/permission denied for function pg_read_file/);

    // Locally (Postgres.app) and in CI the app role is a superuser, so the
    // same query on the app pool succeeds: the block above is the sandbox's doing.
    const { rows } = await pool.query('SELECT rolsuper FROM pg_roles WHERE rolname = current_user');
    if (rows[0].rolsuper) {
      const direct = await pool.query("SELECT pg_read_file('PG_VERSION') AS contents");
      expect(direct.rows[0].contents).toMatch(/^\d+/);
    }
  });
});

describe('rule preview: sandbox blocks other attacks', () => {
  let rule;
  beforeEach(async () => {
    rule = await createDraftRule(analystAgent);
  });
  const preview = (sqlQuery, agent = analystAgent) => agent.post(`/api/rules/${rule.id}/preview`).send({ sqlQuery });

  it('runs as the sandbox login, not the app role', async () => {
    const res = await preview(
      'SELECT session_user AS s, current_user AS c, (SELECT rolsuper FROM pg_roles WHERE rolname = session_user) AS su'
    );
    expect(res.status).toBe(200);
    expect(res.body.sampleRows).toEqual([{ s: SANDBOX_TEST_ROLE, c: SANDBOX_TEST_ROLE, su: false }]);
  });

  it.each(['login_attempts', 'session', 'rules', 'audit_events'])('cannot read %s', async (table) => {
    const res = await preview(`SELECT * FROM ${table}`);
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(new RegExp(`permission denied for table ${table}`));
  });

  it('cannot escape with set_config(role) + query_to_xml (the SET ROLE bypass)', async () => {
    const res = await preview(
      "SELECT set_config('role','none',true) AS r, query_to_xml('select password_hash from public.users',true,false,'') AS x"
    );
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/permission denied for table users/);
    expect(JSON.stringify(res.body)).not.toContain('$2');
  });

  it('cannot switch to the app role', async () => {
    const { rows } = await pool.query('SELECT current_user AS name');
    const res = await preview(`SELECT set_config('role', '${rows[0].name}', true) AS r`);
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/permission denied to set role/);
  });

  it('cannot move a sequence with setval', async () => {
    // 100000, far from the current id, so a successful setval would show.
    const res = await preview("SELECT setval('rules_id_seq', 100000)");
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/permission denied for sequence rules_id_seq/);

    // The API shows public ids only (D15), so compare the integer ids the
    // sequence hands out.
    const next = await createDraftRule(analystAgent);
    const { rows } = await pool.query(
      'SELECT public_id, id FROM rules WHERE public_id = ANY($1::uuid[])',
      [[rule.id, next.id]]
    );
    const internalId = Object.fromEntries(rows.map((r) => [r.public_id, r.id]));
    expect(internalId[next.id]).toBe(internalId[rule.id] + 1);
  });

  it.each([
    ['a close-paren that escapes a LIMIT wrapper', 'SELECT n FROM generate_series(1,500) n) x --'],
    ['a re-aliasing payload', 'SELECT 1 AS z) a) q) t0(j0, n0) CROSS JOIN (SELECT 1'],
  ])('rejects %s as a syntax error', async (_label, sql) => {
    const res = await preview(sql);
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/syntax error/);
  });

  it.each([
    ['one huge value', "SELECT repeat('x', 2000000) AS a"],
    ['50 medium rows', "SELECT repeat('x', 30000) AS a FROM generate_series(1, 50)"],
    ['a whole table packed into one row', 'SELECT json_agg(g) FROM generate_series(1, 400000) g'],
  ])('rejects a result over 1 MB: %s', async (_label, sql) => {
    const res = await preview(sql);
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/larger than 1 MB/);
  });

  it('stops a long query at the 5-second limit', async () => {
    const started = Date.now();
    const res = await preview('SELECT pg_sleep(10)');

    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/5-second time limit/);
    expect(Date.now() - started).toBeLessThan(8000);
  }, 15000);

  it('survives a query that kills its own connection', async () => {
    const res = await preview('SELECT pg_terminate_backend(pg_backend_pid())');
    expect(res.status).toBe(503);
    expect(res.body.error).toMatch(/unavailable/);

    const after = await preview('SELECT 1 AS ok');
    expect(after.status).toBe(200);
    expect(after.body.sampleRows).toEqual([{ ok: 1 }]);
  });

  it('survives one preview killing another user\'s running preview', async () => {
    const otherAgent = await loginAs(await createUser({ role: 'analyst' }));

    // .then() sends the request now; supertest otherwise waits until awaited.
    const victim = preview('SELECT pg_sleep(3) AS slept').then((res) => res);
    // DECLARE only plans the query; the sleep runs while the rows are fetched.
    const started = await waitFor(async () => {
      const { rows } = await pool.query(
        "SELECT 1 FROM pg_stat_activity WHERE usename = $1 AND state = 'active' AND query LIKE '%sandbox_fetch_json%'",
        [SANDBOX_TEST_ROLE]
      );
      return rows.length > 0;
    });
    expect(started).toBe(true);

    const killer = await preview(
      'SELECT count(pg_terminate_backend(pid)) AS killed FROM pg_stat_activity WHERE usename = current_user AND pid <> pg_backend_pid()',
      otherAgent
    );
    expect(killer.status).toBe(200);
    expect(Number(killer.body.sampleRows[0].killed)).toBeGreaterThanOrEqual(1);

    expect((await victim).status).toBe(503);
    expect((await preview('SELECT 1 AS ok')).status).toBe(200);
  }, 15000);

  it('does not leave an advisory lock behind that would block migrations', async () => {
    const MIGRATION_LOCK = '7241865325823964';
    const res = await preview(`SELECT pg_advisory_lock(${MIGRATION_LOCK}) AS l`);
    expect(res.status).toBe(200);

    // The destroyed backend exits asynchronously, so poll briefly.
    const client = await pool.connect();
    try {
      const free = await waitFor(async () => {
        const { rows } = await client.query(`SELECT pg_try_advisory_lock(${MIGRATION_LOCK}) AS got`);
        return rows[0].got;
      }, { timeoutMs: 2000 });
      expect(free).toBe(true);
      await client.query(`SELECT pg_advisory_unlock(${MIGRATION_LOCK})`);
    } finally {
      client.release();
    }

    expect(await runMigrations({ databaseUrl: testDbConfig(), silent: true })).toEqual([]);
  });

  it('leaves no sandbox connections open after previews', async () => {
    await preview('SELECT 1');
    await preview('SELECT 2');
    const closed = await waitFor(async () => {
      const { rows } = await pool.query('SELECT 1 FROM pg_stat_activity WHERE usename = $1', [SANDBOX_TEST_ROLE]);
      return rows.length === 0;
    }, { timeoutMs: 2000 });
    expect(closed).toBe(true);
  });
});
