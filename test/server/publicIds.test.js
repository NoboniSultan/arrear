// Integer ids never leave the server (D15). Every row the API names is named
// by its random public id, in URLs, bodies and responses alike.
//
// Covered here:
//   - a meta-test: every registered route is called successfully, and no
//     response anywhere holds an integer id, a non-UUID id, or an
//     organization id. A route added without a case here fails the test;
//   - each kind of row the API returns carries every column of its table
//     (nothing was dropped by the explicit column lists), and each id in it
//     names the right row;
//   - the item page's previous/next ids step through the organization's own
//     items in order, skipping other organizations' items.
//
// Other files cover the rest: orgScopedReads.test.js (another organization's
// public id is a 404, integer ids are a 404, id validation), orgData.test.js
// (programId in a body), migrations.test.js (migration 005).

import { describe, it, expect, beforeAll, beforeEach, afterEach, afterAll, vi } from 'vitest';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const {
  app,
  pool,
  request,
  resetDb,
  createUser,
  createOrganization,
  loginAs,
  CSRF_HEADERS,
} = require('../helpers/server.cjs');
const { assertTestDatabaseName } = require('../helpers/testDb.cjs');
const { registeredRoutes } = require('../helpers/routes.cjs');
const { endDefaultSandbox } = require('../../server/services/sqlSandbox.js');
const ollamaService = require('../../server/services/ollamaService.js');

// A version 4 UUID in the canonical lower-case form Postgres prints.
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
// A key that names a row: `id`, `program_id`, `flaggedItemId`, `prevId`...
const ID_KEY = /^(id|.+_id|.+Id)$/;
const ORGANIZATION_KEY = /organization_?id/i;

const DATA_TABLES = [
  'programs', 'rule_set_changes', 'rules', 'rule_versions', 'rule_reviews', 'flagged_items',
  'criteria_checklist', 'audit_events', 'review_log', 'internal_notes', 'recovery_summary',
];

