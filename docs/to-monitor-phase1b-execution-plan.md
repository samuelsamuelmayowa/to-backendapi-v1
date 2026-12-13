# Phase 1B administrator review and execution plan

Date: 2026-12-08. Status: review preparation only. No production migration, schema-cache reload, deployment, backup restore, production test-project creation, or live telemetry injection is authorized or performed by this plan.

## Verified evidence and boundaries

The read-only capability checker reached the Supabase project configured in the local backend. Projects, keys, base spans, quota table, and advanced span columns are accessible. Universal metadata is missing and the investigation RPC is unresolved through PostgREST. Configuration hostname fingerprint (SHA-256, first 12 hex characters): `c24dd637ee46`. This is an identifier for privately comparing configuration, not confirmation that the target is production. No direct PostgreSQL connection or Render/Vercel/Supabase management API credentials are available in that backend configuration. Account `DATABASE_URL` is not a monitoring PostgreSQL connection and must not be repurposed.

Individual zero-row column probes separately returned SQLSTATE `42703` for each of `db_namespace`, `db_collection`, `db_layer`, and `operation_status`: all four are absent in that configured target. The function body, old constraint definitions and permissions still need catalog verification before choosing production DDL.

The Supabase/Render dashboards require sign-in; Vercel redirects to login, and its installed CLI has no existing credentials. Private deployment, migration-ledger, catalog and backup records are unavailable. There is no verified production backup/PITR recovery point yet. Approval for changes must wait for that evidence.

Public reads: backend `/api/monitoring/projects` and the same route through the frontend proxy both return HTTP 401 without a session. The Vercel homepage and main JavaScript load with HTTP 200. Its main asset `/assets/index-CPxxFXps.js` includes the investigation and theme-switch features but lacks `monitoring_schema_mismatch`, which is included in the new local diagnostic client. Asset SHA-256: `40c41417dc88ecb3a4cba0a11a82ee41cdc876f2612db2e34e486b4610e0dace`. This proves a capability/version gap in the public frontend artifact, not an exact deployment commit. Authentication rejection alone cannot identify the backend revision or prove storage health.

## Read-only SQL for the administrator

Run the complete existing file `supabase/monitoring-phase1b-readiness.sql` in the intended project's SQL Editor. It begins a READ ONLY transaction, applies local query/lock time limits, and ends with ROLLBACK. It selects only catalog/permission/migration metadata, not customer telemetry or credentials. The existing `supabase/monitoring-preflight.sql` remains available for the earlier baseline audit.

The new pack reports:

- Tables, RLS flags, estimated row counts and total relation sizes.
- All span columns and explicit required/universal-column presence.
- Exact function signatures, parameter names/defaults, result types, SECURITY DEFINER/INVOKER settings, owners, configuration and definitions.
- Other overloads that could conflict with PostgREST resolution.
- Effective EXECUTE privileges, inherited/custom/public ACL entries, table and column grants, and RLS policies.
- Span constraints and validation, index definitions/validity and required index names.
- Matching migration version/name records when `supabase_migrations.schema_migrations` exists, emitted as SQL notices. If the ledger is absent or empty, inspect deployment records and actual catalog definitions; manual SQL-editor migrations may not be recorded there.

SQL results cannot establish the Supabase project reference or backups by themselves. Privately compare the dashboard project reference against Render's `SUPABASE_URL`, compare Render/local hostname fingerprints if helpful, and record the actual deployed backend source revision. Do not paste secret values into the report. A service-role REST key is not a PostgreSQL SQL-editor/DDL credential.

## Backup and recovery gate — not verified

Before requesting production execution approval, the administrator must record:

1. Confirmed production project reference and backup/recovery owner.
2. Last successful backup/PITR recovery point in UTC, retention and recovery coverage for the monitoring tables/functions and shared database.
3. The accessible, documented restore procedure and a recent restore rehearsal or equivalent evidence accepted by the administrator. A backup feature advertised by a plan is not proof of a recoverable backup.
4. Saved pre-change function definitions/owners/ACLs, constraints, indexes, and migration ledger output in an administrator-controlled location.
5. Expected recovery time/data-loss window and a maintenance/incident contact. A full shared-project restore affects unrelated Analytics data and must never run automatically.

No backup is created or restored in this phase. No request to approve production SQL is made while this gate remains unverified.

## Decision tree before choosing SQL

- If all four universal columns are absent and the dependency constraints/RPC match `20261126_monitoring_dependencies.sql`, the existing universal migration is the candidate. If some columns already exist, stop: do not replay it, skip conflicting lines, or generate a duplicate without a precise drift review.
- If `monitoring_investigate_v1(uuid,text,jsonb,integer,jsonb,text)` and its three indexes are absent, the existing investigation migration is the candidate, after its prerequisites are verified. If only some objects exist, stop and compare definitions; the migration is not idempotent.
- If that function exists, inspect its exact named parameters `p_project_id`, `p_owner_user_id`, `p_filters`, `p_limit`, `p_cursor`, `p_mode`, JSONB return type, overloads, grants, exposed schema and backend target. A PostgREST resolution error alone is not proof of missing DDL.
- Only if catalog definitions/grants are correct but PostgREST still cannot resolve them, request separate approval for the exact schema-cache reload below. It is not part of the read-only audit and cannot create missing objects.

