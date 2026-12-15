'use strict';
process.env.JWT_SECRET = 'stock-quiz-attempt-test-secret';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const express = require('express');
const jwt = require('jsonwebtoken');
const mongoose = require('mongoose');

// The Stocks quiz database functions, replaced before the route loads. Their answers are
// shaped like the ones the website page reads (src/components/StockQuiz.jsx).
const rpcCalls = [];
let rpcFails = false;
const QUIZ = {
  id: 'quiz-uuid-1', slug: 'options-basics', title: 'Options Basics', duration_minutes: 20, passing_score: 70,
  questions: [
    { id: 'q1', question: 'What does a call option give you?', is_correct: 'LEAK', explanation: 'LEAK', options: [{ id: 'o1', option_text: 'The right to buy', is_correct: true }, { id: 'o2', option_text: 'The right to sell', is_correct: false }] },
    { id: 'q2', question: 'What is a strike price?', options: [{ id: 'o3', option_text: 'The agreed price' }, { id: 'o4', option_text: 'The premium' }] },
  ],
};
const supabaseId = require.resolve(path.join(__dirname, '../config/supabaseAdmin'));
require.cache[supabaseId] = { id: supabaseId, filename: supabaseId, loaded: true, exports: { rpc: async (name, args) => {
  rpcCalls.push({ name, args });
  if (rpcFails) return { data: null, error: { message: 'postgres://private-host down' } };
  if (name === 'list_published_stock_quizzes') return { data: [{ id: QUIZ.id, slug: QUIZ.slug, title: QUIZ.title, description: 'Calls and puts', duration_minutes: 20, question_count: 2, passing_score: 70 }, { slug: 'bad slug!' }] };
  if (name === 'get_published_stock_quiz') return { data: args.p_slug === QUIZ.slug ? structuredClone(QUIZ) : null };
  if (name === 'submit_stock_quiz') {
    const score = (args.p_answers.q1 === 'o1' ? 1 : 0) + (args.p_answers.q2 === 'o3' ? 1 : 0);
    return { data: { attempt_id: 'a1', score, total_questions: 2, percentage: score * 50, passed: score === 2, review: [
      { question_id: 'q1', question: QUIZ.questions[0].question, is_correct: args.p_answers.q1 === 'o1', correct_answer: 'The right to buy', explanation: 'A call is a right to buy.' },
      { question_id: 'q2', question: QUIZ.questions[1].question, is_correct: args.p_answers.q2 === 'o3', correct_answer: 'The agreed price', explanation: '' },
    ] } };
  }
  return { data: null, error: { message: 'unknown' } };
} }, children: [], paths: [] };

const StudentAccess = require('../model/studentAccess');
const Attempt = require('../model/QuizAttempt');
const router = require('../routes/stockQuizAttempts');

const oid = () => new mongoose.Types.ObjectId();
const access = { 'ada@example.com': ['quiz:stock-quiz'], 'eve@example.com': ['quiz:stock-quiz'], 'ben@example.com': ['course:stock-options'] };
let attempts = [], server, base;
const copy = value => {
  if (value instanceof mongoose.Types.ObjectId) return new mongoose.Types.ObjectId(String(value));
  if (value instanceof Date) return new Date(value);
  if (Array.isArray(value)) return value.map(copy);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, copy(item)]));
  return value;
};
const same = (a, b) => (a instanceof mongoose.Types.ObjectId || b instanceof mongoose.Types.ObjectId ? String(a) === String(b) : a === b);
const matches = filter => record => Object.entries(filter).every(([key, value]) => same(record[key], value));
const lean = fn => ({ lean: async () => copy(fn()) });
const token = email => jwt.sign({ email }, process.env.JWT_SECRET, { expiresIn: '1h' });

test.before(async () => {
  Object.defineProperty(mongoose.connection, 'readyState', { value: 1, configurable: true });
  StudentAccess.findOne = ({ email }) => ({ select: () => ({ lean: async () => ({ resourceIds: access[email] || [] }) }) });
  Attempt.find = filter => lean(() => attempts.filter(matches(filter)));
  Attempt.findOne = filter => lean(() => attempts.find(matches(filter)) || null);
  Attempt.create = async doc => {
    if (attempts.some(matches({ email: doc.email, quizId: doc.quizId, status: 'open' }))) throw Object.assign(new Error('duplicate'), { code: 11000 });
    const saved = { _id: oid(), status: 'open', ...copy(doc) };
    attempts.push(saved);
    return { toObject: () => copy(saved) };
  };
  const apply = (record, update) => { Object.assign(record, copy(update.$set || {})); for (const key of Object.keys(update.$unset || {})) delete record[key]; };
  Attempt.findOneAndUpdate = (filter, update) => lean(() => { const record = attempts.find(matches(filter)); if (record) apply(record, update); return record || null; });
  Attempt.updateOne = async (filter, update) => { const record = attempts.find(matches(filter)); if (record) apply(record, update); };
  Attempt.deleteOne = async filter => { attempts = attempts.filter(record => !matches(filter)(record)); };
  const app = express();
  app.use(express.json());
  app.use('/api/stock-quiz-attempts', router);
  server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  base = `http://127.0.0.1:${server.address().port}/api/stock-quiz-attempts`;
});
test.after(() => new Promise(resolve => server.close(resolve)));
test.beforeEach(() => { attempts = []; rpcCalls.length = 0; rpcFails = false; });