const today = new Date();
const THIS_MONTH = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}`;

async function insert(table, row) {
  const columns = Object.keys(row);
  const params = columns.map((_, i) => `$${i + 1}`);
  const { rows } = await pool.query(
    `INSERT INTO ${table} (${columns.join(', ')}) VALUES (${params.join(', ')}) RETURNING *`,
    Object.values(row)
  );
  return rows[0];
}

const daysAgo = (n) => new Date(Date.now() - n * 86400000);

let orgA;
let orgB;
let analystA;
let ownerA;
let agentA;
let ownerAgentA;
// The fixture: rows as inserted, so each has both `id` (internal) and
// `public_id` (what the API shows).
let fx;

// Every kind of row the API returns, for org A, plus a program and items for
// org B. Items are inserted alternately (B, A, B, A, ...) so the two
// organizations' integer ids and creation times interleave. A's items are
// deliberately not inserted oldest first, so creation order and id order
// differ. Two of A's items share a creation time, and their public ids sort
// the opposite way to their integer ids, so a tie broken by anything but the
// integer id gives a different order.
async function seed() {
  const programB = await insert('programs', { organization_id: orgB.id, name: 'B-PROG', full_name: 'B program', status: 'active' });
  const program = await insert('programs', { organization_id: orgA.id, name: 'A-PROG', full_name: 'A program', status: 'active' });
  const change = await insert('rule_set_changes', {
    organization_id: orgA.id, program_id: program.id, version: 'v1', change_date: today, description: 'A change',
  });
  const ruleInReview = await insert('rules', {
    organization_id: orgA.id, program_id: program.id, name: 'In review', sql_query: 'SELECT 1', status: 'in_review',
  });
  const ruleDraft = await insert('rules', {
    organization_id: orgA.id, program_id: program.id, name: 'Draft', sql_query: 'SELECT 1', status: 'draft',
  });
  const version = await insert('rule_versions', {
    organization_id: orgA.id, rule_id: ruleInReview.id, version: 1, sql_query: 'SELECT 1', change_notes: 'first',
  });
  const review = await insert('rule_reviews', { rule_id: ruleInReview.id, reviewer: 'R', action: 'requested_changes', notes: 'n' });

  const tie = daysAgo(20);
  const TIE_FIRST = 'ffffffff-ffff-4fff-bfff-ffffffffffff'; // lower integer id
  const TIE_SECOND = '00000000-0000-4000-8000-000000000001'; // higher integer id
  const plan = [
    ['B', daysAgo(45)], ['A', daysAgo(30)], ['B', daysAgo(25)], ['A', tie, TIE_FIRST],
    ['B', daysAgo(15)], ['A', daysAgo(2)], ['B', daysAgo(5)], ['A', daysAgo(40)],
    ['B', daysAgo(1)], ['A', tie, TIE_SECOND],
  ];
  const items = [];
  const itemsB = [];
  for (const [org, createdAt, publicId] of plan) {
    const isA = org === 'A';
    const item = await insert('flagged_items', {
      ...(publicId ? { public_id: publicId } : {}),
      organization_id: isA ? orgA.id : orgB.id,
      program_id: isA ? program.id : programB.id,
      rule_id: isA ? ruleInReview.id : null,
      rule_version: isA ? 1 : null,
      patient_ref: `${org}-PT-${items.length + itemsB.length + 1}`,
      title: `${org} finding`,
      estimated_dollar_value: 100,
      status: 'new',
      submit_by_date: daysAgo(-30),
      created_at: createdAt,
    });
    (isA ? items : itemsB).push(item);
  }
  const item = items[1];
  const criterion = await insert('criteria_checklist', { organization_id: orgA.id, flagged_item_id: item.id, criterion: 'c' });
  await insert('audit_events', { organization_id: orgA.id, flagged_item_id: item.id, event_type: 'detected', description: 'd' });
  const logEntry = await insert('review_log', { flagged_item_id: item.id, reviewer: 'R', action: 'reviewed' });
  const note = await insert('internal_notes', { organization_id: orgA.id, flagged_item_id: item.id, author: 'N', note: 'note' });
  await insert('recovery_summary', { program_id: program.id, period: THIS_MONTH, total_recovered: 10 });

  return { program, programB, change, ruleInReview, ruleDraft, version, review, items, itemsB, item, criterion, logEntry, note };
}

beforeAll(async () => {
  await resetDb();
  orgA = await createOrganization({ slug: 'org-a' });
  orgB = await createOrganization({ slug: 'org-b' });
  analystA = await createUser({ role: 'analyst', organization: orgA });
  ownerA = await createUser({ role: 'owner', organization: orgA });
  agentA = await loginAs(analystA);
  ownerAgentA = await loginAs(ownerA);
}, 120_000);

beforeEach(async () => {
  const { rows } = await pool.query('SELECT current_database() AS name');
  assertTestDatabaseName(rows[0].name);
  await pool.query(`TRUNCATE ${DATA_TABLES.join(', ')} RESTART IDENTITY CASCADE`);
  fx = await seed();
});

afterEach(() => {
  vi.restoreAllMocks();
});

afterAll(async () => {
  await endDefaultSandbox();
  await pool.end();
});

// Every key that names a row, anywhere in a response body.
function idFields(value, path = '$', out = []) {
  if (Array.isArray(value)) {
    value.forEach((v, i) => idFields(v, `${path}[${i}]`, out));
  } else if (value && typeof value === 'object') {
    for (const [key, v] of Object.entries(value)) {
      if (ID_KEY.test(key)) out.push({ path: `${path}.${key}`, key, value: v });
      idFields(v, `${path}.${key}`, out);
    }
  }
  return out;
}

function allKeys(value, out = new Set()) {
  if (Array.isArray(value)) value.forEach((v) => allKeys(v, out));
  else if (value && typeof value === 'object') {
    for (const [key, v] of Object.entries(value)) {
      out.add(key);
      allKeys(v, out);
    }
  }
  return out;
}

function expectOnlyPublicIds(body) {
  expect([...allKeys(body)].filter((k) => ORGANIZATION_KEY.test(k)), 'organization ids in the response').toEqual([]);
  const bad = idFields(body).filter(({ value }) => value !== null && !(typeof value === 'string' && UUID_V4.test(value)));
  expect(bad, 'ids that are not public ids').toEqual([]);
}

// One successful call per registered route. Each must answer 2xx, so the
// check below sees a real body, not an error.
const ROUTE_CALLS = {
  'GET /api/health': () => request(app).get('/api/health'),
  'POST /api/auth/login': () =>
    request(app).post('/api/auth/login').set(CSRF_HEADERS).send({ email: analystA.email, password: analystA.password }),
  'POST /api/auth/logout': async () => (await loginAs(analystA)).post('/api/auth/logout'),
  'GET /api/auth/me': () => agentA.get('/api/auth/me'),
  'GET /api/flagged-items': () => agentA.get('/api/flagged-items'),
  'GET /api/flagged-items/:id': () => agentA.get(`/api/flagged-items/${fx.item.public_id}`),
  'POST /api/flagged-items/:id/review': () =>
    agentA.post(`/api/flagged-items/${fx.item.public_id}/review`).send({ action: 'reviewed', notes: 'ok' }),
  'POST /api/flagged-items/:id/notes': () =>
    agentA.post(`/api/flagged-items/${fx.item.public_id}/notes`).send({ note: 'checked' }),
  'GET /api/audit-log': () => agentA.get('/api/audit-log'),
  'GET /api/programs': () => agentA.get('/api/programs'),
  'POST /api/programs': () => agentA.post('/api/programs').send({ name: 'NEW', fullName: 'New program' }),
  'PATCH /api/programs/:id': () => agentA.patch(`/api/programs/${fx.program.public_id}`).send({ status: 'paused' }),
  'GET /api/summary': () => agentA.get('/api/summary'),
  'POST /api/reports/generate/:flaggedItemId': () => {
    // The local LLM isn't running in tests; the response shape is what matters.
    vi.spyOn(ollamaService, 'generateText').mockResolvedValue('Report text');
    return agentA.post(`/api/reports/generate/${fx.item.public_id}`).send({});
  },
  'GET /api/rules': () => agentA.get('/api/rules').query({ program_id: fx.program.public_id }),
  'GET /api/rules/:id': () => agentA.get(`/api/rules/${fx.ruleInReview.public_id}`),
  'POST /api/rules': () =>
    agentA.post('/api/rules').send({ programId: fx.program.public_id, name: 'R', sqlQuery: 'SELECT 1' }),
  'PUT /api/rules/:id': () => agentA.put(`/api/rules/${fx.ruleDraft.public_id}`).send({ name: 'Renamed' }),
  'POST /api/rules/:id/submit-for-review': () => agentA.post(`/api/rules/${fx.ruleDraft.public_id}/submit-for-review`),
  'POST /api/rules/:id/review': () =>
    ownerAgentA.post(`/api/rules/${fx.ruleInReview.public_id}/review`).send({ action: 'approved' }),
  'POST /api/rules/:id/archive': () => agentA.post(`/api/rules/${fx.ruleDraft.public_id}/archive`),
};

const NOT_CALLED = {
  // Its rows are whatever the analyst's own SQL selects from the sandbox
  // (which may well be `id`), not rows the API names. Under the D13 interim
  // rule it runs only when every readable row is the caller's organization's.
  'POST /api/rules/:id/preview': 'returns the analyst\'s own query results (D13, D15)',
};

describe('no response holds an integer id or an organization id', () => {
  it('every registered route has a case', () => {
    const routes = registeredRoutes();
    const known = [...Object.keys(ROUTE_CALLS), ...Object.keys(NOT_CALLED)];
    expect(routes.length).toBeGreaterThan(15);
    expect(routes.filter((r) => !known.includes(r)), 'routes without a case').toEqual([]);
    expect(known.filter((r) => !routes.includes(r)), 'cases for routes that no longer exist').toEqual([]);
  });

  it.each(Object.keys(ROUTE_CALLS))('%s', async (route) => {
    const res = await ROUTE_CALLS[route]();
    expect(res.status, JSON.stringify(res.body)).toBeGreaterThanOrEqual(200);
    expect(res.status, JSON.stringify(res.body)).toBeLessThan(300);
    expectOnlyPublicIds(res.body);
  });

  it('is not vacuous: the responses name rows through every kind of id field', async () => {
    const fields = [];
    for (const route of Object.keys(ROUTE_CALLS)) {
      fields.push(...idFields((await ROUTE_CALLS[route]()).body));
    }
    const keys = new Set(fields.map((f) => f.key));
    for (const key of ['id', 'program_id', 'rule_id', 'flagged_item_id', 'programId', 'flaggedItemId', 'prevId', 'nextId']) {
      expect(keys.has(key), key).toBe(true);
    }
    expect(fields.filter((f) => typeof f.value === 'string').length).toBeGreaterThan(40);
  });

  it('the check itself catches an integer id, a stray organization id and a non-UUID id', () => {
    for (const body of [
      { id: 1 },
      { items: [{ id: fx.item.public_id, program_id: 3 }] },
      { nested: { organization_id: fx.item.public_id } },
      { organizationId: null },
      { prevId: '12' },
      { flaggedItemId: fx.item.public_id.toUpperCase() },
    ]) {
      expect(() => expectOnlyPublicIds(body), JSON.stringify(body)).toThrow();
    }
    expect(() => expectOnlyPublicIds({ id: fx.item.public_id, rule_id: null, rule_version: 1 })).not.toThrow();
  });
});

// Which table each foreign id names.
const PARENT_TABLE = { program_id: 'programs', rule_id: 'rules', flagged_item_id: 'flagged_items' };

describe('each kind of row comes back whole, under its public id', () => {
  const SAMPLES = {
    flagged_items: async () => (await agentA.get(`/api/flagged-items/${fx.item.public_id}`)).body,
    criteria_checklist: async () => (await agentA.get(`/api/flagged-items/${fx.item.public_id}`)).body.criteriaChecklist[0],
    internal_notes: async () => (await agentA.get(`/api/flagged-items/${fx.item.public_id}`)).body.internalNotes[0],
    review_log: async () =>
      (await agentA.post(`/api/flagged-items/${fx.item.public_id}/review`).send({ action: 'needs_info', notes: 'n' })).body.log,
    programs: async () => (await agentA.get('/api/programs')).body[0],
    rule_set_changes: async () => (await agentA.get('/api/programs')).body[0].changelog[0],
    rules: async () => (await agentA.get(`/api/rules/${fx.ruleInReview.public_id}`)).body,
    rule_versions: async () => (await agentA.get(`/api/rules/${fx.ruleInReview.public_id}`)).body.versions[0],
    rule_reviews: async () => (await agentA.get(`/api/rules/${fx.ruleInReview.public_id}`)).body.reviews[0],
  };

  it('covers every table that has a public id', async () => {
    const { rows } = await pool.query(
      `SELECT table_name FROM information_schema.columns
        WHERE table_schema = 'public' AND column_name = 'public_id' ORDER BY table_name`
    );
    expect(rows.map((r) => r.table_name)).toEqual(Object.keys(SAMPLES).sort());
  });

  it.each(Object.keys(SAMPLES))('%s', async (table) => {
    const sample = await SAMPLES[table]();
    expect(sample).toBeTruthy();

    // Every column of the table except the two the API never shows.
    const { rows: columns } = await pool.query(
      `SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = $1`,
      [table]
    );
    const expected = columns.map((c) => c.column_name).filter((c) => c !== 'organization_id' && c !== 'public_id');
    expect(expected).toContain('id');
    expect(expected.filter((c) => !(c in sample)), `columns of ${table} missing from the response`).toEqual([]);

    // `id` is this row's public id...
    const { rows: own } = await pool.query(`SELECT 1 FROM ${table} WHERE public_id = $1`, [sample.id]);
    expect(own, `${table}.id`).toHaveLength(1);
    // ...and each foreign id is the public id of the row it points at.
    for (const [key, parent] of Object.entries(PARENT_TABLE).filter(([key]) => expected.includes(key))) {
      const { rows } = await pool.query(
        `SELECT p.public_id FROM ${table} t JOIN ${parent} p ON p.id = t.${key} WHERE t.public_id = $1`,
        [sample.id]
      );
      expect(sample[key], `${table}.${key}`).toBe(rows[0]?.public_id ?? null);
    }
  });
});

describe('previous and next on the item page', () => {
  it('step through the organization\'s own items, oldest first, never reaching another organization\'s', async () => {
    // A's items oldest first; the two that share a time go by integer id.
    const byAge = [...fx.items].sort((x, y) => x.created_at - y.created_at || x.id - y.id);
    const expected = byAge.map((i) => i.public_id);
    // The fixture is built so that neither id order nor public id order gives this.
    expect(expected).not.toEqual([...fx.items].sort((x, y) => x.id - y.id).map((i) => i.public_id));
    expect(expected).not.toEqual(
      [...fx.items].sort((x, y) => x.created_at - y.created_at || (x.public_id < y.public_id ? -1 : 1)).map((i) => i.public_id)
    );
    const first = await agentA.get(`/api/flagged-items/${expected[0]}`);
    expect(first.body.prevId).toBeNull();

    const visited = [];
    let res = first;
    while (res) {
      expect(res.status).toBe(200);
      visited.push({ id: res.body.id, position: res.body.position, totalCount: res.body.totalCount });
      res = res.body.nextId ? await agentA.get(`/api/flagged-items/${res.body.nextId}`) : null;
    }
    expect(visited).toEqual(expected.map((id, i) => ({ id, position: i + 1, totalCount: expected.length })));

    const last = await agentA.get(`/api/flagged-items/${expected[expected.length - 1]}`);
    expect(last.body.nextId).toBeNull();
    // And back again.
    const middle = await agentA.get(`/api/flagged-items/${expected[2]}`);
    expect(middle.body.prevId).toBe(expected[1]);
    expect(middle.body.nextId).toBe(expected[3]);
  });

  it('an organization with one item has no neighbours', async () => {
    const solo = await createOrganization({ slug: 'org-solo' });
    const user = await createUser({ organization: solo });
    const agent = await loginAs(user);
    const program = await insert('programs', { organization_id: solo.id, name: 'S', full_name: 'S' });
    const item = await insert('flagged_items', { organization_id: solo.id, program_id: program.id, patient_ref: 'S-1' });

    const res = await agent.get(`/api/flagged-items/${item.public_id}`);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ position: 1, totalCount: 1, prevId: null, nextId: null });
  });
});
