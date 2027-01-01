"use strict";

const { createHmac, timingSafeEqual } = require("node:crypto");
const VERSION = /^candidate-[a-f0-9]{24}$/;
const BUCKET = "ml-models-private";
const TTL_SECONDS = 60;
const PATHS = {
  active: "production/active.json",
  registry: "production/registry.json",
  model: version => `production/models/${checkedVersion(version)}.joblib`,
  manifest: version => `production/manifests/${checkedVersion(version)}.json`,
  evaluation: version => `production/evaluations/${checkedVersion(version)}.json`,
};

function checkedVersion(version) {
  if (typeof version !== "string" || !VERSION.test(version)) throw Error("Invalid model version");
  return version;
}

function digest(kind, payload, key = process.env.LEARNING_ML_ARTIFACT_KEY) {
  if (!key || key.length < 32) throw Error("Artifact key unavailable");
  return createHmac("sha256", key).update(`${kind}.${payload}`).digest("hex");
}

function constantEqual(left, right) {
  const a = Buffer.from(left || ""), b = Buffer.from(right || "");
  return a.length === b.length && timingSafeEqual(a, b);
}

function verify(kind, envelope, key) {
  const { payload, signature } = envelope ?? {};
  if (typeof payload !== "string" || payload.length > 500000 || typeof signature !== "string"
      || !constantEqual(digest(kind, payload, key), signature)) throw Error("Invalid signed document");
  const value = JSON.parse(Buffer.from(payload, "base64").toString("utf8"));
  if (value.schema !== 1 || value.mode !== "production") throw Error("Incompatible signed document");
  return value;
}

function sign(kind, value, key) {
  const payload = Buffer.from(JSON.stringify({ schema: 1, mode: "production", ...value })).toString("base64");
  return { payload, signature: digest(kind, payload, key) };
}

function validManifest(manifest) {
  return manifest.provenance === "authorized-training" && VERSION.test(manifest.version)
    && manifest.featureVersion === "practice-history-v1"
    && Number.isSafeInteger(manifest.bytes) && manifest.bytes > 0 && manifest.bytes <= 50_000_000
    && /^[a-f0-9]{64}$/.test(manifest.sha256) && manifest.runtime && typeof manifest.runtime === "object";
}

function missing(error) {
  const notFound = [404, "404"].includes(error?.statusCode) || error?.status === 404;
  return notFound && !/bucket/i.test(`${error?.code ?? ""} ${error?.message ?? ""}`);
}

async function bounded(operation) {
  let timer;
  try {
    return await Promise.race([
      operation,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(Error("Model storage timed out")), 5000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function createStore(bucket, key) {
  async function read(path, kind, optional = false) {
    const { data, error } = await bounded(bucket.download(path));
    if (optional && missing(error)) return null;
    if (error || !data || data.size > 500000) throw Error("Model storage unavailable");
    const envelope = JSON.parse(await data.text());
    return { envelope, value: verify(kind, envelope, key) };
  }

  async function distribution() {
    const active = await read(PATHS.active, "active-v1", true);
    if (!active) return { status: "empty" };
    if (!Array.isArray(active.value.revoked)) throw Error("Invalid revocation state");
    const version = active.value.version;
    if (version === null || active.value.revoked.includes(version)) {
      return { status: "unavailable", active: active.envelope };
    }
    const manifest = await read(PATHS.manifest(version), "manifest-v1");
    if (manifest.value.version !== version || !validManifest(manifest.value)) throw Error("Invalid model manifest");
    const { data, error } = await bounded(bucket.createSignedUrl(PATHS.model(version), TTL_SECONDS));
    if (error || typeof data?.signedUrl !== "string") throw Error("Model storage unavailable");
    return { status: "approved", active: active.envelope, manifest: manifest.envelope, downloadUrl: data.signedUrl };
  }

  async function inventory() {
    const [active, registry] = await Promise.all([
      read(PATHS.active, "active-v1", true), read(PATHS.registry, "registry-v1", true),
    ]);
    const versions = registry?.value.versions ?? [];
    if (!Array.isArray(versions) || versions.length > 30) throw Error("Invalid model registry");
    const history = await Promise.all(versions.slice(0, 5).map(async version => {
      const report = (await read(PATHS.evaluation(version), "evaluation-v1")).value;
      if (report.version !== version || report.provenance !== "authorized-training") throw Error("Invalid evaluation report");
      return report;
    }));
    return { storage: "reachable", activeVersion: active?.value.version ?? null,
      previousVersion: active?.value.previous ?? null, revoked: active?.value.revoked ?? [],
      action: active?.value.action ?? null, changedAt: active?.value.changedAt ?? null, versions, history };
  }

  return { read, distribution, inventory };
}

function storageBucket() {
  return require("../config/supabaseAdmin").storage.from(BUCKET);
}

module.exports = { PATHS, checkedVersion, constantEqual, createStore, sign, storageBucket, validManifest, verify };
