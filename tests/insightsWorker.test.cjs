"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { Types } = require("mongoose");
const { grouped, summarizeHistory } = require("../services/insightsWorker");

test("training and inference use the same ordered features, including earned zero", () => {
  assert.deepEqual(summarizeHistory([40]).features, [40, 40, 1, 0]);
  assert.deepEqual(summarizeHistory([40, 60]).features, [60, 50, 2, 20]);
  assert.deepEqual(summarizeHistory([40, 0]).features, [0, 20, 2, -40]);
});

test("grouping orders late observations, separates learners and versions, and excludes withdrawn and tied data", () => {
  const previous = process.env.LEARNING_ML_FIXTURES;
  process.env.LEARNING_ML_FIXTURES = "1";
  try {
    const a = new Types.ObjectId(), b = new Types.ObjectId();
    const usernames = new Map([[String(a), "learner-a@insights.test"], [String(b), "learner-b@insights.test"]]);
    const entitled = new Map([...usernames.values()].map(email => [email, ["quiz:power-user"]]));
    const base = new Date("2025-01-01T00:00:00Z").getTime();
    const row = (student, minute, version = "a", score = 0) => ({
      _id: new Types.ObjectId(), username: usernames.get(String(student)), score, totalQuestions: 10,
      sitting: { accountId: student, examId: "power-user", examVersion: version.repeat(64), gradingSource: "native-server",
        completionReason: "submitted", answered: 3, eligibleAtSave: true,
        startedAt: new Date(base + minute * 60000), completedAt: new Date(base + minute * 60000 + 30000) },
    });
    const first = row(a, 1), later = row(a, 3), tiedA = row(a, 2), tiedB = row(a, 2);
    const input = [later, row(b, 5), tiedB, row(a, 6, "b"), first, tiedA];
    const selected = grouped(input, usernames, entitled, "fixture unit test key");
    assert.equal(selected.groups.size, 3);
    const original = [...selected.groups.values()].find(group => group.rows.includes(first));
    assert.deepEqual(original.rows.map(item => String(item._id)), [String(first._id), String(later._id)]);
    assert.equal(selected.exclusions.ambiguous_chronology, 2);
    entitled.delete(usernames.get(String(b)));
    const revoked = grouped(input, usernames, entitled, "fixture unit test key");
    assert.equal(revoked.groups.size, 2);
    assert.equal(revoked.exclusions.eligibility_unknown_or_withdrawn, 1);
  } finally {
    if (previous === undefined) delete process.env.LEARNING_ML_FIXTURES;
    else process.env.LEARNING_ML_FIXTURES = previous;
  }
});
