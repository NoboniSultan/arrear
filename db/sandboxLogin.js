// Creates (or resets) the LOGIN role that rule preview connects as, for LOCAL
// development only. Production (Neon) creates its login by hand; see DEPLOY.md.
//
// Why this isn't a migration: a login role needs a password, and passwords must
// never be committed. Migration 002 creates the password-less group role
// arrear_readonly (WHAT sandboxed SQL may read); this script creates a login
// (WHO connects) and adds it to that group.
//
// Usage:
//   npm run migrate:up                               (creates arrear_readonly first)
//   npm run sandbox:login                            (login name defaults to arrear_sandbox)
//   npm run sandbox:login -- --name arrear_sandbox
//
// It generates a fresh random password each run and prints the two lines to
// paste into .env. There is deliberately no --password flag: a password typed on
// the command line ends up in shell history and in `ps` output.

require('dotenv').config();
const crypto = require('node:crypto');
const { getConnectionConfig, describeConnection } = require('../server/config/dbConnection');

const READONLY_GROUP = 'arrear_readonly';
const ROLE_NAME_PATTERN = /^[a-z_][a-z0-9_]{0,62}$/;

/**
 * Makes `name` a LOGIN role with `password`, no admin powers, and membership in
 * arrear_readonly only. Safe to run again: an existing role gets a new password.
 * Throws if the role ends up with any other privileges.
 *
 * @param {import('pg').Client} client connected as a role with CREATEROLE (or a superuser)
 * @param {{ name: string, password: string, connectionLimit?: number }} options
 */
