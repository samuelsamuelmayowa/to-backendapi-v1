'use strict';
const mongoose = require('mongoose');
const progressSchema = new mongoose.Schema({
  email: { type: String, required: true, unique: true },
  completedLabs: { type: [String], default: [] },
  notes: { type: Object, default: {} }
}, { timestamps: true });
const quizSchema = new mongoose.Schema({
  email: { type: String, required: true },
  week: { type: Number, required: true, min: 1, max: 5 },
  answers: { type: [String], default: [] },
  status: { type: String, enum: ['draft', 'submitted', 'graded'], default: 'draft' },
  submittedAt: Date,
  marks: { type: [Number], default: [] },
  feedback: { type: String, default: '' },
  gradedAt: Date,
  gradedBy: String
}, { timestamps: true });
quizSchema.index({ email: 1, week: 1 }, { unique: true });
module.exports = {
  LinuxCourseProgress: mongoose.model('LinuxCourseProgress', progressSchema),
  LinuxCourseQuiz: mongoose.model('LinuxCourseQuiz', quizSchema)
};
