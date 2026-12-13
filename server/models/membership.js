const pool = require('../config/db');

// A user's role belongs to their membership in an organization (D8). Every
// read here requires the user, the membership AND the organization to be
// active, so deactivating any one of them locks the user out of that
// organization on their next request.

// The organization a login opens. A user may belong to several organizations;
// until there is a way to switch, login picks the oldest active membership.
async function findLoginMembership(userId) {
  const { rows } = await pool.query(
    `SELECT m.organization_id, m.role
       FROM organization_memberships m
       JOIN organizations o ON o.id = m.organization_id
      WHERE m.user_id = $1 AND m.is_active AND o.is_active
      ORDER BY m.created_at, m.id
      LIMIT 1`,
    [userId]
  );
  return rows[0] || null;
}

// Everything requireAuth needs for one request, in one query: who the user is,
// and their role in the session's organization. Returns null if any part is
// missing or inactive. Never selects password_hash.
async function findSessionContext(userId, organizationId) {
  const { rows } = await pool.query(
    `SELECT u.id, u.email, u.full_name, u.last_login_at, u.created_at,
            m.role,
            o.id AS organization_id, o.name AS organization_name, o.slug AS organization_slug
       FROM users u
       JOIN organization_memberships m ON m.user_id = u.id
       JOIN organizations o ON o.id = m.organization_id
      WHERE u.id = $1 AND o.id = $2
        AND u.is_active AND m.is_active AND o.is_active`,
    [userId, organizationId]
  );
  const row = rows[0];
  if (!row) return null;
  return {
    user: {
      id: row.id,
      email: row.email,
      full_name: row.full_name,
      last_login_at: row.last_login_at,
      created_at: row.created_at,
    },
    membership: { organizationId: row.organization_id, role: row.role },
    organization: { id: row.organization_id, name: row.organization_name, slug: row.organization_slug },
  };
}

module.exports = { findLoginMembership, findSessionContext };
