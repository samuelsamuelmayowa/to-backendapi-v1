'use strict';
// Stocks & Options quizzes taken in the mobile app. Questions and marking come from the same
// database functions the website uses (routes/stockQuizzes.js, which stays as it is); this
// adds a time limit kept by the server and answers saved as the student goes.
const express = require('express');
const { requireTrustedOrigin, requireSession } = require('../middleware/sessionCookie');
const { requireDatabase } = require('../services/database');
const { checkQuizAccess } = require('../services/studentAccess');
const { expired } = require('../services/quizAttempts');
const Attempt = require('../model/QuizAttempt');

const router = express.Router();
const run = fn => async (req, res, next) => { try { await fn(req, res, next); } catch (error) { next(error); } };
const emailOf = req => String(req.authClaims?.email || '').trim().toLowerCase();
const SLUG = /^[a-z0-9-]{1,80}$/i;
const attemptKey = slug => `stock:${slug}`;
class RequestError extends Error { constructor(message, status) { super(message); this.status = status; } }

router.use((req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });
router.use(requireTrustedOrigin, requireSession, requireDatabase);
router.use(run(async (req, res, next) => {
  const email = emailOf(req);
  if (!email.includes('@')) return res.status(401).json({ message: 'Sign in to your student account.' });
  if (!await checkQuizAccess(email, 'stock-quiz')) return res.status(403).json({ message: 'The Stocks & Options Quiz Center has not been assigned to your account.' });
  next();
}));

async function rpc(name, args) {
  // Loaded on first use, so loading the server never needs the database settings.
  const { data, error } = await require('../config/supabaseAdmin').rpc(name, args);
  if (error) throw Object.assign(new Error(`${name} failed`), { cause: error });
  return data;
}

// Only what a student may see while the quiz is open. Anything else the database sends,
// such as which option is right or an explanation, is left out.
function openQuestions(quiz) {
  return (quiz.questions || []).map(question => ({
    id: String(question.id),
    question: String(question.question || ''),
    options: (question.options || []).map(option => String(option.option_text ?? '')),
    multi: false,
  }));
}

// The app sends option text, as for Splunk; the database expects option ids.
function optionIds(quiz, answers) {
  const result = {};
  for (const question of quiz.questions || []) {
    const picked = (answers[String(question.id)] || [])[0];
    const option = (question.options || []).find(item => String(item.option_text ?? '') === picked);
    if (option) result[String(question.id)] = String(option.id);
  }
  return result;
}

function cleanAnswers(quiz, raw) {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new RequestError('Quiz answers are invalid.', 400);
  const byId = new Map((quiz.questions || []).map(question => [String(question.id), question]));
  const clean = {};
  for (const [id, value] of Object.entries(raw)) {
    const question = byId.get(id);
    const picked = Array.isArray(value) ? value : [value];
    if (!question || picked.length > 1 || !picked.every(text => typeof text === 'string' && (question.options || []).some(option => String(option.option_text ?? '') === text))) {
      throw new RequestError('Quiz answers are invalid.', 400);
    }
    if (picked.length) clean[id] = picked;
  }
  return clean;
}

async function loadQuiz(slug) {
  if (!SLUG.test(slug)) throw new RequestError('Quiz not found.', 404);
  const quiz = await rpc('get_published_stock_quiz', { p_slug: slug });
  if (!quiz || !(quiz.questions || []).length) throw new RequestError('Quiz not found.', 404);
  return quiz;
}

// The same reply shape as the Splunk quizzes, so the app shows both the same way.
function outcome(attempt, quiz, result) {
  const reviews = new Map((result?.review || []).map(item => [String(item.question_id), item]));
  const review = (quiz.questions || []).map(question => {
    const item = reviews.get(String(question.id)) || {};
    return {
      id: String(question.id), question: String(question.question || ''),
      options: (question.options || []).map(option => String(option.option_text ?? '')), multi: false,
      selected: (attempt.answers || {})[String(question.id)] || [],
      correct: item.correct_answer ? [String(item.correct_answer)] : [], reason: String(item.explanation || ''), isCorrect: item.is_correct === true,
    };
  });
  return {
    attemptId: String(attempt._id), score: Number(result?.score) || 0, totalQuestions: Number(result?.total_questions) || review.length,
    percentage: Number(result?.percentage) || 0, passed: result?.passed === true, passingScore: Number(quiz.passing_score) || undefined, review,
  };
}

// Marks a sitting once, through the website's own marking function.
async function finish(attempt, quiz, answers) {
  const claimed = await Attempt.findOneAndUpdate({ _id: attempt._id, email: attempt.email, status: 'open' },
    { $set: { status: 'submitted', answers, submittedAt: new Date() } }, { new: true }).lean();
  if (!claimed) return null;
  try {
    const result = await rpc('submit_stock_quiz', { p_quiz_id: String(quiz.id), p_student_email: attempt.email, p_answers: optionIds(quiz, answers) });
    await Attempt.updateOne({ _id: attempt._id }, { $set: { result, score: Number(result?.score) || 0, totalQuestions: Number(result?.total_questions) || 0 } });
    return outcome(claimed, quiz, result);
  } catch (error) {
    await Attempt.updateOne({ _id: attempt._id }, { $set: { status: 'open' }, $unset: { submittedAt: 1 } });
    throw error;
  }
}