```sql
-- REVIEW ONLY. Execute only after explicit approval in the confirmed project.
NOTIFY pgrst, 'reload schema';
```

## Exact migration files for review

These existing files are unchanged. No duplicate migration or replacement schema is proposed. Prefer the existing reviewed deployment process. Record the approved files/checksums in the change record; byte hashes may differ after Git line-ending conversion, so canonical LF hashes are also supplied.

| Order | Filename | SHA-256 of reviewed local bytes | SHA-256 with CRLF normalized to LF |
| --- | --- | --- | --- |
| 1, if required | `supabase/migrations/20261201_monitoring_universal.sql` | `bb2f186a93ef7556a3fe590ccf659891f3650fd2509118f9e8bb11ec3fa3b0cc` | `05c577df077d5302e5af22d3b8aaf7759a11c140d186b11042a6b3dff55bbac3` |
| 2, if required | `supabase/migrations/20261206_monitoring_investigation.sql` | `c6b3d9d134cac70667c90f9a6f18185cdbd6808e6e265aa035f210f46e8cde14` | same |

### Universal metadata: 20261201_monitoring_universal.sql

Purpose: preserve universal database operation metadata and support logical ORM operations using the existing ingestion architecture.

Affected table: `public.monitoring_spans`. Adds nullable `db_namespace`, `db_collection`, `db_layer`, and `operation_status` with bounded checks. Replaces the existing `monitoring_spans_kind_check` to allow SERVER/CLIENT/INTERNAL, and `monitoring_spans_dependency_check` to support logical/physical database operations and MariaDB alongside existing systems. It does not drop a table or delete telemetry.

Function modified: `public.monitoring_ingest_spans_v2(text,jsonb)` via CREATE OR REPLACE; signature is unchanged. The RPC retains key-derived project scope, revocation locking, per-project serialization, quota accounting, duplicate protection and transactional failure behavior. It additionally writes the nullable metadata columns.

Permissions: run as the existing approved migration/table/function owner (or administrator with those DDL rights). Precondition: the v2 function already exists with the approved owner and backend-only EXECUTE ACL. CREATE OR REPLACE preserves its existing owner/grants; this file does not repair bad ACLs or grant browser roles access. The `service_role` must retain approved schema/table access and RPC EXECUTE; no new public/browser grant is required.

Dependencies: verified `20261124_monitoring_v1.sql`, `20261125_monitoring_ingestion.sql`, and `20261126_monitoring_dependencies.sql` catalog definitions and grants. Do not replay these base migrations merely because the new features fail.

Risks: ALTER TABLE acquires strong locks; CHECK constraint validation may scan existing data. Lock timeout is 5 seconds. The file has no explicit migration statement timeout, so the approved runner must enforce a bounded session statement timeout (for example 60 seconds, based on staging measurements) without changing unrelated defaults. Existing incompatible rows/constraints or partially installed columns must stop the rollout. Replacing the shared v2 RPC affects all advanced-ingestion projects and requires a controlled smoke test.

Recovery: the file is transactional. On failure, confirm rollback/catalog state and stop; do not blindly retry. On post-commit application regression, revert the affected application release first and retain additive columns. Restore the saved prior v2 function body only as a separately reviewed change if needed. Do not remove columns containing telemetry or tighten constraints against already collected INTERNAL/new-system spans without a data compatibility review.

### Historical investigation: 20261206_monitoring_investigation.sql

Purpose: enable historical search and full-window performance analytics for the existing three screens.

Affected table: `public.monitoring_spans` gains three ordinary indexes only:

- `monitoring_spans_search_idx(project_id, started_at DESC, id DESC)`.
- `monitoring_spans_service_search_idx(project_id, service_name, started_at DESC, id DESC)`.
- `monitoring_spans_endpoint_search_idx(project_id, http_route, http_method, started_at DESC, id DESC)` restricted to SERVER spans.

Function added: `public.monitoring_investigate_v1(uuid,text,jsonb,integer,jsonb,text) RETURNS jsonb`. Named parameters and defaults must match the backend. SECURITY INVOKER, empty search path, configured function statement timeout 10 seconds. The function independently checks project ownership and returns bounded search pages or full-window HTTP metrics/endpoints/trends. It does not modify ingestion or add a telemetry table.

Permissions: approved administrator must create indexes on the existing table, create the function, remove inherited/default EXECUTE grants from that new function and grant only the existing `service_role` EXECUTE. Keep RLS enabled and all browser roles denied; no unrelated schema/default privilege changes are needed.

Dependencies: base/ingestion/dependency migrations through `20261126`, exact advanced column names, and existing service-role table grants. The universal migration is not required for this function. Therefore an approved minimal HTTP-investigation repair can omit universal metadata if that change is deliberately deferred.

