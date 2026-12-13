# T.O. Monitor Phase 2A administrator release checklist

## 1. Pin the release and rollback revisions

- [ ] Render production is service `srv-d5edu2dactks73c5ghk0`, URL `https://to-backendapi-v1-kctb.onrender.com`. Save live deploy `dep-dca6e2kipgvc73a2bnlg` and commit `2428d81489738b644b3d4ce39ea7ccb103d4e9b5` as rollback evidence. Render tracks `main` and auto-deploy is on. Keep review work off the production branch until the authorized rollout.
- [ ] Supabase is `TO-project`, ref `crfcxiwyqlwpbkkwhyrw`, Frankfurt, PostgreSQL 17.6, Free plan. The local backend URL matches that ref. Render exposes environment key names only. Privately compare the effective Render `SUPABASE_URL` hostname with `crfcxiwyqlwpbkkwhyrw.supabase.co`. Record confirmation without capturing any keys or connection strings.
- [ ] Sign in to Vercel. Open the Monitoring project, follow the active Production deployment from its assigned production domain, and record the deployment ID, commit SHA, production branch and rollback deployment. Confirm the app repository and the `vercel.json` rewrite to the Render URL above. The production commit is unverified. The Vercel dashboard returned a sign-in page.
- [ ] Cut and review two immutable release commits on local release branches. Current local base HEADs are backend `2428d81489738b644b3d4ce39ea7ccb103d4e9b5` and frontend `69691e281d5b65c0ec61d66747ebe33241052dd9`. The implementation is still in the working trees. Record the resulting SHAs after reviewing staged diffs and running the existing suites from the exact commits. Exclude generated logs, disposable cluster data, dumps, secrets and unrelated working-tree changes.

### Release file inventory

| Area | Required candidate files |
| --- | --- |
| SQL | `supabase/migrations/20261213_monitoring_deep_spans.sql`. Run the separate read-only `supabase/monitoring-phase2a-release-check.sql` before and after. Existing universal and investigation migrations are prerequisites already represented in the live catalog. Reconcile their ledger or manual application record without executing either again. |
| Render runtime | `advanced-otlp-parser.cjs`, `database-insights.cjs`, `monitoring-api.cjs`, `monitoring-diagnostics.cjs`, `observability.cjs`, `routes/monitoring.js`, and the updated `scripts/checkBackend.js` and `scripts/checkMonitoringSchema.js`. Existing build and start commands are `npm install` and `node api/index.js`. |
| Vercel runtime | `src/components/MonitoringError.jsx`, changes under `src/lib/` for auth, database insights, history, diagnostics, observability, setup and trace exploration, `src/pages/ObservationExplorer.jsx` and its CSS, `src/pages/Performance.jsx` and its CSS, `src/pages/TraceExplorer.jsx`, `src/pages/Workspace.jsx`, and `public/monitoring-preload.cjs`. Preserve `vercel.json`, the existing project configuration and production domains. |
| Canary | Canonical `examples/monitoring-node/monitoring-preload.cjs` in the backend and its byte-identical frontend download. Use the tested runtime dependencies and the canary application's lockfile. |

## 2. Back up and prove recovery

