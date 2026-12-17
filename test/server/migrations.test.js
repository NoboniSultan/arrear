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
// Up to and including the named migration (from an empty database).
const migrateTo = (name) => migrate({ count: ALL_MIGRATIONS.indexOf(name) + 1 });
const migrationsTo = (name) => ALL_MIGRATIONS.slice(0, ALL_MIGRATIONS.indexOf(name) + 1);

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
    const { rows } = await client.query(
      'SELECT p.name, p.full_name, o.slug FROM programs p JOIN organizations o ON o.id = p.organization_id'
    );
    expect(rows).toEqual([{ name: 'MIPS', full_name: 'Existing program', slug: 'demo' }]);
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

// Pinned to 003: a plain migrate() would also apply 004, and a rollback would
// then undo 004 instead of 003.
describe('003_organizations', () => {
  const upTo002 = () => migrateTo('002_readonly_role');
  const upTo003 = () => migrate({ count: 1 }); // after upTo002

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
    await upTo003();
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

    expect(await upTo003()).toEqual(['003_organizations']);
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
      await upTo003();
      await setup();
      const before = { tables: await tableNames(), memberships: await memberships(), roles: await usersRoles() };

      await expect(migrate({ direction: 'down' })).rejects.toThrow(/Refusing to roll back 003_organizations/);
      await expect(migrate({ direction: 'down' })).rejects.toThrow(message);

      expect(await appliedMigrations()).toEqual(migrationsTo('003_organizations'));
      expect({ tables: await tableNames(), memberships: await memberships(), roles: await usersRoles() }).toEqual(before);
    });
  }

  it('allows the rollback when the only user without a membership is deactivated', async () => {
    await migrateTo('003_organizations');
    await insertUser('gone@example.test', 'owner', false);
    expect(await migrate({ direction: 'down' })).toEqual(['003_organizations']);
  });
});

