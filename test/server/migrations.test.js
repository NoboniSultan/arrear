// Tests for the migration setup (D1). Each test gets a fresh, separate
// database (arrear_migrations_test) so nothing here can disturb arrear_test,
// which the other test files share.

import { describe, it, expect, beforeEach, afterEach, afterAll } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { Client } = require('pg');
const { testDbConfig, recreateDatabase, dropDatabase } = require('../helpers/testDb.cjs');
const { runMigrations, MIGRATIONS_DIR, MIGRATIONS_TABLE } = require('../../db/migrate.js');
const { READONLY_TABLES } = require('../../server/services/sqlSandbox.js');

const SCRATCH_DB = 'arrear_migrations_test';
const scratchConfig = testDbConfig({ database: SCRATCH_DB });

// Every table the 1.0 schema defines. (connect-pg-simple creates its own
// "session" table at runtime, so it is deliberately not in this list.)
const BASELINE_TABLES = [
  'audit_events',
  'criteria_checklist',
  'flagged_items',
  'internal_notes',
  'login_attempts',
  'programs',
  'recovery_summary',
  'review_log',
  'rule_reviews',
  'rule_set_changes',
  'rule_versions',
  'rules',
  'users',
];

// Tables added by 003_organizations.
const ORG_TABLES = ['organization_memberships', 'organizations'];

// Every migration file, in order, e.g. ['001_baseline', '002_readonly_role'].
const ALL_MIGRATIONS = fs
  .readdirSync(MIGRATIONS_DIR)
  .filter((f) => /^\d+_.+\.sql$/.test(f))
  .sort()
  .map((f) => f.replace(/\.sql$/, ''));

// The only tables sandboxed SQL (rule preview) may read: migration 002.
// Deliberately a literal, not READONLY_TABLES: widening what every analyst can
// read must take a deliberate edit here too (CLAUDE.md: any GRANT to
// arrear_readonly is a security change).
const READONLY_ALLOWLIST = ['flagged_items', 'programs'];

let client;

async function tableNames() {
  const { rows } = await client.query(
    "SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename"
  );
  return rows.map((r) => r.tablename);
}

async function appliedMigrations() {
  const { rows } = await client.query(`SELECT name FROM ${MIGRATIONS_TABLE} ORDER BY run_on, id`);
  return rows.map((r) => r.name);
}

const migrate = (options = {}) => runMigrations({ databaseUrl: scratchConfig, silent: true, ...options });

beforeEach(async () => {
  await recreateDatabase(SCRATCH_DB);
  client = new Client(scratchConfig);
  await client.connect();
});

afterEach(async () => {
  await client.end();
});

afterAll(() => dropDatabase(SCRATCH_DB));

describe('migrate up', () => {
  it('starts with the baseline and the read-only role migrations', () => {
    expect(ALL_MIGRATIONS.slice(0, 2)).toEqual(['001_baseline', '002_readonly_role']);
  });

  it('builds the full schema on an empty database and records every migration', async () => {
    const ran = await migrate();

    expect(ran).toEqual(ALL_MIGRATIONS);
    expect(await tableNames()).toEqual([...BASELINE_TABLES, ...ORG_TABLES, MIGRATIONS_TABLE].sort());
    expect(await appliedMigrations()).toEqual(ALL_MIGRATIONS);
  });

  it('is a no-op the second time', async () => {
    await migrate();
    expect(await migrate()).toEqual([]);
    expect(await appliedMigrations()).toEqual(ALL_MIGRATIONS);
  });

  it('adopts a database that already has the 1.0 schema (local dev, Neon) without touching its data', async () => {
    // Simulate a pre-migrations database: the old schema.sql applied by hand,
    // with real rows in it, and no migrations table.
    const baselineSql = fs.readFileSync(path.join(MIGRATIONS_DIR, '001_baseline.sql'), 'utf8');
    const upSection = baselineSql.split(/^-- Down Migration$/m)[0];
    await client.query(upSection);
    await client.query("INSERT INTO programs (name, full_name) VALUES ('MIPS', 'Existing program')");
    await client.query(
      "INSERT INTO users (email, password_hash, full_name, role) VALUES ('owner@example.test', 'x', 'Existing owner', 'owner')"
    );

    const ran = await migrate();

    expect(ran).toEqual(ALL_MIGRATIONS);
    expect(await appliedMigrations()).toEqual(ALL_MIGRATIONS);
    const { rows } = await client.query('SELECT name, full_name FROM programs');
    expect(rows).toEqual([{ name: 'MIPS', full_name: 'Existing program' }]);
    const { rows: members } = await client.query(
      `SELECT u.email, m.role, o.slug FROM organization_memberships m
         JOIN users u ON u.id = m.user_id JOIN organizations o ON o.id = m.organization_id`
    );
    expect(members).toEqual([{ email: 'owner@example.test', role: 'owner', slug: 'demo' }]);
  });
});