Supabase confirmed the Free plan. The local rehearsal package has `postgres.exe`, `initdb.exe`, and `pg_ctl.exe`; it can host an isolated PostgreSQL 17 restore. Its bundled tools lack `pg_dump`, `pg_restore`, and `psql`. No copies were found on PATH or in the checked PostgreSQL/pgAdmin installation directories. The smallest addition is a trusted PostgreSQL 17 Windows binary bundle extracted to a private folder. Use its client executables and bundled DLLs. A second database server installation and Docker are unnecessary for the scoped rehearsal. [PostgreSQL binary archive](https://www.enterprisedb.com/download-postgresql-binaries) · [Supabase backups](https://supabase.com/docs/guides/platform/backups)

- [ ] In Supabase Connect, copy only the Session pooler hostname, port (5432), database name and database username. Download the project's CA from Database Settings. Use the database password at the tool's hidden prompt. Keep it out of commands, URIs, shell history, screenshots and chat. Use an encrypted, access-restricted folder outside either repo and outside shared sync folders. [Supabase TLS](https://supabase.com/docs/guides/database/psql)
- [ ] For the migration recovery scope, export all four Monitoring tables together in one consistent custom archive. Save the preflight output, including exact constraint, RPC and ACL evidence, alongside it. This scoped archive supports a Monitoring-table rehearsal. Full project recovery also needs other database schemas and data, roles, managed Auth/Storage dependencies, object contents and external configuration as applicable. If full-project recovery is required, arrange and prove that recovery separately before approval. The Free plan does not provide automatic backups or PITR. [Supabase backup and restore scope](https://supabase.com/docs/guides/platform/migrating-within-supabase/backup-restore)
- [ ] Start a fresh PostgreSQL 17 cluster bound to `127.0.0.1` on an unused port. Use a unique local password and no production environment file. Restore the archive with exit-on-error into that empty cluster. Compare the archive table list, aggregate counts, validated pre-migration constraint and project foreign keys. Counts can change on live production during ingest or retention. Preserve the dump timestamp and hash and record any comparison window. Restore ownership and grants are deliberately omitted from this portable drill, so compare production RLS and grants through the separate SQL snapshots. Apply and time the candidate only on the isolated restore, rerun the release checks once the expected test roles/functions are available, and record results privately. Keep a second encrypted copy.

### Windows command template for the scoped backup

Replace the path and host placeholders in a fresh PowerShell session. Both password prompts are interactive.

```powershell
$client = 'C:\private\postgres17\bin'
$vault = 'C:\private\encrypted-backups\phase2a'
$sourceHost = '<session pooler hostname from Supabase Connect>'
$sourceUser = 'postgres.crfcxiwyqlwpbkkwhyrw'
$env:PGSSLMODE = 'verify-full'
$env:PGSSLROOTCERT = Join-Path $vault 'supabase-ca.crt'
$dump = Join-Path $vault ('monitoring-' + [DateTime]::UtcNow.ToString('yyyyMMdd-HHmmss') + '.dump')
& "$client\pg_dump.exe" --version
& "$client\pg_dump.exe" -h $sourceHost -p 5432 -U $sourceUser -d postgres -W -Fc `
  --lock-wait-timeout=5s --strict-names -f $dump `
  -t public.monitoring_projects -t public.monitoring_project_keys `
  -t public.monitoring_spans -t public.monitoring_ingest_buckets
if ($LASTEXITCODE -ne 0) { throw 'Backup failed. Treat any partial archive as invalid.' }
& "$client\pg_restore.exe" --list $dump
if ($LASTEXITCODE -ne 0) { throw 'Archive cannot be read.' }
Get-FileHash -Algorithm SHA256 -LiteralPath $dump
Remove-Item Env:PGSSLMODE, Env:PGSSLROOTCERT
```

The following uses the already-present embedded server. Use a fresh directory and confirm port 55432 is free before starting. The restore destination is explicitly loopback. Run the scoped counts and constraint queries before stopping the cluster.

```powershell
$server = 'C:\ClientApps\JOINAPPTO\to-backendapi-v1\tools\monitoring-db-tests\node_modules\@embedded-postgres\windows-x64\native\bin'
$restoreData = Join-Path $vault ('restore-' + [guid]::NewGuid().ToString())
& "$server\initdb.exe" -D $restoreData -U postgres -A scram-sha-256 -W -E UTF8
if ($LASTEXITCODE -ne 0) { throw 'Local cluster setup failed.' }
& "$server\pg_ctl.exe" -D $restoreData -l (Join-Path $restoreData 'server.log') -o '-h 127.0.0.1 -p 55432' -w start
if ($LASTEXITCODE -ne 0) { throw 'Local cluster start failed.' }
$local = 'host=127.0.0.1 port=55432 user=postgres dbname=postgres sslmode=disable'
try {
  & "$client\pg_restore.exe" -d $local -W --no-owner --no-privileges --exit-on-error --single-transaction $dump
  if ($LASTEXITCODE -ne 0) { throw 'Isolated restore failed.' }
  & "$client\psql.exe" -X -W -d $local -v ON_ERROR_STOP=1 -c "select (select count(*) from public.monitoring_projects) as projects, (select count(*) from public.monitoring_project_keys) as keys, (select count(*) from public.monitoring_spans) as spans, (select count(*) from public.monitoring_ingest_buckets) as buckets; select convalidated, pg_get_constraintdef(oid) from pg_constraint where conrelid='public.monitoring_spans'::regclass and conname='monitoring_spans_dependency_check';"
  if ($LASTEXITCODE -ne 0) { throw 'Isolated validation failed.' }
  # Run this block only after comparing the restored baseline.
  $candidate = 'C:\ClientApps\JOINAPPTO\to-backendapi-v1\supabase\migrations\20261213_monitoring_deep_spans.sql'
  $clock = [System.Diagnostics.Stopwatch]::StartNew()
  & "$client\psql.exe" -X -W -d $local -v ON_ERROR_STOP=1 -f $candidate
  if ($LASTEXITCODE -ne 0) { throw 'Candidate failed on the isolated restore.' }
  $clock.Stop()
  "Isolated client elapsed time (includes password prompt): $($clock.Elapsed)"
  & "$client\psql.exe" -X -W -d $local -v ON_ERROR_STOP=1 -c "select convalidated, pg_get_constraintdef(oid) from pg_constraint where conrelid='public.monitoring_spans'::regclass and conname='monitoring_spans_dependency_check';"
  if ($LASTEXITCODE -ne 0) { throw 'Isolated post-migration validation failed.' }
} finally {
  & "$server\pg_ctl.exe" -D $restoreData -m fast -w stop
}
```

## 3. Approve and verify the migration

- [ ] Run [the read-only release checks](../supabase/monitoring-phase2a-release-check.sql) and save results. Require a validated old CHECK, zero false or unknown candidate verdicts, no problematic waiting locks, expected RLS and ACLs, and healthy indexes. The live old dependency CHECK permits HTTP and enumerated database spans. The candidate preserves these branches and adds the exact generic INTERNAL shape. `span_kind` is non-null. `IS NOT DISTINCT FROM` rejects a missing generic name. Generic rows must exclude HTTP and database metadata. The independent older name CHECK evaluates unknown for generic INTERNAL because the HTTP method is null. The new dependency CHECK provides the strict label guard. The receiver continues to reject malformed IDs/timestamps and strip unapproved data.
- [ ] Approve the precise file after verified recovery. Use a quiet window. The ALTER takes an ACCESS EXCLUSIVE lock and scans the heap. A read-only scan is a sizing proxy. Use the measured isolated rehearsal for the runbook estimate. On failure the transaction rolls back. Inspect the error and catalog before reattempting.
- [ ] Apply only the new candidate (SHA-256 `718d59bf72b5bf0ae8da9e3cf55a54d81c99fac591cd4f7c1de2317fa297c5bc`) with the approved ledger workflow for the confirmed target. Avoid migration commands that auto-apply a queue of pending files. Run the same read-only script immediately afterward. Expect a validated replacement with the generic branch and expanded labels, zero false or unknown verdicts, unchanged other constraints and function/ACL digests, unchanged RLS and policies, and eight valid/ready indexes. Save the new ledger record. No canary write is needed for this SQL check.

## 4. Roll out in order after approvals

1. Deploy the reviewed Render SHA with `MONITORING_DEEP_SPANS_ENABLED=false` and `MONITORING_OBSERVABILITY_ENABLED=false`. Preserve the verified existing values of `MONITORING_ADVANCED_TRACES_ENABLED` and `MONITORING_ADVANCED_TRACES_INGEST_ENABLED`, along with existing database-name collection, auth, origin, database, course, Splunk and Linux settings. Run `npm run check:monitoring-env` and `npm run check:monitoring-schema` in the deployed runtime. Confirm the rollback deploy, SHA and historical owner reads.
2. Activate the owner-scoped reporting gate `MONITORING_OBSERVABILITY_ENABLED=true` when backend verification passes. The advanced read gate must already permit the route. The deep receiver flag is **service-wide**. Some stock OTLP producers can emit INTERNAL spans even without the privacy preload. Enable `MONITORING_DEEP_SPANS_ENABLED=true` on Render only after verifying existing producers filter these spans or otherwise obtaining an approved isolation plan. If producer behavior is unknown, keep the production deep receiver off and rehearse on an isolated receiver. This release has no receiver-side per-project gate.
3. Build the exact reviewed Vercel SHA with `VITE_MONITORING_OBSERVABILITY_ENABLED=true` after backend reporting is ready. Verify the proxy and preview, then promote the verified deployment when approved. Keep the existing production domain mapping and auth configuration. Record the live deployment ID and SHA.
4. Update only one approved connected application. Use the matching privacy preload before Express and supported drivers, the existing project-specific key in the secret store, HTTP/JSON, the existing Render `/otlp/v1/traces` URL, and `MONITORING_DEEP_SPANS_ENABLED=true` only for that producer. Keep database identifier collection off for the canary unless separately approved. Avoid double preload/auto-registration. Preserve all other app connections.
5. If rollout regresses, stop deep collection at the canary producer then the receiver, turn off the reporting/UI gates or roll back the applications, and keep the widened SQL constraint in place. A constraint downgrade needs separate preservation and compatibility review for newly allowed rows.

## 5. Record production acceptance

Use a dedicated authorized canary project and two approved test identities. Bound the time range and record timestamps, receipt counts and trace/span identifiers privately. Generate controlled successful, slow and 500 requests, one ordinary INTERNAL operation, an actual supported database operation, and a safe outbound dependency. Confirm prior history still reads and reconcile the canary results to generated requests.

| Screen | Acceptance |
| --- | --- |
| Application Performance | Request totals, latency and 5xx reflect the chosen canary interval. |
| API & Endpoint Explorer | The normalized route shows the correct request count and investigation links. |
| Trace Explorer | The same trace and parent IDs connect the HTTP root, INTERNAL, database and dependency spans. Escape returns focus to the opener. |
| Database Explorer | The real driver operation appears. Physical counts exclude logical ODM evidence and expose incomplete attribution. |
| Error Explorer | Recorded 500 and dependency/error groups link to real spans, with approved error labels only. |

Check another owner cannot retrieve the project, trace, or observability report. Inspect approved payload fields for leaks of database names when disabled, queries, full URLs, tokens, headers, bodies, and exception messages or stacks. Exercise deliberate rejection and quota pressure in staging. Verify authenticated Analytics session and protected routes, course catalog and one entitled lesson, Splunk Lab catalog and a saved/read-only training search, and Linux Lab open/list with an approved test identity. An anonymous HTTP status probe only confirms route reachability and access boundaries.

## Read-only evidence captured December 13, 2026

- All 410 retained span rows passed the exact candidate predicate, with zero unknown verdicts. The span heap is 622,592 bytes and the total relation size is 2,080,768 bytes. The read-only predicate scan took 0.571 ms on this snapshot. No other relation locks were visible at inspection time. Expect a short validation once the lock is granted at this size. The scan is a proxy; DDL time, catalog work and lock contention were not measured. Record a timed isolated rehearsal and keep the five-second lock and 60-second statement limits.
- RLS is enabled on all four tables, with zero policies and no SELECT access for either browser role. The five checked Monitoring RPCs deny EXECUTE to anon and authenticated and allow service_role. All eight span indexes are valid and ready.
- The old dependency CHECK is present and validated. The Supabase migration ledger relation was absent in the connected database. Retain the existing project history and catalog evidence for the two prior migrations and record only the approved new migration through the team's chosen procedure.
- Production export, isolated restore of production data, Vercel revision, effective Render database hostname, release SHAs and authenticated smoke checks remain open. All production database checks in this review were read-only.

Five unauthenticated GET probes against Render returned HTTP 403 for session, course, Splunk catalog, Linux Lab status and Monitoring projects. They provide no authenticated service baseline.
