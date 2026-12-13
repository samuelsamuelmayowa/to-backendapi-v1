# Phase 2A log ingestion plan

Status: design only; no log receiver, storage or production activation is claimed.

## Collection and correlation

Add authenticated OTLP HTTP/JSON `/otlp/v1/logs` separately from traces. Accept bounded batches and only approved severity, UTC timestamp, service, deployment environment/version, safe event code and validated trace/span identifiers. Derive the project from the hashed ingestion key; never trust a payload project identifier. Preserve no-records and ingestion failure as distinct states. A successful empty batch must report zero stored records.

Provide Pino and Winston adapters that extract active OpenTelemetry context and emit the same allowlisted schema. Instrumentation must initialize before application imports. Logs without active context remain uncorrelated; shared timestamps or a guessed endpoint must never manufacture a trace relationship. Existing span exceptions remain span evidence and do not become logs.

## Privacy and permissions

Default body/message storage off. Use safe event codes and approved error classes first. If sanitized messages are later authorized, enforce byte limits, redact before export and again at ingestion, and reject secrets, authorization/cookie headers, credentials, query parameters, personal identifiers, SQL literals, request/response bodies and connection strings. Do not persist raw exception stacks by default. Collection/database metadata remains explicit opt-in.

Separate ingestion, read and retention capabilities. Owner authorization must precede each query. Browser roles receive no direct table or RPC execution access; backend service-role access still validates project ownership. Rate-limit by project/key with bounded bytes, counts and concurrent requests. Avoid exposing raw discarded payloads in receiver diagnostics.

## Storage and retention proposal

Create a separate `monitoring_logs` table only through a reviewed future migration. Proposed fields: id, project_id, received_at, occurred_at, service_name, environment, service_version, severity, event_code, error_type, trace_id, span_id and optional approved sanitized message. Enable RLS with no browser policies; grant only the required backend privileges. Validate identifier shapes, severities and lengths. Index project+occurred_at+id, and project+trace_id for actual correlation. Retention proposal: seven days, bounded batch deletion scoped only to the logs table. Confirm capacity and backup implications before activation.

Initial limits proposed for staging: 100 records or 256 KiB per batch, 2 KiB maximum approved sanitized message, 600 records per minute and 100 MiB retained per project. These are design proposals requiring load/cost validation, not existing entitlements. Apply a separate log budget so log floods cannot exhaust trace ingestion. Return explicit 413/429 responses and safe dropped-record counters; define whether a batch is atomic before implementation.

## Search and interface

Add owner-authenticated cursor search by application, range, environment, service, severity, event code and exact trace ID. Use stable timestamp/id cursors and strict query timeouts. Introduce message search only after the privacy policy and index cost are approved. Return coverage/truncation metadata and explicit storage/authentication failures. A future Log Explorer must have separate loading, empty, no-results, partial and unavailable states, plus links to actual retained trace evidence. Never populate it from HTTP spans.

## Acceptance gates

Run controlled Pino, Winston and OTLP producers against isolated storage; verify redaction before export, malformed/big-batch rejection, key rotation, owner isolation, cursor stability, retention boundaries, dropped-record counters, trace correlation, missing context and unavailable storage. Then rehearse backup/restore and obtain approval for the exact migration, deployment and per-project activation. No production fault injection or unrelated Analytics service changes are required.

Future T.O. Splunk Studio integration should consume a separate authenticated export adapter with explicit project authorization, destination allowlisting, retention ownership and retry/backpressure limits. Keep its credentials server-side and its failure isolated from ingestion. Do not change existing Splunk Lab endpoints, accounts or datasets as part of this phase.