async function closeIfExpired(attempt, quiz) {
  if (!attempt || attempt.status !== 'open' || !expired(attempt)) return attempt;
  if (Object.keys(attempt.answers || {}).length) await finish(attempt, quiz, attempt.answers);
  else await Attempt.deleteOne({ _id: attempt._id, status: 'open' });
  return null;
}

router.get('/', run(async (req, res) => {
  const list = (await rpc('list_published_stock_quizzes')) || [];
  const open = await Attempt.find({ email: emailOf(req), status: 'open' }).lean();
  res.json({
    serverNow: new Date(),
    quizzes: list.filter(item => SLUG.test(String(item.slug || ''))).map(item => {
      const attempt = open.find(entry => entry.quizId === attemptKey(item.slug) && !expired(entry));
      return {
        id: String(item.slug), name: String(item.title || ''), detail: String(item.description || ''),
        minutes: Number(item.duration_minutes) || 30, questionCount: Number(item.question_count) || undefined, passingScore: Number(item.passing_score) || undefined,
        openAttempt: attempt ? { id: String(attempt._id), expiresAt: attempt.expiresAt } : null,
      };
    }),
  });
}));

router.post('/:slug/start', run(async (req, res) => {
  const email = emailOf(req), slug = req.params.slug;
  const quiz = await loadQuiz(slug);
  const minutes = Number(quiz.duration_minutes) || 30; // The website's default.
  let attempt = await closeIfExpired(await Attempt.findOne({ email, quizId: attemptKey(slug), status: 'open' }).lean(), quiz);
  if (!attempt) {
    const startedAt = new Date();
    try {
      attempt = (await Attempt.create({ email, quizId: attemptKey(slug), testName: String(quiz.title || slug), startedAt, expiresAt: new Date(startedAt.getTime() + minutes * 60000), answers: {} })).toObject();
    } catch (error) {
      if (error.code !== 11000) throw error;
      attempt = await Attempt.findOne({ email, quizId: attemptKey(slug), status: 'open' }).lean();
    }
  }
  res.json({
    serverNow: new Date(),
    quiz: { id: slug, name: String(quiz.title || ''), minutes, passingScore: Number(quiz.passing_score) || undefined },
    attempt: { id: String(attempt._id), startedAt: attempt.startedAt, expiresAt: attempt.expiresAt, answers: attempt.answers || {} },
    questions: openQuestions(quiz),
  });
}));

async function findAttempt(req) {
  const id = String(req.body?.attemptId || '');
  if (!/^[a-f0-9]{24}$/i.test(id)) return null;
  return Attempt.findOne({ _id: id, email: emailOf(req), quizId: attemptKey(req.params.slug) }).lean();
}

router.put('/:slug/answers', run(async (req, res) => {
  const quiz = await loadQuiz(req.params.slug);
  const attempt = await findAttempt(req);
  if (!attempt) return res.status(404).json({ message: 'This quiz sitting was not found.' });
  if (attempt.status !== 'open') return res.status(409).json({ message: 'This quiz has already been submitted.' });
  if (expired(attempt)) return res.status(409).json({ message: 'Time is up for this quiz.' });
  const answers = cleanAnswers(quiz, req.body.answers);
  const saved = await Attempt.findOneAndUpdate({ _id: attempt._id, email: attempt.email, status: 'open' }, { $set: { answers } }, { new: true }).lean();
  if (!saved) return res.status(409).json({ message: 'This quiz has already been submitted.' });
  res.json({ savedAt: new Date() });
}));

router.post('/:slug/submit', run(async (req, res) => {
  const quiz = await loadQuiz(req.params.slug);
  const attempt = await findAttempt(req);
  if (!attempt) return res.status(404).json({ message: 'This quiz sitting was not found.' });
  const repeat = async () => {
    const done = await Attempt.findOne({ _id: attempt._id }).lean();
    return res.json({ ...outcome(done, quiz, done.result), alreadySubmitted: true });
  };
  if (attempt.status === 'submitted') return repeat();
  // After the end time, answers sent now are ignored and the saved ones are marked.
  const late = expired(attempt);
  const answers = late ? attempt.answers || {} : cleanAnswers(quiz, req.body.answers);
  const marked = await finish(attempt, quiz, answers);
  if (!marked) return repeat();
  res.json({ ...marked, late });
}));

router.use((error, req, res, next) => {
  if (error instanceof RequestError) return res.status(error.status).json({ message: error.message });
  console.error('Stocks quiz attempt request failed:', error?.message);
  res.status(503).json({ message: 'The quiz could not be loaded. Please try again.' });
});

module.exports = router;
