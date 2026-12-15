const pool = require('../config/db');
const { assertOrganizationId } = require('./organizationId');

// organizationId is the caller's (from the session). If the flagged item
// belongs to another organization, the composite foreign key rejects the insert.
async function create({ organizationId, flaggedItemId, author, note }) {
  assertOrganizationId(organizationId);
  const { rows } = await pool.query(
    `
    INSERT INTO internal_notes (organization_id, flagged_item_id, author, note)
    VALUES ($1, $2, $3, $4)
    RETURNING *
    `,
    [organizationId, flaggedItemId, author, note]
  );
  return rows[0];
}

async function getByFlaggedItemId(flaggedItemId) {
  const { rows } = await pool.query(
    'SELECT * FROM internal_notes WHERE flagged_item_id = $1 ORDER BY created_at ASC',
    [flaggedItemId]
  );
  return rows;
}

module.exports = { create, getByFlaggedItemId };
