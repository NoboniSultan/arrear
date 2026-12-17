const pool = require('../config/db');
const { organizationIdOf } = require('./scope');

// The organization is the caller's (from the session). If the flagged item
// belongs to another organization, the composite foreign key rejects the
// insert. Notes are read with their flagged item (FlaggedItem.getById).
async function create(scope, { flaggedItemId, author, note }) {
  const organizationId = organizationIdOf(scope);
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

module.exports = { create };
