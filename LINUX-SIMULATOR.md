# Saved Linux learning simulator

The active `/api/linux-lab` routes use the existing Express backend and its existing
MongoDB connection (`DATABASE_URL`). No Linux host, Docker daemon, runner secret,
new hosting plan or external terminal service is required.

## Student experience

After sign-in, the Linux Lab opens the student's saved workspace. Commands are
interpreted by `services/linuxSimulator.mjs` against a virtual filesystem. They
never execute a host shell, read the Render filesystem or make network requests.
The `sudo`, package, service, process and localhost HTTP exercises are simulations.
`nano file.txt` opens the page's built-in editor. Arbitrary scripts and real cron
scheduling are unsupported; the page and `help` state these limits.

The student's virtual files, folders, permissions, accounts, services, processes,
variables, archives and current directory are saved in `linux_workspaces`. This is
a separate collection: user documents and existing course/application data are not
changed. There is no reset-all or delete-workspace API. A student can intentionally
remove a practice file using the supported `rm` command in their own simulation.

## Persistence and ownership

- A verified, existing student account supplies the workspace `_id` on the server.
  Requests cannot choose an owner ID or upload a replacement simulator state.
- Each document stores versioned JSON, a revision and the last eight command
  responses. Mongo's built-in unique `_id` index separates students; no migration
  of existing collections is required.
- Each command/editor save uses a revision check. Another tab changing the
  workspace produces HTTP 409 rather than silently running in a different directory
  or replacing newer files. The page offers Reload workspace and keeps editor text.
- Requests carry unique IDs. A retry after a lost reply returns its saved response
  without repeating an append or move. Older, uncached requests fail the revision
  check instead of being run again.
- Data is acknowledged as saved only after Mongo accepts the write. Database
  failure is reported; it never resets the workspace or falls back to memory.

## Limits and existing capacity

Saved simulator state is limited to 800,000 UTF-8 bytes and 1,500 filesystem entries
per student. Editor contents are limited to 100,000 characters, input commands to
2,048 characters, and displayed command output to 64,000 characters. Recent command
responses also consume existing database storage. The lab uses the current plan's
capacity; this change does not purchase hosting or change any billing settings.

Endpoints: authenticated `GET /status`, `POST /connect`, `POST /command`,
`POST /editor`, `GET /files?path=...`, and a compatibility `POST /stop` that does not
delete files. Existing cookie authentication and CSRF protection apply. Mutations
include a `requestId` and `revision`; editor saves also include the version returned
when opening that file. Neither the frontend nor the request supplies trusted state.

## Validation

`npm run test:linux-lab` tests persistence across service recreation, student
isolation, file editing, stale revisions, request retries, failed writes, permissions
and authenticated HTTP workflows using an isolated in-memory repository. The Mongo
adapter is separately tested for owner/revision query scoping. The older optional
runner tests remain in this command but the production route no longer uses it.

`npm run check:backend` validates syntax without connecting to providers. Frontend
lint and `npm run build` validate the page. Live signed-in Mongo persistence should
be checked by creating a practice file, reloading the page and opening that file.

The `linux-runner/` directory documents an older optional design and is not started
or required by the active app. No runner configuration should be added to Render
for the simulator.
