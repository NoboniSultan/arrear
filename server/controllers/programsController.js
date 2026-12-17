const Program = require('../models/program');
const { scopeOf } = require('../models/scope');
const { parsePublicId } = require('./params');

async function list(req, res) {
  try {
    const programs = await Program.getAll(scopeOf(req));
    res.json(programs);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to fetch programs' });
  }
}

async function create(req, res) {
  try {
    const { name, fullName, description, rulesVersion } = req.body;
    if (!name || !fullName) {
      return res.status(400).json({ error: 'name and fullName are required' });
    }
    // The new program belongs to the caller's organization (from the session).
    const program = await Program.create(scopeOf(req), { name, fullName, description, rulesVersion });
    res.status(201).json(program);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to create program' });
  }
}

// Backs the Programs page's status toggle ("Activate"/pause), the three
// detection-setting switches, and the min value / lookback / schedule inputs.
// Another organization's program answers exactly like a missing one.
async function updateSettings(req, res) {
  try {
    const scope = scopeOf(req);
    const id = parsePublicId(req.params.id);
    const program = id && (await Program.getById(scope, id));
    if (!program) return res.status(404).json({ error: 'Program not found' });

    const updated = await Program.updateSettings(scope, id, req.body);
    if (!updated) return res.status(404).json({ error: 'Program not found' });
    res.json(updated);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to update program' });
  }
}

// Backs GET /api/summary (mounted directly in server.js, not under
// /api/programs, since it reports across programs for the Overview page).
async function overview(req, res) {
  try {
    const data = await Program.getOverviewData(scopeOf(req));
    res.json(data);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to fetch recovery summary' });
  }
}

module.exports = { list, create, updateSettings, overview };
