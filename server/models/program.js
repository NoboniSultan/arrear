const pool = require('../config/db');
const FlaggedItem = require('./flaggedItem');
const { organizationIdOf } = require('./scope');

// Every query here is scoped to one organization (D14). recovery_summary has
// no organization_id column yet (D13), so it is always read through a join to
// its program, filtered by the program's organization.
//
// Programs are named by their public id (D15): every id these functions take
// or return is one, and results are keyed by it.

// What the API returns for a program: an explicit list, never p.*.
function programColumns(alias) {
  return `
    ${alias}.public_id AS id, ${alias}.name, ${alias}.full_name, ${alias}.description, ${alias}.rules_version,
    ${alias}.last_updated, ${alias}.status, ${alias}.min_estimated_value, ${alias}.encounter_lookback_months,
    ${alias}.detection_run_schedule, ${alias}.require_coder_review, ${alias}.reflag_on_amendment,
    ${alias}.email_digest_enabled`;
}

const CHANGE_COLUMNS = `
  c.public_id AS id, p.public_id AS program_id, c.version, c.change_date, c.description`;

function monthLabel(date) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`;
}

function currentQuarterMonths(today) {
  const quarterStartMonth = Math.floor(today.getMonth() / 3) * 3;
  return [0, 1, 2].map((i) => monthLabel(new Date(today.getFullYear(), quarterStartMonth + i, 1)));
}

function priorQuarterMonths(today) {
  const quarterStartMonth = Math.floor(today.getMonth() / 3) * 3;
  return [0, 1, 2].map((i) => monthLabel(new Date(today.getFullYear(), quarterStartMonth - 3 + i, 1)));
}

async function getAll(scope) {
  const organizationId = organizationIdOf(scope);
  const today = new Date();
  const thisQuarterMonths = currentQuarterMonths(today);

  const [programsResult, changelogResult, quarterRecoveredResult, flagsThisQuarterResult] = await Promise.all([
    pool.query(
      `SELECT ${programColumns('p')} FROM programs p WHERE p.organization_id = $1 ORDER BY p.name, p.id`,
      [organizationId]
    ),
    pool.query(
      `
      SELECT ${CHANGE_COLUMNS}
      FROM rule_set_changes c
      JOIN programs p ON p.id = c.program_id AND p.organization_id = c.organization_id
      WHERE c.organization_id = $1
      ORDER BY c.change_date DESC, c.id DESC
      `,
      [organizationId]
    ),
    pool.query(
      `
      SELECT p.public_id AS program_id, coalesce(sum(rs.total_recovered), 0) AS total_recovered
      FROM recovery_summary rs
      JOIN programs p ON p.id = rs.program_id
      WHERE p.organization_id = $1 AND rs.period = ANY($2)
      GROUP BY p.public_id
      `,
      [organizationId, thisQuarterMonths]
    ),
    pool.query(
      `
      SELECT p.public_id AS program_id, count(*)::int AS flags_this_quarter
      FROM flagged_items fi
      JOIN programs p ON p.id = fi.program_id AND p.organization_id = fi.organization_id
      WHERE fi.organization_id = $1 AND fi.created_at >= date_trunc('quarter', now())
      GROUP BY p.public_id
      `,
      [organizationId]
    ),
  ]);

  // Keyed by the program's public id (the `id` of each program row).
  const changelogByProgram = {};
  for (const row of changelogResult.rows) {
    if (!changelogByProgram[row.program_id]) changelogByProgram[row.program_id] = [];
    changelogByProgram[row.program_id].push(row);
  }
  const recoveredByProgram = Object.fromEntries(
    quarterRecoveredResult.rows.map((r) => [r.program_id, Number(r.total_recovered)])
  );
  const flagsByProgram = Object.fromEntries(
    flagsThisQuarterResult.rows.map((r) => [r.program_id, r.flags_this_quarter])
  );

  return programsResult.rows.map((p) => ({
    ...p,
    recoveredThisQuarter: recoveredByProgram[p.id] || 0,
    flagsThisQuarter: flagsByProgram[p.id] || 0,
    changelog: changelogByProgram[p.id] || [],
  }));
}

// null when the program doesn't exist or belongs to another organization.
async function getById(scope, id) {
  const { rows } = await pool.query(
    `SELECT ${programColumns('p')} FROM programs p WHERE p.public_id = $1 AND p.organization_id = $2`,
    [id, organizationIdOf(scope)]
  );
  return rows[0] || null;
}

async function create(scope, { name, fullName, description, rulesVersion }) {
  const organizationId = organizationIdOf(scope);
  const { rows } = await pool.query(
    `
    INSERT INTO programs AS p (organization_id, name, full_name, description, rules_version, last_updated, status)
    VALUES ($1, $2, $3, $4, $5, now(), 'paused')
    RETURNING ${programColumns('p')}
    `,
    [organizationId, name, fullName, description, rulesVersion]
  );
  return rows[0];
}

const SETTINGS_FIELDS = {
  status: 'status',
  minEstimatedValue: 'min_estimated_value',
  encounterLookbackMonths: 'encounter_lookback_months',
  detectionRunSchedule: 'detection_run_schedule',
  requireCoderReview: 'require_coder_review',
  reflagOnAmendment: 'reflag_on_amendment',
  emailDigestEnabled: 'email_digest_enabled',
};

// null when the program doesn't exist in the caller's organization.
async function updateSettings(scope, id, patch) {
  const organizationId = organizationIdOf(scope);
  const setClauses = [];
  const values = [];

  for (const [key, column] of Object.entries(SETTINGS_FIELDS)) {
    if (Object.prototype.hasOwnProperty.call(patch, key)) {
      values.push(patch[key]);
      setClauses.push(`${column} = $${values.length}`);
    }
  }
  if (!setClauses.length) return getById(scope, id);

  values.push(id, organizationId);
  const { rows } = await pool.query(
    `UPDATE programs p SET ${setClauses.join(', ')}, last_updated = now()
      WHERE p.public_id = $${values.length - 1} AND p.organization_id = $${values.length}
      RETURNING ${programColumns('p')}`,
    values
  );
  return rows[0] || null;
}

// Backs GET /api/summary (the Overview page). Combines the independently
// rolled-up recovery_summary trend with live counts from flagged_items,
// since the current-in-progress period should reflect the real queue.
async function getOverviewData(scope) {
  const organizationId = organizationIdOf(scope);
  const today = new Date();
  const thisQuarter = currentQuarterMonths(today);
  const priorQuarter = priorQuarterMonths(today);
  const quarterStart = new Date(today.getFullYear(), Math.floor(today.getMonth() / 3) * 3, 1);

  const [
    programsResult,
    trendResult,
    quarterByProgramResult,
    priorQuarterResult,
    openCountsResult,
    submittedCountResult,
    awaitingResult,
    oldestUnworked,
  ] = await Promise.all([
    pool.query('SELECT status FROM programs WHERE organization_id = $1', [organizationId]),
    pool.query(
      `
      SELECT rs.period, coalesce(sum(rs.total_recovered), 0) AS total_recovered
      FROM recovery_summary rs
      JOIN programs p ON p.id = rs.program_id
      WHERE p.organization_id = $1
      GROUP BY rs.period
      ORDER BY rs.period ASC
      `,
      [organizationId]
    ),
    pool.query(
      `
      SELECT p.public_id AS program_id, p.name, p.full_name, coalesce(sum(rs.total_recovered), 0) AS total_recovered
      FROM recovery_summary rs
      JOIN programs p ON p.id = rs.program_id
      WHERE p.organization_id = $1 AND rs.period = ANY($2)
      GROUP BY p.id, p.public_id, p.name, p.full_name
      `,
      [organizationId, thisQuarter]
    ),
    pool.query(
      `
      SELECT coalesce(sum(rs.total_recovered), 0) AS total_recovered
      FROM recovery_summary rs
      JOIN programs p ON p.id = rs.program_id
      WHERE p.organization_id = $1 AND rs.period = ANY($2)
      `,
      [organizationId, priorQuarter]
    ),
    pool.query(
      `
      SELECT status, count(*)::int AS count
      FROM flagged_items
      WHERE organization_id = $1 AND status IN ('new', 'reviewed')
      GROUP BY status
      `,
      [organizationId]
    ),
    pool.query(
      `SELECT count(*)::int AS count FROM flagged_items WHERE organization_id = $1 AND status = 'submitted'`,
      [organizationId]
    ),
    pool.query(
      `
      SELECT coalesce(sum(estimated_dollar_value), 0) AS total_value, count(*)::int AS item_count,
             min(submit_by_date) AS nearest_deadline
      FROM flagged_items
      WHERE organization_id = $1 AND status = 'reviewed'
      `,
      [organizationId]
    ),
    FlaggedItem.getOldestUnworked(scope, 5),
  ]);

  const openByStatus = Object.fromEntries(openCountsResult.rows.map((r) => [r.status, r.count]));
  const currentQuarterTotal = quarterByProgramResult.rows.reduce((sum, r) => sum + Number(r.total_recovered), 0);
  const priorQuarterTotal = Number(priorQuarterResult.rows[0].total_recovered);
  const pctChangeVsPrior = priorQuarterTotal > 0
    ? ((currentQuarterTotal - priorQuarterTotal) / priorQuarterTotal) * 100
    : null;

  const awaiting = awaitingResult.rows[0];
  let nearestDeadlineDays = null;
  if (awaiting.nearest_deadline) {
    nearestDeadlineDays = Math.ceil((new Date(awaiting.nearest_deadline) - today) / 86400000);
  }

  return {
    asOfDate: today.toISOString().slice(0, 10),
    quarterStartDate: quarterStart.toISOString().slice(0, 10),
    activeProgramCount: programsResult.rows.filter((p) => p.status === 'active').length,
    totalProgramCount: programsResult.rows.length,
    flaggedItemsOpen: {
      total: (openByStatus.new || 0) + (openByStatus.reviewed || 0),
      new: openByStatus.new || 0,
      reviewed: openByStatus.reviewed || 0,
    },
    recoveredPeriodToDate: {
      total: currentQuarterTotal,
      pctChangeVsPrior,
      itemsSubmittedTotal: submittedCountResult.rows[0].count,
    },
    awaitingSubmission: {
      total: Number(awaiting.total_value),
      itemsReviewedCount: awaiting.item_count,
      nearestDeadlineDays,
    },
    monthlyTrend: trendResult.rows.map((r) => ({ period: r.period, totalRecovered: Number(r.total_recovered) })),
    recoveredByProgram: quarterByProgramResult.rows
      .map((r) => ({
        programId: r.program_id,
        name: r.name,
        fullName: r.full_name,
        totalRecovered: Number(r.total_recovered),
      }))
      .sort((a, b) => b.totalRecovered - a.totalRecovered),
    oldestUnworkedFlags: oldestUnworked,
  };
}

module.exports = { getAll, getById, create, updateSettings, getOverviewData };
