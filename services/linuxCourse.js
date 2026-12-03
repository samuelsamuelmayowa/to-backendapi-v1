'use strict';
const course = require('../data/linuxCourse.json');
const invalid = message => Object.assign(new Error(message), { statusCode: 400 });
function weekNumber(value) {
  const week = Number(value);
  if (!Number.isInteger(week) || week < 1 || week > 5) throw invalid('Choose a week from 1 to 5.');
  return week;
}
function quizAnswers(value, submit = false) {
  if (!Array.isArray(value) || value.length !== 10 || value.some(answer => typeof answer !== 'string' || answer.length > 4000)) throw invalid('Provide ten answers, each at most 4,000 characters.');
  const answers = value.map(answer => answer.trim());
  if (submit && answers.some(answer => !answer)) throw invalid('Answer all ten questions before submitting.');
  return answers;
}
function progressInput(body = {}) {
  const validLabs = new Set(course.weeks.flatMap(week => week.labs.map(lab => lab.id)));
  if (!Array.isArray(body.completedLabs) || body.completedLabs.length > 20 || body.completedLabs.some(id => !validLabs.has(id))) throw invalid('Invalid lab completion list.');
  const notes = body.notes;
  if (!notes || typeof notes !== 'object' || Array.isArray(notes) || Object.keys(notes).some(key => !/^[1-5]$/.test(key) || typeof notes[key] !== 'string' || notes[key].length > 5000)) throw invalid('Notes must be at most 5,000 characters per week.');
  return { completedLabs: [...new Set(body.completedLabs)], notes: Object.fromEntries(Object.entries(notes)) };
}
function gradingInput(body = {}) {
  if (!Array.isArray(body.marks) || body.marks.length !== 10 || body.marks.some(mark => ![0, 1, 2].includes(mark))) throw invalid('Give each of the ten answers 0, 1, or 2 points.');
  if (typeof body.feedback !== 'string' || body.feedback.length > 5000) throw invalid('Feedback must be at most 5,000 characters.');
  return { marks: body.marks, feedback: body.feedback.trim() };
}
module.exports = { weekNumber, quizAnswers, progressInput, gradingInput };
