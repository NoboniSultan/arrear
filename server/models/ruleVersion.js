const pool = require('../config/db');
const { organizationIdOf } = require('./scope');

// Permanent history — rows here are never updated or deleted after insert.
// The organization is the caller's (from the session). If the rule belongs to
// another organization, the composite foreign key rejects the insert.
async function create(scope, { ruleId, version, sqlQuery, changeNotes, finalizedBy }) {
  const organizationId = organizationIdOf(scope);
  const { rows } = await pool.query(
    `
    INSERT INTO rule_versions (organization_id, rule_id, version, sql_query, change_notes, finalized_by)
    VALUES ($1, $2, $3, $4, $5, $6)
    RETURNING *
    `,
    [organizationId, ruleId, version, sqlQuery, changeNotes, finalizedBy]
  );
  return rows[0];
}

async function getByRuleId(scope, ruleId) {
  const { rows } = await pool.query(
    'SELECT * FROM rule_versions WHERE rule_id = $1 AND organization_id = $2 ORDER BY version DESC, id DESC',
    [ruleId, organizationIdOf(scope)]
  );
  return rows;
}

module.exports = { create, getByRuleId };
