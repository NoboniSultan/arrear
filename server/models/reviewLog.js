const pool = require('../config/db');
const { organizationIdOf } = require('./scope');

// review_log has no organization_id column yet (D13: D4 replaces it with one
// reviews table that has its own). It is read through its flagged item, in
// FlaggedItem.getById and getGlobalAuditLog.

// What the API returns for a review log entry. Public ids only (D15).
const REVIEW_LOG_COLUMNS = `
  rl.public_id AS id, fi.public_id AS flagged_item_id, rl.reviewer, rl.action, rl.notes, rl.timestamp`;

// flaggedItemId is a public id. Inserts only if the flagged item is in the
// caller's organization; returns null otherwise, so a controller bug can't
// attach a review to another organization's item.
async function create(scope, { flaggedItemId, reviewer, action, notes }) {
  const { rows } = await pool.query(
    `
    WITH inserted AS (
      INSERT INTO review_log (flagged_item_id, reviewer, action, notes)
      SELECT fi.id, $3, $4, $5
        FROM flagged_items fi
       WHERE fi.public_id = $1 AND fi.organization_id = $2
      RETURNING *
    )
    SELECT ${REVIEW_LOG_COLUMNS}
    FROM inserted rl
    JOIN flagged_items fi ON fi.id = rl.flagged_item_id
    `,
    [flaggedItemId, organizationIdOf(scope), reviewer, action, notes]
  );
  return rows[0] || null;
}

module.exports = { create };
