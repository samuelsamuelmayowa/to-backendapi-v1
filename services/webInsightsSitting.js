"use strict";

const { createHmac } = require("node:crypto");
const jwt = require("jsonwebtoken");
const { Types } = require("mongoose");
const { examVersion } = require("./insightsEligibility");

const audience = "web-practice-sitting";
const key = () => createHmac("sha256", process.env.JWT_SECRET).update(audience).digest();

function issue(quiz, examId, accountId) {
  const id = String(new Types.ObjectId());
  return jwt.sign({ id, examId, version: examVersion(quiz) }, key(), {
    audience, subject: String(accountId), expiresIn: "6h", algorithm: "HS256",
  });
}

function read(token, accountId, examId) {
  try {
    if (typeof token !== "string" || token.length > 2048 || !accountId) return null;
    const claims = jwt.verify(token, key(), { algorithms: ["HS256"], audience, subject: String(accountId) });
    return claims.examId === examId && /^[a-f0-9]{24}$/.test(claims.id) ? claims : null;
  } catch {
    return null;
  }
}

module.exports = { issue, read };
