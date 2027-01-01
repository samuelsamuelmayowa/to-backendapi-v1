"use strict";

const { createHash } = require("node:crypto");

function enabled(flag) {
  return process.env.NODE_ENV !== "production" && process.env[flag] === "1";
}

function localFixtureConnection() {
  const uri = process.env.LEARNING_FIXTURE_MONGO || "";
  return /^mongodb:\/\/127\.0\.0\.1:\d{1,5}\/toa_insights_fixture$/.test(uri) ? uri : null;
}

function collectEnabled() {
  const uri = localFixtureConnection();
  return enabled("LEARNING_ML_COLLECT") && enabled("LEARNING_ML_FIXTURES")
    && uri !== null && process.env.DATABASE_URL === uri;
}

// Local preview only. An approved real eligibility provider must replace this fixture.
function fixtureEligible(email) {
  return enabled("LEARNING_ML_FIXTURES") && /^learner-[a-z0-9-]+@insights\.test$/.test(email);
}

function examVersion(quiz) {
  const questions = quiz.questions.map(q => [String(q._id), q.question, q.options, q.correct, Boolean(q.multi)]);
  return createHash("sha256").update(JSON.stringify(questions)).digest("hex");
}

module.exports = { enabled, fixtureEligible, examVersion, localFixtureConnection, collectEnabled };
