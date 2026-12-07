const { Pool } = require('pg');
const { getConnectionConfig } = require('./dbConnection');

// Connection pool for Arrear's own Postgres app database. Which database
// (and why the TLS settings look the way they do) is documented in
// dbConnection.js.
//
// Never run analyst-written SQL on this pool: it has the app's full
// privileges. Untrusted SQL goes through services/sqlSandbox.js.
const pool = new Pool(getConnectionConfig());

// An idle connection can be closed by the server (e.g. Neon scaling to zero).
// pg-pool reports that as an 'error' event; without a listener Node would crash.
pool.on('error', (err) => {
  console.error('Idle database connection error:', err.message);
});

module.exports = pool;
