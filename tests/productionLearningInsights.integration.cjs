"use strict";

const assert = require("node:assert/strict");
const { randomBytes } = require("node:crypto");
const { test } = require("node:test");
const cookieParser = require("cookie-parser");
const express = require("express");
const jwt = require("jsonwebtoken");
const mongoose = require("mongoose");
const insights = require("../routes/learningInsights");
const { QUIZZES } = require("../services/quizAttempts");

const uri = process.env.LEARNING_INSIGHTS_TEST_MONGO;
test("production insights use existing sessions, quiz results and entitlements", { skip: !uri }, async t => {
  assert.match(uri, /^mongodb:\/\/127\.0\.0\.1:27187\/toa_insights_prod_test_[a-f0-9]{32}$/);
  Object.assign(process.env, {
    NODE_ENV: "production",
    DATABASE_URL: uri,
    LEARNING_INSIGHTS_LOCAL: "1",
    LEARNING_ML_FIXTURES: "0",
    LEARNING_ML_INFERENCE: "0",
    LEARNING_ML_COLLECT: "0",
    LEARNING_ML_SCHEDULE: "0",
    JWT_SECRET: randomBytes(32).toString("hex"),
  });
  delete process.env.LEARNING_INSIGHTS_PRODUCTION;

  await mongoose.connect(uri);
  t.after(() => mongoose.disconnect());
  const db = mongoose.connection.db;
  const [exam, otherExam] = QUIZZES;
  const students = Array.from({ length: 6 }, (_, i) => ({
    _id: new mongoose.Types.ObjectId(), email: `student-${i}@example.test`,
  }));
  const [first, second, empty] = students;
  const participants = students.filter(student => student !== empty);
  await db.collection("users").insertMany(students);
  await db.collection("studentaccesses").insertMany(students.map(({ email }) => ({
    email, resourceIds: [`quiz:${exam.id}`],
  })));
  const result = (student, score, day) => ({
    username: student.email, testName: exam.title, score, totalQuestions: 10,
    dateTaken: new Date(Date.UTC(2025, 0, day)),
  });
  await db.collection("quizresults").insertMany([
    ...participants.map((student, i) => result(student, i + 2, 1)),
    result(first, 8, 2),
    { ...result(first, 10, 3), sitting: { accountId: second._id } },
  ]);

  const app = express();
  app.use(cookieParser());
  app.use("/api", insights);
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve, reject) => server.once("listening", resolve).once("error", reject));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const token = (claims, expiresIn = 60) => jwt.sign(claims, process.env.JWT_SECRET, { expiresIn });
  const session = student => token({ userId: student._id.toString(), email: student.email });
  const admin = token({ email: "admin@gmail.com", role: "admin" });
  const studentToken = session(first);
  const call = async (path, headers = {}) => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api${path}`, { headers });
    const body = await response.text();
    return { status: response.status, cache: response.headers.get("cache-control"),
      data: response.headers.get("content-type")?.includes("application/json") ? JSON.parse(body) : null };
  };
  const bearer = value => ({ Authorization: `Bearer ${value}` });
  const mine = "/me/learning-insights";
  const aggregate = "/admin/learning-insights";

  assert.equal((await call(mine, bearer(studentToken))).status, 404);
  process.env.LEARNING_INSIGHTS_PRODUCTION = "1";
  process.env.LEARNING_ML_FIXTURES = "1";
  assert.equal((await call(mine, bearer(studentToken))).status, 404);
  process.env.LEARNING_ML_FIXTURES = "0";
  assert.equal((await call(mine)).status, 401);
  assert.equal((await call(aggregate)).status, 401);
  assert.equal((await call(mine, bearer(token({ email: first.email }, -1)))).status, 401);
  assert.equal((await call(mine, { ...bearer(studentToken), Origin: "https://untrusted.example.test" })).status, 403);
  assert.equal((await call(aggregate, bearer(studentToken))).status, 403);
  assert.equal((await call(`${mine}?exam=${otherExam.id}`, bearer(studentToken))).status, 403);
  assert.equal((await call(mine, bearer(token({ userId: second._id.toString(), email: first.email })))).status, 403);

  const own = await call(`${mine}?username=${second.email}&userId=${second._id}`, {
    Cookie: `to_session=${studentToken}`,
  });
  assert.equal(own.status, 200);
  assert.equal(own.cache, "private, no-store");
  assert.equal(own.data.sampleData, false);
  assert.deepEqual(own.data.summary, {
    count: 2, average: 50, highest: 80, lowest: 20, latest: 80, change: 60, missingDates: 0, mixedVersions: false,
  });
  assert.deepEqual(own.data.history.map(row => row.percentage), [80, 20]);
  assert.doesNotMatch(JSON.stringify(own.data), /@example|username|accountId|forecast|prediction/i);
  assert.deepEqual((await call(mine, bearer(session(second)))).data.history.map(row => row.percentage), [30]);
  const emptyReport = await call(mine, bearer(session(empty)));
  assert.equal(emptyReport.status, 200);
  assert.equal(emptyReport.data.summary.count, 0);
  assert.deepEqual(emptyReport.data.history, []);
  await db.collection("studentaccesses").deleteOne({ email: empty.email });
  assert.equal((await call(mine, bearer(session(empty)))).status, 403);

  const report = await call(aggregate, bearer(admin));
  assert.equal(report.status, 200);
  assert.equal(report.data.sampleData, false);
  assert.equal(report.data.exams[0].submittingAccounts, 5);
  assert.equal(report.data.exams[0].currentlyAssignedAccounts, 5);
  assert.doesNotMatch(JSON.stringify(report.data), /@example|accountId|username/i);
  assert.equal((await call(`${aggregate}/experiment`, bearer(admin))).status, 404);
});
