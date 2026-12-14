# Phase 2B.1 Log Explorer developer experience

> Codex's original 2B.1 record, kept for history. For the current state see the [Phase 2B report](to-monitor-phase2b-report.md).

Work lives on the two local dev/phase2b-log-explorer branches. The Phase 2A release refs and main revisions remain outside this work. The later administrator backend push was not imported into these branches.

## Local setup

Run the existing Monitoring base and ingestion migrations and 20261214_monitoring_logs.sql only on disposable PostgreSQL. Before and after the candidate, run supabase/monitoring-phase2b-logs-preflight.sql and verify the two new tables have RLS, browser roles cannot access them, and service_role alone can call the log RPCs. Add a monitoring_log_settings row for an authorized local monitoring_projects ID with ingestion_enabled=true as a database administrator.

The service flags are MONITORING_LOG_INGESTION_ENABLED, MONITORING_LOG_EXPLORER_ENABLED, MONITORING_LOG_RETENTION_ENABLED and MONITORING_LOG_FREE_TEXT_ENABLED. The Vite build switch is VITE_MONITORING_LOG_EXPLORER_ENABLED. All default off. Logs use separate ingestion limits, storage, retention, and read authorization from spans. Existing trace-only customers need no change.

Use examples/monitoring-node/monitoring-logs.cjs with the matching OpenTelemetry dependencies from the example workspace. Create a monitor with the approved /otlp/v1/logs URL, an existing scoped ingestion key, service, environment and optional semver version. Keep the key in the application's secret configuration. Initialize OpenTelemetry trace context before instrumented work. Call monitor.emit({ eventCode: 'worker.started', level: 'info' }) to record a structured event. Call flush and shutdown before stopping a short-lived producer.

For Pino, pass hooks: { logMethod: pinoHook(monitor) } at logger construction. For Winston, add winstonTransport(require('winston-transport'), monitor) to the existing logger's transports. Both adapters mirror opted-in structured events with eventCode; keep existing logger outputs and avoid globally hooking console. Records outside a trace remain searchable.

## Storage and privacy

POST /otlp/v1/logs accepts uncompressed OTLP HTTP/JSON. The receiver validates fixed fields, resolves an unrevoked project key transactionally, and enforces a separate request budget. The project ID is never taken from a payload. GET /api/monitoring/projects/:id/logs rechecks ownership in the query RPC and scopes a signed cursor to the owner, project, time bounds and filters. Read endpoints return only projected data.

The default is event-code-only. Approved exact literal messages require producer opt-in, receiver opt-in, project opt-in, and project message_allowlist membership. The producer and receiver drop recognized sensitive patterns before export and persistence. Credentials, contact details and private identifiers must stay out of service and event identifiers. Reserved metadata still reveals operational structure. Logs and spans correlate only by validated IDs within the selected project.

The initial bounds are 256 KiB per uncompressed batch, 100 records, 60 log requests per minute per IP, 600 submitted records per project per minute, and 30,000 rows or 16 MiB of serialized row data per project. The byte cap excludes physical storage overhead. Retention is 1–7 days from receipt with up to 2,000 deletions per prune. Expired rows are filtered before physical cleanup. The retained delivery identity deduplicates retry copies. Identical events without distinct producer IDs or nanosecond times can collapse. The SDK's finite memory buffer has no persistent delivery guarantee.

## Interface and checks

Log Explorer builds on the existing workspace, scope selectors, retained trace side panel and monitoring diagnostics. It offers historical search, UTC buckets, stable paging, manual refresh and optional bounded polling. Simple View explains the evidence and next investigation. Engineering View exposes the retained identifiers and timing. Learning View expands examples through the reusable MonitoringGlossary component. A single time bucket stays compact and UI fixtures are labeled synthetic.

Run node --test tools/monitoring-db-tests/logs.test.cjs in the backend, npm test in the frontend, and npm run build before acceptance. The database fixture's ingestion and search RPCs execute against real disposable PostgreSQL; its project and authentication setup uses local fixtures. Browser UI fixtures never represent hosted production records.

For rollout review, keep the candidate migration separate, verify backup and recovery, and retain all feature flags off until explicit approval. Disable producer then ingestion before rollback. Leave stored logs in place unless the administrator approves a separate retention or removal procedure.

## Verification and fixes

- Local PostgreSQL and real OTLP/HTTP JSON passed: Winston and the OpenTelemetry SDK produced three persisted records, including a log linked to an active trace and two events without trace context. Project opt-in, credential revocation, same-batch retry deduplication, minute quota, literal-message policy, owner isolation, quoted search, cursor scope, and bounded expiration were exercised.
- The installed tracer exports TracerProvider. Its installed batch log processor takes an options object with exporter. The production-shaped JSON probe confirmed the selected HTTP exporter emits resourceLogs compatible with the receiver.
- Optional span IDs require an explicit NULL branch in the database CHECK. A background record originally caused a transactional batch rejection. The exact fixed migration passed the disposable PostgreSQL integration.
- Full frontend parallel verification and the first Chrome run hit Windows memory/page-file limits. A subsequent disk-full condition prevented a database test from starting. Only generated disposable log clusters and test browser profiles were cleared. The isolated backend test passed after the cleanup.
- The first local Edge browser run passed all 30 view/theme/state interactions and restored panel focus. Screenshot inspection found that the fixture itself had omitted the application's dark theme stylesheet. The fixture now imports it and asserts that computed light and dark surfaces differ before claiming a dark-mode pass.
- Pino's adapter is included with the supported hook shape; a real Pino installation was not used in the PostgreSQL rehearsal. The live producer path verified there was Winston and the OpenTelemetry Logs SDK.
