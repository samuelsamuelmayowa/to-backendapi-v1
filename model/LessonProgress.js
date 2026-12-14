'use strict';
const mongoose = require('mongoose');
// One record per student, course and lesson, so saving one lesson never rewrites another.
const schema = new mongoose.Schema({
  email: { type: String, required: true },
  courseId: { type: String, required: true },
  lessonId: { type: String, required: true },
  completed: { type: Boolean, default: false },
  note: { type: String, default: '' },
  noteVersion: { type: Number, default: 0 }, // Goes up with each note change; see routes/lessons.js.
  video: { type: new mongoose.Schema({ id: String, time: Number, duration: Number }, { _id: false }), default: undefined },
}, { timestamps: true });
schema.index({ email: 1, courseId: 1, lessonId: 1 }, { unique: true });
module.exports = mongoose.model('LessonProgress', schema);
