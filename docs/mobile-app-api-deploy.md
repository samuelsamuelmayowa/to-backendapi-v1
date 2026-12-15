# Mobile app API: deploy checklist

Branch `feature/mobile-app-api` adds what the T.O Analytics mobile app (build 7) needs to keep
quizzes and the Splunk and Stocks courses inside the app. Website quizzes and pages are unchanged.

## What it adds

| Route | Purpose |
| --- | --- |
| `/api/quiz-attempts` | Splunk exams in the app. Questions are sent without answers; the server marks them with the same rule as the website and saves the result in the existing `QuizResult` collection. |
| `/api/stock-quiz-attempts` | Stocks quizzes in the app, through the existing Supabase functions (`list_published_stock_quizzes`, `get_published_stock_quiz`, `submit_stock_quiz`). |
| `/api/lessons/:courseId` | Splunk and Stocks lesson progress, notes and checklist for the signed-in student. |

Every route needs a signed-in student and only works for quizzes and courses the admin has
assigned to that student. A student can only see and change their own records.

New MongoDB collections, created automatically on first use: `quizattempts` and
`lessonprogresses`. No existing data is changed and no SQL migration is needed. The Supabase
settings the website's Stocks quiz already uses are reused; no new keys or settings.

## Checks done

- All tests: 224, 213 pass, 1 skipped, 10 fail. The same 10 fail on `main` (monitoring,
  tutorial ZIP files and setup scripts); none are in this change.
- The mobile app was run against these routes: Splunk exams and Stocks quizzes open in the app,
  course progress is saved to the account.
- Not yet checked: Stocks quizzes against the real Supabase data.

## Deploying

Render service `to-backendapi-v1-kctb.onrender.com` tracks `main` with auto-deploy on, so
merging into `main` puts this live.

1. Push `feature/mobile-app-api` and open a pull request into `main`.
2. Optional but recommended: deploy the branch to a test service first and open a Stocks quiz
   from the app to confirm the real questions load.
3. Merge. Render deploys by itself in a few minutes.
4. In the app (build 7), open Quizzes and a course: they should stay in the app, and the course
   page should no longer say progress is saved on this phone.

To undo: in Render, roll back to the previous deploy, or revert the merge commit. The app goes
back to opening quizzes on the website, and keeps course progress on the phone.
