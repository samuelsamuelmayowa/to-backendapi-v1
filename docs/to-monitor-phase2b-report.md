# T.O. Monitor Phase 2B engineering report

Updated 2026-12-14. Permanent UI and evidence rules: [Understandable Observability](to-monitor-understandable-observability.md).

## Status

Log Explorer (2B.1), Service Map (2B.2) and Deployments (2B.3) are complete and accepted **locally**. Nothing is committed, pushed, deployed or migrated. All work is uncommitted on `dev/phase2b-log-explorer` in both repositories. `release/phase2a` is unchanged (backend `4405111`, frontend `befb8ec`). Every new feature is off by default.

## Architecture decisions

- Logs, traces and deployments have separate switches, limits, storage and retention.
- Writes go through database functions that resolve the project from its key. Reads recheck the owner. No payload can choose a project.
- Logs contain an event code and a short list of approved fields. Free-text messages need four separate opt-ins.
- The Service Map is calculated from stored spans. A call seen from both sides counts once. Calls that cannot be identified stay unidentified.
- 5xx and unanswered calls are failures. 4xx answers are counted separately.
- Deployments come from a generic event API. Comparisons use equal windows, show sample counts and never claim a cause.

## APIs

| Endpoint | Purpose |
|---|---|
| `POST /otlp/v1/logs` | OTLP HTTP/JSON logs, project key, 256 KiB and 100 records per batch |
| `GET /api/monitoring/projects/:id/logs` | Log search with signed paging |
| `GET`, `PUT /api/monitoring/projects/:id/log-settings` | Collection switch for one application |
| `GET /api/monitoring/projects/:id/service-map` | Nodes and connections, up to 5,000 spans |
| `POST /otlp/v1/deployments` | Record a release, project key, 4 KB, safe to repeat |
| `GET /api/monitoring/projects/:id/deployments` | History (7, 30 or 90 days) |
| `GET .../deployments/:deployment/comparison` | Before and after, 15 minutes to 24 hours |

Comparison thresholds: 30 requests per side (100 for P95); latency 20% and 20 ms; volume 30%; error rate 2 points with at least 5 errors.

## Migrations

| File | Needed for |
|---|---|
| `20261214_monitoring_logs.sql` | Log Explorer |
| `20261215_monitoring_service_map.sql` | Only `MONITORING_DEPENDENCY_NAMES_ENABLED` |
| `20261216_monitoring_deployments.sql` | Deployments |

Run `supabase/monitoring-phase2b-logs-preflight.sql` and `supabase/monitoring-phase2b-map-deployments-preflight.sql` before and after. Both are read-only.

## Switches

- Backend: `MONITORING_LOG_INGESTION_ENABLED`, `MONITORING_LOG_EXPLORER_ENABLED`, `MONITORING_LOG_RETENTION_ENABLED`, `MONITORING_LOG_FREE_TEXT_ENABLED`, `MONITORING_SERVICE_MAP_ENABLED` (also needs `MONITORING_ADVANCED_TRACES_ENABLED`), `MONITORING_DEPENDENCY_NAMES_ENABLED`, `MONITORING_DEPLOYMENTS_ENABLED`.
- Frontend build: `VITE_MONITORING_LOG_EXPLORER_ENABLED`, `VITE_MONITORING_SERVICE_MAP_ENABLED`, `VITE_MONITORING_DEPLOYMENTS_ENABLED`.

## Integration

Each file is in `examples/monitoring-node/`, and the app offers it for download with setup steps.

- **Logs**: `monitoring-logs.cjs`. Verified with Pino 9.14.0, Winston and the OpenTelemetry Logs SDK. Nothing is captured automatically.
- **Dependency names**: set `MONITORING_DEPENDENCY_NAMES_ENABLED` in the application and the backend. Only host names are kept.
- **Deployments**: `record-deployment.cjs` runs in any pipeline with Node.js 18. A monitoring failure does not stop a release unless `--strict` is used. GitHub Actions, Render and Vercel have no native integration yet.

## Codex's work

Kept: the log schema, receiver and search API, the service map calculation, the migration and preflight, the Winston and Pino adapter shape, the roadmap text and Codex's tests. Changed on top of it: the log producer, the Log Explorer and Service Map screens, the glossary and the shared investigation components. Added by Claude: Deployments, the log settings API, dependency names, findings rules, guided links, the local stack and the new tests.

