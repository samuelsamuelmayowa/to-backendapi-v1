'use strict';
process.env.JWT_SECRET = 'lesson-test-secret';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const express = require('express');
const jwt = require('jsonwebtoken');
const mongoose = require('mongoose');
const StudentAccess = require('../model/studentAccess');
const Progress = require('../model/LessonProgress');
const { lessonUpdate, findCourse } = require('../services/lessons');
const courses = require('../data/lessonCourses.json');
const router = require('../routes/lessons'); // Loaded before the connection is marked as ready below.

// In-memory stand-in for MongoDB. It applies the same filters and updates the routes send.
const access = { 'ada@example.com': ['course:splunk', 'course:stock-options'], 'ben@example.com': ['course:stock-options'], 'cy@example.com': ['course:linux'] };
let records = [], failNext = false, server, base;
const matches = filter => record => Object.entries(filter).every(([key, value]) => record[key] === value);
const copy = value => value && structuredClone(value);
const lean = fn => ({ lean: async () => { if (failNext) { failNext = false; throw new Error('mongodb://private-host is down'); } return copy(fn()); } });
const token = (email, options = { expiresIn: '1h' }) => jwt.sign({ email }, process.env.JWT_SECRET, options);

test.before(async () => {
  Object.defineProperty(mongoose.connection, 'readyState', { value: 1, configurable: true });
  StudentAccess.findOne = ({ email }) => ({ select: () => ({ lean: async () => ({ resourceIds: access[email] || [] }) }) });
  Progress.find = filter => lean(() => records.filter(matches(filter)));
  Progress.findOne = filter => lean(() => records.find(matches(filter)) || null);
  Progress.findOneAndUpdate = (filter, update) => lean(() => {
    const record = records.find(matches(filter));
    if (!record) return null;
    Object.assign(record, copy(update.$set), { updatedAt: new Date() });
    for (const [key, amount] of Object.entries(update.$inc || {})) record[key] += amount;
    return record;
  });
  Progress.updateOne = async (filter, update) => { if (!records.some(matches(filter))) records.push({ ...filter, ...copy(update.$setOnInsert) }); };
  const app = express();
  app.use(express.json());
  app.use('/api/lessons', router);
  server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  base = `http://127.0.0.1:${server.address().port}/api/lessons`;
});
test.after(() => new Promise(resolve => server.close(resolve)));
test.beforeEach(() => { records = []; failNext = false; });