describe('migrate down', () => {
  it('refuses to roll back the baseline and leaves every table in place', async () => {
    await migrate({ count: 1 });
    expect(await appliedMigrations()).toEqual(['001_baseline']);

    await expect(migrate({ direction: 'down' })).rejects.toThrow(/Refusing to roll back 001_baseline/);

    expect(await tableNames()).toEqual([...BASELINE_TABLES, MIGRATIONS_TABLE].sort());
    expect(await appliedMigrations()).toEqual(['001_baseline']);
  });
});

describe('002_readonly_role', () => {
  async function readonlyCan(sql, params = []) {
    const { rows } = await client.query(`SELECT (${sql}) AS ok`, params);
    return rows[0].ok;
  }

  // Our own GRANT on schema public (has_schema_privilege would also count the
  // USAGE that the stock public schema gives everyone).
  const explicitSchemaGrant = () =>
    readonlyCan(
      `EXISTS (SELECT 1 FROM pg_namespace n, aclexplode(n.nspacl) a
                WHERE n.nspname = 'public' AND a.grantee = 'arrear_readonly'::regrole AND a.privilege_type = 'USAGE')`
    );

  const fetcherExists = () =>
    readonlyCan("EXISTS (SELECT 1 FROM pg_proc WHERE proname = 'sandbox_fetch_json')");

  it('matches the allowlist the sandbox guard enforces at runtime', () => {
    expect([...READONLY_TABLES].sort()).toEqual([...READONLY_ALLOWLIST].sort());
  });

  it('lets arrear_readonly read exactly the allowlisted tables and nothing else', async () => {
    await migrate();

    // has_any_column_privilege is also true for column-level grants such as
    // GRANT SELECT (password_hash) ON users, which has_table_privilege misses.
    const { rows: tables } = await client.query(
      `SELECT tablename AS t, has_any_column_privilege('arrear_readonly', format('public.%I', tablename), 'SELECT') AS can
         FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename`
    );
    expect(tables.length).toBeGreaterThan(READONLY_ALLOWLIST.length);
    for (const { t, can } of tables) {
      expect({ table: t, readable: can }).toEqual({ table: t, readable: READONLY_ALLOWLIST.includes(t) });
    }

    // No sequence access, so nextval/setval stay denied.
    const { rows: seqs } = await client.query(
      `SELECT sequencename FROM pg_sequences
        WHERE schemaname = 'public'
          AND has_sequence_privilege('arrear_readonly', format('public.%I', sequencename), 'USAGE, SELECT, UPDATE')`
    );
    expect(seqs).toEqual([]);

    expect(await readonlyCan("has_schema_privilege('arrear_readonly', 'public', 'CREATE')")).toBe(false);
    expect(await readonlyCan("has_database_privilege('arrear_readonly', current_database(), 'TEMP')")).toBe(false);
  });

  it('creates arrear_readonly as a password-less group role with no powers or memberships', async () => {
    await migrate();

    const { rows } = await client.query(
      `SELECT rolcanlogin, rolsuper, rolcreaterole, rolcreatedb, rolbypassrls, rolreplication, rolinherit, rolpassword
         FROM pg_authid WHERE rolname = 'arrear_readonly'`
    );
    expect(rows).toEqual([{
      rolcanlogin: false, rolsuper: false, rolcreaterole: false, rolcreatedb: false,
      rolbypassrls: false, rolreplication: false, rolinherit: false, rolpassword: null,
    }]);

    const { rows: memberships } = await client.query(
      `SELECT 1 FROM pg_auth_members m JOIN pg_roles r ON r.oid = m.member WHERE r.rolname = 'arrear_readonly'`
    );
    expect(memberships).toEqual([]);
  });

  it('installs sandbox_fetch_json as SECURITY INVOKER, executable by arrear_readonly but not PUBLIC', async () => {
    await migrate();

    const { rows } = await client.query(
      `SELECT p.prosecdef,
              has_function_privilege('arrear_readonly', p.oid, 'EXECUTE') AS readonly_can,
              EXISTS (SELECT 1 FROM aclexplode(p.proacl) a WHERE a.grantee = 0) AS public_can
         FROM pg_proc p WHERE p.proname = 'sandbox_fetch_json'`
    );
    expect(rows).toEqual([{ prosecdef: false, readonly_can: true, public_can: false }]);
  });

  it('rolls back cleanly (keeping the cluster-wide role) and applies again', async () => {
    await migrate();

    // Roll back 002 and everything after it, however many migrations exist.
    const afterBaseline = ALL_MIGRATIONS.slice(1);
    expect(await migrate({ direction: 'down', count: afterBaseline.length })).toEqual([...afterBaseline].reverse());
    expect(await appliedMigrations()).toEqual(['001_baseline']);
    expect(await readonlyCan("has_table_privilege('arrear_readonly', 'public.flagged_items', 'SELECT')")).toBe(false);
    expect(await explicitSchemaGrant()).toBe(false);
    expect(await fetcherExists()).toBe(false);
    expect(await readonlyCan("EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'arrear_readonly')")).toBe(true);

    expect(await migrate()).toEqual(ALL_MIGRATIONS.slice(1));
    expect(await readonlyCan("has_table_privilege('arrear_readonly', 'public.flagged_items', 'SELECT')")).toBe(true);
    expect(await explicitSchemaGrant()).toBe(true);
    expect(await fetcherExists()).toBe(true);
  });

  it('refuses to migrate (fails closed) if arrear_readonly was given extra privileges by hand', async () => {
    await migrate({ count: 1 });
    try {
      await client.query('GRANT pg_read_all_data TO arrear_readonly');
      await expect(migrate()).rejects.toThrow(/arrear_readonly is a member of another role/);
      expect(await appliedMigrations()).toEqual(['001_baseline']);
    } finally {
      await client.query('REVOKE pg_read_all_data FROM arrear_readonly');
    }
    expect(await migrate()).toEqual(ALL_MIGRATIONS.slice(1));
  });
});

