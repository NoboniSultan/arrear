const pool = require('../config/db');
const { organizationIdOf } = require('./scope');

// rule_reviews has no organization_id column yet (D13: D4 replaces it with
// one reviews table that has its own). Until then every query reaches it
// through its rule, filtered by the rule's organization.

// Inserts only if the rule is in the caller's organization; returns null
// otherwise, so a controller bug can't attach a review to another
// organization's rule.
async function create(scope, { ruleId, reviewer, action, notes }) {
  const { rows } = await pool.query(
    `
    INSERT INTO rule_reviews (rule_id, reviewer, action, notes)
    SELECT r.id, $3, $4, $5
      FROM rules r
     WHERE r.id = $1 AND r.organization_id = $2
    RETURNING *
    `,
    [ruleId, organizationIdOf(scope), reviewer, action, notes]
  );
  return rows[0] || null;
}

async function getByRuleId(scope, ruleId) {
  const { rows } = await pool.query(
    `
    SELECT rr.* FROM rule_reviews rr
    JOIN rules r ON r.id = rr.rule_id
    WHERE rr.rule_id = $1 AND r.organization_id = $2
    ORDER BY rr.created_at DESC, rr.id DESC
    `,
    [ruleId, organizationIdOf(scope)]
  );
  return rows;
}

module.exports = { create, getByRuleId };
