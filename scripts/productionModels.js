"use strict";

// Operator CLI. Candidate publication never changes the active model.
const { readFile } = require("node:fs/promises");
const { resolve, join } = require("node:path");
const { createHash } = require("node:crypto");
const { PATHS, checkedVersion, createStore, sign, storageBucket, validManifest, verify } = require("../services/productionModels");

async function perform(bucket, action, value, key) {
  const store = createStore(bucket, key);
  const document = (kind, fields) => sign(kind, fields, key);
  async function upload(path, bytes, overwrite = false) {
    const { error } = await bucket.upload(path, bytes, {
      upsert: overwrite, contentType: path.endsWith(".json") ? "application/json" : "application/octet-stream",
    });
    if (!error) return;
    // An interrupted immutable publish can be retried if the bytes are identical.
    if (!overwrite && [409, "409"].includes(error.statusCode)) {
      const existing = await bucket.download(path);
      if (!existing.error && existing.data.size === bytes.length &&
          Buffer.from(await existing.data.arrayBuffer()).equals(bytes)) return;
    }
    throw Error("Publishing failed");
  }
  const write = (path, envelope, overwrite) => upload(path, Buffer.from(JSON.stringify(envelope)), overwrite);

  if (action === "publish") {
    const { manifest, evaluation, artifact } = value;
    const model = verify("manifest-v1", manifest, key);
    const report = verify("evaluation-v1", evaluation, key);
    const version = checkedVersion(model.version);
    if (!validManifest(model) || report.version !== version || report.provenance !== model.provenance
        || artifact.length !== model.bytes || createHash("sha256").update(artifact).digest("hex") !== model.sha256) {
      throw Error("Candidate failed validation");
    }
    const previousManifest = await store.read(PATHS.manifest(version), "manifest-v1", true);
    if (previousManifest && previousManifest.envelope.signature !== manifest.signature) throw Error("Candidate version already exists");
    const previousReport = await store.read(PATHS.evaluation(version), "evaluation-v1", true);
    if (previousReport) {
      // A new scheduled job can see the same data. Keep the original report date.
      const { trainedAt, ...oldReport } = previousReport.value;
      const { trainedAt: _incomingDate, ...newReport } = report;
      if (JSON.stringify(oldReport) !== JSON.stringify(newReport)) throw Error("Candidate evaluation already differs");
    }
    await upload(PATHS.model(version), artifact);
    if (!previousReport) await write(PATHS.evaluation(version), evaluation);
    if (!previousManifest) await write(PATHS.manifest(version), manifest);
    const registry = await store.read(PATHS.registry, "registry-v1", true);
    const prior = registry?.value.versions ?? [];
    if (!prior.includes(version)) {
      await write(PATHS.registry, document("registry-v1", { versions: [version, ...prior].slice(0, 30) }), true);
    }
    return version;
  }

  const existing = await store.read(PATHS.active, "active-v1", true);
  const prior = existing?.value ?? { version: null, previous: null, revoked: [] };
  let version = prior.version;
  let previous = prior.previous;
  const revoked = new Set(prior.revoked);
  if (action === "approve" || action === "rollback") {
    const selected = checkedVersion(value || (action === "rollback" ? prior.previous : null));
    if (revoked.has(selected)) throw Error("Candidate revoked");
    const entry = await store.read(PATHS.manifest(selected), "manifest-v1");
    const evaluation = await store.read(PATHS.evaluation(selected), "evaluation-v1");
    if (entry.value.version !== selected || !validManifest(entry.value) || evaluation.value.version !== selected
        || evaluation.value.provenance !== entry.value.provenance) throw Error("Invalid candidate");
    if (version !== selected) previous = version;
    version = selected;
  } else if (action === "revoke") {
    const selected = checkedVersion(value);
    revoked.add(selected);
    if (version === selected) version = null;
  } else if (action === "disable") {
    previous = version ?? previous;
    version = null;
  } else {
    throw Error("Unknown operator action");
  }
  await write(PATHS.active, document("active-v1", {
    version, previous, revoked: [...revoked], action, changedAt: new Date().toISOString(),
  }), true);
  return version;
}

async function operate(bucket, action, value, key) {
  const path = "production/operator.lock";
  const lock = await bucket.upload(path, Buffer.from(new Date().toISOString()), {
    contentType: "text/plain", upsert: false,
  });
  if (lock.error) throw Error("Another model operator owns the lock or storage is unavailable");
  try {
    return await perform(bucket, action, value, key);
  } finally {
    const result = await bucket.remove([path]);
    if (result.error) throw Error("Operator lock cleanup failed; verify the publication state before retrying");
  }
}

async function main() {
  if (process.env.LEARNING_ML_PUBLISH_AUTHORIZED !== "1" || process.env.LEARNING_ML_FIXTURES === "1") {
    throw Error("Explicit production publishing authorization required");
  }
  const [action, argument] = process.argv.slice(2);
  let value = argument;
  if (action === "publish") {
    const directory = resolve(argument);
    value = {
      manifest: JSON.parse(await readFile(join(directory, "manifest.json"), "utf8")),
      evaluation: JSON.parse(await readFile(join(directory, "evaluation.json"), "utf8")),
      artifact: await readFile(join(directory, "model.joblib")),
    };
  }
  const version = await operate(storageBucket(), action, value);
  console.log(JSON.stringify({ action, version }));
}

if (require.main === module) main().catch(() => {
  console.error("Model operator action failed. Check authorization, artifact signatures and private storage configuration.");
  process.exitCode = 1;
});

module.exports = { operate };
