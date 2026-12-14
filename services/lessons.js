'use strict';
const courses = require('../data/lessonCourses.json');
const failure = (statusCode, message) => Object.assign(new Error(message), { statusCode });

function findCourse(courseId) {
  if (!Object.hasOwn(courses, courseId)) throw failure(404, 'This course was not found.');
  return courses[courseId];
}
// Class dates are Eastern calendar days (YYYY-MM-DD), as on the website.
function easternDate(now) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
}

// Turns a request into a database update holding only the fields that were sent.
function lessonUpdate(course, lessonId, body, now = new Date()) {
  const lesson = course.lessons.find(item => item.id === lessonId);
  if (!lesson && !course.checklist.some(item => item.id === lessonId)) throw failure(404, 'This lesson was not found.');
  const { completed, note, noteVersion, video } = body && typeof body === 'object' ? body : {};
  if (completed === undefined && note === undefined && video === undefined) throw failure(400, 'There is nothing to save.');
  if (!lesson && (note !== undefined || video !== undefined)) throw failure(400, 'Checklist items can only be ticked.');
  const set = {};

  if (video !== undefined) {
    const { id, time, duration } = video || {};
    if (!lesson.videos.some(item => item.id === id)) throw failure(400, 'This video is not part of the lesson.');
    // Players can report a position slightly past the end.
    if (![time, duration].every(Number.isFinite) || time < 0 || duration <= 0 || duration > 86400 || time > duration + 1) throw failure(400, 'The video position is not valid.');
    set.video = { id, time: Math.min(time, duration), duration };
    if (course.completeAtWatched && time / duration >= course.completeAtWatched) set.completed = true;
  }
  if (completed !== undefined) {
    if (typeof completed !== 'boolean') throw failure(400, 'Completed must be true or false.');
    if (completed && lesson?.date && easternDate(now) < lesson.date) throw failure(400, 'This class can be completed on or after its date.');
    set.completed = completed;
  }
  if (note === undefined) return { match: {}, update: { $set: set } };
  if (typeof note !== 'string' || note.length > 5000) throw failure(400, 'Notes must be at most 5,000 characters.');
  if (!Number.isInteger(noteVersion) || noteVersion < 0) throw failure(400, 'Send the version of the note you are changing.');
  return { match: { noteVersion }, update: { $set: { ...set, note }, $inc: { noteVersion: 1 } } };
}

function publicProgress(record) {
  return {
    completed: Boolean(record?.completed),
    note: record?.note || '',
    noteVersion: record?.noteVersion || 0,
    video: record?.video ? { id: record.video.id, time: record.video.time, duration: record.video.duration } : null,
    updatedAt: record?.updatedAt || null,
  };
}
module.exports = { findCourse, lessonUpdate, publicProgress };
