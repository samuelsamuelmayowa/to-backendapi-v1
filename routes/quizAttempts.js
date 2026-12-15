'use strict';
// Splunk practice exams taken in the mobile app. New routes next to the website's own
// (/api/quiz/:name and /api/quiz/save), which stay exactly as they are.
const express = require('express');
const { requireTrustedOrigin, requireSession } = require('../middleware/sessionCookie');
const { requireDatabase } = require('../services/database');
const { checkQuizAccess } = require('../services/studentAccess');
const { applySplunkAdminQuizCorrections } = require('../services/splunkAdminQuizCorrections');
const { QUIZZES, findQuiz, openQuestions, cleanAnswers, mark, expired, AnswerError } = require('../services/quizAttempts');
const Attempt = require('../model/QuizAttempt');
const Quiz = require('../model/quiz');

const router = express.Router();
const run = fn => async (req, res, next) => { try { await fn(req, res, next); } catch (error) { next(error); } };
const emailOf = req => String(req.authClaims?.email || '').trim().toLowerCase();

router.use((req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });
router.use(requireTrustedOrigin, requireSession, requireDatabase);
router.use((req, res, next) => {
  // The student is always the signed-in account, never an email from the request.
  if (!emailOf(req).includes('@')) return res.status(401).json({ message: 'Sign in to your student account.' });
  next();
});

async function loadQuiz(entry) {
  const quiz = await Quiz.Quiz.findOne({ title: entry.title }).lean();
  if (!quiz || !(quiz.questions || []).length) return null;
  return applySplunkAdminQuizCorrections(quiz);
}

const requireQuiz = run(async (req, res, next) => {
  const entry = findQuiz(req.params.quizId);
  if (!entry) return res.status(404).json({ message: 'Quiz not found.' });
  if (!await checkQuizAccess(emailOf(req), entry.id)) return res.status(403).json({ message: 'This quiz has not been assigned to your account.' });
  const quiz = await loadQuiz(entry);
  if (!quiz) return res.status(404).json({ message: 'Quiz not found.' });
  req.quizEntry = entry;
  req.quiz = quiz;
  next();
});

const attemptView = attempt => ({
  id: String(attempt._id), startedAt: attempt.startedAt, expiresAt: attempt.expiresAt, answers: attempt.answers || {},
});

// Marks a sitting once and stores the result where the website keeps its quiz results, so
// it shows in the student's results and to admins in the same way.
async function finish(attempt, quiz, answers) {
  const marked = mark(quiz, answers);
  const claimed = await Attempt.findOneAndUpdate(
    { _id: attempt._id, email: attempt.email, status: 'open' },
    { $set: { status: 'submitted', answers, submittedAt: new Date(), score: marked.score, totalQuestions: marked.totalQuestions } },
    { new: true },
  ).lean();
  if (!claimed) return null; // Already submitted from another request.
  try {
    const result = await Quiz.QuizResult.create({
      username: attempt.email, testName: attempt.testName, score: marked.score,
      totalQuestions: marked.totalQuestions, missedQuestions: marked.missedQuestions,
    });
    await Attempt.updateOne({ _id: attempt._id }, { $set: { resultId: result._id } });
  } catch (error) {
    await Attempt.updateOne({ _id: attempt._id }, { $set: { status: 'open' }, $unset: { submittedAt: 1, score: 1, totalQuestions: 1 } });
    throw error;
  }
  return marked;
}

// A sitting whose time ran out while the app was closed: marked with the answers saved
// so far, as the website does when its timer ends. One with no answers is just removed.
async function closeIfExpired(attempt, quiz) {
  if (!attempt || attempt.status !== 'open' || !expired(attempt)) return attempt;
  if (Object.keys(attempt.answers || {}).length) await finish(attempt, quiz, attempt.answers);
  else await Attempt.deleteOne({ _id: attempt._id, status: 'open' });
  return null;
}

const resultView = (marked, attempt) => ({
  attemptId: String(attempt._id), score: marked.score, totalQuestions: marked.totalQuestions, review: marked.review,
});

