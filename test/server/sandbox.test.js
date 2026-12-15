// Tests for server/services/sqlSandbox.js, called directly (not through the
// preview route), so they also cover what the keyword validator would have
// rejected first. Every guarantee here comes from Postgres or the sandbox
// itself, never from isReadOnlyQuery.

import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { Client } = require('pg');
const { createSandbox, SandboxError, READONLY_TABLES } = require('../../server/services/sqlSandbox.js');
const { createFrameGuard, parseJsonExact } = require('../../server/services/sqlSandboxGuards.js');
const { getSandboxConnectionConfig, describeConnection } = require('../../server/config/dbConnection.js');
const { ensureSandboxLogin } = require('../../db/sandboxLogin.js');
const {
  SANDBOX_TEST_ROLE,
  SANDBOX_TEST_PASSWORD,
  testDbConfig,
  sandboxTestDbConfig,
  truncateAppTables,
} = require('../helpers/testDb.cjs');

// run() requires the caller's organization (D13). The tables start empty
// (beforeAll), and an empty table belongs to nobody, so any id passes the
// tenancy check outside the tenancy tests below.
const ORG = Object.freeze({ organizationId: 1 });

let sandbox;
let admin; // the app role (a superuser locally and in CI), for checks and setup

beforeAll(async () => {
  sandbox = createSandbox(sandboxTestDbConfig());
  admin = new Client(testDbConfig());
  await admin.connect();
  // Earlier test files leave rows behind; the tenancy check would refuse them.
  await truncateAppTables(admin);
});

afterAll(async () => {
  await sandbox.end();
  await admin.end();
});

afterEach(() => {
  vi.restoreAllMocks();
});

// Resolves to the SandboxError a run rejected with (fails the test if it resolved).
async function rejection(promise) {
  try {
    await promise;
  } catch (err) {
    return err;
  }
  throw new Error('expected the query to be rejected');
}

async function programCount() {
  const { rows } = await admin.query('SELECT count(*)::int AS n FROM programs');
  return rows[0].n;
}

describe('sqlSandbox.run: results', () => {
  it('returns rows as plain objects and honours rowLimit', async () => {
    expect(await sandbox.run('SELECT g FROM generate_series(1, 10) g', { ...ORG, rowLimit: 3 })).toEqual([
      { g: 1 }, { g: 2 }, { g: 3 },
    ]);
  });

  it('formats values as JSON: numerics become numbers, dates become YYYY-MM-DD', async () => {
    const rows = await sandbox.run("SELECT 1.50::numeric(10,2) AS n, DATE '2026-01-15' AS d, 'x' AS t, NULL AS z", ORG);
    expect(rows).toEqual([{ n: 1.5, d: '2026-01-15', t: 'x', z: null }]);
  });

  it('keeps big integers and long decimals exact (as strings) instead of rounding them', async () => {
    const rows = await sandbox.run(
      'SELECT 9007199254740993::bigint AS big, 12345678901234567.89::numeric AS amt, 42::bigint AS small, 123.45::numeric AS money',
      ORG
    );
    expect(rows).toEqual([{ big: '9007199254740993', amt: '12345678901234567.89', small: 42, money: 123.45 }]);
  });

  it('rejects an empty query with 400', async () => {
    const err = await rejection(sandbox.run('   ', ORG));
    expect(err).toBeInstanceOf(SandboxError);
    expect(err.status).toBe(400);
  });

  it('refuses limits that are not positive integers (they are put into SQL text)', async () => {
    await expect(sandbox.run('SELECT 1', { ...ORG, timeoutMs: '1000; RESET ALL' })).rejects.toThrow(/timeoutMs must be a positive integer/);
    await expect(sandbox.run('SELECT 1', { ...ORG, rowLimit: 0 })).rejects.toThrow(/rowLimit must be a positive integer/);
    await expect(sandbox.run('SELECT 1', { ...ORG, maxBytes: 4 * 1024 * 1024 })).rejects.toThrow(/headroom/);
  });

  it.each([
    ['missing', undefined],
    ['zero', 0],
    ['negative', -1],
    ['a string', '1'],
    ['a fraction', 1.5],
    ['beyond int4', 2 ** 31],
  ])('refuses an organizationId that is %s, before connecting', async (_label, organizationId) => {
    const connect = vi.spyOn(sandbox.pool, 'connect');
    await expect(sandbox.run('SELECT 1', { organizationId })).rejects.toThrow(/organizationId must be a positive integer/);
    await expect(sandbox.run('SELECT 1')).rejects.toThrow(/organizationId must be a positive integer/);
    expect(connect).not.toHaveBeenCalled();
  });
});

