# T.O. Monitor engineering roadmap

**Current continuation: 2026-12-13, Phase 2A.** The administrator reports the two previous monitoring migrations were applied and historical telemetry works. The read-only connected Supabase audit now confirms the four columns, investigation RPC permissions, RLS and indexes. Older Phase 1B blockers below are historical. See the Phase 2A continuation at the end for the final local evidence and remaining release gates. No production migration or deployment was performed in this continuation.

Audit date: 2026-12-08 (project owner's timezone). Scope: Phase 1 storage diagnosis and local remediation. This is not completion of the five-phase platform. No production migration, deployment, account change, telemetry deletion, or notification was performed.

Phase 1B continuation: production readiness is still **blocked**, with no live changes authorized or performed. See the Phase 1B record at the end of this report and [the exact administrator review/execution plan](to-monitor-phase1b-execution-plan.md). Backup verification and production-project identity remain prerequisites to requesting migration execution approval.

## Owner report

The existing platform already has secure project registration, ingestion keys, HTTP trace ingestion, historical-query code, and performance/trace interfaces. Its three failing investigation screens share a database function; they are not three separate storage problems.

A read-only check against the Supabase project configured in the local backend found working base tables and advanced span columns, missing universal database metadata, and an investigation function that Supabase's API cannot resolve. The local configuration has not been matched to Render's configuration. Missing database objects and a stale Supabase schema cache remain distinguishable possibilities for that function until an administrator checks the catalog in the intended project.

The local repair adds actionable, sanitized diagnostic states and closes the gap in the schema checker. Existing reviewed migrations are available; generating another migration would duplicate those objects. Administrator review and approval are needed before changing the live database. Later dependent features remain planned.

## Architecture confirmed from active source

| Layer | Actual implementation | Evidence / limit |
| --- | --- | --- |
| Frontend | React 19, Vite, Tailwind 4, Lucide, Recharts, React Router | `to-monitoring/package.json`, `src/main.jsx`, `src/AppRouter.jsx` |
| Routes | `/`, `/welcome`, `/login`, `/signup`, `/workspace`, `/docs` | Monitoring sections are internal workspace navigation, not independent URL routes |
| Backend | Existing shared Node/Express application | `to-backendapi-v1/api/index.js` mounts `routes/monitoring.js`; unrelated Analytics services share this process |
| Management | `/api/monitoring` with verified sessions, trusted-origin/CSRF protections, owner-scoped project reads | `middleware/sessionCookie.js`, `monitoring-api.cjs`; current model is personal ownership, not implemented team membership |
| Ingestion | `/otlp/v1/traces`, OTLP HTTP/JSON, send-only project keys | Mounted before shared parsers/session stack; logs/metrics receivers explicitly return 501 |
| Storage | Existing Supabase PostgreSQL, server-only service role | `config/supabaseAdmin.js`; `monitoring_*` objects, RLS, constrained projections and scoped RPCs |
| Historical analytics | `monitoring_investigate_v1` for both search and performance | `monitoring-search.cjs`, `20261206_monitoring_investigation.sql` |
| Retention | Existing minute scheduler calls bounded pruning RPC; seven-day telemetry retention | `startMonitoringRetention`; not an uptime or alert worker |
| Hosting configuration | Frontend Vercel rewrites `/api` to the existing Render URL; Vite proxies locally | `to-monitoring/vercel.json`, `vite.config.js`; deployed versions/environment not verified |
| Existing legacy prototype | `routes/monitoring-routes.mjs`, `migrations/monitoring-schema.sql`, `to_monitor_*` names | Not the active Express/Supabase path; do not install this as a replacement backend/schema |
| Related services | Existing Splunk practice/search/auth and isolated Linux Lab components | Inspected shared entry point, route registration and regression tests; no customer telemetry sharing or Linux integration activated |

No replacement backend, database, telemetry store, or runtime dependency was introduced. Previous light/dark-mode changes remain present and are separate from this audit's changes.

## Storage failure: evidence and limits

The active `/projects/:id/search` and `/projects/:id/performance` handlers first authorize the owner, then invoke `monitoring_investigate_v1(uuid,text,jsonb,integer,jsonb,text)`. Workspace Application Performance, API & Endpoint Explorer, and historical Trace Explorer use these handlers.

Before this repair, `routes/monitoring.js` mapped five provider/schema codes to one migration message. The schema checker checked columns but never the historical investigation RPC. A successful base-table check therefore could not establish that these three screens were ready. The UI also prescribed migration review for every investigation error, including connectivity failures.

Read-only configured-Supabase results:

| Capability | Result |
| --- | --- |
| Core project projection | Ready |
| Project-key projection | Ready |
| Core span projection | Ready |
| Ingestion quota-table projection | Ready |
| Advanced/dependency span projection | Ready |
| Universal metadata projection | Schema object/column missing; review `20261201_monitoring_universal.sql` |
| Historical investigation RPC | Schema/cache mismatch; review `20261206_monitoring_investigation.sql` and catalog/cache state |

Initial sandboxed network attempts failed. A permitted read-only execution reached Supabase and produced the results above. No row data or credential values were printed. A direct catalog check could not proceed because no PostgreSQL `DATABASE_URL` was configured in the local environment. Consequently the RPC result proves it is unavailable through the configured PostgREST interface, not definitively that it is absent from PostgreSQL.

Root cause established for the configured target: frontend/backend investigation code requires a capability that the database API does not expose. Missing universal columns are a separate rollout gap; they are not a prerequisite for the historical performance RPC. Exact production root cause, migration history, function ACL/body, RLS state, indexes, cache refresh state, and Render/Vercel revision parity require the administrator checks below. Do not describe this as a production fix already deployed.

## Local implementation

- Added one backend diagnostic classifier for missing SQL objects, PostgREST schema/cache mismatch, storage permissions, storage credentials, database connectivity, query timeout, and other API failures. SQLSTATE `42883` is now recognized.
- Kept status 503 and the existing `error` text field; added `code`, `action`, and `retryable`. Transient failures receive `Retry-After`; deterministic schema/grant problems do not invite automatic retries. Provider messages, SQL, hints and details are never returned by this path, including provider permission errors carrying HTTP 403.
- Kept ownership checks before investigation RPC execution. User-facing 401/403/404/429 remain separate from backend database-role errors. No public readiness endpoint exposes schema or secrets.
- Reworked the schema checker into an importable, testable read-only capability audit. It uses zero-row GET projections and an owner-denied investigation RPC probe. It never invokes ingestion, key creation, or retention. Universal metadata is marked optional for investigation readiness.
- The checker now uses current-process configuration by default. `--local` explicitly loads local `.env`; previous unconditional loading could confuse local and deployed evidence. Connectivity/credential failures stop subsequent checks rather than producing a list of supposed missing migrations.
- Expanded SQL catalog preflight to list required exact function signatures, indexes and validity, and browser/service-role EXECUTE permissions, alongside existing tables, columns, RLS, grants and function definitions.
- Frontend transport preserves safe structured diagnostics. Investigation and trace stores preserve them across errors and clear them on fresh requests. Shared error UI explains the relevant next action instead of prescribing a migration for every error.
- Empty performance results distinguish a verified absence of retained HTTP telemetry, previous but no recent telemetry, no matching query results, and unknown connection status using the existing shared application-status snapshot. None establishes independent application availability.

## APIs updated

No new API endpoints were added. The error middleware shared by existing monitoring management and OTLP routes now emits additive structured diagnostics for storage failures. The owner-scoped `/projects/:id/search` and `/performance`, legacy `/spans`, registration/key/status endpoints and successful response contracts remain unchanged.

Example storage response:

```json
{
  "error": "The monitoring API cannot resolve a required database function, column, or table.",
  "code": "monitoring_schema_mismatch",
  "retryable": false,
  "action": "An administrator must compare the deployed backend, migration state, and Supabase schema cache. A cache error alone does not prove a migration is missing."
}
```

## Files changed in this phase

Backend modified:

- `routes/monitoring.js`
- `scripts/checkMonitoringSchema.js`
- `scripts/checkBackend.js`
- `supabase/monitoring-preflight.sql`
- `tools/monitoring-db-tests/investigation.test.cjs` (runs the catalog preflight in a read-only transaction)
- `docs/to-monitoring-v2-api-reference.md`
- `docs/to-monitoring-v2-deployment-guide.md`

Backend created:

- `monitoring-diagnostics.cjs`
- `tests/monitoringDiagnostics.test.cjs`
- `docs/to-monitor-engineering-roadmap.md` (this report)

Frontend modified:

- `src/lib/authApi.js`
- `src/lib/investigation.js`
- `src/lib/traceExplorer.js`
- `src/pages/Performance.jsx`
- `src/pages/TraceExplorer.jsx`
- `tests/performanceRender.test.js`
- `tests/traceExplorerRender.test.js`

Frontend created:

- `src/lib/monitoringDiagnostics.js`
- `src/components/MonitoringError.jsx`
- `tests/monitoringDiagnostics.test.js`

No migration files were changed or created. Disposable PostgreSQL tests create local test-cluster directories under the existing ignored test-data directory; these are not application or production data.

## Migration and deployment plan — approval required

1. Confirm the intended Supabase project and Render environment without sharing secrets. In Render Shell, run `npm run check:monitoring-env` and the updated `npm run check:monitoring-schema`. For local comparison only, use `node scripts/checkMonitoringSchema.js --local`.
2. In that Supabase project's SQL editor, run the read-only `supabase/monitoring-preflight.sql`. Inspect exact function signatures/definitions/owners, RLS, table/column grants, index validity and unexpected dependents. Check actual migration history. Existing columns alone do not prove ingestion/retention function bodies are current.
3. If the exact investigation function exists with correct arguments and grants, investigate PostgREST schema cache and the backend's target before applying any migration. An administrator may approve a schema cache reload (`NOTIFY pgrst, 'reload schema';`) after confirming catalog correctness. A reload cannot create missing objects.
4. If objects are missing, review the existing migration files, establish recovery/backups, and obtain administrator approval for the exact missing migrations in the confirmed target. Historical migrations are not idempotent: do not blindly replay them or wrap them in misleading `IF NOT EXISTS` clauses that hide an incompatible schema.

Dependency order:

| Order | Existing migration | Purpose / conditions |
| --- | --- | --- |
| 1 | `20261124_monitoring_v1.sql` | Base tables, constraints, indexes and RLS; only if genuinely absent |
| 2 | `20261125_monitoring_ingestion.sql` | Hash-derived ingestion/key RPCs, quotas and bounded retention; verify catalog before deciding |
| 3 | `20261126_monitoring_dependencies.sql` | Parent/kind/environment/database fields and v2 ingestion; required for investigation |
| 4 | `20261201_monitoring_universal.sql` | Optional for investigation; required for universal metadata, Mongoose logical spans and expanded DB schema |
| 5 | `20261206_monitoring_investigation.sql` | Required historical search/performance function and three indexes; does not depend on universal metadata |

5. Validate in isolated/staging PostgreSQL and hosted staging Supabase. The investigation migration is additive and transactional with a 5-second lock timeout and 60-second migration statement timeout. Its ordinary index builds can block ingestion on a large span table. Measure table/index size and representative query plans before scheduling production; a concurrent-index rollout would require a separately reviewed migration plan outside its transaction. Do not silently increase timeouts or drop customer objects.
6. Apply only approved missing migrations, then rerun both preflights. Verify `anon`, `authenticated` and unexpected roles cannot read telemetry or execute backend-only functions. Verify correct service-role access, exact owner scoping, revoked keys, quotas and retention. Do not disable RLS or grant browser roles access as a repair.
7. Deploy the reviewed existing Render backend. Keep existing secrets server-side, share `JWT_SECRET` consistently across instances for signed pagination cursors, and verify origins/session configuration. Compare deployed revision with the reviewed source. Do not enable additional collection flags as a side effect.
8. Deploy the Vercel frontend against that backend and validate its proxy/API base. Verify an authorized owner, a denied second owner, empty results, paging beyond 100 spans, complete-window counts/percentiles, trace lookup, retries, and each diagnostic state. Smoke-test Analytics authentication, courses, Splunk and Linux Lab in staging. No new ingestion signal or planned feature is activated by this phase.

## Recovery and rollback

If a transactional migration fails, its changes roll back; inspect lock/statement errors and catalog state before retrying. Stop if any non-transactional/partially installed objects are found and prepare a specific repair rather than replaying all migrations.

If application behavior regresses, restore the previous reviewed backend/frontend revision. Leave additive investigation objects in place initially; old APIs do not depend on them. Do not drop telemetry tables, reset users/keys, or delete data. Removing an investigation function/index or reversing universal constraints/RPC definitions is a separate reviewed database change, never an automatic down migration. Preserve universal columns containing collected values.

Capture pre-change function definitions, ACLs and schema state in an administrator-controlled location. Use existing backup/recovery procedures. Retention continues as configured; this work does not extend historical retention or create a backup of expired telemetry.

## Security, privacy and performance findings

The active API verifies signed identity and explicit project ownership; a caller-supplied project/user cannot authorize another tenant. Service-role RPCs are backend trust boundaries, not per-user Supabase authentication. Workspace/team sharing remains unimplemented and must not be inferred from owner-only access.

Keys are randomly generated and hashed; revocation, three-active-key limits, project quotas, 120-request/minute middleware limits and bounded JSON bodies already exist. Span storage uses allowlists, normalized routes and sanitized error types rather than raw query text, headers, records or stack traces. Universal namespace/collection recording requires explicit opt-in; syntax validation alone does not establish that a database name is non-sensitive.

Historical cursors bind owner/project/window/filters/page size and expire after 15 minutes. PostgreSQL performs full-window HTTP aggregates; legacy recent-span and database analytics views have explicit bounded limits. Trace duration attribution partitions overlapping intervals rather than adding them. Missing parent spans, sampling and retention remain coverage limits.

Remaining risks: query-plan/throughput benchmarking on representative hosted workload; verifying deployed SQL timeouts and cancellation; multiple Render instances coordinating retention; retention catch-up under outages; structured audit logging and operational health reporting; broad capability readiness gating. A 205-row correctness fixture is not a production load test. No dedicated telemetry infrastructure is justified by measurements from this audit.

## Feature readiness matrix

Statuses refer to source and stated local tests. No row below claims production readiness.

| Capability | Current readiness | Required next work |
| --- | --- | --- |
| Existing authentication and personal project registration | Implemented, local regression coverage | Hosted owner/CSRF/origin smoke tests |
| Key hashing/revocation, JSON OTLP HTTP ingestion, quotas, retention | Implemented, local API and PostgreSQL coverage | Confirm deployed function versions, runtime flags, operational metrics and real exporter end-to-end |
| Storage diagnostic states and safe preflight | Implemented locally in this phase | Deploy and run against confirmed Render/Supabase configuration |
| Historical performance/search | Implemented locally; blocked in configured Supabase API | Catalog/cache review and approved investigation migration if missing |
| Application Performance dashboard | Partial | Distinct summary-first UX; throughput/error charts; verified DB/dependency/incident summaries; hosted acceptance |
| API & Endpoint Explorer | Partial | Separate endpoint detail/history and complete server-side rankings/paging; status explanations; regression signals |
| Trace Explorer/waterfall/request breakdown | Partial | Browser interaction/accessibility tests; missing-span coverage; better navigation; general INTERNAL spans are currently filtered except supported logical DB spans |
| Universal Database Explorer | Partial; universal schema missing in configured target | Approved schema rollout, complete-history strategy, actual MongoDB/Mongoose/MySQL/mysql2/PostgreSQL/MariaDB/Redis driver matrix; retain MySQL compatibility |
| Error Explorer and incident lifecycle | Planned, not implemented | Sanitized fingerprints, aggregation/history, owner-authorized status transitions and evidence links |
| Service Map | Planned, not implemented | Observed parent/trace edges only; incomplete coverage handling |
| Deployment events/comparisons | Planned, not implemented | Scoped validated event API and storage; temporal correlation without causal claims |
| Structured logs/live log search | Planned; current receiver returns 501 | Real OTLP/logging-framework ingestion, redaction, retention/limits, stable search and trace links |
| Independent uptime | Planned, not implemented | Persistent scheduler/worker, SSRF/DNS/redirect/TLS controls and separately verified availability |
| Alerts and notifications | Planned, not implemented | Durable evaluation/jobs, minimum samples, dedup/cooldown/retry/recovery, approved destinations; no emails sent |
| Security monitoring | Planned, not implemented | Sanitized authorized event sources, evidence-backed detections; no SIEM/WAF claims |
| Private T.O. Splunk Studio | Planned, not implemented | Private scoped query execution with limits; inspect/reuse safe parser ideas without sharing customer telemetry to students |
| Saved searches/dashboards | Planned, not implemented | Persistence, ownership, authorized workspace sharing, bounded panels |
| T.O. Intelligence | Partial descriptive performance observations | Deterministic findings with sample thresholds, confidence, timestamps, possible factors and clickable evidence; no unsupported root-cause claims |
| Linux Lab integration | Planned, not implemented | Separate authorized isolated development telemetry path; no host Docker, production secrets or customer-data exposure |
| Signal-specific onboarding | Partial; existing Node preload guide | Verify drivers/exporter instructions, distinguish traces/logs/metrics/events/uptime, synchronize capability status |
| Design system/light and dark modes | Existing local theme implementation | Browser/contrast/responsive review; later sidebar/global selectors/Poppins compatibility work |

## Verification record

Final results are recorded here and in the completion appendix. Initial sandbox network failures are not counted as passing integration tests. The first frontend run exposed two render fixtures without retry callbacks; the fixtures were corrected to supply the real component contract. A test-helper syntax error was also corrected before successful backend verification.

- Targeted monitoring diagnostics/search/ingestion/database/retention tests: **28 passed, 0 failed, 0 skipped** after permitting isolated localhost networking.
- Disposable PostgreSQL migration/history/correlation command: **17 passed, 0 failed, 1 skipped**, counting nested subtests. Coverage includes migration failure rollback, grants/RLS, search-path defenses, owner denial, quota/revocation races, retention and 205 records paginated across five pages with exact percentile/count assertions. The skipped test needs `MONITORING_TEST_APPLICATION_DIR`; no real mysql2 exporter success is claimed.
- Configured Supabase read-only preflight: **failed readiness**, intentionally exits nonzero for unavailable investigation RPC; optional universal metadata is also missing. This is diagnostic evidence, not a passing acceptance test.
- Direct PostgreSQL catalog verification: **not available**; no PostgreSQL `DATABASE_URL` configured locally.
- Full frontend, full shared-backend, syntax/lint/build final totals: see completion appendix below.
- Authenticated browser end-to-end, live integration/ingestion, real database-driver matrix, hosted migration tests, live performance/load benchmarks and production deployment: **not performed**. Do not count them as successful or silently remove Planned labels.

Reproduction:

```powershell
# to-monitoring
npm test
npm run lint
npm run build

# to-backendapi-v1; localhost/network permission may be required for isolated tests
npm run check:backend
npm run test:backend
node --test tools/monitoring-db-tests/migrations.test.cjs tools/monitoring-db-tests/investigation.test.cjs tools/monitoring-db-tests/correlation.test.cjs

# Read-only readiness; current Render Shell environment by default
npm run check:monitoring-schema
# Explicit local configuration comparison only
node scripts/checkMonitoringSchema.js --local
```

## Next milestone and dependency gates

Finish Phase 1 by matching the deployed environment/revisions, obtaining the catalog/ACL/index evidence, approving and applying only missing migrations or repairing the schema cache, then verifying real owner-authorized ingestion/history in staging and the approved live target. Phase 1 is not fully complete while that remains blocked.

Then proceed in the requested order: Phase 2 distinct application/endpoint/trace/database experiences and Error Explorer; Phase 3 logs, independent uptime, alerts, observed service map and deployments; Phase 4 security/private Studio/saved searches/dashboards; Phase 5 deterministic intelligence and isolated ecosystem integration. Each milestone requires backend/storage/authorization/telemetry/error/empty-state/documentation tests before activation. Do not replace these dependencies with cosmetic placeholders.

## Completion appendix

- Frontend final `npm test`: **53 passed, 0 failed, 0 skipped**.
- Frontend final production build: **passed**. Vite still warns about the existing large JavaScript chunk (approximately 2.53 MB minified); this phase does not claim bundle performance optimization.
- Full shared-backend `npm run test:backend`: **172 passed, 0 failed, 1 skipped** across 173 reported tests. This includes authentication/session/CORS, course/lab/Splunk behavior and existing HTTP exporter coverage. The skipped occupied-port real-application test requires `MONITORING_TEST_APPLICATION_DIR`; it is not a successful integration test.
- Backend `npm run check:backend`: **passed**, 26 files checked without starting providers or schedulers.
- The 28 targeted backend tests overlap the full suite; do not add them to its total as unique coverage. The prior 52-test frontend passing run was superseded by the 53-test final run.
- Frontend final lint: **passed** with five existing warnings in AuthContext, App and DatabaseInsights. No new diagnostic-component warnings. Whitespace checks passed in both repositories.
- Administrator catalog-preflight validation in a read-only disposable PostgreSQL transaction: **passed**, together with the rerun historical-query test (**1 passed, 0 failed, 0 skipped**). This repeats the investigation test with added preflight validation and is not additional unique historical-query coverage. Live catalog verification remains unavailable.

Administrator action still required: obtain the catalog/preflight output from the intended Supabase project and confirm the Render configuration/revisions, then approve the exact cache repair or missing migration rollout described above. No approval to run production migrations is inferred from this report.

## Phase 1B — production readiness continuation

Date: 2026-12-08. This section supersedes any implication that the earlier local audit established production readiness. The initial instruction in this phase explicitly forbids migration/deployment execution before separate approval.

### Confirmed and unconfirmed root cause

The configured local-backend Supabase project was checked again using `node scripts/checkMonitoringSchema.js --local`. Core projects/keys/spans/quota projections and advanced tracing columns are ready. Universal metadata still reports `monitoring_migration_required`; the investigation RPC still reports `monitoring_schema_mismatch`. The check exits 1, correctly indicating failed readiness.

Four subsequent individual zero-row probes returned SQLSTATE `42703` independently for `db_namespace`, `db_collection`, `db_layer`, and `operation_status`. This confirms all four columns are missing in the configured target, rather than merely one failed multi-column projection. It does not establish the production project's identity or the existing v2 function/constraint definitions.

This reconfirms a dependency mismatch: historical performance/search code requires an RPC unavailable through the configured database API. Missing universal metadata is independently confirmed. Whether the investigation function is absent from PostgreSQL or present behind stale PostgREST cache/incorrect grants/arguments cannot be established with the available REST-only access. The configured project has not yet been confirmed against production Render settings. Do not relabel this as an exact production catalog diagnosis.

The local configuration hostname fingerprint is `c24dd637ee46` (SHA-256 prefix). Supabase credentials are present but opaque, so no JWT project/role claim comparison is available. No direct monitoring PostgreSQL connection, Supabase management token, Render API token or Vercel token was available in the inspected backend configuration. No secret values or customer telemetry were printed. The account database configuration was not repurposed as a monitoring PostgreSQL connection.

### Production and deployment checks

| Check | Evidence | Result / limit |
| --- | --- | --- |
| Supabase dashboard | Browser reaches sign-in | No authenticated catalog, project identity, migration history, RLS/index/ACL or backup visibility |
| Render dashboard | Browser reaches sign-in | Deployment revision, environment target and backend diagnostic deployment unverified |
| Vercel dashboard / CLI | Browser redirects to login; CLI reports no existing credentials and fails its automatic login attempt | No private deployment revision available; no successful login or deployment |
| Direct Render monitoring API | Public GET `/api/monitoring/projects` | HTTP 401; authentication enforced; storage health/revision not established |
| Monitoring frontend proxy | Public GET `/api/monitoring/projects` | HTTP 401 through Vercel; proxy reaches an authentication boundary |
| Monitoring homepage/main asset | Public GET returns HTTP 200 | Investigation and theme-switch markers present; local Phase 1 structured diagnostic marker absent |
| Production frontend diagnostic compatibility | `/assets/index-CPxxFXps.js`, SHA-256 `40c41417dc88ecb3a4cba0a11a82ee41cdc876f2612db2e34e486b4610e0dace` | Public artifact differs from the new diagnostic client; no exact commit can be inferred from marker inspection |
| Authenticated monitoring browser check | Attempted workspace navigation did not complete in the browser tool | Not passed; no real-data UI inspection or screenshot acceptance claimed |

Neither public 401 nor homepage 200 proves database readiness. Production ingestion/project creation was not attempted; no legitimate production test-project session/key is available and production modification approval is pending. Backend code was not authenticated through a forged JWT.

### Exact SQL and migration review deliverables

New read-only administrator SQL: `supabase/monitoring-phase1b-readiness.sql`. Run it in the confirmed project's SQL Editor; it uses READ ONLY/ROLLBACK and contains no mutation RPC, DDL, cache reload, customer telemetry query, or credentials. It adds explicit function arguments/overload/ACL inspection, column and constraint readiness, required-index validity, relation sizing and safe optional migration-ledger inspection. It cannot verify dashboard project identity or backup availability.

The separate `docs/to-monitor-phase1b-execution-plan.md` specifies every candidate's affected objects, permissions, dependencies, order, timeouts/locking risks, recovery and postflight steps. Existing migration files are unchanged:

1. `20261201_monitoring_universal.sql`: candidate for absent universal columns and v2 ingestion metadata. Raw byte SHA-256 `bb2f186a93ef7556a3fe590ccf659891f3650fd2509118f9e8bb11ec3fa3b0cc`; LF-normalized SHA-256 `05c577df077d5302e5af22d3b8aaf7759a11c140d186b11042a6b3dff55bbac3`.
2. `20261206_monitoring_investigation.sql`: candidate for absent investigation function plus three indexes. SHA-256 `c6b3d9d134cac70667c90f9a6f18185cdbd6808e6e265aa035f210f46e8cde14`.

The investigation migration does not require universal metadata. A minimal HTTP-investigation repair can omit universal migration if explicitly reviewed and deferred. Neither file should run if conflicting partial objects exist. If the exact function already exists with correct ACL/named arguments, investigate target/cache first; any `NOTIFY pgrst, 'reload schema'` needs explicit approval and is not run by the read-only pack.

### Backup, execution and deployment status

**Backup/recovery not verified.** No dashboard/API access established a successful backup timestamp, PITR recovery window, restore mechanism or rehearsal. Administrator evidence was requested without credentials. The user's brief requires this before requesting production changes, so migration execution approval has not yet been requested.

**No production SQL executed.** No schema cache reload, migration, data deletion, project/key change, or backup restore occurred. No Render or Vercel production deployment occurred. No new planned feature or Phase 2 work was activated.

Once target/catalog and recovery evidence are supplied, obtain explicit approval for the exact selected migration files/checksums and target, execute one at a time with postflight verification, then separately authorize any cache reload/backend/frontend deployment required by the compatibility checks. This is a concrete review pack, not an implicit production change request.

### Controlled integration and regression verification

New isolated files: `tools/monitoring-db-tests/phase1b-http-app.cjs` and `tools/monitoring-db-tests/phase1b.test.cjs`. They use a real controlled HTTP application, official safe OpenTelemetry exporter, real receiver and disposable localhost PostgreSQL RPC persistence. Three real requests cover HTTP 200, deliberate HTTP 500, and a controlled 250 ms delay. No manually fabricated production metrics are generated. The management lookup projection is still the explicit fixture adapter, not hosted Supabase/PostgREST.

The rehearsal also tests the full existing migration chain including universal+investigation, preservation of a pre-existing span, preservation of v2 ingestion ACLs, browser-role EXECUTE denial and retained RLS. The new SQL pack is executed with the migration ledger absent and present. The first run failed because the instrumented child missed its 30-second startup allowance on this host; it was not a successful integration result. A separate scrubbed loopback startup probe succeeded in about 12 seconds; startup allowance was adjusted and the rehearsal rerun. Final test results are appended below after completion.

Previously skipped tests remain explicitly identified: the occupied-port installed-Express-5/mysql2 test and the external installed-application-to-PostgreSQL correlation test require `MONITORING_TEST_APPLICATION_DIR`. The available repository fixture resolves Express 4 and cannot certify the external Express 5 application's installation. Do not point these tests at a business application's entry point or set a misleading fixture just to remove SKIP. The new self-contained HTTP rehearsal supplements them; it does not make those missing MySQL/Express-5 checks pass. The real MongoDB/Mongoose/MySQL/mysql2/PostgreSQL/MariaDB/Redis driver matrix and hosted production acceptance remain unverified.

The earlier Phase 1 results (53 frontend passes, 172 backend passes/1 skip, 17 database passes/1 skip) are historical local evidence, not new live verification. This phase's current test totals are recorded separately below. No runtime backend/frontend code or database migration file was changed in Phase 1B, so unrelated student/course/auth/Splunk/Linux services are not intentionally modified.

### Phase 1 completion gate

Phase 1 is **incomplete**. Remaining gates: confirmed production project/catalog and backup evidence; exact migration/cache decision and administrator approval; verified production migration outcome; verified backend/frontend deployment compatibility; legitimate controlled telemetry persisted and queried in the approved target; and authenticated Application Performance, API & Endpoint Explorer and Trace Explorer acceptance. Storage/permission/temporary failures should be tested in isolated fixtures/staging without disrupting production. Phase 2 stays gated.

### Phase 1B local rehearsal result

`node --test tools/monitoring-db-tests/phase1b.test.cjs`: **1 passed, 0 failed, 0 skipped** on the rerun (about 106 seconds for the test; about 115 seconds overall). The initial failed startup-timeout run remains recorded above; it was not counted as a pass.

Verified locally with actual PostgreSQL:

- All five existing migrations applied in dependency order to a fresh cluster, including both unchanged candidate migrations.
- A span stored before the candidate migrations retained its ID, project, trace/span IDs and duration afterward.
- The existing v2 ingestion function's ACL was preserved. RLS stayed enabled and anon/authenticated EXECUTE on the investigation function stayed denied.
- The administrator SQL pack ran in READ ONLY mode and rolled back, both with an absent ledger and with a matching disposable ledger record.
- An actual safe-exporter-instrumented HTTP app produced three SERVER spans: `/ok` 200, `/failure` 500 and `/slow` 200 after a controlled delay. Authentication/ingestion and PostgreSQL persistence succeeded.
- Historical performance returned 3 requests, 2 successes and 1 server error. All three observed endpoint routes appeared, and the delayed endpoint's measured mean was at least 200 ms.
- Historical search returned the stored trace/span IDs, durations, HTTP status and `test` environment; exact trace lookup succeeded. Wrong-environment and missing-service queries returned zero matching requests.
- Anonymous access returned 401; a second owner was denied at the API and again by the SQL owner guard. Invalid ingestion credentials returned 401.

This does not verify hosted Supabase, production key authentication, external database drivers, actual customer application integrations, or authenticated browser rendering. The SQL adapter and fixture management projection boundaries remain explicit. Zero production requests were made by the rehearsal.

Phase 1B files created: `supabase/monitoring-phase1b-readiness.sql`, `docs/to-monitor-phase1b-execution-plan.md`, `tools/monitoring-db-tests/phase1b.test.cjs`, and `tools/monitoring-db-tests/phase1b-http-app.cjs`. This report is updated. Candidate migration files and backend/frontend runtime implementations are unchanged in this continuation.

### Phase 1B interface acceptance matrix

| Interface / state | Local evidence in this phase | Live production result |
| --- | --- | --- |
| Application Performance | Actual HTTP telemetry aggregated by PostgreSQL; 3 requests, 2 successes, 1 HTTP 500 | Blocked: unresolved configured RPC, unconfirmed production catalog, no authorized live test session |
| API & Endpoint Explorer | The three real observed routes and measured slow response returned by the performance API | Blocked: no authenticated live endpoint-data/browser inspection |
| Trace Explorer | Historical search and exact stored trace lookup returned real captured IDs/status/duration/environment | Blocked: no authenticated live trace inspection |
| No matching results | Missing service and wrong environment return zero matching requests locally | Hosted acceptance pending |
| No telemetry / disconnected | Existing frontend/store regression coverage is rerun below | No new production application was created for this test |
| Invalid permissions | Anonymous 401, cross-owner API 404 and SQL owner-guard denial in the new rehearsal | Public anonymous 401 verified; cross-owner production session test pending |
| Storage unavailable / temporary failure | Existing diagnostic/API regression coverage is rerun below; no production fault injection | Not induced in production |

No row in this table establishes that the old storage error has disappeared in the intended live target. Only successful authorized hosted queries and authenticated browser acceptance after the approved repair can establish that.

### Phase 1B final verification totals

| Check performed in this continuation | Passed | Failed | Skipped | Scope |
| --- | --- | --- | --- | --- |
| `npm run test:backend` | 172 | 0 | 1 | Shared backend fixtures: authentication/session, student/course permissions, Splunk, Linux and monitoring regressions; about 183 seconds |
| `npm test` in `to-monitoring` | 53 | 0 | 0 | Frontend stores/component rendering and diagnostic/empty states |
| `node --test tools/monitoring-db-tests/phase1b.test.cjs` final rerun | 1 | 0 | 0 | Actual localhost PostgreSQL plus real controlled HTTP OTel and historical APIs; not hosted Supabase |
| `node --test tools/monitoring-db-tests/correlation.test.cjs` | 0 | 0 | 1 | Explicitly skipped: required external installed test application is not configured |
| Backend syntax check | Pass | — | — | 26 existing runtime files; both new test files also passed `node --check` |
| Frontend lint | Pass | — | — | Five existing App/AuthContext/DatabaseInsights warnings; no new production UI code in this phase |
| Frontend production build | Pass | — | — | Existing large-chunk warning remains; no deployment |
| Whitespace checks | Pass | — | — | Both repositories |
| Configured Supabase readiness | Not ready | — | — | Read-only checker exits 1; universal columns absent, investigation RPC unresolved |
| Hosted ingestion/history and three authenticated interfaces | Not performed | — | — | Access/approval/backup/catalog gates remain |

The earlier initial rehearsal attempt failed on startup timeout; final rerun passed after investigation and allowance adjustment. The final-pass rows above do not erase that initial failure. The two optional external-driver SKIPs remain distinct and are not counted as successful tests. The earlier 17-pass base database regression result was not rerun wholesale in Phase 1B; the new combined-migration/real-HTTP rehearsal provides this phase's additional actual SQL verification.

All executable local checks for the new preparation/rehearsal files are complete. The administrator must now provide confirmed production project/catalog and verified backup/recovery evidence. Only then should explicit approval be requested for the exact required migration(s), followed by any separately authorized deployments. **Phase 1 remains incomplete; live monitoring storage is not claimed repaired.**

## Phase 2A local implementation — 2026-12-13

This section supersedes the earlier production-schema access blockers. The owner reports the two previous migrations are applied and the live historical interfaces work. Neither previous migration was rerun. Production access in this continuation was read-only; the new code and SQL remain local.

### Live foundation evidence

The connected `TO-project` Supabase ref matches the backend's configured URL. Catalog reads confirm `db_namespace`, `db_collection`, `db_layer`, `operation_status`; eight span indexes including project/time, trace, service and endpoint search; RLS enabled on spans; and `monitoring_investigate_v1(uuid,text,jsonb,integer,jsonb,text)`. The investigation RPC is SECURITY INVOKER with empty search_path and 10-second statement timeout. Anon/authenticated EXECUTE is denied and service_role EXECUTE allowed, also for ingestion v2. No browser RLS policies exist on the inspected monitoring tables. An unknown-project/owner read-only investigation returns `not_found`; this is a guard check, not a complete cross-owner production penetration test.

An aggregate-only snapshot found 469 stored SERVER spans and no stored CLIENT/INTERNAL/database spans. Last receipt was 2026-12-13 06:09:54 in the owner's Pacific/Kiritimati timezone. This is a point-in-time snapshot, not a live uptime check. No customer routes, queries, messages or records were retrieved for the audit.

With the owner's confirmed Render workspace, the latest listed live backend deploy is `dep-dca6e2kipgvc73a2bnlg`, commit `2428d81489738b644b3d4ce39ea7ccb103d4e9b5`, finished December 6 at 09:34 local time. It predates these changes. Frontend Vercel deployment/version and authenticated live historical API/UI acceptance were not independently verified here. Backup existence, recovery point, backup export completeness and an isolated restore rehearsal remain outstanding. Do not enable the new features until those gates and deployment compatibility are established.

### Why deep spans were missing

The safe exporter filtered normal SDK INTERNAL spans; the receiver independently filtered normal OTLP INTERNAL spans; and the deployed database dependency constraint permits INTERNAL only with database metadata. These are verified source/catalog causes. Generic internal spans cannot be recovered retrospectively. The default setup also lacked explicit Undici instrumentation for fetch. Driver patching still requires preload before Express, fetch client and database imports. Requests that perform no dependencies legitimately contain no dependency spans.

The real SQL rehearsal exposed an additional exporter defect: creating a fresh safe Resource for every span caused OTLP to emit more than ten resourceSpans in larger batches. The receiver returned HTTP 413, leaving only a later small batch (one of four expected HTTP requests). The exporter now caches/reuses the sanitized Resource for a service/environment pair; a five-test privacy rerun verifies safe resource identity across thirty spans, privacy projection, INTERNAL opt-in and public/canonical equality. The actual end-to-end rerun is recorded below. Earlier one-of-four results are failures, not successful validation.

The local fix adds explicit opt-in `MONITORING_DEEP_SPANS_ENABLED=true` at producer and receiver, safe generic internal names, fixed operation/error-type allowlists, and preserved trace/parent IDs. Raw internal labels, SQL, parameters, messages and stacks remain excluded. Undici is added to onboarding. Existing historical retrieval carries INTERNAL spans and now decodes safe universal metadata. Sampling, retention, late imports and broken asynchronous context remain possible application-specific causes; no evidence here proves they explain every live request. The localhost rehearsal is the acceptance vehicle for those paths, not fabricated production telemetry.

### Local APIs, data model and interfaces

New owner-authenticated `GET /api/monitoring/projects/:id/observability` requires existing advanced traces plus `MONITORING_OBSERVABILITY_ENABLED=true`. It validates range/environment/service/threshold, selects a fixed safe projection, applies project/time scope, caps newest evidence at 1,000 spans and aborts after 12 seconds. Service filtering uses that bounded context. Counts and percentiles describe retained sampled span evidence, not exact full-window database totals. Missing parents/cycles are unresolved, and no endpoint is inferred merely because spans share a trace.

`observability.cjs` reuses database classification/leaf-driver deduplication: logical ORM spans remain separate from physical-client counts. The report includes observed technologies, mean/P95/P99, safe operation names, authorized metadata, actual time buckets, slowest operations, unknown outcomes and verified HTTP ancestry. These are client timings, not database-server availability, CPU or health. Error groups cover 401, 403, other 4xx, 5xx, recorded exceptions and database/dependency failures with stable fingerprints, counts, first/last timestamps and real trace examples. HTTP 304 is neutral. Occurrences mean error-bearing spans, not deduplicated user incidents; raw messages/stacks are unavailable.

Database/Error explorers are available in local dev. Production Planned labels remain unless the explicit frontend flag `VITE_MONITORING_OBSERVABILITY_ENABLED=true` is built after acceptance. Performance, endpoint and trace modes have distinct primary content, shared selectors, collapsed advanced filters, compact tables, accessible chart legends/theme variables and a trace side panel with Escape/focus restoration. Single-bucket data suppresses trend plots, and small/bounded samples are disclosed. Existing responsive sidebar/drawer and theme ownership are reused. Service Map, Deployments, Logs, Security, Uptime and Alerts remain planned.

New candidate `supabase/migrations/20261213_monitoring_deep_spans.sql` changes only the monitoring dependency check, allowing sanitized generic INTERNAL operations and additional safe driver operation labels. It creates no tables/columns, changes no rows, privileges or RLS, and replaces no RPC. Lock timeout is 5 seconds and statement timeout 60 seconds; validation scans existing monitoring rows. This is necessary for generic INTERNAL persistence, not a rerun of the previous repairs. It is **unapplied** and requires exact review, verified backup/restore and administrator execution approval. Before release, register it through the team's migration CLI naming/ledger workflow. Do not enable producers ahead of the schema/backend rollout; rollback should disable feature flags first because reverting the constraint can conflict with newly stored INTERNAL rows. No deletion is proposed.

### Files changed in this continuation

Backend runtime: `advanced-otlp-parser.cjs`, `monitoring-api.cjs`, `routes/monitoring.js`, `database-insights.cjs`, new `observability.cjs`, canonical `examples/monitoring-node/monitoring-preload.cjs`. Verification: `scripts/checkBackend.js`, `tests/helpers/monitoringFixture.js`, new `tests/observability.test.cjs`, `tools/monitoring-integration-tests/integrations.test.cjs` and `privacy.test.cjs`, new `tools/monitoring-db-tests/phase2a-http-app.cjs` and `phase2a.test.cjs`. SQL/docs: the new constraint candidate, this roadmap and `docs/to-monitor-phase2a-log-plan.md`.

Frontend: matching `public/monitoring-preload.cjs`, `src/lib/observability.js`, `otelSetup.js`, `databaseInsights.js`, `traceExplorer.js`, `src/pages/ObservationExplorer.jsx`/`.css`, `Workspace.jsx`, `Performance.jsx`/`.css`, `TraceExplorer.jsx`, `tests/observability.test.js`, and labeled isolated `tests/fixtures/phase2a-preview.html`/`.jsx`. Earlier uncommitted Phase 1/1B diagnostics and user changes are preserved; this list does not claim they originated here.

### Driver compatibility and verification boundaries

| Driver | Current evidence | Boundary |
| --- | --- | --- |
| Node HTTP | Controlled exporter/receiver integration passed | Loopback, no production traffic |
| mysql2 3.16.0 | Controlled client/wire integration passed | Synthetic protocol server, not real MySQL or MariaDB |
| MongoDB 6.21.0 | Real MongoDB 7.0.24 controlled integration passed | Disposable local server, safe projection verified |
| Mongoose 8.19.2 | Controlled real MongoDB integration passed on corrected rerun | Background initialization can be uncorrelated; nested logical/driver spans count as one physical operation |
| PostgreSQL / pg 8.16.3 | Controlled deep rehearsal implemented; final result pending | Do not claim this phase's end-to-end success without completed TAP output |
| MySQL legacy driver | No real server integration performed | Unverified |
| MariaDB | Parser recognizes explicit mariadb metadata; mysql2 does not prove server family | Real server/driver integration unverified |
| Redis | Setup support prepared | Real Redis integration unverified |

### Verification and remaining acceptance

Targeted backend/privacy tests: 21 passed, zero failed/skipped. Frontend full suite: 57 passed, zero failed/skipped. After final store cancellation, selection loading guard and dialog ref fixes, targeted frontend rerun: 7 passed, zero failed/skipped. Frontend build passed with existing large-chunk warning. Backend syntax check passed 28 runtime files. Lint passed with existing warnings; the new dialog mutation warnings were fixed. Controlled driver suite initially reported 3 passed/1 failed (Mongoose assertion); its corrected rerun and the deep PostgreSQL rehearsal must be recorded below before acceptance. Initial startup failures and interrupted runs are not counted as passes.

Browser verification: isolated labeled dev fixture created; IAB navigation timed out and reset the browser kernel. No screenshot, mobile/light/dark visual acceptance, focus test or authenticated production browser pass is claimed. Component render tests cover empty/error states and distinct modes but cannot replace browser interaction checks.

Log work is a separate [implementation plan](to-monitor-phase2a-log-plan.md): OTLP logs, Pino/Winston adapters, severity, real context correlation, scoped keys, pre-export redaction, separate storage/retention/search and future authenticated Splunk Studio export. No log ingestion is implemented or represented by span data.

Next milestone: close isolated deep-trace and real-driver/browser verification gaps, verify backup/recovery and frontend deployment identity, then review the exact constraint change and gated release. Deploy backend/schema compatibility before any new producer/UI flags; run authorized controlled telemetry through the actual target and inspect authenticated interfaces. Until those results exist, Phase 2A is local implementation with open acceptance gates, not production completion. Existing Analytics, Linux Lab and Splunk services/data were not intentionally changed.

## Phase 2A continuation — December 13, 2026

### Implemented and reviewed

| Interface | Purpose and source |
| --- | --- |
| Application Performance | Aggregate recorded HTTP request volume, latency and outcomes over the selected retained window. The accessible table exposes the chart data. |
| API & Endpoint Explorer | Rank normalized routes, focus a route and inspect the records underlying its summary. |
| Trace Explorer | Search retained traces and open the side-panel waterfall, parent evidence and technical fields. Missing parents and incomplete traces remain visible. |
| Database Explorer | Report physical operations, keep logical ORM evidence separate and link operations to HTTP endpoints only when the parent chain supports attribution. The bounded response discloses incomplete coverage. |
| Error Explorer | Group recorded HTTP, dependency and sanitized exception evidence and link to traces. Incident workflow and log ingestion remain outside this release. |

The old PostgreSQL run showed HTTP 413 on a batch with one OTLP resource object per span. The resumed exporter interns each approved service/environment/version projection within a flush and preserves approved instrumentation scope names, including Mongoose. Unknown scopes share the generic safe exporter scope. It packs at most 100 spans and 10 distinct resources per request without changing receiver limits. Only allowlisted scope names are emitted. Raw scope attributes/version, resource attributes, SQL text, URLs, payloads, credentials and exception messages or stacks are omitted. Database identifiers require their separate opt-in. The download and canonical preload use identical source.

The transport regression used a loopback HTTP server and the real OTLP exporter. An injected 503 was retried with identical bytes and identifiers, a terminal 413 triggered a safe warning and failed callback, and a later partition was successfully sent. PostgreSQL uses the unique project/trace/span identity to make replay idempotent. SDK retry is bounded and process memory is finite. There is no persistent outbox or lossless guarantee across termination, saturation, or terminal errors. Production throughput and quota behavior under actual client traffic still need measurement.

The first corrected PostgreSQL run retrieved all four expected HTTP requests, one 500, the delayed request, and PostgreSQL, ordinary INTERNAL, HTTP and fetch evidence. A stricter accounting run caught a test race. A later original batch reached storage during the replay check. The fixture now drains the producer before it compares exported, received and stored identities. The final run accepted two batches with 21 total spans, including all four HTTP requests. An independent run exported the same 21 spans in one accepted batch. Every exported trace/span/parent identifier matched storage. Trace retrieval preserved the INTERNAL exception, PostgreSQL and both HTTP dependency chains to the HTTP root. Replaying the accepted batch stored zero additional rows. The run covered anonymous reads, cross-owner reads, an invalid ingestion key, RLS and service-role RPC usage.

### Database compatibility

| Driver | Evidence | Boundary |
| --- | --- | --- |
| PostgreSQL / pg | Real disposable PostgreSQL. The driver issued SELECT and the receiver wrote to PostgreSQL through the service-role RPC. | Registration and management projection used a fixture adapter. Hosted Supabase/PostgREST was outside the rehearsal. |
| MongoDB | Real local MongoDB 7.0.24 rerun passed safe success/failure capture and HTTP correlation. | In-memory receiver storage adapter. |
| Mongoose | Real MongoDB 7.0.24 rerun passed. The driver and ODM spans were siblings under the instrumented HTTP handler. The report retained one logical Mongoose span and counted one physical MongoDB operation. Separate regression coverage passed for nested physical ancestry. | Uncorrelated initialization is outside request attribution. |
| MySQL | Skipped real integration. | Loopback compose port 3307 refused connections. |
| MySQL2 | Protocol simulation rerun passed. Skipped real integration. | Simulation used the real driver with a synthetic wire server. Loopback compose port 3307 refused connections. |
| MariaDB | Skipped real integration. | Loopback compose port 3308 refused connections. The current compose case uses mysql2 against MariaDB and cannot certify the native Node connector or infer server family from mysql2. |
| Redis | Skipped real integration. | Loopback compose port 6380 refused connections. Docker and database-server commands were unavailable on PATH. WSL returned access denied. |

### Migration, gating and recovery

The complete SQL under review is [20261213_monitoring_deep_spans.sql](../supabase/migrations/20261213_monitoring_deep_spans.sql). It replaces only the dependency CHECK constraint on public.monitoring_spans. The revised CHECK accepts the exact generic INTERNAL label with null HTTP, database and database-metadata fields, and adds the listed database operation labels. It creates no data or schema objects beyond the replacement constraint, replaces no RPC and preserves the existing grants, RLS, and project quota procedures. The existing HTTP branch is preserved verbatim and the existing database branch only gains operation labels. Preflight should confirm the installed constraint and validate representative retained rows.

The producer and advanced receiver each require MONITORING_DEEP_SPANS_ENABLED=true to emit and accept ordinary INTERNAL spans. The receiver requires a valid unrevoked project key and the advanced ingestion path, and derives project identity from that key. The service-role database RPC applies quota and idempotent insertion. Backend observability reads also need MONITORING_OBSERVABILITY_ENABLED=true and verified owner access. Generic internal span names and approved error types protect text fields, but timestamps, service labels and relationships still reveal operational structure. Database names remain separately gated.

The migration is transactional, uses a five-second lock timeout and a 60-second statement timeout, and validates existing rows. Schedule according to measured table size and lock contention. Confirm the production project and migration ledger, retain the pre-change constraint definition and grants, and verify backup timestamp, PITR window, and restore to an isolated instance. Production backup and restore evidence remains unverified. A failed transaction leaves the old constraint in place. For application rollback, turn off deep producers then the deep receiver, turn off the new UI gate, and restore reviewed application revisions if needed. Keep the widened constraint and retained telemetry during application rollback. Restoring the older constraint requires a separately approved compatibility and preservation plan for generic INTERNAL rows and newly allowed operation labels.

### Production release sequence — authorization required

1. Supabase review. Match the confirmed Render target to the Supabase project. Run the read-only readiness and preflight SQL, confirm the two already-applied migrations in the catalog and ledger, inspect the pre-change constraint, relation size and ACLs, and record verified backup/PITR and an isolated restore. Test this candidate against representative staging data and obtain approval for the exact file. Apply only the approved new migration using the team's migration-ledger workflow. Compare the resulting constraint and confirm service-role and browser-role permissions.
2. Render. Capture the current revision and configuration for rollback. The previous inspection listed commit 2428d81489738b644b3d4ce39ea7ccb103d4e9b5 from December 5, with deployment completed December 6 local time. Confirm the current revision, then deploy the reviewed backend with deep ingest and observability gates off. Run check:monitoring-env and check:monitoring-schema, verify existing historical telemetry and app startup, and enable the approved receiver/read gates only after storage checks pass. Keep existing session, origin, key and Analytics configuration.
3. Vercel. Verify deployment identity and proxy target against the approved Render service. Build the reviewed revision with VITE_MONITORING_OBSERVABILITY_ENABLED=true only after backend reads are ready. Verify the deployment revision and authenticated owner navigation.
4. Connected application canary. Update only approved applications to the matching privacy preload, loaded before Express and database drivers. Use HTTP/JSON, the correct existing endpoint and project ingestion credentials. Start with one scoped test application and its required instrumentation, enable deep producer collection only after the receiver, and leave database names off unless approved. Expand only after canary receipts and counts reconcile.
5. Smoke test. Send controlled success, 500, slow, INTERNAL, DB and outbound dependency requests. Reconcile receipt counts and trace/span IDs with stored and retrieved evidence, check another owner is denied, verify historical data and all five interfaces in both themes, and check normal Analytics authentication, courses, Splunk and Linux Lab workflows. Exercise invalid keys, quotas and deliberate transport failures in staging. Monitor export warnings, HTTP 413/429/5xx, and runtime load before further producer rollouts.

Production SQL, deployments, restarts, flag changes and smoke traffic were not performed. Phase 2B has not started.

### Regression and acceptance results

| Check | Result |
| --- | --- |
| Phase 2A PostgreSQL rehearsal and exact candidate SQL | Passed. Four HTTP requests, 21 spans, two accepted batches on the final rerun, zero duplicate rows on replay. Generic INTERNAL insert was rejected before the migration, and missing-label or database-metadata variants were rejected after it. |
| Exporter resource identity, batching and scope handling | Passed. Reused same-resource identity, separated different service/environment groups, kept approved scopes, split at ten resources and 100 spans. |
| Privacy and injectable transport | Passed, 6 of 6. Same-byte 503 replay, explicit terminal 413, later partition delivery, canonical/download parity and privacy. |
| Diagnostics and observability backend | Passed, 8 of 8. Owner checks, bounded reads, safe projection, coverage and error grouping. |
| Shared backend | Initial run reported 159 passed, 1 failed, 2 cancelled and 1 skipped. The official HTTP exporter startup timeout passed on an isolated rerun. The advanced Splunk practice and telemetry timeout files passed all 17 cases on an isolated rerun. The environment-dependent installed-application port probe remained skipped. Local shared route/scheduler regression checks passed. Hosted Analytics smoke testing remains pending. |
| Backend syntax | Passed, 28 runtime files. |
| Frontend suite | 58 passed after the browser focus correction. Includes a component-render matrix for loading, empty, error, incomplete instrumentation and populated telemetry across all five interfaces. |
| Frontend build and lint | Passed after the browser focus correction, with existing large-bundle and lint warnings. |

The browser fixture exposed a focus defect. The nested Trace Detail component focused its heading before the panel captured the trigger. The dialog now owns the initial focus and restores the captured opener after close. Standalone trace detail retains its heading focus.

The disposable PostgreSQL migration and investigation regression suite passed all 17 tests after correcting Windows fixture cleanup. It verified 205 historical rows across five pages, transaction rollback, RLS and ACLs, project quota contention, duplicate charging, revocation races, bounded retention, and preservation of shared application data.

Chrome passed all 50 combinations of the five interfaces, five data states, and light/dark mode against a prebuilt fixture served on loopback. The trace dialog focused an internal control, closed with Escape, and restored the triggering button in both themes. The fixture is labeled synthetic. Real authorized telemetry was verified separately through the local receiver, storage and retrieval tests. Authenticated hosted browser smoke tests remain a release gate.

**Phase 2A status:** implementation and local acceptance passed for the available infrastructure. Real MySQL, MySQL2 against a real server, MariaDB and Redis integrations remain unverified. Production readiness remains gated by confirmed deployment and schema identity, verified backups/PITR and isolated restore evidence, explicit rollout approval, and the staged and hosted smoke tests above. No production telemetry, migrations, deployments or settings were changed during this continuation.

For current production evidence and the ordered approval gates, use the [Phase 2A administrator release checklist](to-monitor-phase2a-production-release.md) and [read-only release checks](../supabase/monitoring-phase2a-release-check.sql).


## Understandable observability

The monitoring workspace uses Simple View for plain-language observations and investigation actions, Engineering View for retained technical evidence and limits, and Learning View for contextual explanations. Findings describe the project, service when known, observed window, evidence, potential impact, coverage limits and a relevant next step. Missing evidence and recorded zero activity are different states. Related views preserve authorized project and available filter context.

Phase 2B starts with Log Explorer on isolated local branches. See the [Phase 2B developer experience report](to-monitor-phase2b-developer-experience.md) for the API, local migration and acceptance evidence. Pinned Phase 2A release refs are preserved.

Log Explorer, Service Map and Deployments passed local acceptance on 2026-12-14. None is released. See the [Phase 2B report](to-monitor-phase2b-report.md) and the [permanent observability rules](to-monitor-understandable-observability.md).