describe('004_org_scoped_data', () => {
  const upTo003 = () => migrateTo('003_organizations');

  // The tables that get organization_id, and the ones that deliberately don't.
  const ORG_DATA_TABLES = [
    'audit_events', 'criteria_checklist', 'flagged_items', 'internal_notes',
    'programs', 'rule_set_changes', 'rule_versions', 'rules',
  ];
  const PARENT_SCOPED_TABLES = ['recovery_summary', 'review_log', 'rule_reviews'];

  // One row in every data table, inserted the way pre-004 code does: without
  // organization_id. Returns the ids.
  async function insertLegacyRows() {
    const q = async (sql, params) => (await client.query(sql, params)).rows[0]?.id;
    const programId = await q("INSERT INTO programs (name, full_name) VALUES ('MIPS', 'MIPS') RETURNING id");
    await client.query(
      "INSERT INTO rule_set_changes (program_id, version, change_date, description) VALUES ($1, '1', '2026-01-01', 'd')",
      [programId]
    );
    const ruleId = await q("INSERT INTO rules (program_id, name, sql_query) VALUES ($1, 'R', 'SELECT 1') RETURNING id", [programId]);
    await client.query("INSERT INTO rule_versions (rule_id, version, sql_query) VALUES ($1, 1, 'SELECT 1')", [ruleId]);
    await client.query("INSERT INTO rule_reviews (rule_id, reviewer, action) VALUES ($1, 'x', 'approved')", [ruleId]);
    const itemId = await q(
      "INSERT INTO flagged_items (patient_ref, program_id, rule_id) VALUES ('SYN-0001', $1, $2) RETURNING id",
      [programId, ruleId]
    );
    await client.query("INSERT INTO criteria_checklist (flagged_item_id, criterion) VALUES ($1, 'c')", [itemId]);
    await client.query("INSERT INTO audit_events (flagged_item_id, event_type, description) VALUES ($1, 'detected', 'd')", [itemId]);
    await client.query("INSERT INTO internal_notes (flagged_item_id, author, note) VALUES ($1, 'x', 'n')", [itemId]);
    await client.query("INSERT INTO review_log (flagged_item_id, reviewer, action) VALUES ($1, 'x', 'reviewed')", [itemId]);
    await client.query("INSERT INTO recovery_summary (program_id, period) VALUES ($1, '2026-01')", [programId]);
    return { programId, ruleId, itemId };
  }

  async function orgColumns() {
    const { rows } = await client.query(
      `SELECT table_name, is_nullable, column_default FROM information_schema.columns
        WHERE table_schema = 'public' AND column_name = 'organization_id' AND table_name <> 'organization_memberships'
        ORDER BY table_name`
    );
    return rows;
  }

  async function orgSlugsByTable() {
    const result = {};
    for (const table of ORG_DATA_TABLES) {
      const { rows } = await client.query(
        `SELECT DISTINCT o.slug FROM ${table} t JOIN organizations o ON o.id = t.organization_id ORDER BY 1`
      );
      result[table] = rows.map((r) => r.slug);
    }
    return result;
  }

  async function rowCounts() {
    const result = {};
    for (const table of [...ORG_DATA_TABLES, ...PARENT_SCOPED_TABLES]) {
      const { rows } = await client.query(`SELECT count(*)::int AS n FROM ${table}`);
      result[table] = rows[0].n;
    }
    return result;
  }

  async function schemaObjects() {
    const { rows: constraints } = await client.query(
      `SELECT conname FROM pg_constraint
        WHERE conname LIKE '%same_org_fkey' OR conname LIKE '%_id_organization_id_key' ORDER BY 1`
    );
    const { rows: triggers } = await client.query(
      "SELECT tgname FROM pg_trigger WHERE tgname LIKE '%fill_legacy_organization_id' ORDER BY 1"
    );
    return { columns: await orgColumns(), constraints: constraints.map((r) => r.conname), triggers: triggers.map((r) => r.tgname) };
  }

  const everyTableIs = (slugs) => Object.fromEntries(ORG_DATA_TABLES.map((t) => [t, slugs]));

  // The path Neon takes: data already exists when 004 runs.
  it('backfills every existing row into "demo" and makes organization_id required, with no default', async () => {
    await upTo003();
    await insertLegacyRows();

    expect(await migrate()).toEqual(ALL_MIGRATIONS.slice(ALL_MIGRATIONS.indexOf('004_org_scoped_data')));

    expect(await orgSlugsByTable()).toEqual(everyTableIs(['demo']));
    expect(await orgColumns()).toEqual(
      ORG_DATA_TABLES.map((t) => ({ table_name: t, is_nullable: 'NO', column_default: null }))
    );
    // Read only through their parent (D13): no column of their own.
    expect((await orgColumns()).map((c) => c.table_name)).not.toEqual(expect.arrayContaining(PARENT_SCOPED_TABLES));
  });

  it('refuses to run when data exists but "demo" does not, and changes nothing', async () => {
    await upTo003();
    await insertLegacyRows();
    await client.query("DELETE FROM organizations WHERE slug = 'demo'");

    await expect(migrate()).rejects.toThrow(/backfills existing data into the "demo" organization/);

    expect(await appliedMigrations()).toEqual(migrationsTo('003_organizations'));
    expect(await orgColumns()).toEqual([]);
  });

  it('runs on an empty database even without "demo"', async () => {
    await upTo003();
    await client.query("DELETE FROM organizations WHERE slug = 'demo'");
    expect(await migrate({ count: 1 })).toEqual(['004_org_scoped_data']);
  });

  it('keeps inserts from the previous build working while "demo" is the only organization', async () => {
    await migrate();
    // Old code never names an organization: the transitional trigger fills in demo.
    await insertLegacyRows();
    expect(await orgSlugsByTable()).toEqual(everyTableIs(['demo']));
  });

  it('refuses an insert without organization_id once another organization exists, and never overwrites one', async () => {
    await migrate();
    const { rows: [other] } = await client.query("INSERT INTO organizations (name, slug) VALUES ('Other', 'other') RETURNING id");

    const err = await client.query("INSERT INTO programs (name, full_name) VALUES ('P', 'P')").catch((e) => e);
    expect(err.message).toMatch(/organization_id is required \(table programs\)/);
    expect(err.code).toBe('23502');

    await client.query("INSERT INTO programs (organization_id, name, full_name) VALUES ($1, 'P', 'P')", [other.id]);
    expect(await orgSlugsByTable()).toMatchObject({ programs: ['other'] });
  });

  it('rejects every child row whose parent belongs to another organization', async () => {
    await migrate();
    const { rows: [demo] } = await client.query("SELECT id FROM organizations WHERE slug = 'demo'");
    const { rows: [other] } = await client.query("INSERT INTO organizations (name, slug) VALUES ('Other', 'other') RETURNING id");
    const id = async (sql, params) => (await client.query(sql, params)).rows[0].id;
    const demoProgram = await id("INSERT INTO programs (organization_id, name, full_name) VALUES ($1, 'D', 'D') RETURNING id", [demo.id]);
    const otherProgram = await id("INSERT INTO programs (organization_id, name, full_name) VALUES ($1, 'O', 'O') RETURNING id", [other.id]);
    const demoRule = await id(
      "INSERT INTO rules (organization_id, program_id, name, sql_query) VALUES ($1, $2, 'R', 'SELECT 1') RETURNING id",
      [demo.id, demoProgram]
    );
    const demoItem = await id(
      "INSERT INTO flagged_items (organization_id, program_id, rule_id, patient_ref) VALUES ($1, $2, $3, 'SYN-0001') RETURNING id",
      [demo.id, demoProgram, demoRule]
    );

    const crossOrg = [
      ['rules_program_same_org_fkey', 'INSERT INTO rules (organization_id, program_id, name, sql_query) VALUES ($1, $2, \'R\', \'SELECT 1\')', [other.id, demoProgram]],
      ['rule_versions_rule_same_org_fkey', 'INSERT INTO rule_versions (organization_id, rule_id, version, sql_query) VALUES ($1, $2, 2, \'SELECT 1\')', [other.id, demoRule]],
      ['flagged_items_program_same_org_fkey', 'INSERT INTO flagged_items (organization_id, program_id, patient_ref) VALUES ($1, $2, \'SYN-0002\')', [other.id, demoProgram]],
      ['flagged_items_rule_same_org_fkey', 'INSERT INTO flagged_items (organization_id, program_id, rule_id, patient_ref) VALUES ($1, $2, $3, \'SYN-0003\')', [other.id, otherProgram, demoRule]],
      ['criteria_checklist_flagged_item_same_org_fkey', 'INSERT INTO criteria_checklist (organization_id, flagged_item_id, criterion) VALUES ($1, $2, \'c\')', [other.id, demoItem]],
      ['internal_notes_flagged_item_same_org_fkey', 'INSERT INTO internal_notes (organization_id, flagged_item_id, author, note) VALUES ($1, $2, \'x\', \'n\')', [other.id, demoItem]],
      ['audit_events_flagged_item_same_org_fkey', 'INSERT INTO audit_events (organization_id, flagged_item_id, event_type, description) VALUES ($1, $2, \'e\', \'d\')', [other.id, demoItem]],
      ['rule_set_changes_program_same_org_fkey', 'INSERT INTO rule_set_changes (organization_id, program_id, version, change_date, description) VALUES ($1, $2, \'1\', \'2026-01-01\', \'d\')', [other.id, demoProgram]],
    ];
    for (const [constraint, sql, params] of crossOrg) {
      await expect(client.query(sql, params), constraint).rejects.toThrow(constraint);
    }
    // Nor can a parent move to another organization out from under its children.
    await expect(client.query('UPDATE programs SET organization_id = $1 WHERE id = $2', [other.id, demoProgram]))
      .rejects.toThrow(/same_org_fkey/);
    // A finding without a rule has nothing to match (MATCH SIMPLE).
    await client.query(
      "INSERT INTO flagged_items (organization_id, program_id, rule_id, patient_ref) VALUES ($1, $2, NULL, 'SYN-0004')",
      [other.id, otherProgram]
    );
  });

  // Pinned to 004 (like the 003 tests), so a later migration can't turn these
  // into tests of its own Down.
  it('rolls back cleanly, keeping every row, and applies again', async () => {
    await upTo003();
    await insertLegacyRows();
    expect(await migrate({ count: 1 })).toEqual(['004_org_scoped_data']);
    const counts = await rowCounts();

    expect(await migrate({ direction: 'down' })).toEqual(['004_org_scoped_data']);
    expect(await schemaObjects()).toEqual({ columns: [], constraints: [], triggers: [] });
    const { rows: fn } = await client.query("SELECT 1 FROM pg_proc WHERE proname = 'fill_legacy_organization_id'");
    expect(fn).toEqual([]);
    expect(await rowCounts()).toEqual(counts);

    expect(await migrate({ count: 1 })).toEqual(['004_org_scoped_data']);
    expect(await orgSlugsByTable()).toEqual(everyTableIs(['demo']));
  });

  it('refuses to roll back while another organization exists, even one with no data, and changes nothing', async () => {
    await migrateTo('004_org_scoped_data');
    await insertLegacyRows();
    await client.query("INSERT INTO organizations (name, slug) VALUES ('Other', 'other')");
    const before = await schemaObjects();
    expect(before.triggers).toHaveLength(ORG_DATA_TABLES.length);

    await expect(migrate({ direction: 'down' })).rejects.toThrow(/Refusing to roll back 004_org_scoped_data/);

    expect(await appliedMigrations()).toEqual(migrationsTo('004_org_scoped_data'));
    expect(await schemaObjects()).toEqual(before);
    expect(await orgSlugsByTable()).toEqual(everyTableIs(['demo']));
  });

  it('gives up after its lock timeout instead of queueing behind live traffic, and changes nothing', async () => {
    await upTo003();
    // A long-running transaction from the live app holding a lock on one table.
    const app = new Client(scratchConfig);
    await app.connect();
    try {
      await app.query('BEGIN');
      await app.query('LOCK TABLE audit_events IN ACCESS SHARE MODE');

      const started = Date.now();
      await expect(migrate()).rejects.toThrow(/lock timeout/);
      expect(Date.now() - started).toBeLessThan(15000);
    } finally {
      await app.query('ROLLBACK').catch(() => {});
      await app.end();
    }
    expect(await appliedMigrations()).toEqual(migrationsTo('003_organizations'));
    expect(await orgColumns()).toEqual([]);
  }, 30000);
});

