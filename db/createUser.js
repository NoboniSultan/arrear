// The ONLY way accounts get created — there is deliberately no public
// registration endpoint anywhere in the API. Run this from the machine
// that has access to the app's Postgres database (same .env as the server).
//
// Usage:
//   node db/createUser.js --email you@example.com --password "..." --name "Your Name" --role owner [--org demo]
//
// --role is the user's role in the organization (D8): owner or analyst,
// defaulting to analyst. --org is the organization's slug; it can be left out
// while the database has exactly one ACTIVE organization (migration 003
// creates "demo").

require('dotenv').config();
const { hashPassword } = require('../server/services/authService');

const VALID_ROLES = ['owner', 'analyst'];
const MIN_PASSWORD_LENGTH = 8;
const USAGE =
  'Usage: node db/createUser.js --email you@example.com --password "..." --name "Your Name" --role owner [--org <slug>]';

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i].startsWith('--')) {
      args[argv[i].slice(2)] = argv[i + 1];
      i += 1;
    }
  }
  return args;
}

// The organization the new account joins: the one named by slug, or the only
// active one. Throws rather than guessing.
async function chooseOrganization(client, orgSlug) {
  if (orgSlug !== undefined) {
    const { rows } = await client.query(
      'SELECT id, slug, is_active FROM organizations WHERE slug = $1 FOR KEY SHARE',
      [orgSlug]
    );
    if (rows.length === 0) throw new Error(`No organization with slug "${orgSlug}".`);
    if (!rows[0].is_active) throw new Error(`Organization "${orgSlug}" is deactivated.`);
    return rows[0];
  }
  const { rows } = await client.query(
    'SELECT id, slug FROM organizations WHERE is_active ORDER BY id LIMIT 2 FOR KEY SHARE'
  );
  if (rows.length === 0) {
    const { rows: [any] } = await client.query('SELECT EXISTS (SELECT 1 FROM organizations) AS exists');
    throw new Error(any.exists
      ? 'Every organization is deactivated. Reactivate one, or pass --org <slug> for an active one.'
      : 'There are no organizations. Migration 003 creates "demo"; run `npm run migrate:up` on a new database.');
  }
  if (rows.length > 1) {
    throw new Error('There is more than one active organization, so --org <slug> is required.');
  }
  return rows[0];
}

/**
 * Creates a user and their membership in one organization, in one transaction:
 * either both rows exist afterwards or neither does.
 *
 * @param {import('pg').PoolClient | import('pg').Client} client a dedicated connection (not a Pool)
 * @param {{ email: string, password: string, name: string, role?: string, orgSlug?: string }} options
 */
async function createAccount(client, { email, password, name, role = 'analyst', orgSlug }) {
  if (!email || !password || !name) {
    throw new Error('--email, --password, and --name are all required.');
  }
  if (!VALID_ROLES.includes(role)) {
    throw new Error(`Invalid --role "${role}". Must be one of: ${VALID_ROLES.join(', ')}.`);
  }
  if (password.length < MIN_PASSWORD_LENGTH) {
    throw new Error(`Password must be at least ${MIN_PASSWORD_LENGTH} characters.`);
  }

  const normalizedEmail = email.trim().toLowerCase();
  // bcrypt is slow on purpose; hash before the transaction starts.
  const passwordHash = await hashPassword(password);

  await client.query('BEGIN');
  try {
    const organization = await chooseOrganization(client, orgSlug);

    const existing = await client.query('SELECT 1 FROM users WHERE email = $1', [normalizedEmail]);
    if (existing.rows.length > 0) {
      throw new Error(`A user with email "${normalizedEmail}" already exists. Refusing to create a duplicate.`);
    }

    // users.role is deprecated (migration 003) and left at its default.
    const { rows: [user] } = await client.query(
      `INSERT INTO users (email, password_hash, full_name)
       VALUES ($1, $2, $3)
       RETURNING id, email, full_name`,
      [normalizedEmail, passwordHash, name]
    );
    await client.query(
      'INSERT INTO organization_memberships (organization_id, user_id, role) VALUES ($1, $2, $3)',
      [organization.id, user.id, role]
    );
    await client.query('COMMIT');
    return { ...user, role, organization: organization.slug };
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  }
}

async function main() {
  const { email, password, name, role, org } = parseArgs(process.argv.slice(2));
  const pool = require('../server/config/db');
  const client = await pool.connect();
  try {
    const user = await createAccount(client, { email, password, name, role, orgSlug: org });
    console.log(`Created user #${user.id}: ${user.full_name} <${user.email}> (${user.role} in ${user.organization})`);
  } finally {
    client.release();
    await pool.end();
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error(`Failed to create user: ${err.message}`);
    console.error(`\n${USAGE}`);
    process.exitCode = 1;
  });
}

module.exports = { createAccount, parseArgs, VALID_ROLES };
