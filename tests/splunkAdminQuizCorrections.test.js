const test = require("node:test");
const assert = require("node:assert/strict");
const { applySplunkAdminQuizCorrections: repair } = require("../services/splunkAdminQuizCorrections");

test("repairs existing quiz documents without changing IDs, order or unrelated questions", () => {
  const other = { _id: "other", question: "Another question", options: ["Yes"], correct: ["Yes"] };
  const quiz = {
    title: "T.O Analytics Splunk Admin Exam Quiz",
    questions: [
      { _id: "forwarder", question: "This file has been manually created on a universal forwarder A new Splunk admin", options: [] },
      { _id: "alias", question: "An add-on has configured field aliases for source IP address an d destination", options: ["Option A", "Option B"] },
      other,
    ],
  };
  const result = repair({ toObject: () => structuredClone(quiz), title: quiz.title });
  assert.deepEqual(result.questions.map((q) => q._id), ["forwarder", "alias", "other"]);
  assert.match(result.questions[0].question, /\[monitor:\/\/\/var\/log\/messages\]/);
  assert.match(result.questions[0].question, /\[monitor:\/\/\/var\/log\/maillog\]/);
  assert.match(result.questions[1].question, /sourceIPAddress as src_ip/);
  for (const q of result.questions) assert.ok(q.correct.every((answer) => q.options.includes(answer)));
  assert.equal(result.questions[1].correct[0], result.questions[1].options[1]);
  assert.deepEqual(result.questions[2], other);
  assert.deepEqual(repair(result), result);
  assert.deepEqual(quiz.questions[0].options, []);
});

test("leaves other quizzes unchanged", () => {
  const quiz = { title: "Another quiz", questions: [] };
  assert.equal(repair(quiz), quiz);
  assert.equal(repair(null), null);
});
