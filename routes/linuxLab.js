'use strict';
const express = require('express');
const { rateLimit } = require('express-rate-limit');
const { createLinuxWorkspaceService } = require('../services/linuxWorkspaceService');

function defaultAuth(req, res, next) {
  const { requireSession } = require('../middleware/sessionCookie');
  return requireSession(req, res, () => require('../services/database').requireDatabase(req, res, async () => {
    try {
      const claims = req.authClaims;
      const email = String(claims.email || '').trim().toLowerCase();
      if (!email || !claims.userId) return res.status(401).json({ message: 'Sign in with your student account.' });
      const User = require('../model/user');
      const user = await User.findOne({ _id: claims.userId, email }).select('_id').lean();
      if (!user) return res.status(401).json({ message: 'Your student account could not be verified.' });
      req.linuxStudent = { ownerId: String(user._id) };
      return next();
    } catch (error) { return next(error); }
  }));
}
function createLinuxLabRouter({ service = createLinuxWorkspaceService(), authenticate = defaultAuth, limiter } = {}) {
  const router = express.Router();
  router.use((req, res, next) => { res.set('Cache-Control', 'no-store'); res.set('X-Linux-Lab-Mode', 'simulator'); next(); });
  router.use(authenticate);
  router.use(limiter || rateLimit({ windowMs: 60000, limit: 60, standardHeaders: 'draft-7', legacyHeaders: false }));
  const action = fn => async (req, res, next) => { try { res.json(await fn(req)); } catch (error) { next(error); } };
  router.get('/status', (req, res) => res.json({ enabled: true, mode: 'simulator', persistentHome: true }));
  router.post('/connect', action(req => service.open(req.linuxStudent.ownerId)));
  router.post('/command', action(req => service.command(req.linuxStudent.ownerId, req.body || {})));
  router.post('/editor', action(req => service.saveEditor(req.linuxStudent.ownerId, req.body || {})));
  router.get('/files', action(req => service.files(req.linuxStudent.ownerId, req.query.path)));
  // Closing the page or a session never deletes the student's saved workspace.
  router.post('/stop', (req, res) => res.json({ stopped: true, persistentHome: true, mode: 'simulator' }));
  router.use((error, req, res, next) => {
    const status = [400, 401, 403, 409, 413, 429].includes(error.statusCode) ? error.statusCode : 503;
    res.status(status).json({ message: status === 503 ? 'Your saved workspace is temporarily unavailable. Please retry; no files have been reset.' : error.message });
  });
  return router;
}
module.exports = { createLinuxLabRouter };
