// Test helpers for anything that touches the server or the database.
//
// Why CommonJS: the server is CommonJS. Test files load this module through
// createRequire, so the app, the pg pool and these helpers all come from
// Node's single module cache. If tests imported server modules through
// Vitest's ESM loader instead, they could end up with a second copy of
// server/config/db.js and therefore a second connection pool.

const request = require('supertest');
const app = require('../../server/app');
const pool = require('../../server/config/db');
const { hashPassword } = require('../../server/services/authService');
const { assertTestDatabaseName } = require('./testDb.cjs');
const { MIGRATIONS_TABLE } = require('../../db/migrate');
const { CSRF_HEADER, CSRF_HEADER_VALUE } = require('../../server/middleware/requireCsrfHeader');

// What the real frontend sends on every request (client/src/services/api.js).
const CSRF_HEADERS = { [CSRF_HEADER]: CSRF_HEADER_VALUE };

const DEFAULT_PASSWORD = 'correct-horse-battery-staple';

let userCounter = 0;

// Empties every app table (including users and sessions) and restarts ids.
// Keeps the migrations table, so the database still knows which migrations
// it has. Checks the connected database name first, so this can never run
// against a non-test database.
async function resetDb() {
  const { rows: dbRows } = await pool.query('SELECT current_database() AS name');
  assertTestDatabaseName(dbRows[0].name);

  const { rows } = await pool.query(
    "SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename <> $1",
    [MIGRATIONS_TABLE]
  );
  if (rows.length === 0) return;
  const tables = rows.map((r) => `"${r.tablename}"`).join(', ');
  await pool.query(`TRUNCATE TABLE ${tables} RESTART IDENTITY CASCADE`);
}

// The organization test users join unless a test says otherwise. resetDb
// empties organizations too, so it is (re)created on demand.
const DEFAULT_ORG_SLUG = 'test-org';

let orgCounter = 0;

async function createOrganization({ slug, name, isActive = true } = {}) {
  orgCounter += 1;
  const orgSlug = slug || `org-${orgCounter}`;
  const { rows } = await pool.query(
    `INSERT INTO organizations (name, slug, is_active) VALUES ($1, $2, $3)
     RETURNING id, name, slug, is_active`,
    [name || `Test organization ${orgSlug}`, orgSlug, isActive]
  );
  return rows[0];
}

async function defaultOrganization() {
  const { rows } = await pool.query(
    `INSERT INTO organizations (name, slug) VALUES ('Test organization', $1)
     ON CONFLICT (slug) DO UPDATE SET slug = EXCLUDED.slug
     RETURNING id, name, slug, is_active`,
    [DEFAULT_ORG_SLUG]
  );
  return rows[0];
}

async function addMembership(user, organization, { role = 'analyst', isActive = true } = {}) {
  const { rows } = await pool.query(
    `INSERT INTO organization_memberships (organization_id, user_id, role, is_active)
     VALUES ($1, $2, $3, $4) RETURNING id, organization_id, user_id, role, is_active`,
    [organization.id, user.id, role, isActive]
  );
  return rows[0];
}

// Every user gets a unique email, which also keeps the login rate limiter
// (keyed by IP + email) from leaking between tests. `role` is the user's role
// in `organization` (the shared test organization by default); pass
// organization: null for a user with no membership at all.
async function createUser({
  role = 'analyst',
  isActive = true,
  password = DEFAULT_PASSWORD,
  fullName,
  organization,
  membershipActive = true,
} = {}) {
  userCounter += 1;
  const email = `user${userCounter}.${role}@example.test`;
  const passwordHash = await hashPassword(password);
  // users.role is deprecated (migration 003) and never set here.
  const { rows } = await pool.query(
    `INSERT INTO users (email, password_hash, full_name, is_active)
     VALUES ($1, $2, $3, $4)
     RETURNING id, email, full_name, is_active`,
    [email, passwordHash, fullName || `Test ${role} ${userCounter}`, isActive]
  );
  const user = { ...rows[0], password };
  if (organization === null) return user;
  const org = organization || (await defaultOrganization());
  await addMembership(user, org, { role, isActive: membershipActive });
  return { ...user, role, organization: org };
}

// Returns a Supertest agent that keeps the session cookie between requests
// and, like the real frontend, sends the CSRF header on every request.
async function loginAs(user) {
  const agent = request.agent(app).set(CSRF_HEADERS);
  const res = await agent.post('/api/auth/login').send({ email: user.email, password: user.password });
  if (res.status !== 200) {
    throw new Error(`loginAs(${user.email}) failed with ${res.status}: ${JSON.stringify(res.body)}`);
  }
  return agent;
}

async function createProgram({ name = 'MIPS', fullName = 'Merit-based Incentive Payment System' } = {}) {
  const { rows } = await pool.query(
    `INSERT INTO programs (name, full_name, status) VALUES ($1, $2, 'active') RETURNING *`,
    [name, fullName]
  );
  return rows[0];
}

module.exports = {
  app,
  pool,
  request,
  resetDb,
  createUser,
  createOrganization,
  defaultOrganization,
  addMembership,
  loginAs,
  createProgram,
  DEFAULT_PASSWORD,
  CSRF_HEADERS,
};
