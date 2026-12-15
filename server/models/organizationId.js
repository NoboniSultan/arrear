// organization_id values reach SQL as parameters, so this is not about
// injection: it stops a missing or malformed id (undefined, '1', 1.5) from
// becoming a confusing database error, or from ever being "filled in" by the
// transitional trigger in migration 004. Callers pass req.membership.organizationId,
// which requireAuth sets from the session; never a value from the request.
const MAX_INT4 = 2147483647;

function assertOrganizationId(value) {
  if (!Number.isInteger(value) || value < 1 || value > MAX_INT4) {
    throw new TypeError('organizationId must be a positive integer');
  }
  return value;
}

module.exports = { assertOrganizationId, MAX_INT4 };
