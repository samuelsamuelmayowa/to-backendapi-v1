# Linux Foundations classroom

The owner-supplied five-week Linux course is served through `/api/linux-course`.
The student classroom is `/dashboard/linux`; the admin marking screen is
`/ADMIN-DASHBOARD/linux-quizzes`.

## Access and deployment

Deploy the backend and frontend together. The existing MongoDB connection and
cookie session/CSRF middleware are used. No new credentials are required.
In Admin > Student Access, assign **Linux Foundations (includes weekly quizzes)**
to a student. It then appears alongside assigned Splunk and Stocks courses on
`/dashboard`. Existing assignments are unchanged; no accounts are auto-enrolled.

Original course files are retained under `course-assets/linux`, outside public
upload folders, and are never served to students. The old download endpoint
returns 403. Students read slides, workbook, quizzes and the script inside the
classroom, after a signed-in session and Linux assignment check. The instructor guide is not distributed. The answer references in
`data/linuxQuizKeys.json` are returned only by the administrator submissions API.
Do not move these files to the frontend public directory.

## Course and marking

The course contains all five teaching decks, server-lab deck, workbook, weekly
quizzes, and sample healthcheck.sh. Readable slide text and workbook labs appear
in the classroom, alongside the complete workbook and sample script. The course requires
Ubuntu Server 24.04 LTS VMs for sudo, SSH, systemd, network and cron exercises.
The separate browser Linux Lab does not supply the complete VM environment.

Progress and weekly notes are saved to `linuxcourseprogresses`. The 50 source quiz
questions are written-answer questions, not multiple choice. Students explicitly
save drafts and submit each week's ten answers. Submission locks the answers.
`linuxcoursequizzes` stores one quiz per student and week, including submission,
marks and feedback. Admins mark each answer 0, 1, or 2; students see scores only
after marking. The 20-minute quiz duration is a guideline, not an enforced timer.
Lab checkmarks are self-reported practice progress, not instructor grades.

## Importing the supplied archive again

Run `scripts/importLinuxCourse.py PATH_TO_ZIP` with Python 3. It imports source
paragraphs and slide text without executing any supplied shell scripts. It checks
for five weeks, four labs and ten questions each, and keeps instructor keys in a
separate server-side file. Unknown ZIP paths are never extracted directly.
Review content changes before redeploying. The source ZIP is not needed at runtime.

Run `npm run test:linux-course` for content, input validation and access checks.
