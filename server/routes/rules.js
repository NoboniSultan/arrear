const express = require('express');
const router = express.Router();
const controller = require('../controllers/rulesController');
const requireRole = require('../middleware/requireRole');
const { rejectIfPreviewRunning, previewRateLimiter } = require('../middleware/previewLimits');

router.get('/', controller.listRules);
router.get('/:id', controller.getRule);
router.post('/', controller.createRule);
router.put('/:id', controller.updateRule);
// One running preview per user, then at most N per minute (middleware/previewLimits.js).
router.post('/:id/preview', rejectIfPreviewRunning, previewRateLimiter, controller.previewRule);
router.post('/:id/submit-for-review', controller.submitForReview);
// Finalizing detection logic is owner-only — the request already passed
// requireAuth (mounted globally in server.js) by the time it gets here, so
// req.user is available for requireRole to check.
router.post('/:id/review', requireRole('owner'), controller.reviewRule);
router.post('/:id/archive', controller.archiveRule);

module.exports = router;
