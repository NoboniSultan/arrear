const Membership = require('../models/membership');

// API-only middleware: no HTML redirects, just a 401 JSON error. Re-checks
// the user, their membership and their organization on every request (rather
// than trusting a role cached in the session at login time), so deactivating
// any of them locks the user out immediately, not just at their next login.
//
// Sets:
//   req.user         who is logged in (no role: roles are per organization)
//   req.membership   { organizationId, role } in the session's organization
//   req.organization { id, name, slug }
async function requireAuth(req, res, next) {
  try {
    if (!req.session || !req.session.userId) {
      return res.status(401).json({ error: 'Authentication required' });
    }

    // Sessions from before organizations existed have no organizationId. The
    // organization is only ever chosen at login, so those users log in again.
    const { userId, organizationId } = req.session;
    const context = Number.isInteger(organizationId)
      ? await Membership.findSessionContext(userId, organizationId)
      : null;
    if (!context) {
      return req.session.destroy(() => res.status(401).json({ error: 'Authentication required' }));
    }

    req.user = context.user;
    req.membership = context.membership;
    req.organization = context.organization;
    next();
  } catch (err) {
    console.error('Auth check failed:', err.message);
    res.status(500).json({ error: 'Authentication check failed' });
  }
}

module.exports = requireAuth;
