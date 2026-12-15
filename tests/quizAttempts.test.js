'use strict';
process.env.JWT_SECRET = 'quiz-attempt-test-secret';
const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const jwt = require('jsonwebtoken');
const mongoose = require('mongoose');
const StudentAccess = require('../model/studentAccess');
const Attempt = require('../model/QuizAttempt');
const Quiz = require('../model/quiz');
const router = require('../routes/quizAttempts'); // Loaded before the connection is marked as ready below.

// In-memory stand-in for MongoDB, applying the same filters and updates the routes send.
const oid = () => new mongoose.Types.ObjectId();
const access = { 'ada@example.com': ['quiz:power-user', 'quiz:splk-2002', 'quiz:admin'], 'ben@example.com': ['quiz:splk-2002'], 'cy@example.com': ['course:splunk'] };
const QUESTIONS = [
  { _id: oid(), question: 'Which command searches?', options: ['search', 'stats', 'eval'], correct: ['search'], reason: 'SECRET-REASON-1', multi: false },
  { _id: oid(), question: 'Pick the two Splunk roles.', options: ['admin', 'power', 'chef'], correct: ['admin', 'power'], reason: 'SECRET-REASON-2', multi: true },
  { _id: oid(), question: 'What port does splunkd use?', options: ['8089', '22'], correct: ['8089'], reason: '', multi: false },
];
const quizzes = [
  { _id: oid(), title: 'T.O Analytics Power User Exam Quiz', questions: QUESTIONS },
  { _id: oid(), title: 'T.O Analytics –- SPLK-2002 Practice Quiz', questions: QUESTIONS.slice(0, 1) },
  { _id: oid(), title: 'T.O Analytics Splunk Admin Exam Quiz', questions: [{ _id: oid(), question: 'This file has been manually created on a universal forwarder (old text)', options: ['a', 'b'], correct: ['a'], multi: true }] },
];
let attempts = [], results = [], failNext = false, server, base;
// Deep copy that keeps ObjectIds and dates, as lean() results do.
const copy = value => {
  if (value instanceof mongoose.Types.ObjectId) return new mongoose.Types.ObjectId(String(value));
  if (value instanceof Date) return new Date(value);
  if (Array.isArray(value)) return value.map(copy);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, copy(item)]));
  return value;
};
const same = (a, b) => (a instanceof mongoose.Types.ObjectId || b instanceof mongoose.Types.ObjectId ? String(a) === String(b) : a === b);
const matches = filter => record => Object.entries(filter).every(([key, value]) =>
  value && typeof value === 'object' && '$in' in value ? value.$in.includes(record[key]) : same(record[key], value));
const lean = fn => ({ lean: async () => { if (failNext) { failNext = false; throw new Error('mongodb://private-host is down'); } return copy(fn()); } });
const token = (email, options = { expiresIn: '1h' }) => jwt.sign({ email }, process.env.JWT_SECRET, options);
const ids = QUESTIONS.map(question => String(question._id));

test.before(async () => {
  Object.defineProperty(mongoose.connection, 'readyState', { value: 1, configurable: true });
  StudentAccess.findOne = ({ email }) => ({ select: () => ({ lean: async () => ({ resourceIds: access[email] || [] }) }) });
  Quiz.Quiz.findOne = filter => lean(() => quizzes.find(matches(filter)) || null);
  Quiz.QuizResult.create = async doc => { const saved = { _id: oid(), ...copy(doc) }; results.push(saved); return saved; };
  Attempt.find = filter => lean(() => attempts.filter(matches(filter)));
  Attempt.findOne = filter => lean(() => attempts.find(matches(filter)) || null);
  Attempt.create = async doc => {
    if (attempts.some(matches({ email: doc.email, quizId: doc.quizId, status: 'open' }))) throw Object.assign(new Error('duplicate'), { code: 11000 });
    const saved = { _id: oid(), status: 'open', ...copy(doc) };
    attempts.push(saved);
    return { toObject: () => copy(saved) };
  };
  const apply = (record, update) => {
    Object.assign(record, copy(update.$set || {}));
    for (const key of Object.keys(update.$unset || {})) delete record[key];
  };
  Attempt.findOneAndUpdate = (filter, update) => lean(() => { const record = attempts.find(matches(filter)); if (record) apply(record, update); return record || null; });
  Attempt.updateOne = async (filter, update) => { const record = attempts.find(matches(filter)); if (record) apply(record, update); };
  Attempt.deleteOne = async filter => { attempts = attempts.filter(record => !matches(filter)(record)); };
  const app = express();
  app.use(express.json());
  app.use('/api/quiz-attempts', router);
  server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  base = `http://127.0.0.1:${server.address().port}/api/quiz-attempts`;
});
test.after(() => new Promise(resolve => server.close(resolve)));
test.beforeEach(() => { attempts = []; results = []; failNext = false; });

