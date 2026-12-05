# T.O. Monitoring V2 database migrations

No production migration was applied.

## Dependency order

1. `supabase/migrations/20261124_monitoring_v1.sql`: existing base tables, RLS and restricted grants.
2. `20261125_monitoring_ingestion.sql`: existing transactional ingestion and retention RPCs.
3. `20261126_monitoring_dependencies.sql`: advanced tracing fields and ingestion RPC.
4. `20261201_monitoring_universal.sql`: optional universal database metadata, required for complete universal database features. Earlier read-only diagnostics found this schema absent in the configured database. Existing trace-read compatibility fix tolerates its missing optional fields.
5. `20261206_monitoring_investigation.sql`: NEW additive investigation indexes and restricted read function. Does not depend on universal metadata and does not change ingestion.

Review live schema before choosing migrations. Do not blindly reapply non-idempotent historical migrations. Use `scripts/checkMonitoringSchema.js` and the existing read-only preflight SQL; the checker now uses GET with zero rows because HEAD errors can lose undefined-column details. Column existence is not proof that the corresponding RPC body or privileges are current.

## New objects

`monitoring_spans_search_idx` on project/start/id; `monitoring_spans_service_search_idx` on project/service/start/id; `monitoring_spans_endpoint_search_idx` on project/route/method/start/id restricted to SERVER spans. New function `monitoring_investigate_v1(uuid,text,jsonb,integer,jsonb,text)` has a 10s statement timeout and SECURITY INVOKER. It validates owner membership, time/limit bounds and projects an explicit field allowlist. Inherited EXECUTE grants on this new function are stripped; service_role receives EXECUTE. Existing table RLS and table grants are reused.

The migration is transactional, has a 5s lock timeout and 60s migration statement timeout, and performs no deletes, updates or retention changes. Standard index creation can block ingestion on large tables; measure on staging and schedule appropriately. For large production tables, prepare a separately reviewed concurrent-index rollout outside the migration transaction rather than blindly increasing timeouts.

## Verification

`node --test tools/monitoring-db-tests/investigation.test.cjs` creates a fresh localhost PostgreSQL cluster, applies base/ingestion/dependency/new migrations, seeds 205 test records plus another owner's canary, follows five pages with timestamp ties, verifies aggregate counts/P50/P95, owner denial, empty null metrics, and denies EXECUTE to anon/authenticated/custom default-grant roles. It never loads .env or accepts a remote database URL. This passed in this session. It models Supabase roles; it is not a complete hosted Supabase stack or production performance test.

## Rollback

Rollback application code first if necessary; legacy APIs do not use the new function/indexes. Leave additive database objects in place during initial rollback to avoid unnecessary locks. Removing the function and three indexes is a separate reviewed operation. Do not drop tables, reset accounts, or delete telemetry.
