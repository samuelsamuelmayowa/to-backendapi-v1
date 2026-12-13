# T.O. Monitoring V2 API reference

Existing base: `/api/monitoring`. Existing verified session required; the frontend reuses `authRequest`. No frontend service-role key. All project routes perform ownership checks. Existing management limit: 120 requests/minute. Responses use no-store. Existing `/projects`, keys, status, `/spans` and `/database-insights` contracts remain.

## GET /projects/:id/search

Returns `{spans,next_cursor,window,coverage}`. Default 50 rows, maximum 100; stable descending start time then UUID. Span projection contains existing sanitized advanced fields, never arbitrary attributes or ingestion hashes. Trace ID search includes all stored kinds within this project; default search includes SERVER spans.

Parameters (scalar strings only): `range` = 15m/1h/24h/7d (default 24h), `start` and `end` ISO timestamps, exact `service`, exact normalized `endpoint`, `method`, `status` = 2xx/3xx/4xx/5xx/error/unknown, `environment` = development/staging/production/test, `min_duration` milliseconds 0..86400000, lowercase nonzero 32-character `trace_id`, lowercase nonzero 16-character `span_id`, `limit` 1..100, and opaque `cursor`.

Use the returned `window.start/end` and identical filters/limit for subsequent pages; append `cursor`. Cursors expire in 15 minutes. They cannot be reused for another owner, project, filter or limit. Do not decode cursors in clients. End is exclusive, start inclusive; interval must be positive, at most seven days, inside retention (one-minute clock tolerance), and not more than five minutes into the future. New arrivals with older start times can change results; this is a fixed time boundary, not a database snapshot.

## GET /projects/:id/performance

Same filter validation; cursor is unnecessary. Always aggregates eligible SERVER spans across the complete selected interval, independent of search pages. Returns `summary`, `endpoints`, `endpoint_count`, `trends`, `next_cursor:null`, `window`, `coverage`.

Summary: requests, requests_per_minute, average_ms, p50_ms, p95_ms, p99_ms, maximum_ms, successful (HTTP 2xx/3xx), client_errors (4xx), server_errors (5xx), unknown_status, flagged_errors, server_error_rate. Rate denominator includes all recorded requests; unknown status count is disclosed. Empty latency/error-rate values are null. Percentiles use PostgreSQL continuous interpolation.

Endpoints group by service/method/normalized route. They return count, mean/P95/P99/max duration, 5xx count, last_seen_at. Only top 100 by request count are returned; endpoint_count discloses omitted groups. Filter a specific normalized endpoint on the server to investigate one group. Trends return at most approximately 61 interval buckets: timestamp, requests, average_ms, p95_ms and server_errors. Missing buckets represent no stored observations.

## Errors and limits

400 invalid filters/cursor/time window; 401 no verified session; 403 origin/session protections; 404 unauthorized or missing project; 429 management rate limit; 503 missing migration or storage failure (provider details are hidden). SQL deadline 10 seconds, server RPC abort deadline 12 seconds. Oversized/multiple-valued/unrecognized parameters are rejected. No user-controlled SQL is constructed.

## UI behavior

Storage failures retain HTTP 503 and `error`, with additive `code`, `action`, and `retryable` fields. Codes distinguish `monitoring_migration_required` (SQL undefined table/column/function), `monitoring_schema_mismatch` (PostgREST schema/cache resolution), `monitoring_storage_permission_denied`, `monitoring_storage_authentication_failed`, `monitoring_database_unavailable`, `monitoring_query_timeout`, and `monitoring_api_unavailable`. Schema-cache errors do not alone prove a migration is missing. Only transient failures include `Retry-After: 30`. Provider SQL/messages/details/hints are not exposed. This does not change user authorization status codes or successful response schemas. See `to-monitor-engineering-roadmap.md` for current readiness evidence and rollout gates.

Filters persist between performance, endpoints and historical trace sections within the signed-in workspace instance. Refresh generates a new interval. Auto-refresh pauses while the document is hidden. Comparison fetches the previous equal interval only for 15m/1h/24h; 7d comparison is unavailable under seven-day retention. Trace investigation independently reads available project spans across retention, up to 1,000; the partial flag remains explicit. Legacy trace store and `/spans` remain available to existing consumers.
