"use strict";

const express = require("express");
const mongoose = require("mongoose");
const { QuizResult } = require("../model/quiz");
const User = require("../model/user");
const StudentAccess = require("../model/studentAccess");
const { requireDatabase } = require("../services/database");
const { getMyAccess } = require("../services/studentAccess");
const { requireSession, requireTrustedOrigin, requireAdminSession } = require("../middleware/sessionCookie");
const { QUIZZES } = require("../services/quizAttempts");
const { enabled, localFixtureConnection } = require("../services/insightsEligibility");
const { internalRequest } = require("../services/insightsWorker");

const router = express.Router();
const PAGE_SIZE = 20;
const MIN_GROUP = 5;
const safeDate = (field) => ({
  $cond: [
    { $in: [{ $type: field }, ["date", "string"]] },
    { $convert: { input: field, to: "date", onNull: null, onError: null } },
    null,
  ],
});

function validAttempts(match, admin = false) {
  return [
    { $match: match },
    { $project: {
      testName: 1, score: 1, totalQuestions: 1,
      ...(admin ? { username: 1, "missedQuestions.selected": 1 } : {}),
      version: { $ifNull: ["$sitting.examVersion", "legacy-unversioned"] },
      date: { $ifNull: [safeDate("$dateTaken"), safeDate("$createdAt")] },
    } },
    { $match: { $expr: { $cond: [
      { $and: [{ $isNumber: "$score" }, { $isNumber: "$totalQuestions" }] },
      { $and: [
        { $gte: ["$score", 0] }, { $gt: ["$totalQuestions", 0] },
        { $lte: ["$score", "$totalQuestions"] },
        { $lte: ["$totalQuestions", Number.MAX_SAFE_INTEGER] },
        { $eq: ["$score", { $trunc: "$score" }] },
        { $eq: ["$totalQuestions", { $trunc: "$totalQuestions" }] },
      ] },
      false,
    ] } } },
    { $set: { percentage: { $multiply: [100, { $divide: ["$score", "$totalQuestions"] }] } } },
  ];
}

function aggregate(stages) {
  return QuizResult.aggregate(stages).collation({ locale: "simple" }).option({ maxTimeMS: 5000 });
}

function privatePreview(req, res, next) {
  res.set("Cache-Control", "private, no-store");
  const uri = localFixtureConnection();
  if (!enabled("LEARNING_INSIGHTS_LOCAL") || uri === null || process.env.DATABASE_URL !== uri) {
    return res.sendStatus(404);
  }
  next();
}

function insightsAccess(req, res, next) {
  if (process.env.NODE_ENV !== "production") return privatePreview(req, res, next);
  res.set("Cache-Control", "private, no-store");
  if (process.env.LEARNING_INSIGHTS_PRODUCTION !== "1" || process.env.LEARNING_ML_FIXTURES === "1") {
    return res.sendStatus(404);
  }
  return next();
}

function requireInsightsStorage(req, res, next) {
  if (process.env.NODE_ENV === "production" && mongoose.connection.db?.databaseName === "toa_insights_fixture") {
    return res.sendStatus(404);
  }
  return next();
}

