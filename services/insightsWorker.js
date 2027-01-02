"use strict";

const { createHmac, randomUUID } = require("node:crypto");
const { enabled, fixtureEligible } = require("./insightsEligibility");

const FEATURE_VERSION = "practice-history-v1";
const LIMIT = 5000;
const SAFE_EXAM = /^(power-user|admin|splk-2002)$/;
const date = value => value instanceof Date && Number.isFinite(+value);
const isId = value => typeof value?.toHexString === "function";

function summarizeHistory(scores) {
  const latest = scores.at(-1);
  const recent = scores.slice(-3);
  const average = values => values.reduce((total, value) => total + value, 0) / values.length;
  return { features: [latest, average(scores), scores.length, latest-scores[0]], recentThree: average(recent) };
}

function eligibleReason(row, users, accesses) {
  const meta = row.sitting;
  if (!meta || !isId(meta.accountId)) return "legacy_or_unlinked";
  if (meta.gradingSource !== "native-server") return "unverified_grading";
  if (meta.completionReason !== "submitted") return "timeout_or_abandoned";
  if (meta.answered === 0) return "blank_only";
  if (!Number.isInteger(row.score) || !Number.isInteger(row.totalQuestions) || row.score < 0
      || row.totalQuestions < 1 || row.score > row.totalQuestions || !Number.isInteger(meta.answered)
      || meta.answered < 1 || meta.answered > row.totalQuestions) return "invalid_marks";
  if (!date(meta.startedAt) || !date(meta.completedAt) || meta.startedAt > meta.completedAt
      || meta.completedAt > new Date() || !SAFE_EXAM.test(meta.examId)
      || !/^[a-f0-9]{64}$/.test(meta.examVersion)) return "unknown_chronology_or_version";
  if (!meta.eligibleAtSave || !fixtureEligible(row.username) || users.get(String(meta.accountId)) !== row.username
      || !accesses.get(row.username)?.includes(`quiz:${meta.examId}`)) return "eligibility_unknown_or_withdrawn";
  return null;
}

function grouped(rows, users, accesses, identityKey) {
  const groups = new Map();
  const exclusions = {};
  for (const row of rows) {
    const reason = eligibleReason(row, users, accesses);
    if (reason) {
      exclusions[reason] = (exclusions[reason] || 0) + 1;
      continue;
    }
    const { accountId, examId, examVersion } = row.sitting;
    const learner = createHmac("sha256", identityKey).update(String(accountId)).digest("hex");
    const key = `${learner}:${examId}:${examVersion}`;
    if (!groups.has(key)) groups.set(key, { learner, exam: examId, examVersion, rows: [] });
    groups.get(key).rows.push(row);
  }
  for (const group of groups.values()) {
    group.rows.sort((a, b) => a.sitting.startedAt - b.sitting.startedAt);
    // Avoid guessing sequence when start/end ranges overlap or dates tie.
    let latestEnd = -Infinity;
    const invalid = new Set();
    let latestRow;
    for (const row of group.rows) {
      if (+row.sitting.startedAt <= latestEnd) {
        invalid.add(String(row._id));
        invalid.add(String(latestRow._id));
      }
      if (+row.sitting.completedAt > latestEnd) {
        latestEnd = +row.sitting.completedAt;
        latestRow = row;
      }
    }
    group.rows = group.rows.filter(row => !invalid.has(String(row._id)));
    if (invalid.size) exclusions.ambiguous_chronology = (exclusions.ambiguous_chronology || 0) + invalid.size;
  }
  return { groups, exclusions };
}

async function internalRequest(path, body) {
  if (process.env.NODE_ENV === "production") {
    return require("./productionMLClient").productionMLRequest(path, body);
  }
  if (!enabled("LEARNING_ML_INFERENCE")) return null;
  const token = process.env.LEARNING_ML_TOKEN;
  if (!token || token.length < 32) return null;
  const port = Number(process.env.LEARNING_ML_LOCAL_PORT ?? 18102);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) return null;
  // The preview app listens on loopback. Never send this token to a caller-supplied host.
  const response = await fetch(`http://127.0.0.1:${port}${path}`, {
    method: body ? "POST" : "GET", signal: AbortSignal.timeout(1500),
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    ...(body ? { body: JSON.stringify(body) } : {}),
  }).catch(() => null);
  return response?.ok ? response.json().catch(() => null) : null;
}

const percentage = row => 100 * row.score / row.totalQuestions;