describe('sqlSandbox.run: guarantees enforced by Postgres', () => {
  it('cannot turn off its own statement timeout', async () => {
    const started = Date.now();
    const err = await rejection(
      sandbox.run("SELECT set_config('statement_timeout', '0', false), pg_sleep(2)", { ...ORG, timeoutMs: 500 })
    );
    expect(err.status).toBe(400);
    expect(err.message).toMatch(/0.5-second time limit/);
    expect(Date.now() - started).toBeLessThan(1500);
  });

  it('times out a slow query whose work happens while rows are fetched', async () => {
    const err = await rejection(sandbox.run('SELECT pg_sleep(1) FROM generate_series(1, 5)', { ...ORG, timeoutMs: 500 }));
    expect(err.status).toBe(400);
    expect(err.message).toMatch(/time limit/);
  });

  it('rejects multiple statements at the server', async () => {
    const err = await rejection(sandbox.run('SELECT 1; SELECT current_user', ORG));
    expect(err.status).toBe(400);
    expect(err.message).toMatch(/multiple commands/);
  });

  it('rejects a data-modifying CTE and changes nothing', async () => {
    const before = await programCount();
    const err = await rejection(sandbox.run('WITH d AS (DELETE FROM programs RETURNING *) SELECT * FROM d', ORG));
    expect(err.status).toBe(400);
    expect(err.cause.code).toBe('0A000');
    expect(await programCount()).toBe(before);
  });

  it('rejects anything but SELECT/VALUES', async () => {
    const err = await rejection(sandbox.run("INSERT INTO programs (name, full_name) VALUES ('X', 'X')", ORG));
    expect(err.status).toBe(400);
    expect(err.message).toMatch(/syntax error/);
  });

  it('cannot use sequences', async () => {
    const err = await rejection(sandbox.run("SELECT nextval('rules_id_seq')", ORG));
    expect(err.status).toBe(400);
    expect(err.message).toMatch(/permission denied/);
  });

  it('cannot write large objects: READ ONLY is load-bearing', async () => {
    const err = await rejection(sandbox.run("SELECT lo_from_bytea(0, 'x')", ORG));
    expect(err.status).toBe(400);
    expect(err.message).toMatch(/read-only transaction/);
  });

  it('stays read-only even without the login role\'s read-only backstop', async () => {
    // ensureSandboxLogin also sets default_transaction_read_only on the role.
    // Turn that off to prove run() itself opens a READ ONLY transaction.
    await admin.query(`ALTER ROLE ${SANDBOX_TEST_ROLE} SET default_transaction_read_only = off`);
    try {
      const err = await rejection(sandbox.run("SELECT lo_from_bytea(0, 'x')", ORG));
      expect(err.message).toMatch(/read-only transaction/);
    } finally {
      await admin.query(`ALTER ROLE ${SANDBOX_TEST_ROLE} SET default_transaction_read_only = on`);
    }
  });

  it('cannot change settings for later queries (each run gets a fresh connection)', async () => {
    expect(await sandbox.run("SELECT set_config('application_name', 'tampered', false) AS a", ORG)).toEqual([{ a: 'tampered' }]);
    expect(await sandbox.run("SELECT current_setting('application_name') AS a", ORG)).toEqual([{ a: 'arrear-sandbox' }]);
  });

  it('runs the analyst query with a pinned search_path while rows are fetched', async () => {
    // sandbox_fetch_json pins search_path, so text resolved at run time (for
    // example inside query_to_xml) only sees pg_catalog. Table names in the
    // query itself are resolved earlier, when it is planned, so they still work.
    expect(await sandbox.run("SELECT current_setting('search_path') AS sp", ORG)).toEqual([{ sp: 'pg_catalog, pg_temp' }]);
    expect((await sandbox.run('SELECT count(*)::int AS n FROM programs', ORG)).length).toBe(1);
  });

  it('caps the result size inside Postgres', async () => {
    const err = await rejection(sandbox.run("SELECT repeat('x', 2000) AS a FROM generate_series(1, 10)", { ...ORG, maxBytes: 5000 }));
    expect(err.status).toBe(400);
    expect(err.message).toMatch(/larger than/);
  });

  it('survives an error event on its connection between queries (it would crash Node otherwise)', async () => {
    // A query can kill its own backend. If that error arrives while run() holds
    // the connection but no query is waiting on it, pg emits 'error' on the
    // client, and pg-pool doesn't listen on checked-out clients: without
    // run()'s own listener that is an uncaught exception. Simulate it from a
    // timer (as a socket event would arrive) right after the first query.
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
    const realConnect = sandbox.pool.connect.bind(sandbox.pool);
    vi.spyOn(sandbox.pool, 'connect').mockImplementation(async () => {
      const client = await realConnect();
      const realQuery = client.query.bind(client);
      let fired = false;
      client.query = (...args) => {
        const result = realQuery(...args);
        if (!fired) {
          fired = true;
          result.then(() => setImmediate(() => client.emit('error', new Error('simulated backend termination'))));
        }
        return result;
      };
      return client;
    });

    await sandbox.run('SELECT 1', ORG).catch(() => {});

    expect(errorLog.mock.calls.flat().join(' ')).toMatch(/simulated backend termination/);
  });

  it('rejects an oversized error message before Node buffers it (a 600 MB one used to crash the server)', async () => {
    // Postgres echoes the whole value in "invalid input syntax for type integer".
    const err = await rejection(sandbox.run("SELECT repeat('x', 3000000)::int", ORG));
    expect(err.status).toBe(400);
    expect(err.message).toMatch(/oversized message/);
    expect(await sandbox.run('SELECT 1 AS ok', ORG)).toEqual([{ ok: 1 }]);
  });

  it('rejects other oversized server messages too (a huge setting report)', async () => {
    const err = await rejection(
      sandbox.run("SELECT length(set_config('application_name', repeat('x', 3000000), false)) AS n", ORG)
    );
    expect(err.status).toBe(400);
    expect(err.message).toMatch(/oversized message/);
  });

  it('cuts long Postgres error messages short', async () => {
    const err = await rejection(sandbox.run("SELECT repeat('y', 5000)::int", ORG));
    expect(err.status).toBe(400);
    expect(err.message).toMatch(/^invalid input syntax for type integer/);
    expect(err.message).toMatch(/\(truncated\)$/);
    expect(err.message.length).toBeLessThan(600);
  });

  it('hands out connections that already have an error listener (pg-pool removes its own)', async () => {
    const client = await sandbox.pool.connect();
    try {
      expect(client.listenerCount('error')).toBeGreaterThan(0);
    } finally {
      client.release(true);
    }
  });

  it('survives a preview that keeps killing sibling sandbox connections while others connect', async () => {
    // The race the second review reproduced: a killed backend's FATAL error can
    // land in the same chunk as "ready", before run() gets the client.
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const racer = createSandbox(sandboxTestDbConfig(), { maxConnections: 3 });
    const killer = `SELECT count(*) AS n FROM generate_series(1, 20000) g
       WHERE (SELECT count(pg_terminate_backend(s.pid))
                FROM pg_stat_get_activity(CASE WHEN g > 0 THEN NULL END::int) s
               WHERE s.usesysid = (SELECT oid FROM pg_roles WHERE rolname = current_user)
                 AND s.pid <> pg_backend_pid()) >= 0
         AND pg_stat_clear_snapshot()::text = ''`;
    try {
      const deadline = Date.now() + 2500;
      const kill = racer.run(killer, { ...ORG, timeoutMs: 3000 }).catch(() => {});
      const loop = async () => {
        while (Date.now() < deadline) await racer.run('SELECT 1 AS ok', ORG).catch(() => {});
      };
      await Promise.all([kill, loop(), loop()]);
      // Still alive, and a fresh query works.
      expect(await racer.run('SELECT 1 AS ok', ORG)).toEqual([{ ok: 1 }]);
    } finally {
      await racer.end();
    }
  }, 15000);

  it('closes every connection it opened', async () => {
    await sandbox.run('SELECT 1', ORG);
    await sandbox.run('SELECT 2', ORG);
    let open = -1;
    for (let i = 0; i < 20 && open !== 0; i += 1) {
      const { rows } = await admin.query('SELECT count(*)::int AS n FROM pg_stat_activity WHERE usename = $1', [
        SANDBOX_TEST_ROLE,
      ]);
      open = rows[0].n;
      if (open) await new Promise((resolve) => setTimeout(resolve, 50));
    }
    expect(open).toBe(0);
  });
});

