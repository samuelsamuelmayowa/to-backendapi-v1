'use strict';
const express = require('express');
const { requireTrustedOrigin, requireSession } = require('../middleware/sessionCookie');
const { requireDatabase } = require('../services/database');
const { checkCourseAccess } = require('../services/studentAccess');
const { findCourse, lessonUpdate, publicProgress } = require('../services/lessons');
const Progress = require('../model/LessonProgress');
const router = express.Router();
const run = fn => async (req, res, next) => { try { await fn(req, res, next); } catch (error) { next(error); } };

router.use((req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });
router.use(requireTrustedOrigin, requireSession, requireDatabase);
// The student is always the signed-in account, never an email from the request.
const requireCourse = run(async (req, res, next) => {
  const email = String(req.authClaims?.email || '').trim().toLowerCase();
  if (!email.includes('@')) return res.status(401).json({ message: 'Sign in to your student account.' });
  const course = findCourse(req.params.courseId);
  if (!await checkCourseAccess(email, course.id)) return res.status(403).json({ message: `${course.title} has not been assigned to your account.` });
  req.lessonEmail = email;
  req.lessonCourse = course;
  next();
});

router.get('/:courseId', requireCourse, run(async (req, res) => {
  const records = await Progress.find({ email: req.lessonEmail, courseId: req.lessonCourse.id }).lean();
  res.json({ course: req.lessonCourse, progress: Object.fromEntries(records.map(record => [record.lessonId, publicProgress(record)])) });
}));

router.put('/:courseId/:lessonId', requireCourse, run(async (req, res) => {
  const key = { email: req.lessonEmail, courseId: req.lessonCourse.id, lessonId: req.params.lessonId };
  const { match, update } = lessonUpdate(req.lessonCourse, key.lessonId, req.body);
  const save = () => Progress.findOneAndUpdate({ ...key, ...match }, update, { new: true, runValidators: true }).lean();
  let saved = await save();
  if (!saved) {
    // First save for this lesson. Two devices may both get here; the unique index keeps one record.
    await Progress.updateOne(key, { $setOnInsert: { completed: false, note: '', noteVersion: 0 } }, { upsert: true })
      .catch(error => { if (error.code !== 11000) throw error; });
    saved = await save();
  }
  if (saved) return res.json(publicProgress(saved));
  // Nothing was saved. The current copy is returned so the student can keep both notes.
  const current = await Progress.findOne(key).lean();
  return res.status(409).json({ message: 'This note was changed on another device.', progress: publicProgress(current) });
}));

router.use((error, req, res, next) => {
  if (res.headersSent) return next(error);
  const known = [400, 404].includes(error.statusCode);
  res.status(known ? error.statusCode : 503).json({ message: known ? error.message : 'Your lessons are temporarily unavailable. Please retry.' });
});
module.exports = router;
