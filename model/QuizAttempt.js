'use strict';
const mongoose = require('mongoose');

// One timed sitting of a quiz taken in the mobile app. The server sets the start and end
// times, keeps the answers saved so far and marks the quiz itself, so the answer key never
// has to leave the server while the quiz is open.
const quizAttemptSchema = new mongoose.Schema({
  email: { type: String, required: true, lowercase: true, trim: true },
  quizId: { type: String, required: true },
  testName: { type: String, required: true },
  startedAt: { type: Date, required: true },
  expiresAt: { type: Date, required: true },
  status: { type: String, enum: ['open', 'submitted'], default: 'open' },
  answers: { type: mongoose.Schema.Types.Mixed, default: {} },
  submittedAt: Date,
  score: Number,
  totalQuestions: Number,
  resultId: mongoose.Schema.Types.ObjectId,
  insightsMetadata: { type: mongoose.Schema.Types.Mixed, select: false },
  insightsMark: { type: mongoose.Schema.Types.Mixed, select: false },
  result: mongoose.Schema.Types.Mixed, // Stocks quizzes: the marking reply, shown again if submitted twice.
}, { timestamps: true, minimize: false });

// A student has at most one open sitting of each quiz.
quizAttemptSchema.index({ email: 1, quizId: 1 }, { unique: true, partialFilterExpression: { status: 'open' } });

module.exports = mongoose.models.QuizAttempt || mongoose.model('QuizAttempt', quizAttemptSchema);
