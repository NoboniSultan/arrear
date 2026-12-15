// The ONLY place untrusted SQL may run: rule preview today; the rule runner and
// the AI Analyst later. Never run analyst-written SQL on the app pool
// (config/db.js), and never outside run() below.
//
// Layers, from the outside in. Each one stops attacks the others can't:
//
// 1. A separate LOGIN role (getSandboxConnectionConfig). It is the session user
//    itself, so there is no more-privileged role to switch back to. (A
//    `SET ROLE` on the app's own connection can be undone from inside the query
//    with set_config('role', 'none', ...): we verified that leaks password hashes.)
//    Its only privileges come from arrear_readonly (migration 002): SELECT on
//    allowlisted tables.
// 2. A guard query refuses to run if that login turns out to be over-privileged
//    (superuser, a member of any other role, or able to read any table outside
//    the allowlist).
// 3. BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY. READ ONLY is
//    load-bearing, not a nicety: without it even the sandbox role can write
//    large objects and change its own settings. REPEATABLE READ fixes one
//    snapshot at the first query (the guard), so the tenancy check (3a) and
//    the analyst's query see exactly the same rows.
// 3a. Tenancy check (D13). Sandboxed SQL is not scoped by organization yet, so
//    run() refuses unless every row in every allowlisted table belongs to the
//    caller's organization (or the table is empty). Under READ COMMITTED a row
//    committed between the check and the query would slip through; under
//    REPEATABLE READ the query can only see what the check saw.
// 4. SET LOCAL statement_timeout. The analyst can't turn it off for the
//    statement that is already running.
// 5. DECLARE ... CURSOR FOR <sql>, sent with the extended protocol. The server
//    rejects multiple statements, DECLARE accepts only SELECT/VALUES (no
//    data-modifying CTEs), and nothing follows the analyst's text, so it can't
//    close a wrapper and escape a LIMIT.
// 6. public.sandbox_fetch_json (migration 002) caps rows AND bytes inside
//    Postgres. Every other server message (errors, notices, setting reports)
//    is size-limited on the wire (sqlSandboxGuards.js), so no oversized
//    message ever reaches node-postgres, where it could crash the process.
// 7. The connection is always destroyed afterwards (release(true)). That rolls
//    back and drops any advisory locks, session settings or cursors the query
//    made. A query can also kill its own or a sibling's connection
//    (pg_terminate_backend), so every sandbox client has an 'error' listener
//    from the moment it is created, or Node would crash.
//
// Error rule: if Postgres rejected the query, it's the caller's problem (400,
// Postgres's message only). If we couldn't talk to Postgres, it's ours (503,
// generic message, details only in the server log).

const { Pool, DatabaseError } = require('pg');
const { getSandboxConnectionConfig, describeConnection } = require('../config/dbConnection');
const { MessageTooLargeError, guardedClientClass, parseJsonExact } = require('./sqlSandboxGuards');

const READONLY_GROUP = 'arrear_readonly';
// The only tables sandboxed SQL may read: exactly what migration 002 grants
// arrear_readonly. The guard below and test/server/migrations.test.js both use
// this list, so widening it is one visible change (and a security change).
const READONLY_TABLES = Object.freeze(['flagged_items', 'programs']);
const MAX_INT4 = 2147483647;
const UNAVAILABLE = 'The query sandbox is unavailable right now. Try again later.';

const DEFAULT_LIMITS = Object.freeze({ rowLimit: 50, timeoutMs: 5000, maxBytes: 1024 * 1024 });
// Largest single message the server may send a sandbox connection. One result
// row is at most maxBytes (sandbox_fetch_json raises before sending a row that
// would go over), so this leaves headroom above the 1 MB default.
const DEFAULT_MAX_MESSAGE_BYTES = 2 * 1024 * 1024;
const MESSAGE_OVERHEAD_BYTES = 64 * 1024;
// Postgres messages passed to the caller are cut to this length.
const MAX_ERROR_MESSAGE_CHARS = 500;

