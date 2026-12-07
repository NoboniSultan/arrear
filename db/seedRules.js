// One seeded rule per existing program, already through one full
// review cycle (draft -> in_review -> approved -> active) so the Rules
// screens have real version/review history to render immediately.
//
// The sql_query here is a genuinely runnable SELECT against Arrear's own
// schema — there's no separate Epic Clarity connection yet, so this is what
// the preview feature actually executes against in this synthetic-data
// phase. Once Clarity is connected, these queries get rewritten against its
// reporting views instead.
const RULE_DEFS = {
  MIPS: {
    name: 'MIPS quality gap: unsubmitted measures',
    description: "Flags encounters where a quality measure's numerator criteria are documented in the chart but no corresponding measure was submitted for the current reporting period.",
    sqlQuery: `-- Illustrative query against Arrear's own schema for local development.
-- Once Epic Clarity is connected, this will be rewritten against Clarity's
-- quality-measure reporting views instead of flagged_items.
SELECT patient_ref, title, criteria_matched, estimated_dollar_value, encounter_date
FROM flagged_items
WHERE program_id = (SELECT id FROM programs WHERE name = 'MIPS')
  AND status IN ('new', 'reviewed')
ORDER BY estimated_dollar_value DESC`,
  },
  HCC: {
    name: 'HCC recapture: CKD linkage',
    description: 'Flags encounters where a diabetes diagnosis with a documented chronic kidney disease link never received the corresponding HCC-relevant code on a claim.',
    sqlQuery: `-- Illustrative query against Arrear's own schema for local development.
-- Once Epic Clarity is connected, this will be rewritten against Clarity's
-- diagnosis/encounter/claim reporting views instead of flagged_items.
SELECT patient_ref, title, criteria_matched, estimated_dollar_value, encounter_date
FROM flagged_items
WHERE program_id = (SELECT id FROM programs WHERE name = 'HCC')
  AND status IN ('new', 'reviewed')
ORDER BY estimated_dollar_value DESC`,
  },
};

module.exports = { RULE_DEFS };
