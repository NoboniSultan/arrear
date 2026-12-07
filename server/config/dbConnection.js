// Connection settings for Arrear's own Postgres app database, shared by the
// app's pool (config/db.js) and the migration runner (db/migrate.js), so
// "which database" is defined in exactly one place.
//
// NOTE: this is NOT a connection to Epic Clarity. Clarity access (read-only,
// via whatever driver/VPN path the health system requires) will be wired up
// as a separate connection/module later. It should never share these settings.
//
// DATABASE_URL (set in production; see DEPLOY.md for Neon's free tier)
// takes precedence when present. Neon's connection strings already include
// `?sslmode=require`, and node-postgres reads that directly from the URL.
// Passing a *separate* `ssl` option alongside a connection string that has
// `sslmode` in it is silently ignored by node-postgres, so it isn't added
// here. Deliberately NOT using `ssl: { rejectUnauthorized: false }`: Neon
// terminates TLS with a Let's Encrypt-issued, publicly-trusted certificate
// (not self-signed), so certificate verification should stay on. That flag
// exists to work around self-signed certs and would be a pure security
// downgrade here for no benefit. See https://neon.com/docs/connect/connect-securely.
//
// Local dev has no DATABASE_URL and keeps using the discrete DB_* vars
// against a plain local Postgres with no TLS.
require('dotenv').config();

function getConnectionConfig() {
  if (process.env.DATABASE_URL) {
    return { connectionString: process.env.DATABASE_URL };
  }
  return {
    host: process.env.DB_HOST,
    port: process.env.DB_PORT,
    database: process.env.DB_NAME,
    user: process.env.DB_USER,
    password: process.env.DB_PASSWORD,
  };
}

// Connection settings for the rule-preview sandbox (server/services/sqlSandbox.js):
// a separate LOGIN role that is a member of arrear_readonly (migration 002) and can
// read only allowlisted tables. Returns { config, reason }: config is null when the
// sandbox isn't configured, and reason says why.
//
// It NEVER falls back to the app's own connection. A missing setting means
// previews are switched off (503), not that they run with the app's privileges.
// Empty strings count as unset (the test config sets DATABASE_URL to '').
//
//   Production: SANDBOX_DATABASE_URL, Neon's direct (non "-pooler") host.
//   Local dev:  DB_SANDBOX_USER / DB_SANDBOX_PASSWORD with the DB_HOST/DB_PORT/
//               DB_NAME above, printed by `npm run sandbox:login`.
function getSandboxConnectionConfig(env = process.env) {
  const appUrl = env.DATABASE_URL || '';
  const sandboxUrl = env.SANDBOX_DATABASE_URL || '';

  if (sandboxUrl) {
    let url;
    try {
      url = new URL(sandboxUrl);
    } catch {
      return { config: null, reason: 'SANDBOX_DATABASE_URL is not a valid URL' };
    }
    if (sandboxUrl === appUrl) {
      return { config: null, reason: 'SANDBOX_DATABASE_URL must not be the same as DATABASE_URL' };
    }
    if (appUrl && safeUsername(appUrl) === url.username) {
      return { config: null, reason: 'SANDBOX_DATABASE_URL must use a different role than DATABASE_URL' };
    }
    // Each preview runs one transaction and then destroys its connection, and
    // the sandbox relies on session state (SET LOCAL, a cursor) that a
    // transaction-mode pooler doesn't promise to keep. Use the direct host.
    if (url.hostname.includes('-pooler')) {
      return { config: null, reason: 'SANDBOX_DATABASE_URL must use the direct host, not a "-pooler" host' };
    }
    return { config: { connectionString: sandboxUrl }, reason: null };
  }

  if (appUrl) {
    return { config: null, reason: 'SANDBOX_DATABASE_URL is not set' };
  }

  const user = env.DB_SANDBOX_USER || '';
  if (!user) {
    return { config: null, reason: 'DB_SANDBOX_USER is not set (run `npm run sandbox:login`)' };
  }
  if (user === (env.DB_USER || '')) {
    return { config: null, reason: 'DB_SANDBOX_USER must be a different role than DB_USER' };
  }
  return {
    config: {
      host: env.DB_HOST,
      port: env.DB_PORT,
      database: env.DB_NAME,
      user,
      password: env.DB_SANDBOX_PASSWORD || undefined,
    },
    reason: null,
  };
}

function safeUsername(connectionString) {
  try {
    return new URL(connectionString).username;
  } catch {
    return null;
  }
}

// A credential-free description of a connection, safe to print in logs.
function describeConnection(config) {
  if (config.connectionString) {
    const url = new URL(config.connectionString);
    const as = url.username ? ` as ${decodeURIComponent(url.username)}` : '';
    return `${url.pathname.replace(/^\//, '')} on ${url.hostname}${as}`;
  }
  const as = config.user ? ` as ${config.user}` : '';
  return `${config.database} on ${config.host || 'localhost'}${as}`;
}

module.exports = { getConnectionConfig, getSandboxConnectionConfig, describeConnection };
