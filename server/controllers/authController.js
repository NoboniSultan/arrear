const User = require('../models/user');
const Membership = require('../models/membership');
const { verifyPassword } = require('../services/authService');
const { COOKIE_NAME } = require('../config/session');
const pool = require('../config/db');

// Identical on every failure path — never reveal whether the email exists
// or the password was wrong.
const GENERIC_LOGIN_ERROR = 'Invalid email or password';

async function logAttempt(email, success, ipAddress) {
  await pool.query(
    'INSERT INTO login_attempts (email, success, ip_address) VALUES ($1, $2, $3)',
    [email, success, ipAddress]
  );
}

// The shape login and /me both return. `role` is the user's role in the
// session's organization (D8), so the client reads it exactly as before.
// No integer ids (D15): the user's and the organization's come from global
// sequences, and the client needs neither. The slug names the organization.
function currentUserBody({ user, membership, organization }) {
  return {
    email: user.email,
    full_name: user.full_name,
    role: membership.role,
    organization: { name: organization.name, slug: organization.slug },
  };
}

// express-session's regenerate() is callback-style; wrapped here so login()
// can stay in the same async/await style as the rest of the codebase.
function regenerateSession(req) {
  return new Promise((resolve, reject) => {
    req.session.regenerate((err) => (err ? reject(err) : resolve()));
  });
}

async function login(req, res) {
  const { email, password } = req.body;

  if (!email || typeof email !== 'string' || !password || typeof password !== 'string') {
    return res.status(400).json({ error: 'Email and password are required' });
  }

  const normalizedEmail = email.trim().toLowerCase();

  try {
    const user = await User.findByEmail(normalizedEmail);

    if (!user || !user.is_active) {
      await logAttempt(normalizedEmail, false, req.ip);
      return res.status(401).json({ error: GENERIC_LOGIN_ERROR });
    }

    const passwordMatches = await verifyPassword(password, user.password_hash);
    if (!passwordMatches) {
      await logAttempt(normalizedEmail, false, req.ip);
      return res.status(401).json({ error: GENERIC_LOGIN_ERROR });
    }

    // A user who belongs to no active organization has nothing to log in to.
    // Same generic error, so this reveals nothing beyond a wrong password.
    const membership = await Membership.findLoginMembership(user.id);
    const context = membership && (await Membership.findSessionContext(user.id, membership.organization_id));
    if (!context) {
      await logAttempt(normalizedEmail, false, req.ip);
      return res.status(401).json({ error: GENERIC_LOGIN_ERROR });
    }

    await logAttempt(normalizedEmail, true, req.ip);

    // Regenerate the session ID BEFORE establishing the authenticated
    // session — defends against session fixation, since any session ID
    // that existed pre-login (e.g. one an attacker planted) is discarded.
    await regenerateSession(req);
    req.session.userId = user.id;
    req.session.organizationId = context.organization.id;
    await User.updateLastLogin(user.id);

    res.json(currentUserBody(context));
  } catch (err) {
    console.error('Login error:', err.message);
    res.status(500).json({ error: 'Login failed' });
  }
}

function logout(req, res) {
  if (!req.session) {
    return res.json({ success: true });
  }
  req.session.destroy((err) => {
    if (err) {
      console.error('Logout error:', err.message);
      return res.status(500).json({ error: 'Logout failed' });
    }
    res.clearCookie(COOKIE_NAME);
    res.json({ success: true });
  });
}

// Runs behind requireAuth (routes/auth.js), so /me applies exactly the same
// user, membership and organization checks as every protected route.
function getCurrentUser(req, res) {
  res.json(currentUserBody({ user: req.user, membership: req.membership, organization: req.organization }));
}

module.exports = { login, logout, getCurrentUser };
