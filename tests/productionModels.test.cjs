"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");
const { createHash } = require("node:crypto");
const express = require("express");
const jwt = require("jsonwebtoken");
const { PATHS, createStore, sign } = require("../services/productionModels");
const { operate } = require("../scripts/productionModels");
const { productionMLRequest } = require("../services/productionMLClient");
const createRouter = require("../routes/productionInsights");
const secret = "a".repeat(40);
const first = "candidate-" + "a".repeat(24);
const second = "candidate-" + "b".repeat(24);

function mockBucket() {
  const objects = new Map();
  return {
    objects,
    async download(path) {
      assert.ok(path.startsWith("production/"));
      return objects.has(path) ? { data: new Blob([objects.get(path)]) } : { error: { statusCode: 404 } };
    },
    async upload(path, bytes, options) {
      if (objects.has(path) && !options.upsert) return { error: { statusCode: 409 } };
      objects.set(path, bytes);
      return {};
    },
    async remove(paths) {
      paths.forEach(path => objects.delete(path));
      return {};
    },
    async createSignedUrl(path, ttl) {
      assert.equal(ttl, 60);
      assert.ok(objects.has(path));
      return { data: { signedUrl: `https://storage.example/storage/v1/object/sign/ml-models-private/${path}?token=temporary` } };
    },
  };
}

function bundle(version, provenance = "authorized-training") {
  // Opaque mock bytes. They are never uploaded to a live bucket.
  const artifact = Buffer.from(version);
  return { artifact, manifest: sign("manifest-v1", {
    version, provenance, featureVersion: "practice-history-v1", runtime: { python: "3.13" },
    bytes: artifact.length, sha256: createHash("sha256").update(artifact).digest("hex"),
  }, secret), evaluation: sign("evaluation-v1", { version, provenance, exams: [] }, secret) };
}

test("private storage publishes immutable candidates, selects explicitly, rolls back, and blocks revocation", async () => {
  const bucket = mockBucket();
  const store = createStore(bucket, secret);
  bucket.objects.set("production/operator.lock", Buffer.from("held"));
  await assert.rejects(operate(bucket, "publish", bundle(first), secret));
  bucket.objects.delete("production/operator.lock");
  await assert.rejects(operate(bucket, "publish", bundle(first, "fixture"), secret));
  await operate(bucket, "publish", bundle(first), secret);
  await operate(bucket, "publish", { ...bundle(first), evaluation: sign("evaluation-v1", {
    version: first, provenance: "authorized-training", exams: [], trainedAt: "2026-01-01T00:00:00Z",
  }, secret) }, secret);
  assert.equal((await store.inventory()).history[0].trainedAt, undefined);
  await operate(bucket, "publish", bundle(second), secret);
  assert.deepEqual(await store.distribution(), { status: "empty" });
  await operate(bucket, "approve", first, secret);
  assert.match((await store.distribution()).downloadUrl, new RegExp(first));
  await operate(bucket, "approve", second, secret);
  assert.equal((await store.inventory()).previousVersion, first);
  await operate(bucket, "rollback", null, secret);
  assert.match((await store.distribution()).downloadUrl, new RegExp(first));
  await operate(bucket, "revoke", first, secret);
  assert.equal((await store.distribution()).downloadUrl, undefined);
  await assert.rejects(operate(bucket, "approve", first, secret));
  await assert.rejects(operate(bucket, "approve", "../fixture", secret));
  bucket.objects.set(PATHS.active, Buffer.from('{"signature":"wrong"}'));
  await assert.rejects(store.distribution());
});

test("production callers use fixed HTTPS, refuse redirects, and tolerate downtime", async () => {
  const env = { NODE_ENV: "production", LEARNING_ML_FIXTURES: "0", LEARNING_ML_INFERENCE: "1",
    LEARNING_ML_BASE_URL: "https://to-ml-engine.onrender.com", LEARNING_ML_TOKEN: "i".repeat(40),
    LEARNING_ML_OPERATOR_TOKEN: "o".repeat(40) };
  let calls = 0;
  const fetch = async (url, options) => {
    calls++;
    assert.equal(url, "https://to-ml-engine.onrender.com/predict");
    assert.equal(options.redirect, "error");
    assert.equal(options.headers.Authorization, `Bearer ${env.LEARNING_ML_TOKEN}`);
    throw Error("Mock service unavailable");
  };
  assert.equal(await productionMLRequest("/predict", {}, fetch, { ...env, LEARNING_ML_INFERENCE: "0" }), null);
  assert.equal(await productionMLRequest("/predict", {}, fetch, { ...env, LEARNING_ML_BASE_URL: "https://unknown.example" }), null);
  assert.equal(await productionMLRequest("/predict", {}, fetch, env), null);
  assert.equal(calls, 1);
});

test("distribution is service-only and production diagnostics reject student sessions", async (t) => {
  const environment = { NODE_ENV: "production", LEARNING_ML_DISTRIBUTION: "1", LEARNING_ML_FIXTURES: "0",
    LEARNING_ML_DISTRIBUTION_TOKEN: "d".repeat(40), JWT_SECRET: "j".repeat(40) };
  const old = Object.fromEntries(Object.keys(environment).map(key => [key, process.env[key]]));
  Object.assign(process.env, environment);
  t.after(() => { for (const [key, value] of Object.entries(old)) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  } });
  const bucket = mockBucket();
  await operate(bucket, "publish", bundle(first), secret);
  await operate(bucket, "approve", first, secret);
  const app = express();
  app.use("/api", createRouter(() => createStore(bucket, secret), async () => null));
  const server = app.listen(0, "127.0.0.1");
  await new Promise(resolve => server.once("listening", resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const api = `http://127.0.0.1:${server.address().port}/api`;
  const get = (path, token) => fetch(api + path, { headers: token ? { Authorization: `Bearer ${token}` } : {} });
  const student = jwt.sign({ email: "learner@sample.test", role: "student" }, environment.JWT_SECRET);
  const admin = jwt.sign({ email: "admin@gmail.com", role: "admin" }, environment.JWT_SECRET);
  assert.equal((await get("/internal/ml/model", admin)).status, 401);
  assert.equal((await get("/internal/ml/model?path=anything", environment.LEARNING_ML_DISTRIBUTION_TOKEN)).status, 400);
  assert.equal((await get("/internal/ml/model", environment.LEARNING_ML_DISTRIBUTION_TOKEN)).status, 200);
  assert.equal((await get("/admin/learning-insights/production-status", student)).status, 403);
  const report = await (await get("/admin/learning-insights/production-status", admin)).json();
  assert.equal(report.storage.activeVersion, first);
  assert.equal(report.connection, "unavailable");
  assert.equal(report.collectionEnabled, false);
  assert.doesNotMatch(JSON.stringify(report), /\?token=|downloadUrl/);
});
