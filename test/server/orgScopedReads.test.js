// Every read is scoped to the session's organization (D14). Two organizations
// hold the same shape of data. Everything org B owns carries the marker
// "ORG-B" and amounts that start with 7, so a leak shows up either as the
// marker in a response or as a wrong total.
//
// Covered here:
//   - every list and summary endpoint, logged in as A, returns exactly A's
//     values (counts, sums, positions) and never B's marker;
//   - every route that takes an id answers B's id exactly like a missing id
//     (same status, same body) and changes nothing;
//   - a meta-test that fails if a route is added without a case below;
//   - every model function refuses anything but a real Scope, and the
//     by-id updates and inserts refuse another organization's id on their own;
//   - id and filter validation.
//
// Rows are inserted directly, so the fixture has both ids: `id` (internal,
// for inserts) and `public_id` (what the API takes and returns, D15).

import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const {
  pool,
  resetDb,
  createUser,
  createOrganization,
  loginAs,
} = require('../helpers/server.cjs');
const { assertTestDatabaseName } = require('../helpers/testDb.cjs');
const { registeredRoutes } = require('../helpers/routes.cjs');
const { endDefaultSandbox } = require('../../server/services/sqlSandbox.js');
const { scopeFor, scopeOf, organizationIdOf } = require('../../server/models/scope.js');
const { MAX_PAGE_SIZE } = require('../../server/controllers/flaggedItemsController.js');

const MODELS = {
  flaggedItem: require('../../server/models/flaggedItem.js'),
  internalNote: require('../../server/models/internalNote.js'),
  program: require('../../server/models/program.js'),
  reviewLog: require('../../server/models/reviewLog.js'),
  rule: require('../../server/models/rule.js'),
  ruleReview: require('../../server/models/ruleReview.js'),
  ruleVersion: require('../../server/models/ruleVersion.js'),
};

const MISSING_ID = '00000000-0000-4000-8000-000000000000';

// Tables whose rows a request could create or change. A refused request must
// leave every one of them exactly as it was.
const DATA_TABLES = [
  'programs', 'rule_set_changes', 'rules', 'rule_versions', 'rule_reviews', 'flagged_items',
  'criteria_checklist', 'audit_events', 'review_log', 'internal_notes', 'recovery_summary',
];

