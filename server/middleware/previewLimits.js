// Limits on how often a user can run rule previews. The sandbox
// (services/sqlSandbox.js) bounds what ONE preview can do: 5 s, 50 rows, 1 MB,
// read-only. Within those 5 s a preview can still use a lot of server memory,
// write WAL or cancel other previews, so these limits bound how many there are.
//
//   rejectIfPreviewRunning: 429 when the user already has a preview running.
//     Runs first, so a rejected double-click doesn't use up the per-minute
//     budget (it costs the database nothing). The controller takes the actual
//     slot (services/previewSlots.js); this is only the early, cheap check.
//   previewRateLimiter: at most PREVIEW_RATE_LIMIT_PER_MINUTE previews per user
//     per minute (default 20). Keyed by the logged-in user's id, not by IP.
//
// Counts are kept in memory: they reset on restart, and separate server
// instances would each count on their own.

const { rateLimit } = require('express-rate-limit');
const { previewSlots, PREVIEW_ALREADY_RUNNING } = require('../services/previewSlots');

const DEFAULT_PER_MINUTE = 20;

function perMinuteLimit(env = process.env) {
  const value = env.PREVIEW_RATE_LIMIT_PER_MINUTE;
  if (value === undefined || value === '') return DEFAULT_PER_MINUTE;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1) {
    throw new Error(`PREVIEW_RATE_LIMIT_PER_MINUTE must be a positive whole number (got "${value}")`);
  }
  return n;
}

function rejectIfPreviewRunning(req, res, next) {
  if (previewSlots.isFull(req.user.id)) {
    return res.status(429).json({ error: PREVIEW_ALREADY_RUNNING });
  }
  next();
}

const previewRateLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: perMinuteLimit(),
  standardHeaders: true,
  legacyHeaders: false,
  // Runs after requireAuth, so req.user is always set here.
  keyGenerator: (req) => `user:${req.user.id}`,
  message: { error: 'Too many previews. Try again in a minute.' },
});

module.exports = { rejectIfPreviewRunning, previewRateLimiter, perMinuteLimit };
