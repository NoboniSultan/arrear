// Every model function takes a Scope first: the organization the caller is
// logged into (D14). Models put scope.organizationId into every WHERE clause,
// so a query can only ever see that organization's rows.
//
// Why an object and not a plain number: a number is easy to pass by mistake
// (req.params.id, a program id, a user id), and the query would then run
// happily against another organization. A Scope can only be made by
// scopeFor/scopeOf below, and models check for one with organizationIdOf, so
// that mistake throws instead of returning someone else's data. Look-alike
// objects such as { organizationId: 2 } are refused too: only objects made
// here are in the WeakSet.
const { assertOrganizationId } = require('./organizationId');

const scopes = new WeakSet();

// For code that has no request (tests, and later the rule runner and
// ingestion jobs). Request handlers use scopeOf(req).
function scopeFor(organizationId) {
  assertOrganizationId(organizationId);
  const scope = Object.freeze({ organizationId });
  scopes.add(scope);
  return scope;
}

// The session's organization, as requireAuth set it. Never a value from the
// request body, query or URL.
function scopeOf(req) {
  if (!req || !req.membership) {
    throw new TypeError('scopeOf(req) needs a request that passed requireAuth');
  }
  return scopeFor(req.membership.organizationId);
}

function organizationIdOf(scope) {
  if (!scopes.has(scope)) {
    throw new TypeError('A Scope from scopeOf(req) or scopeFor(organizationId) is required');
  }
  return scope.organizationId;
}

module.exports = { scopeFor, scopeOf, organizationIdOf };