describe('005_public_ids', () => {
  const upTo004 = () => migrateTo('004_org_scoped_data');

  // Every table whose rows the API returns gets a public id; these never do.
  const PUBLIC_ID_TABLES = [
    'criteria_checklist', 'flagged_items', 'internal_notes', 'programs', 'review_log',
    'rule_reviews', 'rule_set_changes', 'rule_versions', 'rules',
  ];

  // One row in every data table, the way code before 005 inserts them (no
  // public_id). Two rows in programs, so "distinct" means something.
  async function insertRows() {
    const id = async (sql, params) => (await client.query(sql, params)).rows[0].id;
    const { rows: [demo] } = await client.query("SELECT id FROM organizations WHERE slug = 'demo'");
    const o = demo.id;
    const programId = await id("INSERT INTO programs (organization_id, name) VALUES ($1, 'P1') RETURNING id", [o]);
    await client.query("INSERT INTO programs (organization_id, name) VALUES ($1, 'P2')", [o]);
    await client.query(
      "INSERT INTO rule_set_changes (organization_id, program_id, version, change_date, description) VALUES ($1, $2, '1', '2026-01-01', 'd')",
      [o, programId]
    );
    const ruleId = await id(
      "INSERT INTO rules (organization_id, program_id, name, sql_query) VALUES ($1, $2, 'R', 'SELECT 1') RETURNING id",
      [o, programId]
    );
    await client.query("INSERT INTO rule_versions (organization_id, rule_id, version, sql_query) VALUES ($1, $2, 1, 'SELECT 1')", [o, ruleId]);
    await client.query("INSERT INTO rule_reviews (rule_id, reviewer, action) VALUES ($1, 'x', 'approved')", [ruleId]);
    const itemId = await id(
      "INSERT INTO flagged_items (organization_id, program_id, patient_ref) VALUES ($1, $2, 'SYN-0001') RETURNING id",
      [o, programId]
    );
    await client.query("INSERT INTO criteria_checklist (organization_id, flagged_item_id, criterion) VALUES ($1, $2, 'c')", [o, itemId]);
    await client.query("INSERT INTO audit_events (organization_id, flagged_item_id, event_type, description) VALUES ($1, $2, 'e', 'd')", [o, itemId]);
    await client.query("INSERT INTO internal_notes (organization_id, flagged_item_id, author, note) VALUES ($1, $2, 'x', 'n')", [o, itemId]);
    await client.query("INSERT INTO review_log (flagged_item_id, reviewer, action) VALUES ($1, 'x', 'reviewed')", [itemId]);
    await client.query("INSERT INTO recovery_summary (program_id, period) VALUES ($1, '2026-01')", [programId]);
  }

  async function publicIdColumns() {
    const { rows } = await client.query(
      `SELECT table_name, data_type, is_nullable, column_default FROM information_schema.columns
        WHERE table_schema = 'public' AND column_name = 'public_id' ORDER BY table_name`
    );
    return rows;
  }

  async function publicIdConstraints() {
    const { rows } = await client.query(
      "SELECT conname FROM pg_constraint WHERE conname LIKE '%public_id_key' AND contype = 'u' ORDER BY 1"
    );
    return rows.map((r) => r.conname);
  }

  // Per table: rows, rows with a public id, distinct public ids, and how many
  // are version 4 UUIDs.
  async function publicIdStats() {
    const result = {};
    for (const table of PUBLIC_ID_TABLES) {
      const { rows } = await client.query(
        `SELECT count(*)::int AS n, count(public_id)::int AS with_id, count(DISTINCT public_id)::int AS distinct_ids,
                count(*) FILTER (WHERE uuid_extract_version(public_id) = 4)::int AS v4
           FROM ${table}`
      );
      result[table] = rows[0];
    }
    return result;
  }

  async function publicIds(table) {
    const { rows } = await client.query(`SELECT id, public_id FROM ${table} ORDER BY id`);
    return rows;
  }

  const allFilled = (stats) => Object.values(stats).every((s) => s.n > 0 && s.with_id === s.n && s.distinct_ids === s.n && s.v4 === s.n);

  it('gives every existing row a distinct random public id, on exactly the tables the API returns', async () => {
    await upTo004();
    await insertRows();

    expect(await migrate()).toEqual(ALL_MIGRATIONS.slice(ALL_MIGRATIONS.indexOf('005_public_ids')));

    expect(await publicIdColumns()).toEqual(
      PUBLIC_ID_TABLES.map((t) => ({ table_name: t, data_type: 'uuid', is_nullable: 'NO', column_default: 'gen_random_uuid()' }))
    );
    expect(await publicIdConstraints()).toEqual(PUBLIC_ID_TABLES.map((t) => `${t}_public_id_key`).sort());
    const stats = await publicIdStats();
    expect(allFilled(stats), JSON.stringify(stats)).toBe(true);
    expect(stats.programs.n).toBe(2);
  });

  it('keeps inserts from the previous build working: they get a public id', async () => {
    await migrate();
    await insertRows();
    const stats = await publicIdStats();
    expect(allFilled(stats), JSON.stringify(stats)).toBe(true);
  });

  it('refuses a duplicate public id', async () => {
    await migrate();
    await insertRows();
    const [first] = await publicIds('programs');
    await expect(
      client.query(
        "INSERT INTO programs (organization_id, name, public_id) SELECT organization_id, 'dup', public_id FROM programs WHERE id = $1",
        [first.id]
      )
    ).rejects.toThrow(/programs_public_id_key/);
  });

  it('rolls back cleanly, keeping every row, and applies again with new ids', async () => {
    await upTo004();
    await insertRows();
    expect(await migrate({ count: 1 })).toEqual(['005_public_ids']);
    const before = await publicIds('flagged_items');

    expect(await migrate({ direction: 'down' })).toEqual(['005_public_ids']);
    expect(await publicIdColumns()).toEqual([]);
    expect(await publicIdConstraints()).toEqual([]);
    const { rows } = await client.query('SELECT count(*)::int AS n FROM flagged_items');
    expect(rows[0].n).toBe(before.length);

    expect(await migrate({ count: 1 })).toEqual(['005_public_ids']);
    const after = await publicIds('flagged_items');
    expect(after.map((r) => r.id)).toEqual(before.map((r) => r.id));
    expect(after[0].public_id).not.toBe(before[0].public_id);
    expect(allFilled(await publicIdStats())).toBe(true);
  });

  it('gives up after its lock timeout instead of queueing behind live traffic, and changes nothing', async () => {
    await upTo004();
    const app = new Client(scratchConfig);
    await app.connect();
    try {
      await app.query('BEGIN');
      await app.query('LOCK TABLE review_log IN ACCESS SHARE MODE');

      const started = Date.now();
      await expect(migrate()).rejects.toThrow(/lock timeout/);
      expect(Date.now() - started).toBeLessThan(15000);
    } finally {
      await app.query('ROLLBACK').catch(() => {});
      await app.end();
    }
    expect(await appliedMigrations()).toEqual(migrationsTo('004_org_scoped_data'));
    expect(await publicIdColumns()).toEqual([]);
  }, 30000);
});
