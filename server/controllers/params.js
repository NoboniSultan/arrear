// Parsing for values that arrive in the URL, query string or body. A value
// that fails here never reaches SQL, so a bad id is a 404 (or a 400 for a
// filter) instead of a Postgres error and a 500.

// The API names rows only by their public id (D15): a UUID in the canonical
// 8-4-4-4-12 hex form Postgres prints. Any other spelling Postgres would
// accept (braces, no hyphens) is refused, so every row has one URL. Returns
// the id in lower case, or null for anything else.
const PUBLIC_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function parsePublicId(value) {
  return typeof value === 'string' && PUBLIC_ID.test(value) ? value.toLowerCase() : null;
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

// Any finite number, in any form a browser's <input type="number"> can report
// ("1000", ".5", "1e3", "-5"). Postgres used to parse these itself; they
// still work, and anything that isn't a number is a 400 instead of a 500.
function optionalNumber(raw, name) {
  if (isMissing(raw)) return { value: undefined };
  const n = typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : NaN;
  if (!Number.isFinite(n)) return { error: `${name} must be a number` };
  return { value: n };
}

// One of a fixed set of values (case-sensitive unless the caller lowercases).
function optionalChoice(raw, name, choices) {
  const parsed = optionalString(raw, name);
  if (parsed.error || parsed.value === undefined) return parsed;
  if (!choices.includes(parsed.value)) return { error: `${name} must be one of: ${choices.join(', ')}` };
  return parsed;
}

// A comma-separated list where every item is one of `choices`.
function optionalChoiceList(raw, name, choices) {
  const parsed = optionalString(raw, name);
  if (parsed.error || parsed.value === undefined) return parsed;
  const items = parsed.value.split(',').map((s) => s.trim()).filter(Boolean);
  if (items.some((item) => !choices.includes(item))) {
    return { error: `${name} must be a comma-separated list of: ${choices.join(', ')}` };
  }
  return items.length ? { value: items.join(',') } : { value: undefined };
}

module.exports = { parsePublicId, optionalString, optionalInteger, optionalNumber, optionalChoice, optionalChoiceList };