async function call(url, { as = 'ada@example.com', method = 'GET', body, headers = {}, auth = token(as) } = {}) {
  const response = await fetch(`${base}${url}`, {
    method,
    headers: { ...(auth ? { Authorization: `Bearer ${auth}` } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers },
    body: body && JSON.stringify(body),
  });
  const text = await response.text();
  return { status: response.status, cache: response.headers.get('cache-control'), text, body: JSON.parse(text) };
}
const start = (quizId = 'power-user', as) => call(`/${quizId}/start`, { method: 'POST', as });
const save = (attemptId, answers, as, quizId = 'power-user') => call(`/${quizId}/answers`, { method: 'PUT', as, body: { attemptId, answers } });
const submit = (attemptId, answers, as, quizId = 'power-user') => call(`/${quizId}/submit`, { method: 'POST', as, body: { attemptId, answers } });
const RIGHT = { [ids[0]]: ['search'], [ids[1]]: ['power', 'admin'], [ids[2]]: ['8089'] };

test('signed-out, expired, forged and foreign-site requests are refused', async () => {
  for (const auth of [null, token('ada@example.com', { expiresIn: -5 }), jwt.sign({ email: 'ada@example.com' }, 'other-secret')]) {
    assert.equal((await call('/', { auth })).status, 401);
    assert.equal((await call('/power-user/start', { method: 'POST', auth })).status, 401);
  }
  assert.equal((await call('/power-user/start', { method: 'POST', headers: { Origin: 'https://evil.example' } })).status, 403);
  assert.equal(attempts.length, 0);
});

test('students only see and open the quizzes an admin assigned them', async () => {
  const list = await call('/', { as: 'ben@example.com' });
  assert.equal(list.status, 200);
  assert.equal(list.cache, 'no-store');
  assert.deepEqual(list.body.quizzes.map(quiz => quiz.id), ['splk-2002']);
  assert.deepEqual((await call('/', { as: 'cy@example.com' })).body.quizzes, []);
  const refused = await start('power-user', 'ben@example.com');
  assert.equal(refused.status, 403);
  assert.deepEqual(Object.keys(refused.body), ['message']);
  assert.equal((await start('unknown')).status, 404);
  assert.equal((await start('__proto__')).status, 404);
  assert.equal(attempts.length, 0);
});

test('an open quiz never carries correct answers or explanations', async () => {
  const opened = await start();
  assert.equal(opened.status, 200);
  assert.equal(opened.cache, 'no-store');
  assert.equal(opened.body.questions.length, 3);
  for (const question of opened.body.questions) assert.deepEqual(Object.keys(question).sort(), ['id', 'multi', 'options', 'question']);
  assert.doesNotMatch(opened.text, /correct|reason|SECRET-REASON/i);
  assert.equal(opened.body.questions[1].multi, true);
});

test('the server sets the time limit and keeps it when the quiz is reopened', async () => {
  const first = await start();
  const minutes = (new Date(first.body.attempt.expiresAt) - new Date(first.body.attempt.startedAt)) / 60000;
  assert.equal(minutes, 120);
  const again = await start();
  assert.equal(again.body.attempt.id, first.body.attempt.id);
  assert.equal(again.body.attempt.expiresAt, first.body.attempt.expiresAt);
  const short = await start('splk-2002');
  assert.equal((new Date(short.body.attempt.expiresAt) - new Date(short.body.attempt.startedAt)) / 60000, 30);
  const list = await call('/');
  assert.equal(list.body.quizzes.find(quiz => quiz.id === 'power-user').openAttempt.id, first.body.attempt.id);
});

test('answers are saved only for this student and only with real options', async () => {
  const { attempt } = (await start()).body;
  assert.equal((await save(attempt.id, { [ids[0]]: ['search'] })).status, 200);
  assert.deepEqual((await start()).body.attempt.answers, { [ids[0]]: ['search'] });
  assert.equal((await save(attempt.id, { [ids[0]]: ['made-up'] })).status, 400);
  assert.equal((await save(attempt.id, { [ids[0]]: ['search', 'stats'] })).status, 400, 'one answer for a single-answer question');
  assert.equal((await save(attempt.id, { notAQuestion: ['x'] })).status, 400);
  assert.equal((await save(attempt.id, ['search'])).status, 400);
  // Another student cannot touch this sitting, even with the id.
  access['eve@example.com'] = ['quiz:power-user'];
  assert.equal((await save(attempt.id, { [ids[0]]: ['stats'] }, 'eve@example.com')).status, 404);
  assert.equal((await submit(attempt.id, RIGHT, 'eve@example.com')).status, 404);
  assert.equal((await save('not-an-id', {})).status, 404);
  assert.deepEqual(attempts[0].answers, { [ids[0]]: ['search'] });
});

test('the server marks the quiz the same way as the website and stores the result once', async () => {
  const { attempt } = (await start()).body;
  // Question 2 needs exactly both roles; question 3 is left blank.
  const sent = await submit(attempt.id, { [ids[0]]: ['search'], [ids[1]]: ['admin'] });
  assert.equal(sent.status, 200);
  assert.equal(sent.body.score, 1);
  assert.equal(sent.body.totalQuestions, 3);
  assert.deepEqual(sent.body.review.map(item => item.isCorrect), [true, false, false]);
  assert.deepEqual(sent.body.review[1].correct, ['admin', 'power']);
  assert.equal(sent.body.review[0].reason, 'SECRET-REASON-1', 'explanations come only after submitting, as on the website');
  assert.equal(results.length, 1);
  assert.deepEqual(results[0], {
    _id: results[0]._id, username: 'ada@example.com', testName: 'T.O Analytics Power User Exam Quiz', score: 1, totalQuestions: 3,
    missedQuestions: [
      { question: 'Pick the two Splunk roles.', selected: ['admin'], correct: 'admin, power' },
      { question: 'What port does splunkd use?', selected: 'No answer', correct: '8089' },
    ],
  });
  const twice = await submit(attempt.id, RIGHT);
  assert.equal(twice.body.alreadySubmitted, true);
  assert.equal(twice.body.score, 1, 'a second submission cannot change the mark');
  assert.equal(results.length, 1);
  assert.equal((await save(attempt.id, RIGHT)).status, 409);
  const next = await start();
  assert.notEqual(next.body.attempt.id, attempt.id, 'a new sitting can be started, as on the website');
  const full = await submit(next.body.attempt.id, RIGHT);
  assert.equal(full.body.score, 3);
});

test('after the time is up, only the answers saved in time are marked', async () => {
  const { attempt } = (await start()).body;
  await save(attempt.id, { [ids[0]]: ['search'] });
  attempts[0].expiresAt = new Date(Date.now() - 2 * 60 * 1000);
  assert.equal((await save(attempt.id, RIGHT)).status, 409);
  const late = await submit(attempt.id, RIGHT);
  assert.equal(late.status, 200);
  assert.equal(late.body.late, true);
  assert.equal(late.body.score, 1);
  assert.equal(results[0].score, 1);
});

test('answers sent just after the end time still count', async () => {
  const { attempt } = (await start()).body;
  attempts[0].expiresAt = new Date(Date.now() - 20 * 1000);
  const sent = await submit(attempt.id, RIGHT);
  assert.equal(sent.body.score, 3);
  assert.equal(sent.body.late, false);
});

test('a sitting that ran out while the app was closed is closed before a new one starts', async () => {
  const blank = (await start()).body.attempt;
  attempts[0].expiresAt = new Date(Date.now() - 10 * 60 * 1000);
  const fresh = (await start()).body.attempt;
  assert.notEqual(fresh.id, blank.id);
  assert.equal(results.length, 0, 'an untouched sitting leaves no result');
  await save(fresh.id, { [ids[0]]: ['search'] });
  attempts.find(item => String(item._id) === fresh.id).expiresAt = new Date(Date.now() - 10 * 60 * 1000);
  const list = await call('/');
  assert.equal(list.body.quizzes.find(quiz => quiz.id === 'power-user').openAttempt, null);
  await start();
  assert.equal(results.length, 1);
  assert.equal(results[0].score, 1);
});

test('the corrected Splunk Admin questions are used', async () => {
  const opened = await start('admin');
  assert.equal(opened.body.questions[0].options[1], '/var/log/maillog');
  assert.equal(opened.body.questions[0].multi, false);
  assert.match(opened.body.questions[0].question, /Which file is now monitored\?/);
});

test('database failures give a plain message without internal details', async () => {
  failNext = true;
  const failed = await start();
  assert.equal(failed.status, 500);
  assert.doesNotMatch(failed.text, /mongodb|private-host/);
});
