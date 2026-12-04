// Integration tests for the rule lifecycle and rule preview. The KNOWN GAPS
// block asserts today's unsafe behaviour on purpose (docs/architecture.md
// §6.1); fix/rule-preview-sandbox flips those tests.

import { describe, it, expect, beforeEach, afterAll } from 'vitest';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { pool, resetDb, createUser, loginAs, createProgram } = require('../helpers/server.cjs');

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

afterAll(() => pool.end());

async function createDraftRule(agent, sqlQuery = 'SELECT id, name FROM programs') {
  const res = await agent.post('/api/rules').send({ programId: program.id, name: 'Test rule', sqlQuery });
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
      .send({ programId: program.id, name: 'Spoof', sqlQuery: 'SELECT 1', createdBy: 'Someone Else' });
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

    const { rows } = await pool.query('SELECT status FROM rules WHERE id = $1', [rule.id]);
    expect(rows[0].status).toBe('in_review');
  });

  it('lets an owner approve: the rule goes active and an immutable version is written', async () => {
    const rule = await createRuleInReview(analystAgent);

    const res = await ownerAgent.post(`/api/rules/${rule.id}/review`).send({ action: 'approved', notes: 'LGTM' });

    expect(res.status).toBe(201);
    expect(res.body.rule.status).toBe('active');
    expect(res.body.rule.version).toBe(2);
    expect(res.body.review.reviewer).toBe(owner.full_name);

    const { rows } = await pool.query('SELECT version, sql_query, finalized_by FROM rule_versions WHERE rule_id = $1', [rule.id]);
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

describe('rule preview', () => {
  it('runs a valid query and caps the result at 50 rows', async () => {
    const rule = await createDraftRule(analystAgent);
    const res = await analystAgent
      .post(`/api/rules/${rule.id}/preview`)
      .send({ sqlQuery: 'SELECT g AS n FROM generate_series(1, 500) AS g' });

    expect(res.status).toBe(200);
    expect(res.body.rowCount).toBe(50);
    expect(res.body.sampleRows[0]).toEqual({ n: 1 });
  });

  it('rejects a query that fails validation with 400', async () => {
    const rule = await createDraftRule(analystAgent);
    const res = await analystAgent.post(`/api/rules/${rule.id}/preview`).send({ sqlQuery: 'DROP TABLE users' });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/disallowed keyword: DROP/);
  });
});

describe('rule preview: KNOWN GAPS (fixed in fix/rule-preview-sandbox)', () => {
  it('S1: any analyst can read every user\'s password hash through preview', async () => {
    const rule = await createDraftRule(analystAgent);
    const res = await analystAgent
      .post(`/api/rules/${rule.id}/preview`)
      .send({ sqlQuery: 'SELECT email, password_hash FROM users ORDER BY id' });

    expect(res.status).toBe(200);
    const ownerRow = res.body.sampleRows.find((r) => r.email === owner.email);
    expect(ownerRow.password_hash).toMatch(/^\$2[aby]\$12\$/); // a real bcrypt hash
  });

  it('S2: preview runs with no statement timeout', async () => {
    const rule = await createDraftRule(analystAgent);
    const res = await analystAgent
      .post(`/api/rules/${rule.id}/preview`)
      .send({ sqlQuery: "SELECT current_setting('statement_timeout') AS t" });

    expect(res.status).toBe(200);
    expect(res.body.sampleRows).toEqual([{ t: '0' }]); // 0 = unlimited
  });

  it('S3: when the app connects as a superuser (Postgres.app default), preview can read server files', async (ctx) => {
    const { rows } = await pool.query('SELECT rolsuper FROM pg_roles WHERE rolname = current_user');
    if (!rows[0].rolsuper) ctx.skip(); // not exploitable for non-superuser roles

    const rule = await createDraftRule(analystAgent);
    const res = await analystAgent
      .post(`/api/rules/${rule.id}/preview`)
      // PG_VERSION is a harmless file in the Postgres data directory.
      .send({ sqlQuery: "SELECT pg_read_file('PG_VERSION') AS contents" });

    expect(res.status).toBe(200);
    expect(res.body.sampleRows[0].contents).toMatch(/^\d+/);
  });
});