async function reconcile(db, { dataset = false, infer = true } = {}) {
  const key = process.env.LEARNING_ML_IDENTITY_KEY;
  if (!enabled("LEARNING_ML_FIXTURES") || !enabled("LEARNING_ML_COLLECT")
      || !key || key.length < 32 || db.databaseName !== "toa_insights_fixture") throw Error("Fixture worker disabled");

  const locks = db.collection("insights_worker_state");
  const owner = randomUUID();
  let expires = Date.now() + 90000;
  try {
    await locks.updateOne({ _id: "lease", $or: [{ expires: { $lt: new Date() } }, { owner }] },
      { $set: { owner, expires: new Date(expires) } }, { upsert: true });
  } catch (error) {
    if (error.code === 11000) return null;
    throw error;
  }

  async function renewLease() {
    const now = Date.now();
    if (expires - now > 30000) return;
    const previous = expires;
    expires = now + 90000;
    const renewed = await locks.updateOne({ _id: "lease", owner, expires: { $gt: new Date(now) } },
      { $set: { expires: new Date(expires) } });
    if (!renewed.matchedCount || previous <= now) throw Error("Fixture reconciliation lease lost");
  }

  try {
    // Recover a committed native submission if the quiz process crashed before linking it.
    const results = db.collection("quizresults");
    const pending = await db.collection("quizattempts").find({
      status: "submitted", resultId: { $exists: false }, insightsMark: { $exists: true },
    }).limit(100).maxTimeMS(4000).toArray();
    for (const attempt of pending) {
      await renewLease();
      const { score, totalQuestions, missedQuestions } = attempt.insightsMark;
      const filter = { _id: attempt._id, username: attempt.email, testName: attempt.testName };
      try {
        await results.updateOne(filter, { $setOnInsert: {
          score, totalQuestions, missedQuestions, createdAt: attempt.submittedAt, updatedAt: attempt.submittedAt,
          sitting: { ...attempt.insightsMetadata, completedAt: attempt.submittedAt },
        } }, { upsert: true });
      } catch (error) {
        if (error.code !== 11000 || !await results.findOne(filter, { projection: { _id: 1 } })) throw error;
      }
      await db.collection("quizattempts").updateOne({ _id: attempt._id }, { $set: { resultId: attempt._id } });
    }

    const rows = await results.find({}, { projection: { username: 1, score: 1, totalQuestions: 1, sitting: 1 } })
      .limit(LIMIT + 1).maxTimeMS(4000).toArray();
    if (rows.length > LIMIT) throw Error("Fixture reconciliation limit exceeded");
    const accountIds = [...new Map(rows.filter(r => isId(r.sitting?.accountId))
      .map(r => [String(r.sitting.accountId), r.sitting.accountId])).values()];
    const users = new Map((await db.collection("users").find({ _id: { $in: accountIds } }, { projection: { email: 1 } })
      .maxTimeMS(4000).toArray()).map(user => [String(user._id), user.email]));
    const accesses = new Map((await db.collection("studentaccesses").find({ email: { $in: [...users.values()] } },
      { projection: { email: 1, resourceIds: 1 } }).maxTimeMS(4000).toArray()).map(record => [record.email, record.resourceIds]));
    const { groups, exclusions } = grouped(rows, users, accesses, key);
    const examples = db.collection("insights_examples");
    const forecasts = db.collection("insights_forecasts");
    const liveExamples = [];
    const liveSources = [];
    const handoff = [];
    const mutations = [];
    let inferenceBudget = 10;
    for (const { learner, exam, examVersion, rows } of groups.values()) {
      const scores = [];
      for (let i = 0; i < rows.length; i++) {
        await renewLease();
        const row = rows[i];
        liveSources.push(row._id);
        if (i) {
          const example = { learner, exam, examVersion, date: row.sitting.completedAt.toISOString(),
            percentage: percentage(row), ...summarizeHistory(scores) };
          liveExamples.push(row._id);
          handoff.push(example);
          mutations.push({ replaceOne: { filter: { _id: row._id }, replacement: { _id: row._id, ...example }, upsert: true } });
          await forecasts.updateOne({ _id: rows[i-1]._id, state: "pending" }, [{
            $set: {
              state: { $cond: [{ $lt: ["$predictedAt", row.sitting.startedAt] }, "matched", "unscored"] },
              actual: { $cond: [{ $lt: ["$predictedAt", row.sitting.startedAt] }, percentage(row), "$$REMOVE"] },
              outcomeId: row._id,
            },
          }]);
          // A delayed row can reveal an intervening sitting. Keep the original
          // forecast and its original linkage for audit, but stop scoring it.
          await forecasts.updateOne({
            _id: rows[i-1]._id, state: "matched", outcomeId: { $ne: row._id },
          }, { $set: { state: "unscored", scoringReason: "late_intervening_sitting" } });
        }
        scores.push(percentage(row));
      }
      const latest = rows.at(-1);
      if (!dataset && infer && inferenceBudget > 0 && scores.length >= 2 && !await forecasts.findOne({ _id: latest._id })) {
        inferenceBudget--;
        const predictedAt = new Date();
        const { features } = summarizeHistory(scores);
        const prediction = await internalRequest("/predict", { exam, examVersion, featureVersion: FEATURE_VERSION, features });
        if (prediction?.status === "ok" && prediction.featureVersion === FEATURE_VERSION
            && /^candidate-[a-f0-9]{24}$/.test(prediction.modelVersion)
            && Number.isFinite(prediction.percentage) && prediction.percentage >= 0 && prediction.percentage <= 100) {
          // Use the timestamp after the model returned, never the earlier request time.
          const availableAt = new Date();
          await forecasts.updateOne({ _id: latest._id }, { $setOnInsert: {
            exam, examVersion, modelVersion: prediction.modelVersion, featureVersion: FEATURE_VERSION,
            percentage: prediction.percentage, lastScore: features[0],
            startedRequestAt: predictedAt, predictedAt: availableAt, historyCutoff: latest.sitting.completedAt, state: "pending",
          } }, { upsert: true });
        }
      }
    }
    await renewLease();
    if (mutations.length) await examples.bulkWrite(mutations, { ordered: false });
    await examples.deleteMany({ _id: { $nin: liveExamples } });
    await forecasts.deleteMany({ _id: { $nin: liveSources } });
    await locks.updateOne({ _id: "checkpoint" }, { $set: { completedAt: new Date(), eligibleExamples: handoff.length, exclusions } }, { upsert: true });
    return dataset ? handoff : { eligibleExamples: handoff.length, exclusions };
  } finally {
    await locks.deleteOne({ _id: "lease", owner });
  }
}

module.exports = { reconcile, internalRequest, grouped, summarizeHistory };
