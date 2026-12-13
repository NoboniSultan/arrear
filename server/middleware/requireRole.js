// Factory: requireRole('owner') — must run after requireAuth, which attaches
// req.membership. The role is the user's role in the session's organization
// (D8), never users.role.
function requireRole(...allowedRoles) {
  return (req, res, next) => {
    if (!req.user || !req.membership) {
      return res.status(401).json({ error: 'Authentication required' });
    }
    if (!allowedRoles.includes(req.membership.role)) {
      return res.status(403).json({ error: 'You do not have permission to perform this action' });
    }
    next();
  };
}

module.exports = requireRole;
