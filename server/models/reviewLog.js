const pool = require('../config/db');
const { organizationIdOf } = require('./scope');

// review_log has no organization_id column yet (D13: D4 replaces it with one
// reviews table that has its own). It is read through its flagged item, in
// FlaggedItem.getById and getGlobalAuditLog.

// Inserts only if the flagged item is in the caller's organization; returns
// null otherwise, so a controller bug can't attach a review to another
// organization's item.
async function create(scope, { flaggedItemId, reviewer, action, notes }) {
  const { rows } = await pool.query(
    `
    INSERT INTO review_log (flagged_item_id, reviewer, action, notes)
    SELECT fi.id, $3, $4, $5
      FROM flagged_items fi
     WHERE fi.id = $1 AND fi.organization_id = $2
    RETURNING *
    `,
    [flaggedItemId, organizationIdOf(scope), reviewer, action, notes]
  );
  return rows[0] || null;
}

module.exports = { create };
