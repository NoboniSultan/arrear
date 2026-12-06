// Applies database migrations from db/migrations/ using node-pg-migrate.
//
// Why a wrapper instead of the node-pg-migrate CLI: the CLI only understands
// DATABASE_URL or the standard PG* variables, while Arrear also uses DB_*
// for local dev. This wrapper uses the app's own connection settings
// (server/config/dbConnection.js), so the migrator always targets the same
// database the app would. Tests call runMigrations() directly.
//
// Usage:
//   npm run migrate:up      apply every pending migration
//   npm run migrate:down    roll back the most recent migration
//   npm run migrate:create -- <name>   new numbered SQL file from the template

require('dotenv').config();
const path = require('node:path');
const { getConnectionConfig, describeConnection } = require('../server/config/dbConnection');

const MIGRATIONS_DIR = path.join(__dirname, 'migrations');
const MIGRATIONS_TABLE = 'pgmigrations';

const silentLogger = { debug() {}, info() {}, warn() {}, error() {} };

/**
 * @param {object} [options]
 * @param {'up'|'down'} [options.direction]
 * @param {number} [options.count] how many to run; defaults to all (up) or one (down)
 * @param {object} [options.databaseUrl] pg connection config; defaults to the app's
 * @param {boolean} [options.silent] suppress node-pg-migrate's progress output
 * @returns {Promise<string[]>} names of the migrations that ran
 */
async function runMigrations({ direction = 'up', count, databaseUrl = getConnectionConfig(), silent = false } = {}) {
  // node-pg-migrate v9 is ESM-only, so it's loaded with import() from this
  // CommonJS file.
  const { runner } = await import('node-pg-migrate');
  const ran = await runner({
    databaseUrl,
    dir: MIGRATIONS_DIR,
    migrationsTable: MIGRATIONS_TABLE,
    direction,
    count: count ?? (direction === 'up' ? Infinity : 1),
    // Refuse to run if an unapplied file sorts before an applied one (e.g.
    // two branches both added 003). Better to stop than apply out of order.
    checkOrder: true,
    // All pending migrations apply together or not at all.
    singleTransaction: true,
    ...(silent ? { logger: silentLogger } : {}),
  });
  return ran.map((m) => m.name);
}

if (require.main === module) {
  const direction = process.argv[2] || 'up';
  if (!['up', 'down'].includes(direction)) {
    console.error(`Unknown command "${direction}". Use "up" or "down".`);
    process.exit(1);
  }

  const config = getConnectionConfig();
  console.log(`Migrating ${direction}: ${describeConnection(config)}`);

  runMigrations({ direction, databaseUrl: config })
    .then((names) => {
      console.log(names.length ? `Done: ${names.join(', ')}` : 'Nothing to migrate; already up to date.');
    })
    .catch((err) => {
      console.error(`Migration failed: ${err.message}`);
      process.exitCode = 1;
    });
}

module.exports = { runMigrations, MIGRATIONS_DIR, MIGRATIONS_TABLE };
