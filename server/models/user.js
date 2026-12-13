const pool = require('../config/db');

// Includes password_hash — only authController's login flow should ever
// read that field off the result. Never selects users.role: roles live on
// organization memberships (D8, models/membership.js).
async function findByEmail(email) {
  const { rows } = await pool.query(
    'SELECT id, email, password_hash, full_name, is_active, last_login_at, created_at FROM users WHERE email = $1',
    [email]
  );
  return rows[0];
}

async function updateLastLogin(id) {
  await pool.query('UPDATE users SET last_login_at = now() WHERE id = $1', [id]);
}

module.exports = { findByEmail, updateLastLogin };
