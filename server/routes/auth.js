const express = require('express');
const router = express.Router();
const controller = require('../controllers/authController');
const loginRateLimiter = require('../middleware/loginRateLimiter');
const requireAuth = require('../middleware/requireAuth');

// No registration route here, deliberately — accounts are created only via
// db/createUser.js.
router.post('/login', loginRateLimiter, controller.login);
router.post('/logout', controller.logout);
// Same checks as every protected route (user, membership, organization).
router.get('/me', requireAuth, controller.getCurrentUser);

module.exports = router;
