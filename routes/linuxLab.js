'use strict';
const express = require('express');
const { rateLimit } = require('express-rate-limit');
const { createLinuxLabClient } = require('../services/linuxLabClient');

function defaultAuth(req, res, next) {
  const { requireSession } = require('../middleware/sessionCookie');
  return requireSession(req, res, async () => {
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
  });
}
function createLinuxLabRouter({ client = createLinuxLabClient(), authenticate = defaultAuth, limiter } = {}) {
  const router = express.Router();
  router.use((req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });
  router.use(authenticate);
  router.use(limiter || rateLimit({ windowMs: 60000, limit: 60, standardHeaders: 'draft-7', legacyHeaders: false }));
  const action = fn => async (req, res, next) => { try { res.json(await fn(req)); } catch (error) { next(error); } };
  router.get('/status', (req, res) => res.json({ enabled: client.configured(), persistentHome: true }));
  router.post('/connect', action(req => client.connect(req.linuxStudent.ownerId)));
  router.get('/files', action(req => {
    if (req.query.path !== undefined && (typeof req.query.path !== 'string' || req.query.path.length > 2048)) throw Object.assign(new Error('Invalid file path.'), { statusCode: 400 });
    return client.files(req.linuxStudent.ownerId, req.query.path);
  }));
  router.post('/stop', action(req => client.stop(req.linuxStudent.ownerId)));
  return router;
}
module.exports = { createLinuxLabRouter };
