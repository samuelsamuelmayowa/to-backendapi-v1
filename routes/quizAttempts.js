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
const { collectEnabled, fixtureEligible, examVersion } = require('../services/insightsEligibility');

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

// MongoDB's existing unique _id makes retries converge on one result document.
// The committed sitting carries the mark used for retries after a partial failure.
async function saveTrackedResult(attempt) {
  const mark = attempt.insightsMark;
  const metadata = attempt.insightsMetadata;
  const filter = { _id: attempt._id, username: attempt.email, testName: attempt.testName };
  try {
    await Quiz.QuizResult.updateOne(filter, { $setOnInsert: {
      score: mark.score, totalQuestions: mark.totalQuestions, missedQuestions: mark.missedQuestions,
      sitting: { ...metadata, completedAt: attempt.submittedAt },
      createdAt: attempt.submittedAt, updatedAt: attempt.submittedAt,
    } }, { upsert: true, timestamps: false, runValidators: true });
  } catch (error) {
    if (error.code !== 11000 || !await Quiz.QuizResult.exists(filter)) throw error;
  }
  await Attempt.updateOne({ _id: attempt._id, resultId: { $exists: false } }, { $set: { resultId: attempt._id } });
  return mark;
}

// Marks a sitting once and stores the result where the website keeps its quiz results, so
// it shows in the student's results and to admins in the same way.
async function finish(attempt, quiz, answers, completionReason = "submitted") {
  const marked = mark(quiz, answers);
  const tracked = attempt.insightsMetadata;
  const trackedFields = tracked ? {
    insightsMark: marked,
    insightsMetadata: {
      ...tracked, completionReason, gradingSource: "native-server",
      answered: Object.values(answers).filter(choices => choices.length > 0).length,
      eligibleAtSave: tracked.eligibleAtSave && fixtureEligible(attempt.email) && tracked.examVersion === examVersion(quiz),
    },
  } : {};
  const claimed = await Attempt.findOneAndUpdate(
    { _id: attempt._id, email: attempt.email, status: 'open' },
    { $set: { status: 'submitted', answers, submittedAt: new Date(), score: marked.score, totalQuestions: marked.totalQuestions, ...trackedFields } },
    { new: true },
  ).lean();
  if (!claimed) return null; // Already submitted from another request.
  if (tracked) return saveTrackedResult({ ...claimed, ...trackedFields });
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
  if (Object.keys(attempt.answers || {}).length) await finish(attempt, quiz, attempt.answers, "timeout");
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
  const open = Attempt.findOne({ email, quizId: entry.id, status: 'open' });
  open.select?.("+insightsMetadata");
  let attempt = await closeIfExpired(await open.lean(), quiz);
  if (!attempt) {
    const startedAt = new Date();
    try {
      attempt = (await Attempt.create({
        email, quizId: entry.id, testName: quiz.title, startedAt,
        expiresAt: new Date(startedAt.getTime() + entry.minutes * 60 * 1000), answers: {},
        ...(collectEnabled() && /^[a-f0-9]{24}$/i.test(req.authClaims.userId || "") ? {
          insightsMetadata: {
            accountId: req.authClaims.userId, examId: entry.id, examVersion: examVersion(quiz), startedAt,
            eligibleAtSave: fixtureEligible(email),
          },
        } : {}),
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
  const query = Attempt.findOne({ _id: id, email: emailOf(req), quizId: req.quizEntry.id });
  query.select?.("+insightsMetadata +insightsMark");
  return query.lean();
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
  if (attempt.status === 'submitted') {
    const marked = attempt.insightsMark ? await saveTrackedResult(attempt) : mark(req.quiz, attempt.answers || {});
    return res.json({ ...resultView(marked, attempt), alreadySubmitted: true });
  }
  // After the end time, answers sent now are ignored and the saved ones are marked.
  const late = expired(attempt);
  const answers = late ? attempt.answers || {} : cleanAnswers(req.quiz, req.body.answers);
  // Keep the scoring grace period while excluding deadline completions from training.
  const atDeadline = Date.now() >= new Date(attempt.expiresAt).getTime();
  const marked = await finish(attempt, req.quiz, answers, atDeadline ? "timeout" : "submitted");
  if (!marked) {
    const done = await findAttempt(req);
    const winningMark = done.insightsMark ? await saveTrackedResult(done) : mark(req.quiz, done.answers || {});
    return res.json({ ...resultView(winningMark, attempt), alreadySubmitted: true });
  }
  res.json({ ...resultView(marked, attempt), late });
}));

router.use((error, req, res, next) => {
  if (error instanceof AnswerError) return res.status(400).json({ message: error.message });
  if (error?.statusCode) return res.status(error.statusCode).json({ message: error.message });
  console.error('Quiz attempt request failed.');
  res.status(500).json({ message: 'The quiz could not be loaded. Please try again.' });
});

module.exports = router;
