"use strict";

// This loopback-only launcher mounts the actual API routers on an isolated database.
const express = require("express");
const cookieParser = require("cookie-parser");
const cors = require("cors");
const jwt = require("jsonwebtoken");
const { timingSafeEqual, randomBytes } = require("node:crypto");
const mongoose = require("mongoose");
const bcrypt = require("bcryptjs");
const { fixtureConnection } = require("./insightsWorker");
const { QUIZZES } = require("../services/quizAttempts");
const { examVersion } = require("../services/insightsEligibility");
const { issueSessionCookies, csrfProtection } = require("../middleware/sessionCookie");
const { Quiz } = require("../model/quiz");
const User = require("../model/user");
const Access = require("../model/studentAccess");

const accounts = ["admin", ...Array.from({ length: 8 }, (_, i) => String(i + 1))];
const email = account => account === "admin" ? "admin@gmail.com" : `learner-${account}@insights.test`;

async function seed({ training = false } = {}) {
  const db = mongoose.connection.db;
  if (db.databaseName !== "toa_insights_fixture") throw Error("Fixture database required");
  const quiz = await Quiz.findOneAndUpdate({ title: QUIZZES[0].title }, { $setOnInsert: {
    description: "Local sample questions for functional testing.",
    questions: [
      { question: "Which fictional animal is listed first?", options: ["Otter", "Seal"], correct: ["Otter"] },
      { question: "Which example number is larger?", options: ["3", "7"], correct: ["7"] },
    ],
  } }, { upsert: true, new: true }).lean();
  await Quiz.findOneAndUpdate({ title: QUIZZES[1].title }, { $setOnInsert: {
    questions: [{ question: "Which sample shape has three sides?", options: ["Circle", "Triangle"], correct: ["Triangle"] }],
  } }, { upsert: true, new: true }).lean();
  for (const account of accounts) {
    const user = await User.findOneAndUpdate({ email: email(account) },
      { $setOnInsert: { name: account === "admin" ? "Sample instructor" : `Sample learner ${account}`, provider: "local" },
        $set: { password: await bcrypt.hash(process.env.LEARNING_FIXTURE_PASSWORD, 8) } },
      { upsert: true, new: true }).lean();
    if (account === "admin") continue;
    const resourceIds = account === "2" ? ["quiz:admin"] : ["quiz:power-user"];
    await Access.updateOne({ email: user.email }, { $setOnInsert: { resourceIds } }, { upsert: true });
    if (!training || account === "2") continue;
    for (let i = 0; i < 5; i++) {
      // Fixed, synthetic chronology gives enough early rows for the local training lesson.
      const startedAt = new Date(Date.UTC(2025, 0, 1 + i * 2, Number(account)));
      const completedAt = new Date(+startedAt + 60000);
      const id = new mongoose.Types.ObjectId(`feed${Number(account).toString(16).padStart(8, "0")}${i.toString(16).padStart(12, "0")}`);
      await db.collection("quizresults").updateOne({ _id: id }, { $setOnInsert: {
        username: user.email, testName: quiz.title, score: (Number(account) + i) % 3, totalQuestions: 2,
        createdAt: completedAt, updatedAt: completedAt, sitting: {
          accountId: user._id, examId: "power-user", examVersion: examVersion(quiz), gradingSource: "native-server",
          startedAt, completedAt, completionReason: "submitted", answered: 2, eligibleAtSave: true,
        },
      } }, { upsert: true });
    }
  }
}

async function fixtureApp({ training } = {}) {
  process.env.DATABASE_URL = fixtureConnection();
  if (process.env.NODE_ENV === "production") throw Error("Local mode required");
  process.env.JWT_SECRET = randomBytes(48).toString("hex");
  const web = "http://127.0.0.1:15173";
  process.env.FRONTEND_ORIGINS = `${web},http://127.0.0.1:18100,http://localhost:15173,http://localhost:8081,http://127.0.0.1:8081`;
  if (!process.env.LEARNING_FIXTURE_PASSWORD || process.env.LEARNING_FIXTURE_PASSWORD.length < 12) {
    throw Error("Fixture session password required");
  }
  // Existing login logging includes the account email. Keep fixture runs quiet.
  require("../logger").silent = true;
  await mongoose.connect(process.env.DATABASE_URL, { serverSelectionTimeoutMS: 5000 });
  await seed({ training });
  const app = express();
  app.use(cors({ origin: process.env.FRONTEND_ORIGINS.split(","), credentials: true }));
  app.use(express.json(), cookieParser());
  app.get("/fixtures", (req, res) => {
    res.set("Cache-Control", "no-store").type("html").send(`<!doctype html>
      <html lang="en"><meta charset="utf-8"><title>Local sample-data sign-in</title>
      <h1>Local sample-data sign-in</h1>
      <form method="post" action="/fixtures/sign-in">
      <label>Sample account <select name="account"><option value="1">Learner 1</option>
      <option value="2">Learner 2</option><option value="admin">Instructor</option></select></label>
      <label>Fixture password <input name="password" type="password" required></label>
      <button>Sign in</button><button name="destination" value="practice">Sign in for server-graded practice</button></form></html>`);
  });
  app.get("/fixtures/practice", (req, res) => {
    res.set("Cache-Control", "no-store").sendFile(require("node:path").join(__dirname, "insightsPractice.html"));
  });
  function authorizeFixture(account, password) {
    const supplied = Buffer.from(typeof password === "string" ? password : "");
    const expected = Buffer.from(process.env.LEARNING_FIXTURE_PASSWORD);
    return accounts.includes(account) && supplied.length === expected.length && timingSafeEqual(supplied, expected);
  }
  const tokenFor = async account => {
    const user = await User.findOne({ email: email(account) }).lean();
    return jwt.sign({ email: user.email, userId: String(user._id), role: account === "admin" ? "admin" : "user" },
      process.env.JWT_SECRET, { expiresIn: "2h", algorithm: "HS256" });
  };
  app.post("/fixtures/sign-in", express.urlencoded({ extended: false, limit: "2kb" }), async (req, res) => {
    const { account, password, destination } = req.body ?? {};
    if (!authorizeFixture(account, password)) return res.sendStatus(401);
    issueSessionCookies(res, await tokenFor(account));
    if (account !== "admin" && destination === "practice") return res.redirect("/fixtures/practice");
    return res.redirect(account === "admin" ? web + "/ADMIN-DASHBOARD/studentresults" : web + "/dashboard/learning-insights");
  });
  app.post("/api/fixtures/sign-in", async (req, res) => {
    const { account, password } = req.body ?? {};
    if (!authorizeFixture(account, password)) return res.sendStatus(401);
    const token = await tokenFor(account);
    issueSessionCookies(res, token);
    return res.json({ token });
  });
  app.use(csrfProtection);
  app.use("/api", require("../routes/session"));
  app.use("/api", require("../routes/learningInsights"));
  app.use("/api/quiz-attempts", require("../routes/quizAttempts"));
  // Match normal API order: the auth router has a one-segment GET catch-all.
  app.use("/api", require("../routes/auth"));
  return app;
}

if (require.main === module) fixtureApp({ training: process.argv.includes("--seed-training") })
  .then(app => new Promise((resolve, reject) => {
    app.listen(18100, "127.0.0.1", () => { console.log("Local sample-data API ready on port 18100."); resolve(); })
      .once("error", reject);
  }))
  .catch(async () => {
    console.error("Local fixture setup failed. Check the MongoDB fixture and port 18100.");
    await mongoose.disconnect();
    process.exitCode = 1;
  });

module.exports = { fixtureApp };
