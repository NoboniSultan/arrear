const pool = require('../config/db');
const { organizationIdOf } = require('./scope');

// Every query here is scoped to one organization (D14). Rules are named by
// their public id (D15): every id these functions take or return is one.
// Lookups and updates return null when the rule doesn't exist or belongs to
// another organization; callers answer 404 for both.

// What the API returns for a rule: an explicit list, never r.*. RULE_JOINS
// supplies p.
const RULE_COLUMNS = `
  r.public_id AS id, p.public_id AS program_id, r.name, r.description, r.sql_query, r.version,
  r.status, r.created_by, r.created_at, r.updated_at,
  p.name AS program_name, p.full_name AS program_full_name`;

const RULE_JOINS = `
  JOIN programs p ON p.id = r.program_id AND p.organization_id = r.organization_id`;

// Runs an UPDATE on the caller's rule `id` and returns the updated rule in the
// usual shape, or null. `set` is a fixed SQL fragment from this module, never
// request input; its placeholders start at $3.
async function updateRule(scope, id, set, values = []) {
  const { rows } = await pool.query(
    `
    WITH updated AS (
      UPDATE rules SET ${set}, updated_at = now()
       WHERE public_id = $1 AND organization_id = $2
      RETURNING *
    )
    SELECT ${RULE_COLUMNS}
    FROM updated r
    ${RULE_JOINS}
    `,
    [id, organizationIdOf(scope), ...values]
  );
  return rows[0] || null;
}

// programId (a public id) and status arrive validated by the controller.
async function getAll(scope, { programId, status } = {}) {
  const values = [organizationIdOf(scope)];
  const conditions = ['r.organization_id = $1'];

  if (programId) {
    values.push(programId);
    conditions.push(`p.public_id = $${values.length}`);
  }
  if (status) {
    values.push(status);
    conditions.push(`r.status = $${values.length}`);
  }

  const { rows } = await pool.query(
    `
    SELECT ${RULE_COLUMNS}
    FROM rules r
    ${RULE_JOINS}
    WHERE ${conditions.join(' AND ')}
    ORDER BY r.updated_at DESC, r.id DESC
    `,
    values
  );
  return rows;
}

async function getById(scope, id) {
  const { rows } = await pool.query(
    `
    SELECT ${RULE_COLUMNS}
    FROM rules r
    ${RULE_JOINS}
    WHERE r.public_id = $1 AND r.organization_id = $2
    `,
    [id, organizationIdOf(scope)]
  );
  return rows[0] || null;
}

// programId is a public id. The program must belong to the caller's
// organization: the INSERT ... SELECT inserts nothing otherwise, and the
// caller gets null (a 400, never a row in someone else's program). The
// composite foreign key from migration 004 is the database's own backstop for
// the same rule.
async function create(scope, { programId, name, description, sqlQuery, createdBy }) {
  const { rows } = await pool.query(
    `
    WITH inserted AS (
      INSERT INTO rules (organization_id, program_id, name, description, sql_query, version, status, created_by)
      SELECT p.organization_id, p.id, $3, $4, $5, 1, 'draft', $6
        FROM programs p
       WHERE p.public_id = $1 AND p.organization_id = $2
      RETURNING *
    )
    SELECT ${RULE_COLUMNS}
    FROM inserted r
    ${RULE_JOINS}
    `,
    [programId, organizationIdOf(scope), name, description, sqlQuery, createdBy]
  );
  return rows[0] || null;
}

// Only touches fields that were actually passed — the controller is
// responsible for checking whether the rule's current status allows edits
// at all before calling this.
async function update(scope, id, { name, description, sqlQuery }) {
  return updateRule(
    scope,
    id,
    'name = coalesce($3, name), description = coalesce($4, description), sql_query = coalesce($5, sql_query)',
    [name, description, sqlQuery]
  );
}

async function setStatus(scope, id, status) {
  return updateRule(scope, id, 'status = $3', [status]);
}

// Called on review approval: the rule's SQL becomes the new finalized
// version and the rule goes live.
async function activateVersion(scope, id, version) {
  return updateRule(scope, id, "status = 'active', version = $3", [version]);
}

module.exports = { getAll, getById, create, update, setStatus, activateVersion };
