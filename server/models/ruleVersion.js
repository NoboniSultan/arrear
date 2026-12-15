const pool = require('../config/db');
const { assertOrganizationId } = require('./organizationId');

// Permanent history — rows here are never updated or deleted after insert.
// organizationId is the caller's (from the session). If the rule belongs to
// another organization, the composite foreign key rejects the insert.
async function create({ organizationId, ruleId, version, sqlQuery, changeNotes, finalizedBy }) {
  assertOrganizationId(organizationId);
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

async function getByRuleId(ruleId) {
  const { rows } = await pool.query(
    'SELECT * FROM rule_versions WHERE rule_id = $1 ORDER BY version DESC',
    [ruleId]
  );
  return rows;
}

module.exports = { create, getByRuleId };
