// CSRF protection (docs/architecture.md §6.3 C1, decision D9).
//
// In production the session cookie is SameSite=None, because the frontend
// (Cloudflare) and this API (Render) are on different sites. So the browser
// also attaches it to requests that OTHER websites trigger: a plain HTML form
// on an attacker's page could POST to /api/rules/5/archive in your name. CORS
// doesn't stop that; it only stops other sites from reading the response.
//
// Every request that can change data must carry X-Arrear-CSRF: 1. An HTML form
// can't set a custom header, and when JavaScript on another site tries to, the
// browser first sends a CORS preflight, which this API answers only for the
// one ALLOWED_ORIGIN (app.js). Our own frontend adds the header in
// client/src/services/api.js.
//
// Mounted for the whole app, so new routes are covered automatically. That
// only works if GET requests never change data: never add a GET with side
// effects.

const CSRF_HEADER = 'X-Arrear-CSRF';
const CSRF_HEADER_VALUE = '1';
const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

function requireCsrfHeader(req, res, next) {
  if (SAFE_METHODS.has(req.method) || req.get(CSRF_HEADER) === CSRF_HEADER_VALUE) {
    return next();
  }
  return res.status(403).json({ error: `Missing ${CSRF_HEADER} header` });
}

module.exports = { requireCsrfHeader, CSRF_HEADER, CSRF_HEADER_VALUE };