async function studentInsights(req, res) {
  const username = String(req.authClaims?.email || "").trim().toLowerCase();
  const userId = req.authClaims?.userId;
  if (!username || !mongoose.isObjectIdOrHexString(userId)) return res.sendStatus(403);
  // Require the current account and exact canonical identity used by both save paths.
  // Do not try aliases, old emails, names, or a case-insensitive legacy lookup.
  const user = await User.findOne({ _id: userId, email: username }).select("_id")
    .collation({ locale: "simple" }).maxTimeMS(3000).lean();
  if (!user) return res.sendStatus(403);
  const access = await getMyAccess(username, { maxTimeMS: 3000 });
  const permitted = QUIZZES.filter(({ id }) => access.quizIds.includes(id));
  if (!permitted.length) return res.sendStatus(403);
  const examId = req.query.exam ?? permitted[0].id;
  const exam = permitted.find(({ id }) => id === examId);
  if (!exam) return res.sendStatus(403);
  const page = Number(req.query.page ?? 1);
  if (!Number.isSafeInteger(page) || page < 1 || page > 500) return res.sendStatus(400);
  const [response] = await aggregate([
    ...validAttempts({ username, testName: exam.title, $or: [
      { "sitting.accountId": user._id }, { sitting: { $exists: false } },
    ] }),
    { $facet: {
      totals: [{ $group: {
        _id: null, count: { $sum: 1 }, average: { $avg: "$percentage" },
        highest: { $max: "$percentage" }, lowest: { $min: "$percentage" },
        missingDates: { $sum: { $cond: [{ $eq: ["$date", null] }, 1, 0] } },
        versions: { $addToSet: "$version" },
      } }, { $set: { mixedVersions: { $gt: [{ $size: "$versions" }, 1] } } }, { $unset: ["_id", "versions"] }],
      trend: [
        { $match: { date: { $ne: null } } },
        { $group: { _id: "$date", percentage: { $first: "$percentage" }, count: { $sum: 1 } } },
        { $sort: { _id: 1 } },
        { $group: {
          _id: null, first: { $first: "$percentage" }, latest: { $last: "$percentage" },
          firstCount: { $first: "$count" }, latestCount: { $last: "$count" },
          distinctDates: { $sum: 1 },
        } },
        { $unset: "_id" },
      ],
      history: [
        { $sort: { date: -1, _id: -1 } }, { $skip: (page - 1) * PAGE_SIZE }, { $limit: PAGE_SIZE },
        { $project: { _id: 0, date: 1, percentage: 1 } },
      ],
    } },
  ]);
  const totals = response.totals[0] ?? { count: 0, average: null, highest: null, lowest: null, missingDates: 0 };
  const trend = response.trend[0];
  const latest = trend?.latestCount === 1 && !totals.missingDates ? trend.latest : null;
  const change = !totals.mixedVersions && latest !== null && trend.firstCount === 1
    && trend.distinctDates > 1 ? latest - trend.first : null;
  return res.json({
    sampleData: process.env.NODE_ENV !== "production",
    exams: permitted.map(({ id, name }) => ({ id, name })),
    exam: exam.id, summary: { ...totals, latest, change }, history: response.history, page,
    hasMore: page < 500 && totals.count > page * PAGE_SIZE,
  });
}

