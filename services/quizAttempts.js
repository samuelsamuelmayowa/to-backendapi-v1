'use strict';
// Splunk practice exams for the mobile app. Titles, time limits and marking are the same as
// the website's quiz page (t-o-analytics src/components/Quiz.jsx); only where the marking
// happens is different.

const QUIZZES = [
  { id: 'power-user', title: 'T.O Analytics Power User Exam Quiz', name: 'Power User Practice Exam', minutes: 120 },
  { id: 'admin', title: 'T.O Analytics Splunk Admin Exam Quiz', name: 'Splunk Admin Practice Exam', minutes: 120 },
  { id: 'splk-2002', title: 'T.O Analytics –- SPLK-2002 Practice Quiz', name: 'SPLK-2002 Practice Quiz', minutes: 30 },
];
const QUIZ_BY_ID = new Map(QUIZZES.map(quiz => [quiz.id, quiz]));
// Answers that arrive this long after the end time still count (slow networks). Later ones do
// not; the answers already saved are marked instead, as the website does when time runs out.
const GRACE_MS = 60 * 1000;

function findQuiz(id) {
  return QUIZ_BY_ID.get(String(id)) || null;
}

const questionId = question => String(question._id);

// What a student sees while the quiz is open: no correct answers and no explanations.
function openQuestions(quiz) {
  return (quiz.questions || []).map(question => ({
    id: questionId(question),
    question: question.question,
    options: question.options || [],
    multi: question.multi === true,
  }));
}

class AnswerError extends Error {}

// Keeps only answers to this quiz's questions, using its own options.
function cleanAnswers(quiz, raw) {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new AnswerError('Quiz answers are invalid.');
  const byId = new Map((quiz.questions || []).map(question => [questionId(question), question]));
  const clean = {};
  for (const [id, value] of Object.entries(raw)) {
    const question = byId.get(id);
    if (!question) throw new AnswerError('Quiz answers are invalid.');
    const picked = Array.isArray(value) ? value : [value];
    if (!picked.every(option => typeof option === 'string' && (question.options || []).includes(option))) throw new AnswerError('Quiz answers are invalid.');
    const unique = [...new Set(picked)];
    if (question.multi !== true && unique.length > 1) throw new AnswerError('Choose one answer for this question.');
    if (unique.length) clean[id] = unique;
  }
  return clean;
}

// Same rule as the website: a multiple-answer question needs exactly the right set.
function mark(quiz, answers) {
  let score = 0;
  const missedQuestions = [];
  const review = (quiz.questions || []).map(question => {
    const correct = Array.isArray(question.correct) ? question.correct : [question.correct];
    const selected = answers[questionId(question)] || [];
    const multi = question.multi === true;
    const isCorrect = multi
      ? selected.length === correct.length && correct.every(answer => selected.includes(answer))
      : selected.length === 1 && correct.includes(selected[0]);
    if (isCorrect) score += 1;
    else missedQuestions.push({ question: question.question, selected: selected.length ? selected : 'No answer', correct: correct.join(', ') });
    return { id: questionId(question), question: question.question, options: question.options || [], multi, selected, correct, reason: question.reason || '', isCorrect };
  });
  return { score, totalQuestions: review.length, missedQuestions, review };
}

const expired = (attempt, now = Date.now()) => new Date(attempt.expiresAt).getTime() + GRACE_MS < now;

module.exports = { QUIZZES, GRACE_MS, findQuiz, openQuestions, cleanAnswers, mark, expired, AnswerError };
