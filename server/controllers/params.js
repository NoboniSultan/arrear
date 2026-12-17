// Parsing for values that arrive in the URL, query string or body. A value
// that fails here never reaches SQL, so a bad id is a 404 (or a 400 for a
// filter) instead of a Postgres error and a 500.
const { MAX_INT4 } = require('../models/organizationId');

// An id is a positive int4: a number, or (from a URL) a digit string with no
// sign, spaces, leading zero or exponent. Returns null for anything else.
function parseId(value) {
  const n = typeof value === 'string' && /^[1-9][0-9]{0,9}$/.test(value) ? Number(value) : value;
  return Number.isInteger(n) && n >= 1 && n <= MAX_INT4 ? n : null;
}

// Query-string helpers. Each returns { value } or { error }. A missing or
// empty parameter is { value: undefined }, meaning "no filter".
function isMissing(raw) {
  return raw === undefined || raw === '';
}

function optionalString(raw, name) {
  if (isMissing(raw)) return { value: undefined };
  if (typeof raw !== 'string') return { error: `${name} must be a single value` };
  return { value: raw };
}

function optionalInteger(raw, name, { min, max }) {
  if (isMissing(raw)) return { value: undefined };
  if (typeof raw !== 'string' || !/^[0-9]{1,10}$/.test(raw)) {
    return { error: `${name} must be a whole number from ${min} to ${max}` };
  }
  const n = Number(raw);
  if (n < min || n > max) return { error: `${name} must be a whole number from ${min} to ${max}` };
  return { value: n };
}

function optionalAmount(raw, name) {
  if (isMissing(raw)) return { value: undefined };
  if (typeof raw !== 'string' || !/^[0-9]{1,10}(\.[0-9]{1,2})?$/.test(raw)) {
    return { error: `${name} must be a non-negative amount` };
  }
  return { value: Number(raw) };
}

module.exports = { parseId, optionalString, optionalInteger, optionalAmount };