async function instructorInsights(req, res) {
  const quizIds = QUIZZES.map(({ id }) => `quiz:${id}`);
  const [assigned, rows] = await Promise.all([
    StudentAccess.aggregate([
      { $match: { resourceIds: { $in: quizIds } } }, { $unwind: "$resourceIds" },
      { $match: { resourceIds: { $in: quizIds } } },
      { $group: { _id: { exam: "$resourceIds", email: "$email" } } },
      { $group: { _id: "$_id.exam", count: { $sum: 1 } } },
    ]).option({ maxTimeMS: 3000 }),
    aggregate([
    ...validAttempts({ testName: { $in: QUIZZES.map(({ title }) => title) }, username: { $type: "string", $ne: "" } }, true),
    { $set: { blankReview: { $cond: [{ $isArray: "$missedQuestions" }, { $and: [
      { $eq: ["$score", 0] }, { $eq: [{ $size: "$missedQuestions" }, "$totalQuestions"] },
      { $allElementsTrue: [{ $map: { input: "$missedQuestions", as: "item", in: {
        $let: { vars: { choices: { $cond: [{ $isArray: "$$item.selected" }, "$$item.selected", ["$$item.selected"]] } },
          in: { $and: [
            { $ne: [{ $type: "$$item.selected" }, "missing"] },
            { $allElementsTrue: [{ $map: { input: "$$choices", as: "choice", in: {
              $in: [{ $toLower: { $trim: { input: { $convert: { input: "$$choice", to: "string", onError: "unknown", onNull: "none" } } } } },
                ["", "no answer", "none", "unanswered", "not answered", "no selection"]],
            } } }] },
          ] } },
      } } }] },
    ] }, false] } } },
    { $sort: { date: 1, _id: 1 } },
    { $group: {
      _id: { title: "$testName", student: "$username", date: "$date" },
      count: { $sum: 1 }, total: { $sum: "$percentage" }, score: { $first: "$percentage" },
      versions: { $addToSet: "$version" },
      blankReview: { $sum: { $cond: ["$blankReview", 1, 0] } },
      passed: { $sum: { $cond: [{ $gte: ["$percentage", 50] }, 1, 0] } },
      low: { $sum: { $cond: [{ $lt: ["$percentage", 25] }, 1, 0] } },
      mid: { $sum: { $cond: [{ $and: [{ $gte: ["$percentage", 50] }, { $lt: ["$percentage", 75] }] }, 1, 0] } },
    } },
    { $sort: { "_id.date": 1 } },
    { $group: {
      _id: { title: "$_id.title", student: "$_id.student" },
      attempts: { $sum: "$count" }, total: { $sum: "$total" },
      passed: { $sum: "$passed" }, low: { $sum: "$low" }, mid: { $sum: "$mid" },
      first: { $first: "$score" }, last: { $last: "$score" },
      firstDate: { $first: "$_id.date" }, lastDate: { $last: "$_id.date" },
      firstCount: { $first: "$count" }, lastCount: { $last: "$count" },
      versions: { $push: "$versions" }, blankReview: { $sum: "$blankReview" },
    } },
    { $set: { paired: { $and: [
      { $ne: ["$firstDate", null] }, { $lt: ["$firstDate", "$lastDate"] },
      { $eq: ["$firstCount", 1] }, { $eq: ["$lastCount", 1] },
      { $eq: [1, { $size: { $reduce: { input: "$versions", initialValue: [], in: { $setUnion: ["$$value", "$$this"] } } } }] },
    ] } } },
    { $group: {
      _id: "$_id.title", submittingAccounts: { $sum: 1 }, attempts: { $sum: "$attempts" },
      total: { $sum: "$total" }, repeats: { $sum: { $cond: [{ $gte: ["$attempts", 2] }, 1, 0] } },
      passed: { $sum: "$passed" }, low: { $sum: "$low" }, mid: { $sum: "$mid" },
      pairs: { $sum: { $cond: ["$paired", 1, 0] } },
      passAccounts: { $sum: { $cond: [{ $gt: ["$passed", 0] }, 1, 0] } },
      failAccounts: { $sum: { $cond: [{ $gt: ["$attempts", "$passed"] }, 1, 0] } },
      lowAccounts: { $sum: { $cond: [{ $gt: ["$low", 0] }, 1, 0] } },
      lowerMidAccounts: { $sum: { $cond: [{ $gt: ["$attempts", { $add: ["$passed", "$low"] }] }, 1, 0] } },
      midAccounts: { $sum: { $cond: [{ $gt: ["$mid", 0] }, 1, 0] } },
      highAccounts: { $sum: { $cond: [{ $gt: ["$passed", "$mid"] }, 1, 0] } },
      blankReview: { $sum: "$blankReview" }, blankAccounts: { $sum: { $cond: [{ $gt: ["$blankReview", 0] }, 1, 0] } },
      firstAverage: { $avg: { $cond: ["$paired", "$first", null] } },
      latestAverage: { $avg: { $cond: ["$paired", "$last", null] } },
    } },
    { $match: { submittingAccounts: { $gte: MIN_GROUP } } },
    ]),
  ]);
  const rosterByQuiz = new Map(assigned.map(entry => [entry._id, entry.count]));
  const safeBreakdown = (counts, contributors = counts) =>
    contributors.every(n => n === 0 || n >= MIN_GROUP) ? counts : null;
  return res.json({ sampleData: process.env.NODE_ENV !== "production", minimumGroup: MIN_GROUP, exams: rows.map(row => {
    const exam = QUIZZES.find(({ title }) => title === row._id);
    const assignedCount = rosterByQuiz.get(`quiz:${exam.id}`);
    return {
    exam: exam.name,
    currentlyAssignedAccounts: assignedCount >= MIN_GROUP ? assignedCount : null,
    submittingAccounts: row.submittingAccounts, attempts: row.attempts, average: row.total / row.attempts,
    passFail: safeBreakdown([row.passed, row.attempts-row.passed], [row.passAccounts, row.failAccounts]),
    distribution: safeBreakdown([row.low, row.attempts-row.passed-row.low, row.mid, row.passed-row.mid],
      [row.lowAccounts, row.lowerMidAccounts, row.midAccounts, row.highAccounts]),
    repeatedAccounts: safeBreakdown([row.repeats, row.submittingAccounts-row.repeats]) ? row.repeats : null,
    blankReview: row.blankReview === 0 || row.blankAccounts >= MIN_GROUP ? row.blankReview : null,
    firstLatest: row.pairs >= MIN_GROUP ? { pairs: row.pairs, first: row.firstAverage, latest: row.latestAverage } : null,
    };
  }) });
}