Use `git status` in each repository for the file list. Shared or Phase 2A files changed:

- Backend: `monitoring-api.cjs`, `routes/monitoring.js`, `advanced-otlp-parser.cjs`, `monitoring-preload.cjs`, the monitoring test fixture, and package files for the example and database tests.
- Frontend: `Workspace`, `Overview`, `Performance`, `ObservationExplorer`, `workspaceOverview.js`, and the `TraceExplorer` and `IntegrationSetup` styles.

Faults found and fixed on the way:

- Phase 2A counted PostgreSQL connection spans as queries, so Database Explorer doubled them. Applications get the fix when they download the new preload file.
- Some Trace Explorer and setup styles never applied because of selector typos. `ApiDocs.css` has the same typo in four rules and was left alone.
- The footer and chart legend were too faint in light mode.

## Security controls

Row-level security is on for the new tables and browser roles have no access. Deployments cannot be read directly even by the service role. Tests cover cross-owner access, revoked keys, forged project IDs, oversized and malformed input, quotas and rate limits. Recognized sensitive text is dropped, but pattern matching cannot guarantee that all of it is found.

## Tests (2026-12-14)

| Suite | Passed | Failed | Skipped |
|---|---|---|---|
| Backend unit | 193 | 0 | 1 |
| Frontend | 74 | 0 | 0 |
| PostgreSQL: migrations | 16 | 0 | 0 |
| PostgreSQL: Phase 1B, 2A, investigation | 3 | 0 | 0 |
| PostgreSQL: logs (Codex) | 2 | 0 | 0 |
| PostgreSQL: Phase 2B logs | 9 | 0 | 0 |
| PostgreSQL: map, deployments, preflights | 8 | 0 | 0 |
| PostgreSQL: correlation | 0 | 0 | 1 |

Both skipped tests need `MONITORING_TEST_APPLICATION_DIR`, an installed Express and MySQL application. Lint reports warnings only. Production builds pass with the new switches on and off.

What was real: two instrumented Node.js services, OTLP over HTTP, the receivers, PostgreSQL 17 with every migration, and the database functions and permissions.

What was not: sign-in and the Redis server were stubs. A test adapter stood in for Supabase's API layer. Requests used for before/after comparison were synthetic rows.

The Phase 1B run passed, then its test process did not exit because one PostgreSQL child process stayed open. Ending that process let the run continue.

## Browser verification

Checked against the local stack:

- All eight monitoring screens in three views, light and dark, at 1280 and 375 pixels wide: no page overflow, no error banners, no text under 4.5:1 contrast after the fixes. Text inside the map and charts was not measured.
- Service Map and Deployments: empty, populated and failure states; map node and connection panels; comparisons that are possible, in progress, expired or short of data.
- Loading states on four screens, and backend failure on six.
- Guided links from Deployments to an endpoint to its failed traces, and from Service Map to logs, with filters kept.

Not checked: other browsers, real phones or a screen reader.

## Limitations

- The Service Map reads at most 5,000 spans and says when it may be incomplete.
- Comparisons need request data, which is kept for seven days. Deployment history is kept for 90.
- Many database libraries report only failures, so successful operations show as unknown.
- Logs buffered in an application are lost if it stops abruptly.
- Not load tested.

## Before a production release

1. Finish Phase 2A production acceptance.
2. Review and commit both branches.
3. Confirm a backup and a tested restore.
4. Run the preflights and migrations on staging, then repeat the checks through the real Supabase API and real sign-in.
5. Turn on one switch at a time for one test application: logs, then map, then deployments.
6. Get explicit approval for each production migration, setting and deployment.

## Rollback

Turn off the frontend switch, then the backend switch. Existing monitoring does not depend on the new tables, so leave them in place. Dropping them deletes stored logs or deployment history and needs separate approval. Cleanup of expired deployments stops with the Deployments switch; log cleanup has its own switch, so leave that on while logs are stored.

## Run it locally

```powershell
node tools/monitoring-db-tests/local-stack.cjs --with-releases
```

Then, in `to-monitoring`:

```powershell
node scripts/dev-phase2b.mjs
```

Open http://localhost:5173/workspace. Run database tests one file at a time, for example `node --test tools/monitoring-db-tests/phase2b-logs.test.cjs`.