router.get('/', run(async (req, res) => {
  const email = emailOf(req);
  const allowed = [];
  for (const entry of QUIZZES) if (await checkQuizAccess(email, entry.id)) allowed.push(entry);
  const open = allowed.length ? await Attempt.find({ email, status: 'open', quizId: { $in: allowed.map(entry => entry.id) } }).lean() : [];
  res.json({
    serverNow: new Date(),
    quizzes: allowed.map(entry => {
      const attempt = open.find(item => item.quizId === entry.id && !expired(item));
      return { id: entry.id, name: entry.name, minutes: entry.minutes, openAttempt: attempt ? { id: String(attempt._id), expiresAt: attempt.expiresAt } : null };
    }),
  });
}));

// Starts a sitting, or returns the one already running with its original end time.
router.post('/:quizId/start', requireQuiz, run(async (req, res) => {
  const email = emailOf(req);
  const { quizEntry: entry, quiz } = req;
  let attempt = await closeIfExpired(await Attempt.findOne({ email, quizId: entry.id, status: 'open' }).lean(), quiz);
  if (!attempt) {
    const startedAt = new Date();
    try {
      attempt = (await Attempt.create({
        email, quizId: entry.id, testName: quiz.title, startedAt,
        expiresAt: new Date(startedAt.getTime() + entry.minutes * 60 * 1000), answers: {},
      })).toObject();
    } catch (error) {
      if (error.code !== 11000) throw error;
      attempt = await Attempt.findOne({ email, quizId: entry.id, status: 'open' }).lean(); // Started on another device a moment ago.
    }
  }
  res.json({ serverNow: new Date(), quiz: { id: entry.id, name: entry.name, minutes: entry.minutes }, attempt: attemptView(attempt), questions: openQuestions(quiz) });
}));

async function findAttempt(req) {
  const id = String(req.body?.attemptId || '');
  if (!/^[a-f0-9]{24}$/i.test(id)) return null;
  return Attempt.findOne({ _id: id, email: emailOf(req), quizId: req.quizEntry.id }).lean();
}

// Saves answers as the student goes, so nothing is lost if the app closes.
router.put('/:quizId/answers', requireQuiz, run(async (req, res) => {
  const attempt = await findAttempt(req);
  if (!attempt) return res.status(404).json({ message: 'This quiz sitting was not found.' });
  if (attempt.status !== 'open') return res.status(409).json({ message: 'This quiz has already been submitted.' });
  if (expired(attempt)) return res.status(409).json({ message: 'Time is up for this quiz.' });
  const answers = cleanAnswers(req.quiz, req.body.answers);
  const saved = await Attempt.findOneAndUpdate({ _id: attempt._id, email: attempt.email, status: 'open' }, { $set: { answers } }, { new: true }).lean();
  if (!saved) return res.status(409).json({ message: 'This quiz has already been submitted.' });
  res.json({ savedAt: new Date() });
}));

router.post('/:quizId/submit', requireQuiz, run(async (req, res) => {
  const attempt = await findAttempt(req);
  if (!attempt) return res.status(404).json({ message: 'This quiz sitting was not found.' });
  if (attempt.status === 'submitted') return res.json({ ...resultView(mark(req.quiz, attempt.answers || {}), attempt), alreadySubmitted: true });
  // After the end time, answers sent now are ignored and the saved ones are marked.
  const late = expired(attempt);
  const answers = late ? attempt.answers || {} : cleanAnswers(req.quiz, req.body.answers);
  const marked = await finish(attempt, req.quiz, answers);
  if (!marked) {
    const done = await Attempt.findOne({ _id: attempt._id }).lean();
    return res.json({ ...resultView(mark(req.quiz, done.answers || {}), attempt), alreadySubmitted: true });
  }
  res.json({ ...resultView(marked, attempt), late });
}));

router.use((error, req, res, next) => {
  if (error instanceof AnswerError) return res.status(400).json({ message: error.message });
  if (error?.statusCode) return res.status(error.statusCode).json({ message: error.message });
  console.error('Quiz attempt request failed:', error?.message);
  res.status(500).json({ message: 'The quiz could not be loaded. Please try again.' });
});

module.exports = router;
