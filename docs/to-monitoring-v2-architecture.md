# T.O. Monitoring V2 architecture

## Audit and baseline

Inspected the active React workspace, routing, authentication client, project/status stores, trace normalization and forest reconstruction, database insights, shared Express management/ingestion routers, session middleware, PostgreSQL migrations, Supabase admin client, existing test fixtures, and isolated Linux runner configuration. This is a source audit, not certification of deployed infrastructure.

The frontend is `../to-monitoring`, hosted on Vercel; `/workspace` is protected by the existing T.O. Analytics session. It uses React, Lucide, Recharts, Poppins and the existing purple brand. The backend is the existing Render Node service. `routes/monitoring.js` mounts `monitoring-api.cjs` behind session, origin and rate-limit middleware. Supabase service-role access stays on the server. Owner identity comes from verified claims. OTLP ingestion uses hashed, revocable project keys and existing transactional RPCs. Analytics, Splunk training and Linux runner are separate concerns; no customer data is copied into training.

Active storage is `monitoring_projects`, `monitoring_project_keys`, `monitoring_spans`, `monitoring_ingest_buckets`. Older `to_monitor_*` examples and `routes/monitoring-routes.mjs` are not reused: creating another endpoint family or storage system would duplicate the active implementation. Earlier source comments claiming production has no tables are stale: the previous read-only check found the advanced schema but no `db_namespace`. No production checks or mutations were performed for this milestone.

## Existing implementation

Project registration, key metadata/revocation, safe HTTP server ingestion, seven-day retention, advanced HTTP/database CLIENT storage, trace IDs/parents, forest/waterfall, educational glossary and optional database insights exist. Driver support varies; implementation is not proof of live-driver verification. Logs/metrics ingestion returns 501. No independent uptime or heartbeat mechanism exists. Team authorization is not established. Several navigation entries were previews. The existing overview was primarily onboarding; trace filtering used only 100 returned server spans.

## Added foundation

`monitoring-search.cjs` validates parameters and signs expiring pagination cursors. Existing management routes add `/projects/:id/search` and `/projects/:id/performance`; ownership is checked before RPC and again inside the database function. `monitoring_investigate_v1` reads existing spans; it adds no telemetry table. Search orders by `(started_at DESC,id DESC)`, reads at most 101 rows per page, and returns a cursor. Complete-interval SQL aggregates produce request counts, average, P50/P95/P99, HTTP result counts, endpoint groups and chart buckets. Search is filtered in PostgreSQL, not in a downloaded latest batch.

Frontend `investigation.js` keeps a frozen query interval across cursor requests, aborts obsolete requests and ignores stale responses. `Performance.jsx` supports performance, endpoint and historical trace modes through shared application/filter state. Displayed result pages are replaced, limiting browser memory. Complete aggregates remain separate from current-page data. Trace detail follows up to ten pages (1,000 spans), preserving explicit partial-result disclosure. The legacy `/spans` API remains compatible.

## Accuracy and security boundaries

Counts are recorded spans, not measured total traffic. No telemetry means unknown availability, not offline. HTTP 4xx and 5xx remain distinct. Empty aggregates have null latency/rate, not zero. Comparison is descriptive and needs 100 samples in both windows before showing a percentage conclusion. No cause or deployment impact is inferred. Heartbeat, uptime, alerts, logs and unsupported capabilities are explicitly unavailable/planned.

The new migration requires the dependency schema from 20261126; universal metadata columns from 20261201 are optional. No new arbitrary attributes or sensitive payloads are collected. All existing RLS, retention, ingestion quotas, origin/session protections and revocation semantics remain in force. The read RPC is SECURITY INVOKER with an empty search path; EXECUTE is revoked from inherited grantees and granted to service_role only. Supabase browser roles cannot call it. Cursors are scoped to owner, project, filters, limit and time bounds and expire after 15 minutes. SQL is parameterized; no user SQL fragments are interpolated.

## Scale limits

PostgreSQL computes exact full-window percentiles without downloading all rows to Node. Large selected intervals can still be expensive: a 10-second SQL timeout and 12-second request deadline bound the operation. Added project/time, service/time and endpoint/time indexes need staging EXPLAIN validation with representative volume. Endpoint groups return the top 100 by volume and disclose the total group count. No aggregate cache or rollup table was added without measurements. Function-level timeout effectiveness must be verified through the deployed PostgreSQL/PostgREST stack; request abortion alone is not proof of database query cancellation. Historical chart gaps are unobserved buckets, not proven zero traffic. Existing frontend bundle size remains large. No additional storage service is introduced.