// Relations the login can read that are NOT on the allowlist. An allowlist, not
// a list of forbidden tables: ANY readable table, view, materialized view,
// foreign table or sequence outside READONLY_TABLES, in any schema but the
// system catalogs, counts. So a new table such as organization_memberships, or
// the "session" table connect-pg-simple creates on first use, is covered
// without anyone remembering to add it. Sequences count because
// SELECT last_value FROM users_id_seq reveals how many accounts exist, and
// USAGE alone reveals the same through pg_sequence_last_value(), so ANY
// privilege on a sequence is refused.
// has_any_column_privilege also catches column-level grants such as
// GRANT SELECT (password_hash) ON users, which has_table_privilege misses, and
// grants to PUBLIC (an extension's views, for example). The schema test is a
// regex, not LIKE 'pg\_%', so it can't depend on standard_conforming_strings.
// `tablesParam` is the placeholder holding READONLY_TABLES.
const readableOutsideAllowlist = (tablesParam) => `
  FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
 WHERE c.relkind IN ('r', 'p', 'v', 'm', 'f', 'S')
   AND n.nspname <> 'information_schema' AND n.nspname !~ '^pg_'
   AND NOT (n.nspname = 'public' AND c.relname = ANY(${tablesParam}::text[]))
   AND (has_any_column_privilege(c.oid, 'SELECT')
        OR (c.relkind = 'S' AND has_sequence_privilege(c.oid, 'SELECT, USAGE, UPDATE')))`;

// Refuses to run when the login can do more than read the allowlist. MEMBER is
// transitive, so a group role that later gained SUPERUSER is caught too.
const GUARD_SQL = `
SELECT (session_user <> current_user
  OR EXISTS (SELECT 1 FROM pg_roles x
             WHERE pg_has_role(session_user, x.oid, 'MEMBER')
               AND (x.rolsuper OR x.rolcreaterole OR x.rolcreatedb OR x.rolbypassrls OR x.rolreplication
                    OR x.rolname NOT IN (session_user::text, $1)))
  OR EXISTS (SELECT 1 ${readableOutsideAllowlist('$2')})) AS unsafe`;

// Only run after the guard refused, to say why in the server log. Relation
// names are not secrets, but they still never go to the caller.
const UNEXPECTED_RELATIONS_SQL = `
SELECT format('%I.%I', n.nspname, c.relname) AS name ${readableOutsideAllowlist('$1')}
 ORDER BY 1 LIMIT 20`;

// Per allowlisted table: the lowest and highest organization_id, and whether
// any row lacks one (impossible while the column is NOT NULL, but then this
// check would silently pass those rows). Every table needs organization_id: a
// test in sandbox.test.js fails if one is added to READONLY_TABLES without it.
// min/max and IS NULL are answered from the organization_id indexes.
// The names are interpolated, so they must stay plain identifiers.
for (const table of READONLY_TABLES) {
  if (!/^[a-z_]+$/.test(table)) throw new Error(`sqlSandbox: unexpected table name ${table}`);
}
const TENANCY_SQL = READONLY_TABLES.map(
  (table) =>
    `SELECT '${table}' AS relation, min(organization_id) AS lo, max(organization_id) AS hi, ` +
    `EXISTS (SELECT 1 FROM public.${table} WHERE organization_id IS NULL) AS has_null FROM public.${table}`
).join('\nUNION ALL\n');

// The allowlisted tables that hold a row the caller's organization doesn't own.
function foreignTables(rows, organizationId) {
  return rows
    .filter((r) => r.has_null || (r.lo !== null && (r.lo !== organizationId || r.hi !== organizationId)))
    .map((r) => r.relation);
}

class SandboxError extends Error {
  constructor(status, message, cause) {
    super(message);
    this.name = 'SandboxError';
    this.status = status;
    if (cause) this.cause = cause;
  }
}

function formatMegabytes(bytes) {
  const mb = bytes / (1024 * 1024);
  return Number.isInteger(mb) ? String(mb) : mb.toFixed(1);
}

function truncate(text, max = MAX_ERROR_MESSAGE_CHARS) {
  const value = String(text);
  return value.length > max ? `${value.slice(0, max)}… (truncated)` : value;
}