async function call(url, { as = 'ada@example.com', method = 'GET', body, auth = token(as) } = {}) {
  const response = await fetch(`${base}${url}`, { method, headers: { ...(auth ? { Authorization: `Bearer ${auth}` } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body && JSON.stringify(body) });
  const text = await response.text();
  return { status: response.status, cache: response.headers.get('cache-control'), text, body: JSON.parse(text) };
}
const start = as => call('/options-basics/start', { method: 'POST', as });
const submit = (attemptId, answers, as) => call('/options-basics/submit', { method: 'POST', as, body: { attemptId, answers } });
const RIGHT = { q1: ['The right to buy'], q2: ['The agreed price'] };

test('only signed-in students with the Quiz Center assigned get in', async () => {
  assert.equal((await call('/', { auth: null })).status, 401);
  assert.equal((await call('/', { as: 'ben@example.com' })).status, 403);
  assert.equal((await start('ben@example.com')).status, 403);
  assert.equal(rpcCalls.length, 0, 'nothing is read for a student without access');
});

test('the list shows each published quiz with its own time limit and pass mark', async () => {
  const list = await call('/');
  assert.equal(list.status, 200);
  assert.equal(list.cache, 'no-store');
  assert.deepEqual(list.body.quizzes, [{ id: 'options-basics', name: 'Options Basics', detail: 'Calls and puts', minutes: 20, questionCount: 2, passingScore: 70, openAttempt: null }]);
});

test('an open quiz carries no correct answers or explanations, even if the database sends them', async () => {
  const opened = await start();
  assert.equal(opened.status, 200);
  assert.doesNotMatch(opened.text, /LEAK|is_correct|explanation|correct/i);
  assert.deepEqual(opened.body.questions[0], { id: 'q1', question: 'What does a call option give you?', options: ['The right to buy', 'The right to sell'], multi: false });
  assert.equal((new Date(opened.body.attempt.expiresAt) - new Date(opened.body.attempt.startedAt)) / 60000, 20);
  assert.equal((await start()).body.attempt.id, opened.body.attempt.id, 'reopening keeps the same end time');
  assert.equal((await call('/missing/start', { method: 'POST' })).status, 404);
  assert.equal((await call('/bad%20slug/start', { method: 'POST' })).status, 404);
});

test('marking goes through the website’s own marking function with option ids', async () => {
  const { attempt } = (await start()).body;
  assert.equal((await call('/options-basics/answers', { method: 'PUT', body: { attemptId: attempt.id, answers: { q1: ['Made up'] } } })).status, 400);
  assert.equal((await call('/options-basics/answers', { method: 'PUT', body: { attemptId: attempt.id, answers: { q1: ['The right to buy', 'The right to sell'] } } })).status, 400);
  assert.equal((await submit(attempt.id, RIGHT, 'eve@example.com')).status, 404, 'another student cannot submit this sitting');
  const sent = await submit(attempt.id, { q1: ['The right to buy'] });
  assert.equal(sent.status, 200);
  const marking = rpcCalls.find(item => item.name === 'submit_stock_quiz');
  assert.deepEqual(marking.args, { p_quiz_id: 'quiz-uuid-1', p_student_email: 'ada@example.com', p_answers: { q1: 'o1' } });
  assert.equal(sent.body.score, 1);
  assert.equal(sent.body.passed, false);
  assert.equal(sent.body.passingScore, 70);
  assert.deepEqual(sent.body.review[0].selected, ['The right to buy']);
  assert.deepEqual(sent.body.review[1].correct, ['The agreed price']);
  const twice = await submit(attempt.id, RIGHT);
  assert.equal(twice.body.alreadySubmitted, true);
  assert.equal(twice.body.score, 1);
  assert.equal(rpcCalls.filter(item => item.name === 'submit_stock_quiz').length, 1, 'marked once');
});

test('after the time is up only the saved answers are marked', async () => {
  const { attempt } = (await start()).body;
  await call('/options-basics/answers', { method: 'PUT', body: { attemptId: attempt.id, answers: { q2: ['The agreed price'] } } });
  attempts[0].expiresAt = new Date(Date.now() - 5 * 60000);
  const late = await submit(attempt.id, RIGHT);
  assert.equal(late.body.late, true);
  assert.deepEqual(rpcCalls.find(item => item.name === 'submit_stock_quiz').args.p_answers, { q2: 'o3' });
});

test('if marking fails the sitting stays open and no details leak', async () => {
  const { attempt } = (await start()).body;
  rpcFails = true;
  const failed = await submit(attempt.id, RIGHT);
  assert.equal(failed.status, 503);
  assert.doesNotMatch(failed.text, /postgres|private-host/);
  rpcFails = false;
  assert.equal(attempts[0].status, 'open');
  assert.equal((await submit(attempt.id, RIGHT)).body.score, 2);
});
