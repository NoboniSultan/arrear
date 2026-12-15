const { isReadOnlyQuery } = require('./sqlValidationService');
const { runReadOnlyQuery, SandboxError } = require('./sqlSandbox');

const PREVIEW_ROW_LIMIT = 50;
const PREVIEW_TIMEOUT_MS = 5000;
const PREVIEW_MAX_BYTES = 1024 * 1024;

// Runs an analyst's in-progress rule query and returns a small sample.
//
// isReadOnlyQuery is only a fast first check that gives a friendly message
// for obvious mistakes. It is NOT the security boundary: the sandbox is
// (server/services/sqlSandbox.js): a read-only login that can read only
// allowlisted tables, inside a READ ONLY transaction, with a time limit and a
// row and byte cap enforced by Postgres.
//
// organizationId is the caller's organization (from the session). The sandbox
// refuses to run unless every row it could read belongs to it (D13).
async function previewRule(sqlQuery, { organizationId } = {}) {
  const validation = isReadOnlyQuery(sqlQuery);
  if (!validation.ok) {
    throw new SandboxError(400, validation.reason);
  }

  const rows = await runReadOnlyQuery(sqlQuery, {
    organizationId,
    rowLimit: PREVIEW_ROW_LIMIT,
    timeoutMs: PREVIEW_TIMEOUT_MS,
    maxBytes: PREVIEW_MAX_BYTES,
  });

  return {
    rowCount: rows.length,
    sampleRows: rows,
    executedAt: new Date().toISOString(),
  };
}

module.exports = { previewRule, PREVIEW_ROW_LIMIT, PREVIEW_TIMEOUT_MS, PREVIEW_MAX_BYTES };
