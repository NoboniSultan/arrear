// Every row the app inserts belongs to the session's organization (migration
// 004, D13), and a rule can only be created in a program of that organization.
// These tests cover writes, and the sandbox's refusal while another
// organization has data. Scoped reads (D14) are in orgScopedReads.test.js.

import { describe, it, expect, beforeEach, afterAll } from 'vitest';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const {
  pool,
  resetDb,
  createUser,
  createOrganization,
  loginAs,
  createProgram,
} = require('../helpers/server.cjs');
const { endDefaultSandbox } = require('../../server/services/sqlSandbox.js');
const Program = require('../../server/models/program.js');
const Rule = require('../../server/models/rule.js');
const RuleVersion = require('../../server/models/ruleVersion.js');
const InternalNote = require('../../server/models/internalNote.js');

let orgA;
let orgB;
let analystA;
let ownerA;
let agentA;
let ownerAgentA;

beforeEach(async () => {
  await resetDb();
  orgA = await createOrganization({ slug: 'org-a' });
  orgB = await createOrganization({ slug: 'org-b' });
  analystA = await createUser({ role: 'analyst', organization: orgA });
  ownerA = await createUser({ role: 'owner', organization: orgA });
  agentA = await loginAs(analystA);
  ownerAgentA = await loginAs(ownerA);
});

afterAll(async () => {
  await endDefaultSandbox();
  await pool.end();
});

// `publicId` is an id from an API response (D15).
async function orgOf(table, publicId) {
  const { rows } = await pool.query(`SELECT organization_id FROM ${table} WHERE public_id = $1`, [publicId]);
  return rows[0]?.organization_id;
}

async function count(table) {
  const { rows } = await pool.query(`SELECT count(*)::int AS n FROM ${table}`);
  return rows[0].n;
}

async function flaggedItemIn(org) {
  const program = await createProgram({ organization: org, name: `P-${org.slug}` });
  const { rows } = await pool.query(
    `INSERT INTO flagged_items (organization_id, program_id, patient_ref, title)
     VALUES ($1, $2, 'SYN-0001', 'Finding') RETURNING public_id`,
    [org.id, program.id]
  );
  return rows[0].public_id;
}

describe('inserts take the organization from the session', () => {
  it('creates a program in the session organization, whatever the body says', async () => {
    const res = await agentA
      .post('/api/programs')
      .send({ name: 'NEW', fullName: 'New program', organizationId: orgB.id, organization_id: orgB.id });
    expect(res.status).toBe(201);
    expect(res.body).not.toHaveProperty('organization_id');
    expect(await orgOf('programs', res.body.id)).toBe(orgA.id);
  });

  it('creates a rule in the session organization', async () => {
    const program = await createProgram({ organization: orgA });
    const res = await agentA
      .post('/api/rules')
      .send({ programId: program.public_id, name: 'R', sqlQuery: 'SELECT 1', organizationId: orgB.id });
    expect(res.status).toBe(201);
    expect(await orgOf('rules', res.body.id)).toBe(orgA.id);
  });

  it('takes the program\'s public id, in either letter case (the rules page sends the URL parameter)', async () => {
    const program = await createProgram({ organization: orgA });
    for (const programId of [program.public_id, program.public_id.toUpperCase()]) {
      const res = await agentA.post('/api/rules').send({ programId, name: 'R', sqlQuery: 'SELECT 1' });
      expect(res.status).toBe(201);
      expect(res.body.program_id).toBe(program.public_id);
    }
  });

  it('refuses a rule in another organization\'s program with 400 and inserts nothing', async () => {
    const programB = await createProgram({ organization: orgB });
    const res = await agentA.post('/api/rules').send({ programId: programB.public_id, name: 'R', sqlQuery: 'SELECT 1' });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('Program not found');
    expect(await count('rules')).toBe(0);
  });

  it('answers a missing program exactly like another organization\'s', async () => {
    const res = await agentA.post('/api/rules').send({
      programId: '00000000-0000-4000-8000-000000000000', name: 'R', sqlQuery: 'SELECT 1',
    });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('Program not found');
  });

  const uuid = '0b6f4c1e-8a7d-4f2b-9c3e-5d1a2b3c4d5e';
  it.each([
    ['a word', 'abc'],
    ['zero', 0],
    ['a negative number', -1],
    ['a fraction', 1.5],
    ['a number beyond int4', 2 ** 31],
    ['a padded string', ' 1'],
    ['an array', [1]],
    ['an id in braces', `{${uuid}}`],
    ['an id without hyphens', uuid.replace(/-/g, '')],
    ['an id with a trailing space', `${uuid} `],
    ['an array of ids', [uuid]],
  ])('refuses programId that is %s with 400', async (_label, programId) => {
    const res = await agentA.post('/api/rules').send({ programId, name: 'R', sqlQuery: 'SELECT 1' });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/programId/);
    expect(await count('rules')).toBe(0);
  });

  // The integer ids are internal now (D15): the API no longer accepts them.
  it.each([
    ['a number', (program) => program.id],
    ['a digit string', (program) => String(program.id)],
  ])('refuses a program\'s own integer id as %s with 400', async (_label, idOf) => {
    const program = await createProgram({ organization: orgA });
    const res = await agentA.post('/api/rules').send({ programId: idOf(program), name: 'R', sqlQuery: 'SELECT 1' });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/programId/);
    expect(await count('rules')).toBe(0);
  });

  it('stamps an internal note with the session organization', async () => {
    const itemId = await flaggedItemIn(orgA);
    const res = await agentA.post(`/api/flagged-items/${itemId}/notes`).send({ note: 'Checked.' });
    expect(res.status).toBe(201);
    expect(res.body).not.toHaveProperty('organization_id');
    expect(res.body.flagged_item_id).toBe(itemId);
    expect(await orgOf('internal_notes', res.body.id)).toBe(orgA.id);
  });

  it('cannot attach a note to another organization\'s flagged item', async () => {
    // The scoped lookup answers 404 (D14). Behind it, the insert finds the
    // item only in the session organization (orgScopedReads.test.js).
    const itemB = await flaggedItemIn(orgB);
    const res = await agentA.post(`/api/flagged-items/${itemB}/notes`).send({ note: 'Cross-org' });
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: 'Flagged item not found' });
    expect(await count('internal_notes')).toBe(0);
  });

  it('gives an approved rule\'s new version the rule\'s (and session\'s) organization', async () => {
    const program = await createProgram({ organization: orgA });
    const created = await agentA.post('/api/rules').send({ programId: program.public_id, name: 'R', sqlQuery: 'SELECT 1' });
    await agentA.post(`/api/rules/${created.body.id}/submit-for-review`);
    const res = await ownerAgentA.post(`/api/rules/${created.body.id}/review`).send({ action: 'approved' });
    expect(res.status).toBe(201);
    const { rows } = await pool.query(
      'SELECT v.organization_id FROM rule_versions v JOIN rules r ON r.id = v.rule_id WHERE r.public_id = $1',
      [created.body.id]
    );
    expect(rows).toEqual([{ organization_id: orgA.id }]);
  });
});

