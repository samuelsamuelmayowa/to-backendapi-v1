'use strict';
const express = require('express');
const path = require('node:path');
const { requireTrustedOrigin, requireSession, requireAdminSession } = require('../middleware/sessionCookie');
const { requireDatabase } = require('../services/database');
const { checkCourseAccess } = require('../services/studentAccess');
const { LinuxCourseProgress: Progress, LinuxCourseQuiz: Quiz } = require('../model/LinuxCourse');
const { weekNumber, quizAnswers, progressInput, gradingInput } = require('../services/linuxCourse');
const course = require('../data/linuxCourse.json');
const keys = require('../data/linuxQuizKeys.json');
const router = express.Router();
const run = fn => async (req, res, next) => { try { await fn(req, res); } catch (error) { next(error); } };
router.use((req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });
router.use(requireTrustedOrigin, requireSession, requireDatabase);
router.use((req, res, next) => {
  const email = String(req.authClaims?.email || '').trim().toLowerCase();
  if (!email || !email.includes('@')) return res.status(401).json({ message: 'Sign in to your student account.' });
  req.linuxCourseEmail = email;
  next();
});
router.get('/admin/submissions', requireAdminSession, run(async (req, res) => {
  const submissions = await Quiz.find({ status: { $in: ['submitted', 'graded'] } }).sort({ submittedAt: -1 }).limit(200).lean();
  res.json({ submissions, weeks: course.weeks.map(week => ({ number: week.number, title: week.title, questions: week.questions, keys: keys[String(week.number)] })) });
}));
router.put('/admin/submissions/:id', requireAdminSession, run(async (req, res) => {
  if (!/^[a-f\d]{24}$/i.test(req.params.id)) return res.status(400).json({ message: 'Invalid submission.' });
  const grade = gradingInput(req.body);
  const quiz = await Quiz.findOneAndUpdate({ _id: req.params.id, status: { $in: ['submitted', 'graded'] } }, { $set: { ...grade, status: 'graded', gradedAt: new Date(), gradedBy: req.linuxCourseEmail } }, { new: true, runValidators: true }).lean();
  if (!quiz) return res.status(404).json({ message: 'Submission not found.' });
  res.json(quiz);
}));
router.use(async (req, res, next) => {
  try {
    if (!await checkCourseAccess(req.linuxCourseEmail, 'linux')) return res.status(403).json({ message: 'Linux Foundations has not been assigned to your account.' });
    next();
  } catch (error) { next(error); }
});
router.get('/', run(async (req, res) => {
  const [progress, quizzes] = await Promise.all([
    Progress.findOne({ email: req.linuxCourseEmail }).lean(),
    Quiz.find({ email: req.linuxCourseEmail }).lean()
  ]);
  res.json({ course, progress: progress || { completedLabs: [], notes: {} }, quizzes });
}));
router.put('/progress', run(async (req, res) => {
  const input = progressInput(req.body);
  const progress = await Progress.findOneAndUpdate({ email: req.linuxCourseEmail }, { $set: input }, { new: true, upsert: true, runValidators: true }).lean();
  res.json(progress);
}));
router.get('/resources/:name', (req, res) => {
  const resource = course.resources.find(item => item.name === req.params.name);
  if (!resource) return res.status(404).json({ message: 'Resource not found.' });
  res.download(path.join(__dirname, '../course-assets/linux', resource.name), resource.name);
});
async function saveQuiz(req, res, submit) {
  const week = weekNumber(req.params.week), answers = quizAnswers(req.body?.answers, submit);
  const filter = { email: req.linuxCourseEmail, week };
  const existing = await Quiz.findOne(filter).lean();
  if (existing && existing.status !== 'draft') return res.status(409).json({ message: 'This quiz is already submitted. Your submitted answers are preserved.' });
  try {
    const quiz = await Quiz.findOneAndUpdate({ ...filter, status: 'draft' }, { $set: { answers, ...(submit ? { status: 'submitted', submittedAt: new Date() } : {}) } }, { new: true, upsert: true, runValidators: true }).lean();
    res.json(quiz);
  } catch (error) {
    if (error.code === 11000) return res.status(409).json({ message: 'This quiz was submitted in another tab. Reload to view it.' });
    throw error;
  }
}
router.put('/weeks/:week/quiz', run((req, res) => saveQuiz(req, res, false)));
router.post('/weeks/:week/quiz/submit', run((req, res) => saveQuiz(req, res, true)));
router.use((error, req, res, next) => {
  res.status(error.statusCode === 400 ? 400 : 503).json({ message: error.statusCode === 400 ? error.message : 'The Linux course is temporarily unavailable. Please retry.' });
});
module.exports = router;