Risks: non-concurrent CREATE INDEX blocks writes and can exceed the 60-second migration statement timeout on a large span table. Lock timeout is 5 seconds. Use preflight relation sizes and representative staging plans to choose a maintenance window; if ordinary index builds are unsuitable, stop and design a separately reviewed concurrent-index process outside this transaction. Do not silently edit or partially execute this file. Full-window percentile queries still require hosted performance/timeout validation; a function setting alone does not prove deployed query cancellation behavior.

Recovery: transactional failure should leave no new objects. On later regression, roll back frontend/backend releases first and leave additive objects in place. Removing this function or indexes is a separately approved operation. Never drop monitoring tables, revoke unrelated permissions, reset keys, or delete telemetry as rollback.

## Execution sequence after all gates and explicit approval

1. Record target project, backup/recovery evidence, exact preflight output, migration/deployment revisions and approved SQL file hashes.
2. Rehearse the same files in an authorized staging project. Local PostgreSQL tests model roles and RPCs; they do not replace hosted PostgREST checks.
3. Obtain explicit administrator approval identifying target, selected files/order, lock window, timeout policy and recovery owner. Approval for read-only checks is not approval for this step. Cache reload and Render/Vercel deployments require separately stated authorization if not included in the approval.
4. Apply only the approved missing file(s), one transaction at a time, using the existing deployment process. Stop immediately on an unexpected error. Do not start the next file while a migration is failed/aborted or catalog state is unclear.
5. After each file, rerun the read-only SQL pack and `node scripts/checkMonitoringSchema.js` in Render Shell; verify exact columns/functions/parameter names, constraint validity, index validity, RLS and ACLs. Capture outputs without secrets. Inspect data-preservation evidence; ongoing ingestion and existing retention may change live counts, so count differences alone do not prove migration data loss.
6. If necessary and separately approved, reload the schema cache, then retry the read-only RPC probe. A correct PostgreSQL catalog plus a successful PostgREST probe is required.
7. Verify deployed backend compatibility. If needed and authorized, deploy the reviewed existing Render backend with unchanged project/key/session settings; verify origins, auth/CSRF and monitoring routes plus unrelated service smoke tests. Preserve JWT_SECRET continuity for cursors. Do not enable unrelated collection capabilities.
8. If authorized, deploy the reviewed Vercel frontend against that backend. Verify new diagnostic handling is present and the expected revision is running; do not use a homepage HTTP 200 as storage acceptance.
9. Run the controlled real-telemetry acceptance below, then verify the three interfaces in an authenticated browser. Phase 1 stays incomplete until all succeed in the intended live environment.

## Controlled real-telemetry acceptance after approval

Use an explicitly designated test project/service (`phase1b-http-test`), `test` environment, separately scoped ingestion key, and an authorized test app. Label it clearly and exclude it from customer analytics. Never send manually invented span JSON and call that an end-to-end instrumentation test.

Use actual OpenTelemetry instrumentation with three loopback test routes: `/ok` returns 200, `/failure` deliberately returns 500, and `/slow` responds after a controlled 250 ms delay. Keep failures and delay confined to that test application. Verify authenticated OTLP delivery, actual persisted spans, status/duration/trace/span fields, and scoped historical metrics/search after export. Verify environment/endpoint/service filters and a second owner's denial, using legitimate sessions only. Do not forge production JWTs from local secrets.

Expected evidence: three captured SERVER spans for the isolated run (two successes, one 500), matching request counts, the slow endpoint's measured duration at least approximately the controlled delay, valid trace/span IDs, and historical trace lookup. Exact elapsed duration is measured, not asserted equal to 250 ms. Sampling and exporter gaps must be explained, never filled with fabricated metrics. Verify retained pre-change data, key revocation behavior and no cross-project rows; leave controlled records to normal retention unless separate cleanup is approved.

Application Performance must load the real historical summary, API & Endpoint Explorer must load observed endpoint counts/latencies/errors, and Trace Explorer must open recorded trace evidence. Test no-match and no-telemetry states separately. Test permission/storage/API failures in isolated fixtures or staging fault injection; do not disrupt production storage to demonstrate an error screen.

The local rehearsal file runs with `node --test tools/monitoring-db-tests/phase1b.test.cjs`. It applies the real five-file migration chain in a fresh localhost database, checks existing-row/ingestion-ACL preservation, validates the new read-only pack with/without a migration ledger, uses the real safe OTel exporter/HTTP receiver and PostgreSQL ingestion/investigation RPCs, and verifies the 200/500/slow scenario and owner/environment filters. Management projections use the existing fixture adapter, so this is not hosted Supabase or browser acceptance. No production URL or credential can be passed to that test. Execution results belong in the engineering report; presence of the test file alone does not establish a pass.

## Current approval status

**Production execution is not approved and is not requested yet:** correct-project/catalog and backup/recovery evidence remain unavailable. The exact candidate files are ready for review. Once those prerequisites are verified, request approval for the specific required migration(s), then separately confirm any cache reload and deployments. Phase 1 is incomplete; Phase 2 and additional planned features remain inactive.
