// Limits on how often a user can run rule previews. The sandbox
// (services/sqlSandbox.js) bounds what ONE preview can do: 5 s, 50 rows, 1 MB,
// read-only. Within those 5 s a preview can still use a lot of server memory,
// write WAL or cancel other previews, so these limits bound how many there are.
//
//   takePreviewSlot: one preview running per user (services/previewSlots.js).
//     Runs first and takes the slot synchronously, before anything awaits, so
//     two requests arriving together can't both get past it. A refused
//     double-click is therefore never counted by the limiter below.
//   previewRateLimiter: at most PREVIEW_RATE_LIMIT_PER_MINUTE previews per user
//     per minute (default 20), keyed by the logged-in user's id, not by IP.
//     express-rate-limit counts in fixed one-minute windows.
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

// Takes the user's slot and puts it on res.locals.previewSlot for the
// controller, which releases it when the database work ends (in a finally),
// even if the client has disconnected by then. If the request ends before that
// work starts (the limiter's 429, a 404, an unexpected error), the 'close'
// listener frees it instead. release() is safe to call more than once.
function takePreviewSlot(req, res, next) {
  const release = previewSlots.acquire(req.user.id);
  if (!release) {
    return res.status(429).json({ error: PREVIEW_ALREADY_RUNNING });
  }
  const slot = { release, workStarted: false };
  res.locals.previewSlot = slot;
  res.on('close', () => {
    if (!slot.workStarted) slot.release();
  });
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
  // Free the slot right away when the limit refuses the request.
  handler: (req, res, next, options) => {
    if (res.locals.previewSlot) res.locals.previewSlot.release();
    res.status(options.statusCode).json(options.message);
  },
});

module.exports = { takePreviewSlot, previewRateLimiter, perMinuteLimit };