async function experimentalStatus(req, res) {
  const database = mongoose.connection.db;
  if (!enabled("LEARNING_ML_INFERENCE") || !enabled("LEARNING_ML_FIXTURES")
      || database.databaseName !== "toa_insights_fixture") return res.sendStatus(404);
  const [checkpoint, counts, metrics, service] = await Promise.all([
    database.collection("insights_worker_state").findOne({ _id: "checkpoint" },
      { projection: { _id: 0, completedAt: 1, eligibleExamples: 1, exclusions: 1 }, maxTimeMS: 3000 }),
    database.collection("insights_forecasts").aggregate([
      { $group: { _id: "$state", count: { $sum: 1 } } },
    ], { maxTimeMS: 3000 }).toArray(),
    database.collection("insights_forecasts").aggregate([
      { $match: { state: "matched" } },
      { $project: { error: { $subtract: ["$percentage", "$actual"] }, base: { $subtract: ["$lastScore", "$actual"] },
        actual: 1, percentage: 1, modelVersion: 1 } },
      { $group: { _id: "$modelVersion", examples: { $sum: 1 }, mae: { $avg: { $abs: "$error" } },
        mse: { $avg: { $multiply: ["$error", "$error"] } }, baselineMae: { $avg: { $abs: "$base" } },
        baselineMse: { $avg: { $multiply: ["$base", "$base"] } },
        meanActual: { $avg: "$actual" }, meanPrediction: { $avg: "$percentage" } } },
      { $set: { rmse: { $sqrt: "$mse" }, baselineRmse: { $sqrt: "$baselineMse" } } },
      { $unset: ["mse", "baselineMse"] },
      { $sort: { _id: 1 } }, { $limit: 30 },
    ], { maxTimeMS: 3000 }).toArray(),
    internalRequest("/status"),
  ]);
  return res.json({ sampleData: true, checkpoint, counts, prospectiveMetrics: metrics, service });
}

const run = handler => async (req, res) => {
  try {
    await handler(req, res);
  } catch {
    res.status(503).json({ message: "Learning insights are temporarily unavailable." });
  }
};
router.get("/me/learning-insights", insightsAccess, requireTrustedOrigin, requireSession, requireDatabase, requireInsightsStorage, run(studentInsights));
router.get("/admin/learning-insights", insightsAccess, requireTrustedOrigin, requireSession, requireAdminSession, requireDatabase, requireInsightsStorage, run(instructorInsights));
router.get("/admin/learning-insights/experiment", privatePreview, requireTrustedOrigin, requireSession, requireAdminSession, requireDatabase, run(experimentalStatus));
module.exports = router;
