'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { weekNumber, quizAnswers, progressInput, gradingInput } = require('../services/linuxCourse');
const course = require('../data/linuxCourse.json');
const keys = require('../data/linuxQuizKeys.json');

test('Imported course preserves five weeks, twenty labs, fifty written questions and private instructor keys', () => {
  assert.equal(course.weeks.length, 5);
  assert.equal(course.weeks.flatMap(week => week.labs).length, 20);
  for (const week of course.weeks) {
    assert.deepEqual(week.questions.map(q => q.id), [1,2,3,4,5,6,7,8,9,10]);
    assert.equal(keys[String(week.number)].length, 10);
    assert.ok(week.slides.length > 0);
    assert.ok(!week.questions.some(q => 'answer' in q || 'correctAnswer' in q));
  }
  assert.equal(course.resources.length, 9);
  assert.ok(!course.resources.some(item => /Instructor|~\$/.test(item.name)));
  for (const resource of course.resources) assert.ok(fs.existsSync(path.join(__dirname, '../course-assets/linux', resource.name)));
  assert.ok(course.capstone.some(line => line.includes('restore')));
});
test('Quiz input allows written drafts but requires all ten responses on submission', () => {
  assert.equal(quizAnswers(Array(10).fill('')).length, 10);
  assert.throws(() => quizAnswers(Array(10).fill(''), true), /all ten/);
  assert.throws(() => quizAnswers(Array(9).fill('answer'), true), /ten answers/);
  assert.throws(() => quizAnswers(Array(10).fill('a'.repeat(4001))), /4,000/);
  assert.throws(() => quizAnswers(Array(10).fill({ text: 'injected' })), /ten answers/);
  assert.deepEqual(quizAnswers(Array(10).fill('  pwd  '), true), Array(10).fill('pwd'));
});
test('Progress accepts only course lab IDs and bounded week notes', () => {
  assert.deepEqual(progressInput({ completedLabs: ['1.1', '1.1', '5.4'], notes: { 1: 'My notes' } }).completedLabs, ['1.1','5.4']);
  assert.throws(() => progressInput({ completedLabs: ['99.1'], notes: {} }), /Invalid lab/);
  assert.throws(() => progressInput({ completedLabs: [], notes: { 6: 'Invalid week' } }), /Notes/);
  assert.throws(() => progressInput({ completedLabs: [], notes: { 1: 'x'.repeat(5001) } }), /Notes/);
  assert.throws(() => progressInput({ completedLabs: [], notes: JSON.parse('{"__proto__":"bad"}') }), /Notes/);
});
test('Instructor marking permits only ten individual marks from zero to two', () => {
  assert.equal(gradingInput({ marks: Array(10).fill(2), feedback: ' Good work ' }).marks.reduce((sum, mark) => sum+mark,0),20);
  for (const mark of [-1, 3, 1.5, '2', null]) assert.throws(() => gradingInput({ marks: Array(10).fill(mark), feedback: '' }), /0, 1, or 2/);
  assert.throws(() => gradingInput({ marks: Array(9).fill(2), feedback: '' }), /ten/);
});
test('Only weeks one through five are valid', () => {
  assert.equal(weekNumber('5'),5);
  for(const value of [0,6,1.5,'bad',null]) assert.throws(() => weekNumber(value), /week/);
});
test('Linux assignment is independent from Splunk and Stocks assignments', async () => {
  const StudentAccess = require('../model/studentAccess');
  const original = StudentAccess.findOne;
  let resources = ['course:splunk', 'course:stock-options'];
  StudentAccess.findOne = () => ({ select: () => ({ lean: async () => ({ resourceIds: resources }) }) });
  try {
    const access = require('../services/studentAccess');
    assert.ok(access.RESOURCES.some(item => item.id === 'course:linux'));
    assert.equal(await access.checkCourseAccess('student@example.com','linux'), null);
    resources = ['course:linux'];
    assert.equal((await access.checkCourseAccess('student@example.com','linux')).courseId,'linux');
    assert.equal(await access.checkCourseAccess('student@example.com','splunk'),null);
    assert.deepEqual((await access.getMyAccess('student@example.com')).courseIds,['linux']);
  } finally { StudentAccess.findOne = original; }
});

