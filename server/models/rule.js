const pool = require('../config/db');
const { organizationIdOf } = require('./scope');

// Every query here is scoped to one organization (D14). Lookups and updates by
// id return null when the rule doesn't exist or belongs to another
// organization; callers answer 404 for both.

// programId and status arrive validated by the controller.
async function getAll(scope, { programId, status } = {}) {
  const values = [organizationIdOf(scope)];
  const conditions = ['r.organization_id = $1'];

  if (programId) {
    values.push(programId);
    conditions.push(`r.program_id = $${values.length}`);
  }
  if (status) {
    values.push(status);
    conditions.push(`r.status = $${values.length}`);
  }

  const { rows } = await pool.query(
    `
    SELECT r.*, p.name AS program_name, p.full_name AS program_full_name
    FROM rules r
    JOIN programs p ON p.id = r.program_id AND p.organization_id = r.organization_id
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
    SELECT r.*, p.name AS program_name, p.full_name AS program_full_name
    FROM rules r
    JOIN programs p ON p.id = r.program_id AND p.organization_id = r.organization_id
    WHERE r.id = $1 AND r.organization_id = $2
    `,
    [id, organizationIdOf(scope)]
  );
  return rows[0] || null;
}

// The program must belong to the caller's organization: the INSERT ... SELECT
// inserts nothing otherwise, and the caller gets null (a 400, never a row in
// someone else's program). The composite foreign key from migration 004 is the
// database's own backstop for the same rule.
async function create(scope, { programId, name, description, sqlQuery, createdBy }) {
  const organizationId = organizationIdOf(scope);
  const { rows } = await pool.query(
    `
    INSERT INTO rules (organization_id, program_id, name, description, sql_query, version, status, created_by)
    SELECT p.organization_id, p.id, $3, $4, $5, 1, 'draft', $6
      FROM programs p
     WHERE p.id = $1 AND p.organization_id = $2
    RETURNING *
    `,
    [programId, organizationId, name, description, sqlQuery, createdBy]
  );
  return rows[0] || null;
}

// Only touches fields that were actually passed — the controller is
// responsible for checking whether the rule's current status allows edits
// at all before calling this.
async function update(scope, id, { name, description, sqlQuery }) {
  const { rows } = await pool.query(
    `
    UPDATE rules
    SET name = coalesce($1, name),
        description = coalesce($2, description),
        sql_query = coalesce($3, sql_query),
        updated_at = now()
    WHERE id = $4 AND organization_id = $5
    RETURNING *
    `,
    [name, description, sqlQuery, id, organizationIdOf(scope)]
  );
  return rows[0] || null;
}

async function setStatus(scope, id, status) {
  const { rows } = await pool.query(
    `UPDATE rules SET status = $1, updated_at = now() WHERE id = $2 AND organization_id = $3 RETURNING *`,
    [status, id, organizationIdOf(scope)]
  );
  return rows[0] || null;
}

// Called on review approval: the rule's SQL becomes the new finalized
// version and the rule goes live.
async function activateVersion(scope, id, version) {
  const { rows } = await pool.query(
    `UPDATE rules SET status = 'active', version = $1, updated_at = now()
      WHERE id = $2 AND organization_id = $3 RETURNING *`,
    [version, id, organizationIdOf(scope)]
  );
  return rows[0] || null;
}

module.exports = { getAll, getById, create, update, setStatus, activateVersion };
