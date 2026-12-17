const pool = require('../config/db');
const { organizationIdOf } = require('./scope');

// What the API returns for a rule version. Public ids only (D15).
const VERSION_COLUMNS = `
  v.public_id AS id, r.public_id AS rule_id, v.version, v.sql_query, v.change_notes,
  v.finalized_by, v.finalized_at`;

// Permanent history — rows here are never updated or deleted after insert.
// ruleId is a public id. The organization is the rule's, and the rule must be
// the caller's: the INSERT ... SELECT inserts nothing otherwise, and returns
// null. The composite foreign key from migration 004 is the backstop.
async function create(scope, { ruleId, version, sqlQuery, changeNotes, finalizedBy }) {
  const { rows } = await pool.query(
    `
    WITH inserted AS (
      INSERT INTO rule_versions (organization_id, rule_id, version, sql_query, change_notes, finalized_by)
      SELECT r.organization_id, r.id, $3, $4, $5, $6
        FROM rules r
       WHERE r.public_id = $1 AND r.organization_id = $2
      RETURNING *
    )
    SELECT ${VERSION_COLUMNS}
    FROM inserted v
    JOIN rules r ON r.id = v.rule_id
    `,
    [ruleId, organizationIdOf(scope), version, sqlQuery, changeNotes, finalizedBy]
  );
  return rows[0] || null;
}

async function getByRuleId(scope, ruleId) {
  const { rows } = await pool.query(
    `
    SELECT ${VERSION_COLUMNS}
    FROM rule_versions v
    JOIN rules r ON r.id = v.rule_id AND r.organization_id = v.organization_id
    WHERE r.public_id = $1 AND r.organization_id = $2
    ORDER BY v.version DESC, v.id DESC
    `,
    [ruleId, organizationIdOf(scope)]
  );
  return rows;
}

module.exports = { create, getByRuleId };