function monthLabel(date) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`;
}

const today = new Date();
const quarterStartMonth = Math.floor(today.getMonth() / 3) * 3;
const THIS_MONTH = monthLabel(today);
const PRIOR_QUARTER_MONTH = monthLabel(new Date(today.getFullYear(), quarterStartMonth - 3, 1));

async function insert(table, row) {
  const columns = Object.keys(row);
  const params = columns.map((_, i) => `$${i + 1}`);
  const { rows } = await pool.query(
    `INSERT INTO ${table} (${columns.join(', ')}) VALUES (${params.join(', ')}) RETURNING *`,
    Object.values(row)
  );
  return rows[0];
}

// One organization's data. `amounts` makes each organization's totals
// distinct; `ageDays` places its items in time (B's are older, so an unscoped
// "item 1 of N" or "oldest unworked" would pick B's).
async function seedOrg(org, tag, { value, recovered, priorRecovered, ageDays, deadlineDays }) {
  const o = org.id;
  const program = await insert('programs', {
    organization_id: o, name: `${tag}-PROG`, full_name: `${tag} program`, description: `${tag} description`, status: 'active',
  });
  await insert('rule_set_changes', {
    organization_id: o, program_id: program.id, version: `${tag}-v1`, change_date: today, description: `${tag} change`,
  });
  const rule = await insert('rules', {
    organization_id: o, program_id: program.id, name: `${tag} rule`, description: `${tag} rule description`,
    sql_query: 'SELECT 1', status: 'in_review', created_by: `${tag} author`,
  });
  await insert('rule_versions', {
    organization_id: o, rule_id: rule.id, version: 1, sql_query: 'SELECT 1', change_notes: `${tag} notes`, finalized_by: `${tag} finalizer`,
  });
  await insert('rule_reviews', { rule_id: rule.id, reviewer: `${tag} reviewer`, action: 'requested_changes', notes: `${tag} review` });

  const item = await pool.query(
    `INSERT INTO flagged_items (organization_id, program_id, rule_id, patient_ref, title, criteria_matched, estimated_dollar_value,
                                status, assignee, submit_by_date, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, 'reviewed', $8, current_date + $9::int, now() - make_interval(days => $10))
     RETURNING *`,
    [o, program.id, rule.id, `${tag}-PT-1`, `${tag} finding`, `${tag} criteria`, value, `${tag} assignee`, deadlineDays, ageDays]
  ).then((r) => r.rows[0]);
  const submitted = await pool.query(
    `INSERT INTO flagged_items (organization_id, program_id, patient_ref, title, estimated_dollar_value, status, created_at)
     VALUES ($1, $2, $3, $4, $5, 'submitted', now() - make_interval(days => $6)) RETURNING *`,
    [o, program.id, `${tag}-PT-2`, `${tag} submitted finding`, value * 10, ageDays - 1]
  ).then((r) => r.rows[0]);

  await insert('criteria_checklist', { organization_id: o, flagged_item_id: item.id, criterion: `${tag} criterion` });
  await insert('audit_events', {
    organization_id: o, flagged_item_id: item.id, event_type: 'detected', description: `${tag} detected`, actor: `${tag} system`,
  });
  await insert('review_log', { flagged_item_id: item.id, reviewer: `${tag} reviewer`, action: 'reviewed' });
  await insert('internal_notes', { organization_id: o, flagged_item_id: item.id, author: `${tag} author`, note: `${tag} note` });
  await insert('recovery_summary', { program_id: program.id, period: THIS_MONTH, total_recovered: recovered });
  await insert('recovery_summary', { program_id: program.id, period: PRIOR_QUARTER_MONTH, total_recovered: priorRecovered });

  return { program, rule, item, submitted };
}

async function snapshot() {
  const out = {};
  for (const table of DATA_TABLES) {
    const { rows } = await pool.query(`SELECT to_jsonb(t) AS row FROM ${table} t ORDER BY id`);
    out[table] = rows.map((r) => r.row);
  }
  return out;
}

// Public ids are random hex (D15), so one could contain "7777" by chance (a
// few runs in a thousand). They are blanked out before looking for B's amounts.
const UUID_ANYWHERE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;

function expectNoLeak(body) {
  const text = JSON.stringify(body).replace(UUID_ANYWHERE, '<id>');
  expect(text).not.toContain('ORG-B');
  expect(text).not.toContain('7777');
}

describe('expectNoLeak', () => {
  it('ignores "7777" inside a public id but still catches B\'s amounts', () => {
    expect(() => expectNoLeak({ id: '77770000-7777-4777-b777-777777777777' })).not.toThrow();
    expect(() => expectNoLeak({ id: '77770000-7777-4777-b777-777777777777', total: 7777 })).toThrow();
    expect(() => expectNoLeak({ openValue: 7777.77 })).toThrow();
  });
});

let orgA;
let orgB;
let a;
let b;
let analystA;
let ownerA;
let analystB;
let agentA;
let ownerAgentA;

// Users, organizations and sessions are made once (hashing passwords is
// slow); only the data tables are emptied and reseeded before each test.
beforeAll(async () => {
  await resetDb();
  orgA = await createOrganization({ slug: 'org-a' });
  orgB = await createOrganization({ slug: 'org-b' });
  analystA = await createUser({ role: 'analyst', organization: orgA });
  ownerA = await createUser({ role: 'owner', organization: orgA });
  analystB = await createUser({ role: 'analyst', organization: orgB });
  agentA = await loginAs(analystA);
  ownerAgentA = await loginAs(ownerA);
}, 120_000);

beforeEach(async () => {
  const { rows } = await pool.query('SELECT current_database() AS name');
  assertTestDatabaseName(rows[0].name);
  await pool.query(`TRUNCATE ${DATA_TABLES.join(', ')} RESTART IDENTITY CASCADE`);
  // B first, so B's ids are lower and B's items older: an unscoped query
  // that picks "the first" or "the oldest" row picks B's.
  b = await seedOrg(orgB, 'ORG-B', { value: 7777.77, recovered: 77777.7, priorRecovered: 7777, ageDays: 20, deadlineDays: 3 });
  a = await seedOrg(orgA, 'ORG-A', { value: 100, recovered: 1000, priorRecovered: 500, ageDays: 10, deadlineDays: 30 });
});

afterAll(async () => {
  await endDefaultSandbox();
  await pool.end();
});

describe('the fixture is not vacuous', () => {
  it('org B sees its own data through the same endpoints', async () => {
    const agentB = await loginAs(analystB);
    const list = await agentB.get('/api/flagged-items');
    expect(list.status).toBe(200);
    expect(list.body.total).toBe(2);
    expect(list.body.openValue).toBe(7777.77);
    expect(JSON.stringify(list.body)).toContain('ORG-B');
    const item = await agentB.get(`/api/flagged-items/${b.item.public_id}`);
    expect(item.status).toBe(200);
    expect(item.body.title).toBe('ORG-B finding');
  });
});

describe('lists and summaries show only the session organization', () => {
  it('GET /api/flagged-items', async () => {
    const res = await agentA.get('/api/flagged-items');
    expect(res.status).toBe(200);
    expect(res.body.total).toBe(2);
    expect(res.body.openCount).toBe(1);
    expect(res.body.openValue).toBe(100);
    expect(res.body.items.map((i) => i.id).sort()).toEqual([a.item.public_id, a.submitted.public_id].sort());
    expectNoLeak(res.body);
  });

  it('GET /api/flagged-items filters cannot reach another organization', async () => {
    for (const query of [
      { program: 'ORG-B-PROG' },
      { assignee: 'ORG-B assignee' },
      { minValue: '7000' },
      { deadlineDays: '5' },
      { days: '15', status: 'reviewed,submitted', program: 'ORG-B-PROG' },
    ]) {
      const res = await agentA.get('/api/flagged-items').query(query);
      expect(res.status, JSON.stringify(query)).toBe(200);
      expect(res.body.total, JSON.stringify(query)).toBe(0);
      expect(res.body.items).toEqual([]);
    }
  });

  it('GET /api/flagged-items/:id counts position within the organization', async () => {
    const res = await agentA.get(`/api/flagged-items/${a.item.public_id}`);
    expect(res.status).toBe(200);
    expect(res.body.position).toBe(1);
    expect(res.body.totalCount).toBe(2);
    expect(res.body.criteriaChecklist.map((c) => c.criterion)).toEqual(['ORG-A criterion']);
    expect(res.body.internalNotes.map((n) => n.note)).toEqual(['ORG-A note']);
    expect(res.body.auditTrail.filter((e) => !e.pending).map((e) => e.description).sort()).toEqual(
      ['Note added by ORG-A author', 'ORG-A detected', 'Reviewed by ORG-A reviewer'].sort()
    );
    expectNoLeak(res.body);
  });

  it('GET /api/audit-log', async () => {
    const res = await agentA.get('/api/audit-log');
    expect(res.status).toBe(200);
    expect(res.body).toHaveLength(3);
    expect(res.body.every((e) => e.flagged_item_id === a.item.public_id)).toBe(true);
    expect(res.body.map((e) => e.source).sort()).toEqual(['detection', 'note', 'review']);
    expectNoLeak(res.body);
  });

  it('GET /api/programs', async () => {
    const res = await agentA.get('/api/programs');
    expect(res.status).toBe(200);
    expect(res.body).toHaveLength(1);
    const [program] = res.body;
    expect(program.id).toBe(a.program.public_id);
    expect(program.recoveredThisQuarter).toBe(1000);
    // A's items are 9-10 days old, so early in a quarter they belong to the
    // previous one: count what the database says is this quarter's.
    const { rows } = await pool.query(
      `SELECT count(*)::int AS n FROM flagged_items
        WHERE organization_id = $1 AND created_at >= date_trunc('quarter', now())`,
      [orgA.id]
    );
    expect(program.flagsThisQuarter).toBe(rows[0].n);
    expect(program.changelog.map((c) => c.description)).toEqual(['ORG-A change']);
    expectNoLeak(res.body);
  });

  it('GET /api/summary', async () => {
    const res = await agentA.get('/api/summary');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      activeProgramCount: 1,
      totalProgramCount: 1,
      flaggedItemsOpen: { total: 1, new: 0, reviewed: 1 },
      recoveredPeriodToDate: { total: 1000, pctChangeVsPrior: 100, itemsSubmittedTotal: 1 },
      awaitingSubmission: { total: 100, itemsReviewedCount: 1 },
      monthlyTrend: [
        { period: PRIOR_QUARTER_MONTH, totalRecovered: 500 },
        { period: THIS_MONTH, totalRecovered: 1000 },
      ],
      recoveredByProgram: [{ programId: a.program.public_id, name: 'ORG-A-PROG', fullName: 'ORG-A program', totalRecovered: 1000 }],
    });
    // A's deadline is 30 days out, B's 3.
    expect(res.body.awaitingSubmission.nearestDeadlineDays).toBeGreaterThan(20);
    expect(res.body.oldestUnworkedFlags.map((f) => f.id)).toEqual([a.item.public_id]);
    expectNoLeak(res.body);
  });

  it('GET /api/rules, with and without another organization\'s program_id', async () => {
    const all = await agentA.get('/api/rules');
    expect(all.status).toBe(200);
    expect(all.body.map((r) => r.id)).toEqual([a.rule.public_id]);
    expectNoLeak(all.body);

    const filtered = await agentA.get('/api/rules').query({ program_id: String(b.program.public_id) });
    expect(filtered.status).toBe(200);
    expect(filtered.body).toEqual([]);

    const byStatus = await agentA.get('/api/rules').query({ status: 'in_review' });
    expect(byStatus.status).toBe(200);
    expect(byStatus.body.map((r) => r.id)).toEqual([a.rule.public_id]);
  });

  it('GET /api/rules/:id shows only the organization\'s versions and reviews', async () => {
    const res = await agentA.get(`/api/rules/${a.rule.public_id}`);
    expect(res.status).toBe(200);
    expect(res.body.versions.map((v) => v.change_notes)).toEqual(['ORG-A notes']);
    expect(res.body.reviews.map((r) => r.notes)).toEqual(['ORG-A review']);
    expectNoLeak(res.body);
  });
});

// One case per registered route. `request(agents)` sends the request with
// org B's id (or B's data); `missing(agents)` sends the same request with an id
// that exists nowhere. Both must give the same answer and change nothing.
const CROSS_ORG = {
  'GET /api/flagged-items/:id': {
    request: () => agentA.get(`/api/flagged-items/${b.item.public_id}`),
    missing: () => agentA.get(`/api/flagged-items/${MISSING_ID}`),
  },
  'POST /api/flagged-items/:id/review': {
    request: () => agentA.post(`/api/flagged-items/${b.item.public_id}/review`).send({ action: 'submitted', notes: 'x' }),
    missing: () => agentA.post(`/api/flagged-items/${MISSING_ID}/review`).send({ action: 'submitted', notes: 'x' }),
  },
  'POST /api/flagged-items/:id/notes': {
    request: () => agentA.post(`/api/flagged-items/${b.item.public_id}/notes`).send({ note: 'x' }),
    missing: () => agentA.post(`/api/flagged-items/${MISSING_ID}/notes`).send({ note: 'x' }),
  },
  'PATCH /api/programs/:id': {
    request: () => agentA.patch(`/api/programs/${b.program.public_id}`).send({ status: 'paused' }),
    missing: () => agentA.patch(`/api/programs/${MISSING_ID}`).send({ status: 'paused' }),
  },
  'POST /api/reports/generate/:flaggedItemId': {
    request: () => agentA.post(`/api/reports/generate/${b.item.public_id}`).send({}),
    missing: () => agentA.post(`/api/reports/generate/${MISSING_ID}`).send({}),
  },
  'GET /api/rules/:id': {
    request: () => agentA.get(`/api/rules/${b.rule.public_id}`),
    missing: () => agentA.get(`/api/rules/${MISSING_ID}`),
  },
  'PUT /api/rules/:id': {
    request: () => agentA.put(`/api/rules/${b.rule.public_id}`).send({ name: 'renamed' }),
    missing: () => agentA.put(`/api/rules/${MISSING_ID}`).send({ name: 'renamed' }),
  },
  'POST /api/rules/:id/preview': {
    request: () => agentA.post(`/api/rules/${b.rule.public_id}/preview`).send({}),
    missing: () => agentA.post(`/api/rules/${MISSING_ID}/preview`).send({}),
  },
  'POST /api/rules/:id/submit-for-review': {
    request: () => agentA.post(`/api/rules/${b.rule.public_id}/submit-for-review`).send({}),
    missing: () => agentA.post(`/api/rules/${MISSING_ID}/submit-for-review`).send({}),
  },
  'POST /api/rules/:id/review': {
    request: () => ownerAgentA.post(`/api/rules/${b.rule.public_id}/review`).send({ action: 'approved' }),
    missing: () => ownerAgentA.post(`/api/rules/${MISSING_ID}/review`).send({ action: 'approved' }),
  },
  'POST /api/rules/:id/archive': {
    request: () => agentA.post(`/api/rules/${b.rule.public_id}/archive`).send({}),
    missing: () => agentA.post(`/api/rules/${MISSING_ID}/archive`).send({}),
  },
  // Creating a rule in B's program answers like a missing program (400).
  'POST /api/rules': {
    request: () => agentA.post('/api/rules').send({ programId: b.program.public_id, name: 'R', sqlQuery: 'SELECT 1' }),
    missing: () => agentA.post('/api/rules').send({ programId: MISSING_ID, name: 'R', sqlQuery: 'SELECT 1' }),
    status: 400,
  },
};

// Routes covered by the list tests above, or with nothing to scope.
const COVERED_ELSEWHERE = {
  'GET /api/health': 'public, reads nothing',
  'POST /api/auth/login': 'opens the oldest active membership (organizations.test.js)',
  'POST /api/auth/logout': 'reads nothing',
  'GET /api/auth/me': 'returns the session itself (organizations.test.js)',
  'GET /api/flagged-items': 'list test above',
  'GET /api/programs': 'list test above',
  'POST /api/programs': 'creates in the session organization (orgData.test.js); see the test below',
  'GET /api/rules': 'list test above',
  'GET /api/summary': 'summary test above',
  'GET /api/audit-log': 'audit log test above',
};

describe('another organization\'s ids answer exactly like missing ones', () => {
  it('every registered route has a cross-organization case', () => {
    const routes = registeredRoutes();
    const known = [...Object.keys(CROSS_ORG), ...Object.keys(COVERED_ELSEWHERE)];
    expect(routes.length).toBeGreaterThan(15);
    expect(routes.filter((r) => !known.includes(r)), 'routes without a cross-organization test').toEqual([]);
    expect(known.filter((r) => !routes.includes(r)), 'cases for routes that no longer exist').toEqual([]);
  });

  it.each(Object.keys(CROSS_ORG))('%s', async (route) => {
    const { request, missing, status = 404 } = CROSS_ORG[route];
    const before = await snapshot();

    const missingRes = await missing();
    const res = await request();

    expect(missingRes.status).toBe(status);
    expect(res.status).toBe(status);
    expect(res.body).toEqual(missingRes.body);
    expectNoLeak(res.body);
    expect(await snapshot()).toEqual(before);
  });

  it('POST /api/programs creates in the session organization and leaves B alone', async () => {
    const before = await snapshot();
    const res = await agentA.post('/api/programs').send({ name: 'NEW', fullName: 'New', organizationId: orgB.id });
    expect(res.status).toBe(201);
    const { rows } = await pool.query('SELECT organization_id FROM programs WHERE public_id = $1', [res.body.id]);
    expect(rows).toEqual([{ organization_id: orgA.id }]);
    const after = await snapshot();
    expect(after.programs.filter((p) => p.organization_id === orgB.id)).toEqual(
      before.programs.filter((p) => p.organization_id === orgB.id)
    );
  });
});

describe('ids and filters are validated before any query', () => {
  const uuid = '0b6f4c1e-8a7d-4f2b-9c3e-5d1a2b3c4d5e';
  const badIds = [
    'abc', 'audit-log', '0', '1', '-1', '2147483648', `{${uuid}}`, uuid.replace(/-/g, ''),
    ` ${uuid}`, `${uuid}0`, uuid.slice(0, -1), `${uuid.slice(0, -1)}g`,
  ];

  it.each(badIds)('a malformed id (%j) is a 404, like a missing id', async (id) => {
    const path = encodeURIComponent(id);
    const missing = await agentA.get(`/api/flagged-items/${MISSING_ID}`);
    for (const res of [
      await agentA.get(`/api/flagged-items/${path}`),
      await agentA.post(`/api/flagged-items/${path}/notes`).send({ note: 'x' }),
      await agentA.get(`/api/rules/${path}`),
      await agentA.patch(`/api/programs/${path}`).send({ status: 'paused' }),
      await agentA.post(`/api/reports/generate/${path}`).send({}),
    ]) {
      expect(res.status).toBe(404);
    }
    const res = await agentA.get(`/api/flagged-items/${path}`);
    expect(res.body).toEqual(missing.body);
  });

  // The integer ids are internal now (D15). A's own item, program and rule
  // answer 404 by their integer id, exactly like a missing one.
  it('the organization\'s own integer ids are a 404', async () => {
    const missing = await agentA.get(`/api/flagged-items/${MISSING_ID}`);
    for (const res of [
      await agentA.get(`/api/flagged-items/${a.item.id}`),
      await agentA.post(`/api/flagged-items/${a.item.id}/notes`).send({ note: 'x' }),
      await agentA.get(`/api/rules/${a.rule.id}`),
      await agentA.patch(`/api/programs/${a.program.id}`).send({ status: 'paused' }),
      await agentA.post(`/api/reports/generate/${a.item.id}`).send({}),
    ]) {
      expect(res.status).toBe(404);
    }
    expect((await agentA.get(`/api/flagged-items/${a.item.id}`)).body).toEqual(missing.body);
    const rules = await agentA.get('/api/rules').query({ program_id: String(a.program.id) });
    expect(rules.status).toBe(400);
  });

  it('an id in upper case names the same row', async () => {
    const res = await agentA.get(`/api/flagged-items/${a.item.public_id.toUpperCase()}`);
    expect(res.status).toBe(200);
    expect(res.body.id).toBe(a.item.public_id);
  });

  it.each([
    [{ pageSize: String(MAX_PAGE_SIZE + 1) }, /pageSize/],
    [{ pageSize: '0' }, /pageSize/],
    [{ page: '0' }, /page/],
    [{ page: 'abc' }, /page/],
    [{ days: 'abc' }, /days/],
    [{ days: '-1' }, /days/],
    [{ deadlineDays: '1.5' }, /deadlineDays/],
    [{ minValue: 'abc' }, /minValue/],
    [{ minValue: ' ' }, /minValue/],
    [{ minValue: '1e400' }, /minValue/],
    [{ 'program[]': 'x' }, /program/],
    [{ 'status[a]': 'x' }, /status/],
    [{ status: 'new,bogus' }, /status/],
    [{ sort: 'bogus' }, /sort/],
    [{ sort: 'constructor' }, /sort/],
    [{ sort: '__proto__' }, /sort/],
    [{ sort: 'toString' }, /sort/],
    [{ order: 'sideways' }, /order/],
  ])('GET /api/flagged-items refuses %j with a 400', async (query, message) => {
    const res = await agentA.get('/api/flagged-items').query(query);
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(message);
  });

  // Every form a browser's <input type="number"> can report still filters.
  it.each([
    ['100', 2], ['1e2', 2], ['.5', 2], ['-5', 2], ['100.001', 1], ['1000.5', 0],
  ])('minValue=%s keeps the items worth at least that much', async (minValue, expected) => {
    // A's items are worth 100 and 1000.
    const res = await agentA.get('/api/flagged-items').query({ minValue });
    expect(res.status).toBe(200);
    expect(res.body.total).toBe(expected);
  });

  it('minValue=0 still leaves out items with no estimate, as it always has', async () => {
    await insert('flagged_items', { organization_id: orgA.id, program_id: a.program.id, patient_ref: 'ORG-A-PT-3' });
    expect((await agentA.get('/api/flagged-items')).body.total).toBe(3);
    expect((await agentA.get('/api/flagged-items').query({ minValue: '0' })).body.total).toBe(2);
    expect((await agentA.get('/api/flagged-items').query({ minValue: '-5' })).body.total).toBe(2);
  });

  it('accepts every sort key and either order, in any case', async () => {
    for (const sort of ['estimated_dollar_value', 'created_at', 'patient_ref']) {
      for (const order of ['asc', 'DESC']) {
        const res = await agentA.get('/api/flagged-items').query({ sort, order });
        expect(res.status, `${sort} ${order}`).toBe(200);
        expect(res.body.total).toBe(2);
      }
    }
    const asc = await agentA.get('/api/flagged-items').query({ sort: 'estimated_dollar_value', order: 'asc' });
    expect(asc.body.items.map((i) => Number(i.estimated_dollar_value))).toEqual([100, 1000]);
  });

  it('accepts the largest page size and well-formed filters', async () => {
    const res = await agentA.get('/api/flagged-items').query({
      pageSize: String(MAX_PAGE_SIZE), page: '1', days: '15', minValue: '50.5', status: 'reviewed',
    });
    expect(res.status).toBe(200);
    expect(res.body.items.map((i) => i.id)).toEqual([a.item.public_id]);
    expect(res.body.pageSize).toBe(MAX_PAGE_SIZE);
  });

  it('days filters by age', async () => {
    // A's items are 10 and 9 days old.
    const recent = await agentA.get('/api/flagged-items').query({ days: '5' });
    expect(recent.body.total).toBe(0);
    const older = await agentA.get('/api/flagged-items').query({ days: '11' });
    expect(older.body.total).toBe(2);
  });

  it.each([
    [{ program_id: 'abc' }, /program_id/],
    [{ program_id: '0' }, /program_id/],
    [{ program_id: '1' }, /program_id/],
    [{ 'program_id[]': uuid }, /program_id/],
    [{ 'status[]': 'draft' }, /status/],
    [{ status: 'bogus' }, /status/],
  ])('GET /api/rules refuses %j with a 400', async (query, message) => {
    const res = await agentA.get('/api/rules').query(query);
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(message);
  });
});

describe('Scope', () => {
  it('is made only from a valid organization id', () => {
    for (const bad of [undefined, null, 0, -1, 1.5, '1', 2 ** 31]) {
      expect(() => scopeFor(bad)).toThrow(/organizationId must be a positive integer/);
    }
    const scope = scopeFor(7);
    expect(organizationIdOf(scope)).toBe(7);
    expect(Object.isFrozen(scope)).toBe(true);
  });

  it('comes from the session membership, never the request', () => {
    const req = { membership: { organizationId: 3 }, body: { organizationId: 9 }, query: { organizationId: 9 } };
    expect(organizationIdOf(scopeOf(req))).toBe(3);
    expect(() => scopeOf({ body: { organizationId: 9 } })).toThrow(/requireAuth/);
  });

  it('refuses look-alikes', () => {
    for (const bad of [undefined, null, 7, { organizationId: 7 }, Object.freeze({ organizationId: 7 })]) {
      expect(() => organizationIdOf(bad)).toThrow(/A Scope .* is required/);
    }
  });
});

describe('model functions', () => {
  const functions = Object.entries(MODELS).flatMap(([model, exports]) =>
    Object.entries(exports)
      .filter(([, fn]) => typeof fn === 'function')
      .map(([name, fn]) => [`${model}.${name}`, fn])
  );

  it('the list covers every model that reads organization data', () => {
    expect(functions.length).toBeGreaterThanOrEqual(19);
  });

  it.each(functions)('%s refuses anything but a Scope, before querying', async (_name, fn) => {
    const before = await snapshot();
    for (const bad of [undefined, orgA.id, { organizationId: orgA.id }]) {
      await expect(fn(bad, 1, {}), JSON.stringify(bad)).rejects.toThrow(/A Scope .* is required/);
    }
    expect(await snapshot()).toEqual(before);
  });

  // The controllers 404 before these run, so only a direct call can show that
  // each update and insert is scoped on its own.
  it('updates and inserts by id refuse another organization\'s row on their own', async () => {
    const scopeA = scopeFor(orgA.id);
    const before = await snapshot();

    expect(await MODELS.flaggedItem.updateStatus(scopeA, b.item.public_id, 'rejected')).toBeNull();
    expect(await MODELS.program.updateSettings(scopeA, b.program.public_id, { status: 'paused' })).toBeNull();
    expect(await MODELS.program.updateSettings(scopeA, b.program.public_id, {})).toBeNull();
    expect(await MODELS.rule.update(scopeA, b.rule.public_id, { name: 'x' })).toBeNull();
    expect(await MODELS.rule.setStatus(scopeA, b.rule.public_id, 'archived')).toBeNull();
    expect(await MODELS.rule.activateVersion(scopeA, b.rule.public_id, 2)).toBeNull();
    expect(await MODELS.rule.create(scopeA, { programId: b.program.public_id, name: 'x', sqlQuery: 'SELECT 1' })).toBeNull();
    expect(await MODELS.ruleReview.create(scopeA, { ruleId: b.rule.public_id, reviewer: 'x', action: 'approved' })).toBeNull();
    expect(await MODELS.reviewLog.create(scopeA, { flaggedItemId: b.item.public_id, reviewer: 'x', action: 'reviewed' })).toBeNull();
    expect(await MODELS.ruleVersion.create(scopeA, { ruleId: b.rule.public_id, version: 2, sqlQuery: 'SELECT 1' })).toBeNull();
    expect(await MODELS.internalNote.create(scopeA, { flaggedItemId: b.item.public_id, author: 'x', note: 'n' })).toBeNull();

    expect(await snapshot()).toEqual(before);
  });

  it('reads by id return nothing for another organization\'s row', async () => {
    const scopeA = scopeFor(orgA.id);
    expect(await MODELS.flaggedItem.getById(scopeA, b.item.public_id)).toBeNull();
    expect(await MODELS.program.getById(scopeA, b.program.public_id)).toBeNull();
    expect(await MODELS.rule.getById(scopeA, b.rule.public_id)).toBeNull();
    expect(await MODELS.ruleVersion.getByRuleId(scopeA, b.rule.public_id)).toEqual([]);
    expect(await MODELS.ruleReview.getByRuleId(scopeA, b.rule.public_id)).toEqual([]);
  });
});
