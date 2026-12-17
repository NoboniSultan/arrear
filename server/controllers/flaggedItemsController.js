const FlaggedItem = require('../models/flaggedItem');
const ReviewLog = require('../models/reviewLog');
const InternalNote = require('../models/internalNote');
const { scopeOf } = require('../models/scope');
const { parsePublicId, optionalString, optionalInteger, optionalNumber, optionalChoice, optionalChoiceList } = require('./params');

const VALID_STATUSES = ['new', 'reviewed', 'submitted', 'rejected'];
const NOT_FOUND = { error: 'Flagged item not found' };

// The client offers 10, 25 and 50 rows per page.
const MAX_PAGE_SIZE = 100;
const MAX_PAGE = 100000;
const MAX_DAYS = 36500;

// Validates the list filters. Returns { filters } or { error }. program and
// assignee are free text (matched exactly); everything else has a known set
// of values or a numeric range.
function parseListQuery(query) {
  const order = typeof query.order === 'string' ? query.order.toLowerCase() : query.order;
  const parsed = {
    program: optionalString(query.program, 'program'),
    status: optionalChoiceList(query.status, 'status', VALID_STATUSES),
    assignee: optionalString(query.assignee, 'assignee'),
    sort: optionalChoice(query.sort, 'sort', FlaggedItem.SORT_KEYS),
    order: optionalChoice(order, 'order', ['asc', 'desc']),
    minValue: optionalNumber(query.minValue, 'minValue'),
    days: optionalInteger(query.days, 'days', { min: 0, max: MAX_DAYS }),
    deadlineDays: optionalInteger(query.deadlineDays, 'deadlineDays', { min: 0, max: MAX_DAYS }),
    page: optionalInteger(query.page, 'page', { min: 1, max: MAX_PAGE }),
    pageSize: optionalInteger(query.pageSize, 'pageSize', { min: 1, max: MAX_PAGE_SIZE }),
  };
  const failed = Object.values(parsed).find((p) => p.error);
  if (failed) return { error: failed.error };
  const filters = Object.fromEntries(
    Object.entries(parsed).filter(([, p]) => p.value !== undefined).map(([k, p]) => [k, p.value])
  );
  return { filters };
}

async function list(req, res) {
  try {
    const { filters, error } = parseListQuery(req.query);
    if (error) return res.status(400).json({ error });
    const result = await FlaggedItem.getAll(scopeOf(req), filters);
    res.json(result);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to fetch flagged items' });
  }
}

// Another organization's item answers exactly like a missing one.
async function getOne(req, res) {
  try {
    const id = parsePublicId(req.params.id);
    const item = id && (await FlaggedItem.getById(scopeOf(req), id));
    if (!item) return res.status(404).json(NOT_FOUND);
    res.json(item);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to fetch flagged item' });
  }
}

// Human review step: records what a reviewer decided, and — if the action
// matches a valid status — advances the flagged item's status accordingly.
// This is the gate that must happen before anything is ever submitted.
// Actions that aren't a status (e.g. "needs_info") are still logged to the
// audit trail but leave the item's status untouched.
async function review(req, res) {
  try {
    const { action, notes } = req.body;

    if (!action) {
      return res.status(400).json({ error: 'action is required' });
    }

    const scope = scopeOf(req);
    const id = parsePublicId(req.params.id);
    const item = id && (await FlaggedItem.getById(scope, id));
    if (!item) return res.status(404).json(NOT_FOUND);

    // Attributed to the authenticated session, not a client-supplied name —
    // otherwise any caller could claim to be a different reviewer in the
    // audit trail.
    const log = await ReviewLog.create(scope, { flaggedItemId: id, reviewer: req.user.full_name, action, notes });
    if (!log) return res.status(404).json(NOT_FOUND);

    let updatedItem = item;
    if (VALID_STATUSES.includes(action)) {
      updatedItem = await FlaggedItem.updateStatus(scope, id, action);
    }

    res.status(201).json({ log, item: updatedItem });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to record review' });
  }
}

async function addNote(req, res) {
  try {
    const { note } = req.body;

    if (!note || !note.trim()) {
      return res.status(400).json({ error: 'note is required' });
    }

    const scope = scopeOf(req);
    const id = parsePublicId(req.params.id);
    const item = id && (await FlaggedItem.getById(scope, id));
    if (!item) return res.status(404).json(NOT_FOUND);

    const created = await InternalNote.create(scope, {
      flaggedItemId: id,
      author: req.user.full_name,
      note: note.trim(),
    });
    if (!created) return res.status(404).json(NOT_FOUND);
    res.status(201).json(created);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to add note' });
  }
}

async function globalAuditLog(req, res) {
  try {
    const log = await FlaggedItem.getGlobalAuditLog(scopeOf(req));
    res.json(log);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to fetch audit log' });
  }
}

module.exports = { list, getOne, review, addNote, globalAuditLog, MAX_PAGE_SIZE };