describe('reviewing another organization\'s rule', () => {
  it.each(['approved', 'rejected'])('answers 404 to %s and writes nothing', async (action) => {
    const ownerB = await createUser({ role: 'owner', organization: orgB });
    const agentB = await loginAs(ownerB);
    const programB = await createProgram({ organization: orgB });
    const created = await agentB.post('/api/rules').send({ programId: programB.public_id, name: 'B rule', sqlQuery: 'SELECT 1' });
    expect((await agentB.post(`/api/rules/${created.body.id}/submit-for-review`)).status).toBe(200);

    const res = await ownerAgentA.post(`/api/rules/${created.body.id}/review`).send({ action, notes: 'from A' });

    expect(res.status).toBe(404);
    expect(res.body.error).toBe('Rule not found');
    expect(await count('rule_reviews')).toBe(0);
    expect(await count('rule_versions')).toBe(0);
    const { rows } = await pool.query('SELECT status, version FROM rules WHERE public_id = $1', [created.body.id]);
    expect(rows).toEqual([{ status: 'in_review', version: 1 }]);
  });
});

describe('model inserts require a Scope', () => {
  // While "demo" is the only organization, the transitional trigger would
  // silently file a row without organization_id under demo. The models must
  // refuse anything but a real Scope before it ever reaches the database.
  let demo;
  const badScopes = () => [
    ['missing', undefined],
    ['null', null],
    ['a bare organization id', demo.id],
    ['a look-alike object', { organizationId: demo.id }],
  ];

  it('refuses every bad scope, inserting nothing', async () => {
    // Only "demo" exists, so the trigger WOULD fill it in: only the model check stops it.
    await resetDb();
    demo = await createOrganization({ slug: 'demo' });
    const message = /A Scope from scopeOf\(req\) or scopeFor\(organizationId\) is required/;
    for (const [label, scope] of badScopes()) {
      await expect(Program.create(scope, { name: 'P', fullName: 'P' }), label).rejects.toThrow(message);
      await expect(Rule.create(scope, { programId: 1, name: 'R', sqlQuery: 'SELECT 1' }), label).rejects.toThrow(message);
      await expect(RuleVersion.create(scope, { ruleId: 1, version: 1, sqlQuery: 'SELECT 1' }), label).rejects.toThrow(message);
      await expect(InternalNote.create(scope, { flaggedItemId: 1, author: 'x', note: 'n' }), label).rejects.toThrow(message);
    }
    for (const table of ['programs', 'rules', 'rule_versions', 'internal_notes']) {
      expect(await count(table), table).toBe(0);
    }
  });
});

describe('rule preview while another organization has data (D13)', () => {
  it('runs when every readable row is the session organization\'s', async () => {
    const program = await createProgram({ organization: orgA });
    const rule = await agentA.post('/api/rules').send({ programId: program.public_id, name: 'R', sqlQuery: 'SELECT name FROM programs' });
    const res = await agentA.post(`/api/rules/${rule.body.id}/preview`).send({});
    expect(res.status).toBe(200);
    expect(res.body.sampleRows).toEqual([{ name: program.name }]);
  });

  it('refuses (503) as soon as another organization has a row, without showing it', async () => {
    const program = await createProgram({ organization: orgA });
    const rule = await agentA.post('/api/rules').send({ programId: program.public_id, name: 'R', sqlQuery: 'SELECT name FROM programs' });
    await createProgram({ organization: orgB, name: 'SECRET-B' });

    const res = await agentA.post(`/api/rules/${rule.body.id}/preview`).send({});

    expect(res.status).toBe(503);
    expect(JSON.stringify(res.body)).not.toContain('SECRET-B');
  });
});