function mapError(err, { timeoutMs, maxBytes }) {
  if (err instanceof SandboxError) return err;
  if (err instanceof MessageTooLargeError) {
    return new SandboxError(
      400,
      'The query made the server send an oversized message (for example an error that repeats a huge value). Use smaller values.',
      err
    );
  }
  // Only errors the Postgres server sent back have a SQLSTATE. Node's own
  // network errors also have a `code` (ECONNREFUSED, ETIMEDOUT...), and their
  // message names the host and port, so they must never reach the caller.
  const code = err instanceof DatabaseError ? err.code || '' : '';

  if (code === '57014') {
    return new SandboxError(400, `Query exceeded the ${timeoutMs / 1000}-second time limit.`, err);
  }
  if (code === '54000' && /^result is larger than/.test(err.message)) {
    return new SandboxError(400, `Result is larger than ${formatMegabytes(maxBytes)} MB. Select fewer columns or rows.`, err);
  }
  if (code === '53300') {
    return logged(new SandboxError(503, 'Too many queries are running. Try again in a moment.', err));
  }
  if (code === '55P03') {
    return logged(new SandboxError(503, 'The database is busy. Try again in a moment.', err));
  }
  // No SQLSTATE means a network or driver error. Connection, auth, catalog,
  // resource, shutdown/terminated, internal and PL/pgSQL errors are ours, and
  // their text can leak role names, hosts or ports.
  if (!code || /^(08|28|3D|53|57P|XX|P0)/.test(code)) {
    return logged(new SandboxError(503, UNAVAILABLE, err));
  }
  return new SandboxError(400, truncate(err.message), err);
}

// For the refusal log line only. Must never turn a refusal into anything else.
async function describeUnexpectedRelations(client) {
  try {
    const { rows } = await client.query(UNEXPECTED_RELATIONS_SQL, [READONLY_TABLES]);
    return rows.length ? `. It can also read: ${rows.map((r) => r.name).join(', ')}` : '';
  } catch {
    return '';
  }
}

function logged(sandboxError) {
  const cause = sandboxError.cause;
  console.error('[sql sandbox]', sandboxError.message, cause ? `(${cause.code || 'no code'}: ${truncate(cause.message)})` : '');
  return sandboxError;
}

/**
 * @param {object} config pg connection config for the sandbox LOGIN role
 * @param {{ maxConnections?: number, maxMessageBytes?: number }} [options]
 */
