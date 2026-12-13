# T.O. Monitoring V2 deployment guide

This delivery is local source code. No production deployment, migration, secret update, account reset or telemetry deletion has been performed. Explicit approval is required for production activation.

## Review and isolated validation

The updated schema checker uses the current process environment by default: run `npm run check:monitoring-schema` in Render Shell for deployed-target evidence. Use `node scripts/checkMonitoringSchema.js --local` only to load local `.env`. It checks zero-row projections plus an owner-denied read-only investigation RPC probe; it does not validate every function body, grant, RLS rule, index, or production revision. Review `supabase/monitoring-preflight.sql` separately. The 2026-12-08 configured-target findings, safe recovery order, and current test record are in `to-monitor-engineering-roadmap.md`.

Run frontend `npm test`, `npm run lint`, `npm run build`. Run backend monitoring suites including `tests/monitoringSearch.test.cjs`; run disposable PostgreSQL investigation tests. Review the testing report for exact results and gaps. Verify existing registration, ingestion and Analytics authentication remain operational on staging. No new runtime dependencies are required; the existing isolated database-test package supplies pg and embedded-postgres.

## Supabase staging, then approved production

Inspect current schema and grants with the existing read-only preflight. Apply only missing approved prerequisites, then `supabase/migrations/20261206_monitoring_investigation.sql`. Review lock/index implications and test representative query plans. Verify RLS, function privileges, no cross-owner/project search through cursors and trace IDs, empty null values and exact counts beyond a page. Retention stays seven days. Universal database metadata remains a separate optional migration; do not claim it has been applied.

## Render backend

Deploy the reviewed existing shared backend only after the investigation migration is available. Keep current SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY and JWT_SECRET server-side; no new production secret is needed. JWT_SECRET must be shared across backend instances so cursor verification works. Existing FRONTEND_ORIGINS must include the monitoring frontend. Keep existing advanced tracing/ingestion flags as approved; this rollout does not require enabling a new data collection category. The new read RPC uses advanced-schema columns even if collection flags are off. Confirm `/projects/:id/search` and `/performance`, old `/spans`, ingestion and unrelated Analytics smoke tests.

## Vercel frontend

Build and deploy `to-monitoring` against the approved backend using the existing VITE_MONITORING_API_BASE_URL or existing proxy setup. Keep service-role credentials out of VITE variables. Existing optional database insights flag controls whether Database Explorer is usable or planned. No new frontend variable is needed. `/workspace` remains the entry route. Shared filters are in-memory; refresh resets them.

## Acceptance checks

Verify signed-in owner and denied second owner; seven-day history; pagination past 100 records; percentile values against SQL fixtures; null metrics for no data; clear migration errors; current/previous sample caveats; availability not configured; planned sidebar features; keyboard navigation, mobile overflow, chart data table, cancellation on project change, expired cursor recovery, partial trace warning and legacy consumers. Browser acceptance and staging deployment have not yet been performed.

## Infrastructure unchanged

No new cron, alert sender, uptime probe, Linux container or customer data export is installed. Existing Linux isolation remains separate. Full logs, uptime, alerting, private Splunk integration and security monitoring need later milestones. Bundle size warning remains; do not interpret a successful build as a bundle-performance approval.
