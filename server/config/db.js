const { Pool } = require('pg');
const { getConnectionConfig } = require('./dbConnection');

// Connection pool for Arrear's own Postgres app database. Which database
// (and why the TLS settings look the way they do) is documented in
// dbConnection.js.
const pool = new Pool(getConnectionConfig());

module.exports = pool;