function createSandbox(config, { maxConnections = 2, maxMessageBytes = DEFAULT_MAX_MESSAGE_BYTES } = {}) {
  // Deliberately no statement_timeout/options here: startup parameters can be
  // overridden from SQL, and Neon's pooler rejects them. Limits are set per
  // transaction in run().
  const pool = new Pool({
    ...config,
    max: maxConnections,
    connectionTimeoutMillis: 10000,
    application_name: 'arrear-sandbox',
    Client: guardedClientClass(maxMessageBytes),
  });
  pool.on('error', (err) => console.error('[sql sandbox] idle connection error:', err.message));

  /**
   * Runs one read-only query and returns its rows as plain objects.
   * @param {string} sql a single SELECT/VALUES statement (one trailing ; allowed)
   * @param {{ organizationId: number, rowLimit?: number, timeoutMs?: number, maxBytes?: number }} options
   *   organizationId is the caller's organization (req.membership.organizationId).
   * @returns {Promise<object[]>}
   */
  async function run(sql, { organizationId, ...limits } = {}) {
    const { rowLimit, timeoutMs, maxBytes } = { ...DEFAULT_LIMITS, ...limits };
    // These end up in SQL text, so they must be trusted integers, never user input.
    for (const [key, value] of Object.entries({ rowLimit, timeoutMs, maxBytes })) {
      if (!Number.isInteger(value) || value < 1) throw new Error(`sqlSandbox: ${key} must be a positive integer`);
    }
    if (!Number.isInteger(organizationId) || organizationId < 1 || organizationId > MAX_INT4) {
      throw new Error('sqlSandbox: organizationId must be a positive integer');
    }
    if (maxBytes + MESSAGE_OVERHEAD_BYTES > maxMessageBytes) {
      throw new Error('sqlSandbox: maxBytes must leave 64 KB of headroom under maxMessageBytes');
    }
    if (typeof sql !== 'string' || !sql.trim()) {
      throw new SandboxError(400, 'Query is empty.');
    }
    const text = sql.trim().replace(/;\s*$/, '');

    let client;
    try {
      client = await pool.connect();
    } catch (err) {
      throw mapError(err, { timeoutMs, maxBytes });
    }
    // A query that kills its own backend (or a sibling's) makes the client
    // emit 'error'. SandboxClient (sqlSandboxGuards.js) listens for that from
    // the moment it is created; an unhandled 'error' event would crash Node.

    try {
      await client.query(
        `BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY; SET LOCAL statement_timeout = ${timeoutMs}; ` +
          `SET LOCAL lock_timeout = 2000; SET LOCAL idle_in_transaction_session_timeout = ${timeoutMs + 5000}`
      );

      const guard = await client.query(GUARD_SQL, [READONLY_GROUP, READONLY_TABLES]);
      if (guard.rows.length !== 1 || guard.rows[0].unsafe !== false) {
        console.error(
          '[sql sandbox] refusing to run: the sandbox login is over-privileged ' +
            `(it must be a plain LOGIN role whose only membership is ${READONLY_GROUP}, ` +
            `able to read only ${READONLY_TABLES.join(', ')})` +
            (await describeUnexpectedRelations(client))
        );
        throw new SandboxError(503, UNAVAILABLE);
      }

      // The guard above was the transaction's first snapshot-taking statement
      // (SET LOCAL takes none), so under REPEATABLE READ it fixed the snapshot
      // that this check and the analyst's query both reuse. Keep the guard (or
      // any other query) before this check and the DECLARE in the same transaction.
      let tenancy;
      try {
        tenancy = await client.query(TENANCY_SQL);
      } catch (err) {
        // Not the analyst's fault (e.g. a table without organization_id): never a 400.
        throw logged(new SandboxError(503, UNAVAILABLE, err));
      }
      const foreign = foreignTables(tenancy.rows, organizationId);
      if (tenancy.rows.length !== READONLY_TABLES.length || foreign.length) {
        console.error(
          '[sql sandbox] refusing to run: sandboxed SQL is not scoped by organization yet, and ' +
            `${foreign.join(', ') || 'the tenancy check'} holds rows that organization ${organizationId} does not own (D13)`
        );
        throw new SandboxError(503, UNAVAILABLE);
      }

      // Nothing is appended after the analyst's text, so a trailing "-- comment"
      // or a stray ")" can't change what runs. queryMode 'extended' makes the
      // server reject more than one statement.
      await client.query({
        text: `DECLARE sandbox_cursor NO SCROLL CURSOR FOR\n${text}`,
        queryMode: 'extended',
        query_timeout: timeoutMs + 2000,
      });
      // ::text so pg doesn't JSON.parse the rows itself: parseJsonExact keeps
      // big integers and long decimals exact instead of rounding them.
      const result = await client.query({
        text: 'SELECT j::text AS j FROM public.sandbox_fetch_json($1, $2, $3) AS j',
        values: ['sandbox_cursor', rowLimit, maxBytes],
        query_timeout: timeoutMs + 2000,
      });
      return result.rows.map((row) => parseJsonExact(row.j));
    } catch (err) {
      throw mapError(err, { timeoutMs, maxBytes });
    } finally {
      // Always destroy, never ROLLBACK first: awaiting ROLLBACK on a backend the
      // query just killed would hang or throw. Ending the backend rolls back.
      client.release(true);
    }
  }

  return { run, end: () => pool.end(), pool };
}

// The app-wide sandbox, built on first use from the environment.
let defaultSandbox = null;
let loggedUnconfigured = false;

function sandboxStatus(env = process.env) {
  const { config, reason } = getSandboxConnectionConfig(env);
  return config
    ? { configured: true, description: describeConnection(config) }
    : { configured: false, reason };
}

async function runReadOnlyQuery(sql, options) {
  if (!defaultSandbox) {
    const { config, reason } = getSandboxConnectionConfig();
    if (!config) {
      if (!loggedUnconfigured) {
        console.error(`[sql sandbox] not configured (${reason}); untrusted queries are refused.`);
        loggedUnconfigured = true;
      }
      throw new SandboxError(503, UNAVAILABLE);
    }
    defaultSandbox = createSandbox(config);
  }
  return defaultSandbox.run(sql, options);
}

async function endDefaultSandbox() {
  if (defaultSandbox) {
    const sandbox = defaultSandbox;
    defaultSandbox = null;
    await sandbox.end();
  }
}

module.exports = {
  createSandbox,
  runReadOnlyQuery,
  endDefaultSandbox,
  sandboxStatus,
  SandboxError,
  DEFAULT_LIMITS,
  READONLY_GROUP,
  READONLY_TABLES,
  TENANCY_SQL,
};