async function call(url, { as = 'ada@example.com', body, headers = {}, auth = token(as) } = {}) {
  const response = await fetch(`${base}${url}`, {
    method: body ? 'PUT' : 'GET',
    headers: { ...(auth ? { Authorization: `Bearer ${auth}` } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers },
    body: body && JSON.stringify(body),
  });
  return { status: response.status, cache: response.headers.get('cache-control'), body: await response.json() };
}

test('signed-out, expired and forged sessions are refused', async () => {
  for (const auth of [null, token('ada@example.com', { expiresIn: -5 }), jwt.sign({ email: 'ada@example.com' }, 'other-secret')]) {
    for (const [url, body] of [['/stock-options'], ['/stock-options/stock-week1', { completed: true }]]) {
      const result = await call(url, { auth, body });
      assert.equal(result.status, 401);
      assert.equal(result.body.course, undefined);
    }
  }
  assert.equal(records.length, 0);
});

test('unassigned students get no content and cannot save', async () => {
  const read = await call('/splunk', { as: 'ben@example.com' });
  assert.equal(read.status, 403);
  assert.deepEqual(Object.keys(read.body), ['message']);
  assert.equal((await call('/splunk/study', { as: 'ben@example.com', body: { completed: true } })).status, 403);
  assert.equal((await call('/stock-options', { as: 'cy@example.com' })).status, 403);
  assert.equal((await call('/stock-options', { headers: { Origin: 'https://evil.example' } })).status, 403);
  assert.equal(records.length, 0);
});

test('unknown courses and lessons are not found', async () => {
  for (const url of ['/linux', '/__proto__', '/constructor']) assert.equal((await call(url)).status, 404);
  assert.equal((await call('/stock-options/stock-week9', { body: { completed: true } })).status, 404);
  assert.equal((await call('/stock-options/oct26-class-01', { body: { completed: true } })).status, 404);
});

test('students read and change only their own progress', async () => {
  const saved = await call('/stock-options/stock-week1', { body: { email: 'ben@example.com', note: 'Ada note', noteVersion: 0, completed: true } });
  assert.equal(saved.status, 200);
  assert.equal(saved.cache, 'no-store');
  assert.deepEqual(records.map(record => record.email), ['ada@example.com']);
  assert.deepEqual((await call('/stock-options?email=ada@example.com', { as: 'ben@example.com' })).body.progress, {});
  const mine = (await call('/stock-options')).body;
  assert.equal(mine.course.lessons.length, 3);
  assert.equal(mine.progress['stock-week1'].note, 'Ada note');
  assert.ok(!('email' in mine.progress['stock-week1']));
});

test('a save changes only the fields and lesson that were sent', async () => {
  await call('/stock-options/stock-week1', { body: { note: 'Keep me', noteVersion: 0 } });
  await call('/stock-options/stock-week1', { body: { video: { id: 'stock-v1', time: 30, duration: 100 } } });
  await call('/stock-options/stock-week2', { body: { completed: true } });
  const { progress } = (await call('/stock-options')).body;
  assert.equal(progress['stock-week1'].note, 'Keep me');
  assert.equal(progress['stock-week1'].completed, false);
  assert.deepEqual(progress['stock-week1'].video, { id: 'stock-v1', time: 30, duration: 100 });
  assert.equal(progress['stock-week2'].completed, true);
});

test('a note changed on another device is reported, never overwritten', async () => {
  const results = await Promise.all(['Phone', 'Website'].map(note => call('/stock-options/stock-week1', { body: { note, noteVersion: 0 } })));
  assert.deepEqual(results.map(result => result.status).sort(), [200, 409]);
  const conflict = results.find(result => result.status === 409).body;
  assert.equal(conflict.progress.note, records[0].note);
  assert.equal(conflict.progress.noteVersion, 1);
  const merged = await call('/stock-options/stock-week1', { body: { note: 'Phone\nWebsite', noteVersion: conflict.progress.noteVersion } });
  assert.equal(merged.status, 200);
  assert.equal(merged.body.noteVersion, 2);
});

test('watching 90% of a Stocks video completes it and rewatching does not undo it', async () => {
  const watch = time => call('/stock-options/stock-week1', { body: { video: { id: 'stock-v1', time, duration: 100 } } });
  assert.equal((await watch(89.9)).body.completed, false);
  assert.equal((await watch(90)).body.completed, true);
  assert.equal((await watch(5)).body.completed, true);
});

test('a Splunk class can be completed from its Eastern date, not before', () => {
  const splunk = findCourse('splunk');
  const complete = now => lessonUpdate(splunk, 'oct26-class-01', { completed: true }, new Date(now));
  assert.throws(() => complete('2027-01-09T04:59:00Z'), /on or after its date/); // Still January 8 in New York.
  assert.equal(complete('2027-01-09T05:00:00Z').update.$set.completed, true);
  assert.equal(lessonUpdate(splunk, 'oct26-class-01', { completed: false }, new Date('2026-12-14T12:00:00Z')).update.$set.completed, false);
  assert.ok(lessonUpdate(splunk, 'oct26-class-01', { note: 'Early notes', noteVersion: 0 }, new Date('2026-12-14T12:00:00Z')));
});

test('checklist items can only be ticked', async () => {
  assert.equal((await call('/splunk/study', { body: { completed: true } })).body.completed, true);
  assert.equal((await call('/splunk/study', { body: { note: 'x', noteVersion: 0 } })).status, 400);
});

test('invalid saves are rejected and change nothing', async () => {
  const video = { id: 'stock-v1', time: 1, duration: 10 };
  for (const body of [{}, [], { email: 'ben@example.com' }, { completed: 'true' }, { note: 'x' }, { note: 'x', noteVersion: -1 }, { note: 'x', noteVersion: { $gte: 0 } },
    { note: { $set: 1 }, noteVersion: 0 }, { note: 'x'.repeat(5001), noteVersion: 0 }, { video: null }, { video: { ...video, id: 'stock-v2' } },
    { video: { ...video, time: -1 } }, { video: { ...video, time: '5' } }, { video: { ...video, time: 12 } }, { video: { ...video, duration: 0 } }]) {
    const result = await call('/stock-options/stock-week1', { body });
    assert.equal(result.status, 400, JSON.stringify(body).slice(0, 80));
  }
  assert.equal(records.length, 0);
});

test('a database failure is a retryable message without internal details', async () => {
  failNext = true;
  const result = await call('/stock-options');
  assert.equal(result.status, 503);
  assert.doesNotMatch(result.body.message, /mongodb/);
});

test('the database keeps one record per student, course and lesson', () => {
  assert.ok(Progress.schema.indexes().some(([keys, options]) => options.unique && Object.keys(keys).join() === 'email,courseId,lessonId'));
});

test('lesson and checklist ids are unique within a course', () => {
  for (const course of Object.values(courses)) {
    const ids = [...course.lessons, ...course.checklist].map(item => item.id);
    assert.equal(new Set(ids).size, ids.length);
  }
});

const website = path.join(__dirname, '../../t-o-analytics');
test('lessons match the website', { skip: !fs.existsSync(website) && 'The website folder is not next to this one.' }, async () => {
  const { readWebsiteCourses } = require('../scripts/importLessonCourses');
  assert.deepEqual(courses, JSON.parse(JSON.stringify(await readWebsiteCourses(website))), 'Run: node scripts/importLessonCourses.js');
});
