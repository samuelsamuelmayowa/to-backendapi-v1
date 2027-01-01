"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");
const mongoose = require("mongoose");
const { randomBytes } = require("node:crypto");
const { spawn, execFile } = require("node:child_process");
const { promisify } = require("node:util");
const { resolve } = require("node:path");
const { fixtureApp } = require("../scripts/insightsFixture");
const { reconcile } = require("../services/insightsWorker");
const { QUIZZES } = require("../services/quizAttempts");

test("real Mongo and HTTP routes isolate accounts, entitlements, scores and ML", {
  skip: !process.env.LEARNING_FIXTURE_MONGO,
}, async t => {
  process.env.LEARNING_INSIGHTS_LOCAL = "1";
  process.env.LEARNING_ML_FIXTURES = "1";
  process.env.LEARNING_ML_COLLECT = "1";
  process.env.LEARNING_ML_IDENTITY_KEY = randomBytes(32).toString("hex");
  process.env.LEARNING_FIXTURE_PASSWORD = randomBytes(20).toString("hex");
  const app = await fixtureApp({ training: true });
  const server = app.listen(0, "127.0.0.1");
  await new Promise(resolve => server.once("listening", resolve));
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    await mongoose.disconnect();
  });
  const root = `http://127.0.0.1:${server.address().port}/api`;
  const call = async (path, { token, body, cookie } = {}) => {
    const response = await fetch(root + path, {
      method: body ? "POST" : "GET",
      headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(cookie ? { Cookie: cookie } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    return { status: response.status, headers: response.headers, data: await response.json().catch(() => null) };
  };
  const signIn = account => call("/fixtures/sign-in", { body: { account, password: process.env.LEARNING_FIXTURE_PASSWORD } });
  const first = await signIn("1");
  const a = first.data.token;
  const b = (await signIn("2")).data.token;
  const admin = (await signIn("admin")).data.token;
  const cookie = first.headers.getSetCookie().find(value => value.startsWith("to_session=")).split(";")[0];
  const mine = (token, query = "") => call(`/me/learning-insights${query}`, { token });
  assert.equal((await mine()).status, 401);
  assert.equal((await call("/admin/learning-insights", { token: a })).status, 403);
  assert.equal((await call("/admin/learning-insights/experiment", { token: a })).status, 403);
  assert.equal((await mine(a, "?exam=admin")).status, 403);
  assert.equal((await mine(b, "?exam=power-user")).status, 403);
  assert.equal((await call("/quiz-attempts", { token: b })).data.quizzes[0].id, "admin");
  assert.equal((await call("/me/learning-insights", { cookie })).data.summary.count, 5);
  assert.equal((await mine(a, "?username=learner-2%40insights.test")).data.summary.count, 5);
  assert.equal((await mine(b)).data.summary.count, 0);
  const adminBefore = (await call("/admin/learning-insights", { token: admin })).data.exams[0].attempts;
  const start = (await call("/quiz-attempts/power-user/start", { token: a, body: {} })).data;
  assert.ok(start.attempt.id);
  const wrong = Object.fromEntries(start.questions.map((q, i) => [q.id, [q.options[i === 0 ? 1 : 0]]]));
  const args = { token: a, body: { attemptId: start.attempt.id, answers: wrong } };
  const submits = await Promise.all([call("/quiz-attempts/power-user/submit", args), call("/quiz-attempts/power-user/submit", args)]);
  assert.ok(submits.every(result => result.status === 200 && result.data.score === 0));
  const observed = await mine(a);
  assert.equal(observed.data.summary.count, 6);
  assert.equal(observed.data.summary.latest, 0);
  assert.match(observed.headers.get("cache-control"), /private, no-store/);
  assert.doesNotMatch(JSON.stringify(observed.data), /username|forecast|prediction|correct|question/i);
  assert.equal((await mine(b)).data.summary.count, 0);
  assert.equal((await call("/admin/learning-insights", { token: admin })).data.exams[0].attempts, adminBefore + 1);

  const available = await call(`/quiz/${encodeURIComponent(QUIZZES[0].title)}`, { token: a });
  assert.ok(available.data.sittingToken);
  const save = { token: a, body: {
    username: "ignored", testName: QUIZZES[0].title, score: 2, totalQuestions: 2,
    sittingToken: available.data.sittingToken,
  } };
  assert.equal((await call("/quiz/save", save)).status, 201);
  assert.equal((await call("/quiz/save", save)).status, 201);
  assert.equal((await mine(a, "?page=2")).data.summary.count, 7);
  const db = mongoose.connection.db;
  await db.collection("quizresults").insertMany([
    { username: "learner-2@insights.test", testName: QUIZZES[1].title, score: 0, totalQuestions: 1 },
    { username: "learner-2@insights.test", testName: QUIZZES[1].title, score: 1, totalQuestions: 1, dateTaken: new Date("2025-01-02Z") },
    { username: "learner-2@insights.test", testName: QUIZZES[1].title, score: 0, totalQuestions: 1, createdAt: new Date("2025-01-02Z") },
  ]);
  const different = await mine(b);
  assert.equal(different.data.summary.count, 3);
  assert.equal(different.data.summary.missingDates, 1);
  assert.equal(different.data.summary.latest, null);
  assert.equal(different.data.summary.change, null);
  const reconstructed = await reconcile(db, { dataset: true });
  assert.equal(reconstructed.length, 29);
  assert.equal(reconstructed.filter(row => row.percentage === 0).length > 0, true);
  assert.doesNotMatch(JSON.stringify(reconstructed), /@|question|answer/);
  assert.equal((await reconcile(db, { dataset: true })).length, reconstructed.length);
  if (process.env.LEARNING_TEST_ARTIFACTS) {
    process.env.LEARNING_ML_ARTIFACTS = process.env.LEARNING_TEST_ARTIFACTS;
    process.env.LEARNING_ML_TOKEN ||= randomBytes(32).toString("hex");
    process.env.LEARNING_ML_ARTIFACT_KEY ||= randomBytes(32).toString("hex");
    process.env.LEARNING_ML_INFERENCE = "1";
    process.env.OPENBLAS_NUM_THREADS = "1";
    process.env.OMP_NUM_THREADS = "1";
    const external = process.env.LEARNING_TEST_EXTERNAL_MODEL_PORT;
    let modelPort = Number(external);
    if (!external) {
      const portProbe = require("node:net").createServer();
      await new Promise(resolve => portProbe.listen(0, "127.0.0.1", resolve));
      modelPort = portProbe.address().port;
      await new Promise(resolve => portProbe.close(resolve));
    }
    assert.ok(Number.isInteger(modelPort) && modelPort >= 1024 && modelPort <= 65535);
    process.env.LEARNING_ML_LOCAL_PORT = String(modelPort);
    const pythonRoot = resolve(__dirname, "../../to-ml-engine");
    const cli = (...args) => promisify(execFile)("python", ["internal_insights.py", ...args], { cwd: pythonRoot, timeout: 150000 });
    const candidate = JSON.parse((await cli("train", "--min-new", "2", "--min-learners", "3", "--min-scored", "3")).stdout);
    assert.equal(candidate.status, "candidate");
    await cli("select", "--version", candidate.version);
    const python = external ? null : spawn("python",
      ["-m", "uvicorn", "internal_insights:app", "--host", "127.0.0.1", "--port", String(modelPort), "--no-access-log"],
      { cwd: pythonRoot, stdio: "ignore", windowsHide: true });
    if (python) t.after(() => python.kill());
    const host = `http://127.0.0.1:${modelPort}`;
    const headers = { Authorization: `Bearer ${process.env.LEARNING_ML_TOKEN}` };
    let ready;
    for (let i = 0; i < 100 && ready?.status !== "ready" && (!python || python.exitCode === null); i++) {
      await new Promise(resolve => setTimeout(resolve, 250));
      ready = await fetch(`${host}/ready`, { headers, signal: AbortSignal.timeout(1000) })
        .then(result => result.ok ? result.json() : null).catch(() => null);
    }
    assert.equal(ready?.status, "ready", `Python readiness unavailable (process exit: ${python?.exitCode ?? "unknown"})`);
    await reconcile(db);
    const forecasts = db.collection("insights_forecasts");
    const prediction = await forecasts.findOne({ _id: new mongoose.Types.ObjectId(start.attempt.id), state: "pending" });
    assert.ok(prediction);
    const following = (await call("/quiz-attempts/power-user/start", { token: a, body: {} })).data;
    assert.ok(following.attempt.id !== start.attempt.id);
    const correct = Object.fromEntries(following.questions.map((q, i) => [q.id, [q.options[i]]]));
    assert.equal((await call("/quiz-attempts/power-user/submit", { token: a, body: {
      attemptId: following.attempt.id, answers: correct,
    } })).data.score, 2);
    await reconcile(db);
    const matched = await forecasts.findOne({ _id: prediction._id });
    assert.equal(matched.state, "matched");
    assert.equal(matched.actual, 100);
    assert.equal(matched.percentage, prediction.percentage);
    assert.equal((await call("/admin/learning-insights/experiment", { token: admin })).data.prospectiveMetrics[0].examples, 1);
    assert.doesNotMatch(JSON.stringify((await mine(a)).data), /forecast|prediction|modelVersion/i);
    python?.kill();
    assert.equal((await mine(a)).status, 200);
    const batch = JSON.parse((await cli("train", "--min-new", "1", "--min-learners", "3", "--min-scored", "3")).stdout);
    assert.equal(batch.status, "candidate");
    assert.notEqual(batch.version, candidate.version);
  } else {
    // Separate test of prospective worker bookkeeping. The optional branch
    // above exercises the actual Python service and its persisted candidate.
    process.env.LEARNING_ML_INFERENCE = "1";
    process.env.LEARNING_ML_TOKEN = randomBytes(32).toString("hex");
    const service = require("node:http").createServer((req, res) => {
      if (req.headers.authorization !== `Bearer ${process.env.LEARNING_ML_TOKEN}` || req.url !== "/predict") {
        res.writeHead(401).end();
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ status: "ok", percentage: 65, modelVersion: "candidate-" + "a".repeat(24),
        featureVersion: "practice-history-v1" }));
    }).listen(0, "127.0.0.1");
    await new Promise(resolve => service.once("listening", resolve));
    t.after(() => service.close());
    process.env.LEARNING_ML_LOCAL_PORT = String(service.address().port);
    await reconcile(db);
    const forecasts = db.collection("insights_forecasts");
    const source = new mongoose.Types.ObjectId(start.attempt.id);
    assert.equal((await forecasts.findOne({ _id: source })).state, "pending");
    const sitting = (await call("/quiz-attempts/power-user/start", { token: a, body: {} })).data;
    assert.equal((await call("/quiz-attempts/power-user/submit", { token: a, body: {
      attemptId: sitting.attempt.id, answers: Object.fromEntries(sitting.questions.map((q, i) => [q.id, [q.options[i]]])),
    } })).data.score, 2);
    await reconcile(db);
    await reconcile(db);
    const matched = await forecasts.findOne({ _id: source });
    assert.equal(matched.state, "matched");
    assert.equal(matched.actual, 100);
    assert.equal(matched.percentage, 65);
    assert.equal(matched.lastScore, 0);
    assert.equal(String(matched.outcomeId), sitting.attempt.id);
  }
  await db.collection("studentaccesses").updateOne({ email: "learner-1@insights.test" }, { $set: { resourceIds: [] } });
  assert.equal((await mine(a)).status, 403);
  assert.equal((await reconcile(db, { dataset: true })).length, 24);
});