describe('003_organizations', () => {
  const upTo002 = () => migrate({ count: ALL_MIGRATIONS.indexOf('002_readonly_role') + 1 });

  async function insertUser(email, role, isActive = true) {
    const { rows } = await client.query(
      `INSERT INTO users (email, password_hash, full_name, role, is_active)
       VALUES ($1, 'x', $1, $2, $3) RETURNING id`,
      [email, role, isActive]
    );
    return rows[0].id;
  }

  async function memberships() {
    const { rows } = await client.query(
      `SELECT u.email, m.role, m.is_active, o.slug
         FROM organization_memberships m
         JOIN users u ON u.id = m.user_id
         JOIN organizations o ON o.id = m.organization_id
        ORDER BY u.email`
    );
    return rows;
  }

  async function usersRoles() {
    const { rows } = await client.query('SELECT email, role FROM users ORDER BY email');
    return rows;
  }

  async function roleColumnComment() {
    const { rows } = await client.query(
      `SELECT col_description('public.users'::regclass, a.attnum) AS comment
         FROM pg_attribute a WHERE a.attrelid = 'public.users'::regclass AND a.attname = 'role'`
    );
    return rows[0]?.comment ?? null;
  }

  // The path Neon takes: users already exist when 003 runs.
  it('backfills a membership in the "demo" organization for every existing user, keeping users.role', async () => {
    await upTo002();
    await insertUser('a-owner@example.test', 'owner');
    await insertUser('b-analyst@example.test', 'analyst');
    await insertUser('c-inactive@example.test', 'analyst', false);

    expect(await migrate()).toEqual(ALL_MIGRATIONS.slice(ALL_MIGRATIONS.indexOf('003_organizations')));

    const { rows: orgs } = await client.query('SELECT name, slug, is_active FROM organizations');
    expect(orgs).toEqual([{ name: 'Arrear Demo Organization', slug: 'demo', is_active: true }]);
    expect(await memberships()).toEqual([
      { email: 'a-owner@example.test', role: 'owner', is_active: true, slug: 'demo' },
      { email: 'b-analyst@example.test', role: 'analyst', is_active: true, slug: 'demo' },
      // users.is_active still locks this user out; the membership itself is plain.
      { email: 'c-inactive@example.test', role: 'analyst', is_active: true, slug: 'demo' },
    ]);
    // Expand/contract: the column stays (old code still reads it), marked deprecated.
    expect(await usersRoles()).toEqual([
      { email: 'a-owner@example.test', role: 'owner' },
      { email: 'b-analyst@example.test', role: 'analyst' },
      { email: 'c-inactive@example.test', role: 'analyst' },
    ]);
    expect(await roleColumnComment()).toMatch(/^DEPRECATED \(D8\)/);
  });

  it('enforces slugs, names, known roles and one membership per user per organization', async () => {
    await migrate();
    const userId = await insertUser('x@example.test', 'analyst');
    const { rows: [demo] } = await client.query("SELECT id FROM organizations WHERE slug = 'demo'");

    for (const slug of ['Has-Caps', 'trailing-', '-leading', 'two--dashes', 'with space', '', 'a'.repeat(64)]) {
      await expect(client.query("INSERT INTO organizations (name, slug) VALUES ('x', $1)", [slug]),
        `slug ${JSON.stringify(slug)}`).rejects.toThrow(/organizations_slug_check/);
    }
    await expect(client.query("INSERT INTO organizations (name, slug) VALUES ('Again', 'demo')")).rejects.toThrow(/duplicate key/);
    await expect(client.query("INSERT INTO organizations (name, slug) VALUES ('  ', 'blank-name')")).rejects.toThrow(/organizations_name_check/);

    // reviewer and viewer arrive with their route permissions, not before.
    for (const role of ['reviewer', 'viewer', 'admin', 'Owner']) {
      await expect(client.query(
        'INSERT INTO organization_memberships (organization_id, user_id, role) VALUES ($1, $2, $3)',
        [demo.id, userId, role]
      ), role).rejects.toThrow(/organization_memberships_role_check/);
    }
    await client.query("INSERT INTO organization_memberships (organization_id, user_id, role) VALUES ($1, $2, 'owner')", [demo.id, userId]);
    await expect(client.query(
      "INSERT INTO organization_memberships (organization_id, user_id, role) VALUES ($1, $2, 'analyst')",
      [demo.id, userId]
    )).rejects.toThrow(/duplicate key/);
    await expect(client.query(
      "INSERT INTO organization_memberships (organization_id, user_id, role) VALUES (999999, $1, 'analyst')",
      [userId]
    )).rejects.toThrow(/foreign key/);
  });

  it('rolls back cleanly, carrying role changes back to users.role, and applies again', async () => {
    await upTo002();
    await insertUser('a-owner@example.test', 'owner');
    await insertUser('b-demoted@example.test', 'owner');
    await insertUser('c-inactive@example.test', 'owner', false);
    await migrate();
    // A demotion made after 003 must survive the rollback, not be undone by it.
    await client.query(
      `UPDATE organization_memberships SET role = 'analyst'
        WHERE user_id = (SELECT id FROM users WHERE email = 'b-demoted@example.test')`
    );

    expect(await migrate({ direction: 'down' })).toEqual(['003_organizations']);
    expect(await tableNames()).toEqual([...BASELINE_TABLES, MIGRATIONS_TABLE].sort());
    expect(await usersRoles()).toEqual([
      { email: 'a-owner@example.test', role: 'owner' },
      { email: 'b-demoted@example.test', role: 'analyst' },
      { email: 'c-inactive@example.test', role: 'owner' },
    ]);
    expect(await roleColumnComment()).toBeNull();

    expect(await migrate()).toEqual(['003_organizations']);
    expect((await memberships()).map((m) => [m.email, m.role])).toEqual([
      ['a-owner@example.test', 'owner'],
      ['b-demoted@example.test', 'analyst'],
      ['c-inactive@example.test', 'owner'],
    ]);
  });

  // Old code authorizes from users.role and users.is_active only, so rolling
  // back must not drop the information that keeps these users out.
  const refusals = [
    ['a second organization exists', /an organization other than "demo" exists/, async () => {
      await client.query("INSERT INTO organizations (name, slug) VALUES ('Other', 'other')");
    }],
    ['the demo organization is deactivated', /the "demo" organization is deactivated/, async () => {
      await client.query("UPDATE organizations SET is_active = false WHERE slug = 'demo'");
    }],
    ['a membership is deactivated', /a membership is deactivated/, async () => {
      await client.query("UPDATE organization_memberships SET is_active = false");
    }],
    ['an active user has no membership', /an active user has no membership/, async () => {
      await insertUser('no-membership@example.test', 'owner');
    }],
  ];

  for (const [name, message, setup] of refusals) {
    it(`refuses to roll back when ${name}, and changes nothing`, async () => {
      await upTo002();
      await insertUser('a-owner@example.test', 'owner');
      await migrate();
      await setup();
      const before = { tables: await tableNames(), memberships: await memberships(), roles: await usersRoles() };

      await expect(migrate({ direction: 'down' })).rejects.toThrow(/Refusing to roll back 003_organizations/);
      await expect(migrate({ direction: 'down' })).rejects.toThrow(message);

      expect(await appliedMigrations()).toEqual(ALL_MIGRATIONS);
      expect({ tables: await tableNames(), memberships: await memberships(), roles: await usersRoles() }).toEqual(before);
    });
  }

  it('allows the rollback when the only user without a membership is deactivated', async () => {
    await migrate();
    await insertUser('gone@example.test', 'owner', false);
    expect(await migrate({ direction: 'down' })).toEqual(['003_organizations']);
  });
});
