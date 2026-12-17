const pool = require('../config/db');
const { organizationIdOf } = require('./scope');

// What the API returns for a note (here and in FlaggedItem.getById, which
// joins flagged_items as fi). Public ids only (D15).
const NOTE_COLUMNS = `
  n.public_id AS id, fi.public_id AS flagged_item_id, n.author, n.note, n.created_at`;

// The organization is the caller's (from the session). flaggedItemId is a
// public id: the INSERT ... SELECT finds the item only in the caller's
// organization, so another organization's item inserts nothing and returns
// null. The composite foreign key from migration 004 is the database's own
// backstop for the same rule.
async function create(scope, { flaggedItemId, author, note }) {
  const { rows } = await pool.query(
    `
    WITH inserted AS (
      INSERT INTO internal_notes (organization_id, flagged_item_id, author, note)
      SELECT fi.organization_id, fi.id, $3, $4
        FROM flagged_items fi
       WHERE fi.public_id = $1 AND fi.organization_id = $2
      RETURNING *
    )
    SELECT ${NOTE_COLUMNS}
    FROM inserted n
    JOIN flagged_items fi ON fi.id = n.flagged_item_id
    `,
    [flaggedItemId, organizationIdOf(scope), author, note]
  );
  return rows[0] || null;
}

module.exports = { create, NOTE_COLUMNS };
