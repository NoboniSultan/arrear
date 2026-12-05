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

// A credential-free description of a connection, safe to print in logs.
function describeConnection(config) {
  if (config.connectionString) {
    const url = new URL(config.connectionString);
    return `${url.pathname.replace(/^\//, '')} on ${url.hostname}`;
  }
  return `${config.database} on ${config.host || 'localhost'}`;
}

module.exports = { getConnectionConfig, describeConnection };