async function ensureSandboxLogin(client, { name, password, connectionLimit = 4 }) {
  if (!ROLE_NAME_PATTERN.test(name || '') || name === READONLY_GROUP) {
    throw new Error(`Invalid sandbox login name "${name}". Use lowercase letters, digits and _.`);
  }
  if (typeof password !== 'string' || password.length < 12) {
    throw new Error('The sandbox password must be at least 12 characters.');
  }
  const limit = Number(connectionLimit);
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
    throw new Error('connectionLimit must be a whole number between 1 and 100.');
  }

  const { rows: groupRows } = await client.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [READONLY_GROUP]);
  if (groupRows.length === 0) {
    throw new Error(`Role ${READONLY_GROUP} does not exist yet. Run \`npm run migrate:up\` first.`);
  }

  const { rows: existing } = await client.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [name]);
  if (existing.length > 0 && name === (await currentUser(client))) {
    throw new Error(`Refusing to turn the role you are connected as (${name}) into the sandbox login.`);
  }
  // An existing role is only reset if it already looks like a sandbox login.
  // Otherwise a typo in --name (say, "postgres") would strip an admin role's
  // powers and replace its password without any error.
  if (existing.length > 0) {
    const { rows: [role] } = await client.query(
      `SELECT r.rolsuper OR r.rolcreaterole OR r.rolcreatedb OR r.rolreplication OR r.rolbypassrls AS admin,
              EXISTS (SELECT 1 FROM pg_auth_members m JOIN pg_roles g ON g.oid = m.roleid
                       WHERE m.member = r.oid AND g.rolname <> $2) AS other_memberships,
              -- Members that receive the role's privileges. On PG16+ a non-superuser
              -- CREATEROLE role that creates a role gets an ADMIN-only membership
              -- in it (no INHERIT, no SET), which grants nothing, so it doesn't
              -- count. to_jsonb keeps this working on PG<16, which lacks those columns.
              EXISTS (SELECT 1 FROM pg_auth_members m
                       WHERE m.roleid = r.oid
                         AND (COALESCE((to_jsonb(m)->>'inherit_option')::boolean, true)
                              OR COALESCE((to_jsonb(m)->>'set_option')::boolean, true))) AS has_members,
              EXISTS (SELECT 1 FROM pg_shdepend d
                       WHERE d.refclassid = 'pg_authid'::regclass AND d.refobjid = r.oid AND d.deptype = 'o')
                OR EXISTS (SELECT 1 FROM pg_database WHERE datdba = r.oid) AS owns_objects
         FROM pg_roles r WHERE r.rolname = $1`,
      [name, READONLY_GROUP]
    );
    const problems = Object.entries(role).filter(([, value]) => value).map(([key]) => key.replace('_', ' '));
    if (problems.length > 0) {
      throw new Error(
        `Role ${name} already exists and doesn't look like a sandbox login (${problems.join(', ')}). ` +
          'Refusing to change it; pick another --name.'
      );
    }
  }

  // CREATE/ALTER ROLE can't take $1 parameters, so the name is validated above
  // and both values are quoted by the driver.
  const role = client.escapeIdentifier(name);
  const login = `LOGIN PASSWORD ${client.escapeLiteral(password)} INHERIT CONNECTION LIMIT ${limit}`;
  if (existing.length > 0) {
    // The pre-check above already refused any admin attribute, so only the
    // login settings change. (A non-superuser may not even name NOSUPERUSER,
    // NOREPLICATION or NOBYPASSRLS in ALTER ROLE.)
    await client.query(`ALTER ROLE ${role} WITH ${login}`);
  } else {
    await client.query(
      `CREATE ROLE ${role} WITH ${login} NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS`
    );
  }

  // Backstops in case a code path ever forgets its own limits. They must sit on
  // the login role: settings on a group role don't apply to its members.
  await client.query(`ALTER ROLE ${role} SET statement_timeout = '10s'`);
  await client.query(`ALTER ROLE ${role} SET idle_in_transaction_session_timeout = '15s'`);
  await client.query(`ALTER ROLE ${role} SET default_transaction_read_only = on`);
  await client.query(`GRANT ${client.escapeIdentifier(READONLY_GROUP)} TO ${role}`);

  // Post-check: no admin attributes, and a member of nothing but arrear_readonly
  // (MEMBER is transitive, so this also covers roles granted to those roles).
  const { rows: extra } = await client.query(
    `SELECT x.rolname
       FROM pg_roles x
      WHERE pg_has_role($1, x.oid, 'MEMBER')
        AND (x.rolsuper OR x.rolcreaterole OR x.rolcreatedb OR x.rolbypassrls OR x.rolreplication
             OR x.rolname NOT IN ($1, $2))`,
    [name, READONLY_GROUP]
  );
  if (extra.length > 0) {
    throw new Error(
      `Sandbox login ${name} has extra privileges through: ${extra.map((r) => r.rolname).join(', ')}. ` +
        'Revoke them by hand before using it.'
    );
  }
}

async function currentUser(client) {
  const { rows } = await client.query('SELECT current_user AS name');
  return rows[0].name;
}

function parseName(argv) {
  const i = argv.indexOf('--name');
  return i === -1 ? 'arrear_sandbox' : argv[i + 1];
}

async function main() {
  if (process.env.DATABASE_URL) {
    throw new Error(
      'DATABASE_URL is set, so this looks like a hosted database. This script is for local ' +
        'development only; create the hosted sandbox login by hand (see DEPLOY.md).'
    );
  }

  const name = parseName(process.argv.slice(2));
  if (name === process.env.DB_USER) {
    throw new Error(`--name must not be the app's own role (${name}).`);
  }

  const { Client } = require('pg');
  const config = getConnectionConfig();
  const client = new Client(config);
  await client.connect();
  try {
    const password = crypto.randomBytes(24).toString('base64url');
    await ensureSandboxLogin(client, { name, password });
    console.log(`Sandbox login ${name} is ready on ${describeConnection(config)}.`);
    console.log('Add these lines to your .env (replacing any old ones), then restart the server:\n');
    console.log(`DB_SANDBOX_USER=${name}`);
    console.log(`DB_SANDBOX_PASSWORD=${password}`);
  } finally {
    await client.end();
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error(`sandbox:login failed: ${err.message}`);
    process.exitCode = 1;
  });
}

module.exports = { ensureSandboxLogin, READONLY_GROUP };