describe('sqlSandbox.run: refuses unsafe or broken setups (503)', () => {
  it('refuses to run with the app role\'s credentials', async () => {
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
    const appSandbox = createSandbox(testDbConfig());
    try {
      const err = await rejection(appSandbox.run('SELECT 1', ORG));
      expect(err.status).toBe(503);
      expect(errorLog.mock.calls.flat().join(' ')).toMatch(/over-privileged/);
    } finally {
      await appSandbox.end();
    }
  });

  it('refuses to run when the login gains a role membership, even a SET-only one', async () => {
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
    await admin.query(`GRANT pg_read_all_data TO ${SANDBOX_TEST_ROLE} WITH INHERIT FALSE, SET TRUE`);
    try {
      const err = await rejection(sandbox.run('SELECT 1', ORG));
      expect(err.status).toBe(503);
      expect(errorLog.mock.calls.flat().join(' ')).toMatch(/over-privileged/);
    } finally {
      await admin.query(`REVOKE pg_read_all_data FROM ${SANDBOX_TEST_ROLE}`);
    }
    expect(await sandbox.run('SELECT 1 AS ok', ORG)).toEqual([{ ok: 1 }]);
  });

  it('refuses to run when the login can read even one column of users', async () => {
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
    await admin.query(`GRANT SELECT (email) ON users TO ${SANDBOX_TEST_ROLE}`);
    try {
      const err = await rejection(sandbox.run('SELECT 1', ORG));
      expect(err.status).toBe(503);
      expect(errorLog.mock.calls.flat().join(' ')).toMatch(/over-privileged/);
    } finally {
      await admin.query(`REVOKE SELECT (email) ON users FROM ${SANDBOX_TEST_ROLE}`);
    }
  });

  // The guard is an allowlist: any readable relation outside READONLY_TABLES
  // is refused, including relations nobody thought to name. The server log
  // names what tripped it, so a refusal in production can be diagnosed.
  const extraGrants = [
    ['a whole new table (organizations)', 'GRANT SELECT ON organizations TO {role}',
      'REVOKE SELECT ON organizations FROM {role}', 'public.organizations'],
    ['one column of organization_memberships', 'GRANT SELECT (role) ON organization_memberships TO {role}',
      'REVOKE SELECT (role) ON organization_memberships FROM {role}', 'public.organization_memberships'],
    ['a sequence (it reveals how many accounts exist)', 'GRANT SELECT ON users_id_seq TO {role}',
      'REVOKE SELECT ON users_id_seq FROM {role}', 'public.users_id_seq'],
    // USAGE alone exposes the same number through pg_sequence_last_value().
    ['a sequence through USAGE only', 'GRANT USAGE ON SEQUENCE users_id_seq TO {role}',
      'REVOKE USAGE ON SEQUENCE users_id_seq FROM {role}', 'public.users_id_seq'],
    ['a view in another schema', 'DROP SCHEMA IF EXISTS guard_extra CASCADE; CREATE SCHEMA guard_extra; CREATE VIEW guard_extra.v AS SELECT 1 AS x; ' +
      'GRANT USAGE ON SCHEMA guard_extra TO {role}; GRANT SELECT ON guard_extra.v TO {role}',
      'DROP SCHEMA guard_extra CASCADE', 'guard_extra.v'],
    // Only schemas named pg_* are system schemas; pgx_ must not slip through.
    ['a table in a schema whose name merely starts with "pg"', 'DROP SCHEMA IF EXISTS pgx_guard CASCADE; CREATE SCHEMA pgx_guard; CREATE TABLE pgx_guard.t (x int); ' +
      'GRANT USAGE ON SCHEMA pgx_guard TO {role}; GRANT SELECT ON pgx_guard.t TO {role}',
      'DROP SCHEMA pgx_guard CASCADE', 'pgx_guard.t'],
    // Extensions can grant SELECT to PUBLIC. Fail closed, but say which view.
    ['an extension view granted to PUBLIC (pg_stat_statements)', 'CREATE EXTENSION IF NOT EXISTS pg_stat_statements',
      'DROP EXTENSION pg_stat_statements', 'public.pg_stat_statements'],
  ];
  for (const [name, grant, undo, logged] of extraGrants) {
    it(`refuses to run when the login can read ${name}`, async () => {
      const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
      await admin.query(grant.replaceAll('{role}', SANDBOX_TEST_ROLE));
      try {
        const err = await rejection(sandbox.run('SELECT 1', ORG));
        expect(err.status).toBe(503);
        expect(err.message).not.toContain(logged);
        const log = errorLog.mock.calls.flat().join(' ');
        expect(log).toMatch(/over-privileged/);
        expect(log).toContain(`It can also read: ${logged}`);
      } finally {
        await admin.query(undo.replaceAll('{role}', SANDBOX_TEST_ROLE));
      }
      expect(await sandbox.run('SELECT 1 AS ok', ORG)).toEqual([{ ok: 1 }]);
    });
  }

  it('reports an unreachable database without leaking the host or port', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const broken = createSandbox({ ...sandboxTestDbConfig(), host: '127.0.0.1', port: 9 });
    try {
      const err = await rejection(broken.run('SELECT 1', ORG));
      expect(err.status).toBe(503);
      expect(err.message).toBe('The query sandbox is unavailable right now. Try again later.');
      expect(err.message).not.toMatch(/127\.0\.0\.1|ECONNREFUSED/);
    } finally {
      await broken.end();
    }
  });
});