test('Student quiz workflow saves drafts, locks submissions, and never accepts client grades or identities', async () => {
  const { LinuxCourseQuiz: Quiz } = require('../model/LinuxCourse');
  const originalFind = Quiz.findOne, originalUpdate = Quiz.findOneAndUpdate;
  let stored = null;
  Quiz.findOne = () => ({ lean: async () => stored && structuredClone(stored) });
  Quiz.findOneAndUpdate = (filter, update) => ({ lean: async () => {
    assert.equal(filter.email, 'trusted@example.com');
    stored = { ...(stored || { email: filter.email, week: filter.week, status: 'draft', marks: [] }), ...update.$set };
    return structuredClone(stored);
  } });
  const router = require('../routes/linuxCourse');
  async function invoke(path, body) {
    const route = router.stack.find(layer => layer.route?.path === path).route;
    let status = 200, result;
    const res = { status(value) { status = value; return this; }, json(value) { result = value; return this; } };
    await route.stack[0].handle({ linuxCourseEmail: 'trusted@example.com', params: { week: '1' }, body }, res, error => { throw error; });
    return { status, result };
  }
  try {
    let response = await invoke('/weeks/:week/quiz', { email: 'victim@example.com', status: 'graded', marks: Array(10).fill(2), answers: Array(10).fill('draft') });
    assert.equal(response.result.email,'trusted@example.com');
    assert.equal(response.result.status,'draft');
    assert.deepEqual(response.result.marks,[]);
    response = await invoke('/weeks/:week/quiz/submit', { answers: Array(10).fill('My final answer') });
    assert.equal(response.result.status,'submitted');
    assert.ok(response.result.submittedAt);
    assert.ok(!('keys' in response.result));
    response = await invoke('/weeks/:week/quiz', { answers: Array(10).fill('overwrite') });
    assert.equal(response.status,409);
    assert.equal(stored.answers[0],'My final answer');
  } finally { Quiz.findOne = originalFind; Quiz.findOneAndUpdate = originalUpdate; }
});
test('Instructor answer references and grading endpoints enforce admin sessions', () => {
  const router = require('../routes/linuxCourse');
  for(const path of ['/admin/submissions','/admin/submissions/:id']) {
    const guard = router.stack.find(layer => layer.route?.path === path).route.stack[0].handle;
    let code, continued = false;
    const res = { status(value) { code = value; return this; }, json() {} };
    guard({ authClaims: { email:'student@example.com', role:'student' } },res,() => { continued = true; });
    assert.equal(code,403); assert.equal(continued,false);
    guard({ authClaims: { email:'admin@gmail.com', role:'admin' } },res,() => { continued = true; });
    assert.equal(continued,true);
  }
});

test('Student resource URLs cannot download original files', () => {
  const router = require('../routes/linuxCourse');
  const handler = router.stack.find(layer => layer.route?.path === '/resources/:name').route.stack[0].handle;
  for (const name of [course.resources[0].name, 'TO_Analytics_Linux_Instructor_Guide.docx', '../data/linuxQuizKeys.json']) {
    let status, payload;
    handler({ params: { name } }, {
      status(code) { status = code; return this; },
      json(body) { payload = body; },
      download() { assert.fail('Original files must never be sent to students.'); }
    });
    assert.equal(status,403);
    assert.match(payload.message,/view-only/);
  }
});
test('View-only classroom includes the full workbook and sample script', () => {
  assert.ok(course.workbook.length > 200);
  assert.ok(course.workbook.includes('Final project checklist'));
  assert.ok(course.healthcheckScript.includes('nginx'));
  assert.ok(course.healthcheckScript.includes('#!/'));
});