describe('ensureSandboxLogin', () => {
  it('rejects a role name that is not a plain identifier', async () => {
    await expect(ensureSandboxLogin(admin, { name: 'x"; DROP ROLE y; --', password: 'long-enough-password' }))
      .rejects.toThrow(/Invalid sandbox login name/);
    await expect(ensureSandboxLogin(admin, { name: 'arrear_readonly', password: 'long-enough-password' }))
      .rejects.toThrow(/Invalid sandbox login name/);
  });

  it('refuses to turn the connected role into the sandbox login', async () => {
    const { rows } = await admin.query('SELECT current_user AS name');
    await expect(ensureSandboxLogin(admin, { name: rows[0].name, password: 'long-enough-password' }))
      .rejects.toThrow(/Refusing to turn the role you are connected as/);
  });

  it('refuses to take over an existing role that is not a sandbox login', async () => {
    const victim = 'arrear_sandbox_victim_test';
    await admin.query(`DROP ROLE IF EXISTS ${victim}`);
    await admin.query(`CREATE ROLE ${victim} NOLOGIN CREATEDB`);
    try {
      await expect(ensureSandboxLogin(admin, { name: victim, password: 'long-enough-password' }))
        .rejects.toThrow(/doesn't look like a sandbox login \(admin\)/);
      const { rows } = await admin.query('SELECT rolcanlogin, rolcreatedb FROM pg_roles WHERE rolname = $1', [victim]);
      expect(rows).toEqual([{ rolcanlogin: false, rolcreatedb: true }]); // untouched
    } finally {
      await admin.query(`DROP ROLE IF EXISTS ${victim}`);
    }
  });

  it('can reset a login that a non-superuser CREATEROLE role created (PG16+ creator membership)', async () => {
    const creator = 'arrear_sandbox_creator_test';
    const login = 'arrear_sandbox_cr_test';
    await admin.query(`DROP ROLE IF EXISTS ${login}`);
    await admin.query(`DROP ROLE IF EXISTS ${creator}`);
    await admin.query(`CREATE ROLE ${creator} LOGIN CREATEROLE PASSWORD 'creator-test-only'`);
    await admin.query(`GRANT arrear_readonly TO ${creator} WITH ADMIN OPTION`);
    const asCreator = new Client({ ...testDbConfig(), user: creator, password: 'creator-test-only' });
    await asCreator.connect();
    try {
      const options = { name: login, password: 'long-enough-password' };
      await ensureSandboxLogin(asCreator, options);
      await ensureSandboxLogin(asCreator, { ...options, password: 'another-long-password' });
      await ensureSandboxLogin(admin, options);
    } finally {
      await asCreator.end();
      await admin.query(`DROP ROLE IF EXISTS ${login}`);
      await admin.query(`DROP ROLE IF EXISTS ${creator}`);
    }
  });

  it('is safe to run again, and fails loudly if the login has extra privileges', async () => {
    const options = { name: SANDBOX_TEST_ROLE, password: SANDBOX_TEST_PASSWORD, connectionLimit: 8 };
    await ensureSandboxLogin(admin, options);

    await admin.query(`GRANT pg_read_all_data TO ${SANDBOX_TEST_ROLE}`);
    try {
      // Refused before anything is changed.
      await expect(ensureSandboxLogin(admin, options)).rejects.toThrow(/doesn't look like a sandbox login \(other memberships\)/);
    } finally {
      await admin.query(`REVOKE pg_read_all_data FROM ${SANDBOX_TEST_ROLE}`);
    }
  });

  it('sets the backstop limits on the login role itself', async () => {
    const { rows } = await admin.query(
      `SELECT unnest(setconfig) AS setting FROM pg_db_role_setting s JOIN pg_roles r ON r.oid = s.setrole
        WHERE r.rolname = $1 AND s.setdatabase = 0 ORDER BY 1`,
      [SANDBOX_TEST_ROLE]
    );
    expect(rows.map((r) => r.setting)).toEqual([
      'default_transaction_read_only=on',
      'idle_in_transaction_session_timeout=15s',
      'statement_timeout=10s',
    ]);
  });
});

describe('getSandboxConnectionConfig', () => {
  const URL_A = 'postgresql://app_owner:pw@ep-cool-123.us-east-2.aws.neon.tech/neondb?sslmode=require';
  const URL_SANDBOX = 'postgresql://arrear_sandbox:pw@ep-cool-123.us-east-2.aws.neon.tech/neondb?sslmode=require';

  it('uses SANDBOX_DATABASE_URL when set', () => {
    expect(getSandboxConnectionConfig({ DATABASE_URL: URL_A, SANDBOX_DATABASE_URL: URL_SANDBOX })).toEqual({
      config: { connectionString: URL_SANDBOX },
      reason: null,
    });
  });

  it('refuses a "-pooler" host', () => {
    const pooled = URL_SANDBOX.replace('ep-cool-123', 'ep-cool-123-pooler');
    const { config, reason } = getSandboxConnectionConfig({ SANDBOX_DATABASE_URL: pooled });
    expect(config).toBeNull();
    expect(reason).toMatch(/-pooler/);
  });

  it('refuses the app\'s own URL, or any URL with the app\'s role', () => {
    expect(getSandboxConnectionConfig({ DATABASE_URL: URL_A, SANDBOX_DATABASE_URL: URL_A }).config).toBeNull();
    const sameRole = URL_A.replace(':pw@', ':other@');
    expect(getSandboxConnectionConfig({ DATABASE_URL: URL_A, SANDBOX_DATABASE_URL: sameRole }).config).toBeNull();
  });

  it('never falls back to the app connection in production', () => {
    const { config, reason } = getSandboxConnectionConfig({ DATABASE_URL: URL_A, DB_SANDBOX_USER: 'arrear_sandbox' });
    expect(config).toBeNull();
    expect(reason).toMatch(/SANDBOX_DATABASE_URL is not set/);
  });

  it('uses DB_SANDBOX_* locally, treating empty strings as unset', () => {
    const env = {
      DATABASE_URL: '', SANDBOX_DATABASE_URL: '',
      DB_HOST: 'localhost', DB_PORT: '5432', DB_NAME: 'arrear_dev', DB_USER: 'me',
      DB_SANDBOX_USER: 'arrear_sandbox', DB_SANDBOX_PASSWORD: 'secret',
    };
    expect(getSandboxConnectionConfig(env).config).toEqual({
      host: 'localhost', port: '5432', database: 'arrear_dev', user: 'arrear_sandbox', password: 'secret',
    });
  });

  it('refuses DB_SANDBOX_USER equal to DB_USER, and reports when nothing is set', () => {
    expect(getSandboxConnectionConfig({ DB_USER: 'me', DB_SANDBOX_USER: 'me' }).config).toBeNull();
    const { config, reason } = getSandboxConnectionConfig({});
    expect(config).toBeNull();
    expect(reason).toMatch(/DB_SANDBOX_USER is not set/);
  });

  it('describes a connection without its password', () => {
    expect(describeConnection({ connectionString: URL_SANDBOX })).toBe(
      'neondb on ep-cool-123.us-east-2.aws.neon.tech as arrear_sandbox'
    );
  });
});

describe('createFrameGuard (server message size limit)', () => {
  // A backend message: 1 type byte, int32 length (counting itself), body.
  function message(type, bodyLength) {
    const buf = Buffer.alloc(5 + bodyLength, 0x61);
    buf.write(type, 0);
    buf.writeUInt32BE(4 + bodyLength, 1);
    return buf;
  }

  it('accepts messages within the limit, however the bytes are split into chunks', () => {
    const stream = Buffer.concat([message('D', 10), message('C', 3), message('Z', 1)]);
    for (let split = 1; split < stream.length; split += 1) {
      const check = createFrameGuard(100);
      expect(check(stream.subarray(0, split))).toBeNull();
      expect(check(stream.subarray(split))).toBeNull();
    }
  });

  it('rejects a message whose declared length is over the limit, from its header alone', () => {
    const check = createFrameGuard(100);
    expect(check(message('D', 10))).toBeNull();
    const big = message('E', 200);
    expect(check(big.subarray(0, 3))).toBeNull(); // header not complete yet
    expect(check(big.subarray(3, 5))?.name).toBe('MessageTooLargeError');
  });

  it('rejects a corrupt length smaller than the length field itself', () => {
    const bad = Buffer.from([0x44, 0, 0, 0, 2]);
    expect(createFrameGuard(100)(bad)?.name).toBe('MessageTooLargeError');
  });
});

describe('parseJsonExact', () => {
  it('keeps numbers a double holds exactly as numbers, and the rest as exact strings', () => {
    expect(parseJsonExact('{"a":1,"b":-2.5,"c":9007199254740991,"d":9007199254740993,"e":1e+100,"f":0.1234567890123456789}'))
      .toEqual({ a: 1, b: -2.5, c: 9007199254740991, d: '9007199254740993', e: 1e100, f: '0.1234567890123456789' });
  });

  it('leaves digits inside strings alone, including escaped quotes', () => {
    expect(parseJsonExact('{"s":"9007199254740993","t":"say \\"12345678901234567890\\" ok","n":null}'))
      .toEqual({ s: '9007199254740993', t: 'say "12345678901234567890" ok', n: null });
  });
});

// D13: sandboxed SQL is not scoped by organization yet, so run() refuses
// unless every row of every allowlisted table belongs to the caller.
describe('sqlSandbox.run: tenancy check (D13)', () => {
  let orgA;
  let orgB;
  const asA = () => ({ organizationId: orgA });
  const asB = () => ({ organizationId: orgB });

  async function insertOrg(slug) {
    const { rows } = await admin.query('INSERT INTO organizations (name, slug) VALUES ($1, $1) RETURNING id', [slug]);
    return rows[0].id;
  }
  async function insertProgram(orgId, name = 'P') {
    const { rows } = await admin.query(
      'INSERT INTO programs (organization_id, name, full_name) VALUES ($1, $2, $2) RETURNING id',
      [orgId, name]
    );
    return rows[0].id;
  }
  async function insertItem(orgId, programId) {
    await admin.query(
      `INSERT INTO flagged_items (organization_id, program_id, patient_ref, title, criteria_matched, estimated_dollar_value)
       VALUES ($1, $2, 'SYN-0001', 'T', 'c', 1)`,
      [orgId, programId]
    );
  }
  async function refusal(promise) {
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
    const err = await rejection(promise);
    expect(err).toBeInstanceOf(SandboxError);
    expect(err.status).toBe(503);
    expect(err.message).toBe('The query sandbox is unavailable right now. Try again later.');
    const log = errorLog.mock.calls.flat().join(' ');
    expect(log).toMatch(/not scoped by organization yet/);
    return log;
  }

  beforeAll(async () => {
    orgA = await insertOrg('tenancy-a');
    orgB = await insertOrg('tenancy-b');
  });

  afterEach(async () => {
    await admin.query('TRUNCATE programs, flagged_items RESTART IDENTITY CASCADE');
  });

  afterAll(async () => {
    await admin.query('DELETE FROM organizations WHERE id = ANY($1)', [[orgA, orgB]]);
  });

  it('every allowlisted table has a NOT NULL organization_id (the check depends on it)', async () => {
    const { rows } = await admin.query(
      `SELECT table_name, is_nullable FROM information_schema.columns
        WHERE table_schema = 'public' AND column_name = 'organization_id' AND table_name = ANY($1)`,
      [READONLY_TABLES]
    );
    expect(rows.map((r) => r.table_name).sort()).toEqual([...READONLY_TABLES].sort());
    expect(rows.every((r) => r.is_nullable === 'NO')).toBe(true);
  });

  it('runs when the tables are empty', async () => {
    expect(await sandbox.run('SELECT count(*)::int AS n FROM programs', asA())).toEqual([{ n: 0 }]);
  });

  it('runs when every row is the caller\'s', async () => {
    const programId = await insertProgram(orgA);
    await insertItem(orgA, programId);
    expect(await sandbox.run('SELECT organization_id FROM flagged_items', asA())).toEqual([{ organization_id: orgA }]);
  });

  it('refuses when the only rows belong to another organization', async () => {
    await insertProgram(orgB);
    const log = await refusal(sandbox.run('SELECT 1', asA()));
    expect(log).toContain('programs');
    expect(log).not.toContain('flagged_items');
  });

  it('refuses both organizations when one table holds rows of each', async () => {
    await insertProgram(orgA, 'PA');
    await insertProgram(orgB, 'PB');
    await refusal(sandbox.run('SELECT 1', asA()));
    await refusal(sandbox.run('SELECT 1', asB()));
  });

  it('checks every table on its own (programs all A, flagged_items B)', async () => {
    // The composite foreign keys make this impossible through normal inserts,
    // so bypass them: the check must not rely on them.
    const programId = await insertProgram(orgA);
    await admin.query('SET session_replication_role = replica');
    try {
      await insertItem(orgB, programId);
    } finally {
      await admin.query('SET session_replication_role = DEFAULT');
    }
    const log = await refusal(sandbox.run('SELECT 1', asA()));
    expect(log).toContain('flagged_items');
    expect(log).not.toMatch(/programs/);
  });

  it('refuses a row without an organization_id (if NOT NULL were ever dropped)', async () => {
    await insertProgram(orgA, 'PA');
    await admin.query('ALTER TABLE programs ALTER COLUMN organization_id DROP NOT NULL');
    try {
      // replica mode skips the transitional trigger that would fill it in.
      await admin.query('SET session_replication_role = replica');
      await admin.query("INSERT INTO programs (organization_id, name, full_name) VALUES (NULL, 'PN', 'PN')");
      await admin.query('SET session_replication_role = DEFAULT');
      const log = await refusal(sandbox.run('SELECT 1', asA()));
      expect(log).toContain('programs');
    } finally {
      await admin.query('SET session_replication_role = DEFAULT');
      await admin.query('DELETE FROM programs WHERE organization_id IS NULL');
      await admin.query('ALTER TABLE programs ALTER COLUMN organization_id SET NOT NULL');
    }
  });

  it('answers 503, never 400, when the check itself fails', async () => {
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
    await admin.query('ALTER TABLE programs RENAME COLUMN organization_id TO organization_id_renamed');
    try {
      const err = await rejection(sandbox.run('SELECT 1', asA()));
      expect(err.status).toBe(503);
      expect(err.message).not.toMatch(/organization_id/);
      expect(errorLog.mock.calls.flat().join(' ')).toMatch(/organization_id/);
    } finally {
      await admin.query('ALTER TABLE programs RENAME COLUMN organization_id_renamed TO organization_id');
    }
  });

  it('runs the query on the snapshot the check saw (a row committed in between is invisible)', async () => {
    // Under READ COMMITTED, B's row, committed after the check but before the
    // analyst's query starts, would be returned to A.
    await insertProgram(orgA, 'PA');
    const realConnect = sandbox.pool.connect.bind(sandbox.pool);
    let injected = false;
    vi.spyOn(sandbox.pool, 'connect').mockImplementation(async () => {
      const client = await realConnect();
      const realQuery = client.query.bind(client);
      client.query = async (config, ...rest) => {
        const text = typeof config === 'string' ? config : config.text;
        if (text.startsWith('DECLARE')) {
          await admin.query("INSERT INTO programs (organization_id, name, full_name) VALUES ($1, 'PB', 'PB')", [orgB]);
          injected = true;
        }
        return realQuery(config, ...rest);
      };
      return client;
    });

    const rows = await sandbox.run('SELECT organization_id, name FROM programs ORDER BY id', asA());

    expect(injected).toBe(true);
    expect(rows).toEqual([{ organization_id: orgA, name: 'PA' }]);
    const { rows: all } = await admin.query('SELECT count(*)::int AS n FROM programs');
    expect(all[0].n).toBe(2);
  });
});
