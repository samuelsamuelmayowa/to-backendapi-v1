# Universal database monitoring implementation and verification

Status: partial implementation; no newly verified end-to-end database support. No production changes or migrations executed.

## Architecture and privacy

The existing OTLP HTTP endpoint authenticates the project key; the security-definer ingestion RPC derives project ID from that key, serializes revocation/quota checks, and preserves duplicate-span protection. Owner-authorized reads retain explicit project predicates. Existing seven-day retention is unchanged. The universal migration preserves this RPC logic and existing RLS/grants.

Fixed projections accept current db.system.name/db.operation.name/db.namespace/db.collection.name and legacy db.system/db.operation/db.name/db.mongodb.collection/db.sql.table. postgres and mongo aliases normalize to postgresql and mongodb. Unknown systems are excluded; unknown operation names retain the existing query fallback without inspecting SQL. Explicit OK/error/unknown status is stored. MongoDB and SQL operations share the same duration and identity fields.

Namespace and collection/table recording requires MONITORING_DATABASE_NAMES_ENABLED=true on both the sample exporter and receiver. Enable only after approving database identifiers as non-sensitive: syntax validation is not a confidentiality classifier. Identifiers are limited to 63 ASCII letters/digits/underscore/dot/hyphen and must start with a letter/underscore. No raw queries, documents, filters, parameters, connection strings, status messages or arbitrary attributes enter the storage projection. The SDK may create attributes internally; the safe exporter removes them before network export.

Mongoose INTERNAL spans from the exact instrumentation scope are retained as logical operations. CLIENT driver spans are physical. Backend statistics count physical leaf operations within project/trace/service; logical evidence remains stored and retrievable. Missing ancestors, cross-service ancestry, batch boundaries in the bounded analytics response and sampling can prevent reliable deduplication. Counts are observed operations, not guaranteed wire command counts. Parallel sibling operations remain distinct. Existing unflagged outcomes remain unknown; recorded error rate remains a lower bound.

Analytics uses up to 1000 newest stored database spans in the requested 1h/24h/7d range, independently of the frontend trace list. It reports percentiles, maximum, mean, errors, slow counts, hourly trends, technology/collection/operation groups and slowest rows. This is not complete-history aggregation. Partial/capped results are labeled. HTTP correlation remains available through trace retrieval and RequestInsights; endpoint-grouped backend analytics is still incomplete.

## Compatibility matrix

Ranges below come from installed instrumentation READMEs, not executed compatibility certification. Instrumentation package prefix is @opentelemetry/instrumentation-.

| Technology | Driver | Instrumentation | Candidate driver range | Ingestion/storage/analytics/UI | Real integration | Classification |
|---|---|---|---|---|---|---|
| MongoDB | mongodb | mongodb | >=3.3.0 <8 | Implemented, migration pending | Not executed | Partially implemented |
| MongoDB ODM | mongoose | mongoose + mongodb | >=5.9.7 <10 | Logical span handling implemented | Not executed | Partially implemented |
| MySQL | mysql | mysql | >=2 <3 | Existing behavior preserved; extended schema pending | Not executed this run | Partially implemented |
| MySQL | mysql2 | mysql2 | >=1.4.2 <4 | Implemented, migration pending | Not executed | Partially implemented |
| PostgreSQL | pg | pg | >=8.0.3 <9 | Implemented, migration pending | Not executed | Partially implemented |
| MariaDB | mysql2 protocol client | mysql2 | Candidate mysql2 3.x | MariaDB accepted; driver may identify server as mysql | Not executed | Experimental |
| Redis | redis | redis | README lists >=2.6 <7 | Command allowlist incomplete | Not executed | Experimental |
| MariaDB | mariadb native | None verified | None | No instrumentation verified | Not executed | Unsupported |

mysql2 instrumentation identifies the driver protocol and cannot establish that a server is MariaDB. Do not relabel mysql spans as mariadb based on an application guess. Redis commands outside the existing bounded operation allowlist use query fallback. No key names or values are retained.

Upstream references: https://github.com/open-telemetry/opentelemetry-js-contrib/tree/main/packages and https://opentelemetry.io/docs/specs/semconv/db/database-spans/ .

## Local tests and setup

Unit tests: node --test tests/universalDatabase.test.cjs (2 passed). Existing advancedTelemetry/databaseInsights tests: 6 passed, 4 failed at fetch to the local fixture before feature assertions. Live-driver test discovery: 7 skipped, 0 passed; RUN_DATABASE_INTEGRATION was not enabled. Docker was not found through Get-Command. No production connection was used.

For disposable local services, install Docker and run docker compose -f tools/universal-db-tests/compose.yaml up -d --wait. Install example dependencies with npm ci in examples/monitoring-node, then npm install in tools/universal-db-tests. Start test runner with RUN_DATABASE_INTEGRATION=true and node --test tools/universal-db-tests/integration.test.cjs. Test applications must initialize the safe preload BEFORE Express and database imports. Tests use only fixed local fixture credentials. Shut down disposable services with docker compose -f tools/universal-db-tests/compose.yaml down.

The integration harness exercises real drivers plus the actual ingestion/auth/analytics routers with in-memory storage. It does not verify Supabase persistence, RLS, migration execution, browser rendering or all operation assertions. Those remain mandatory staging checks before claiming support. Package installation and the live harness have not been validated in this environment.

## Deployment sequence

Review and test supabase/migrations/20261201_monitoring_universal.sql on an isolated Supabase-compatible database after 20261126. The migration adds nullable columns, expands kind/system constraints and updates the existing v2 RPC projection. Existing function privileges are retained by CREATE OR REPLACE. Apply production migration only with explicit approval. Deploy backend only after schema application; new reads require the added columns. Keep advanced/database-insights flags off until migration, privacy, RLS and live tests pass. Enable approved identifier recording separately. Build frontend and validate empty/multi-database/filter/trace states against actual stored fixtures.

Rollback application changes before considering schema rollback; retaining nullable columns is non-destructive. Do not drop INTERNAL/MariaDB constraints while corresponding rows remain.

## Outstanding requirements

Complete-history scalable aggregates/pagination, related HTTP endpoint grouping, dedicated trace links from slow rows, full command coverage, durable per-project identifier approval, full ORM scope compatibility, real Supabase/RLS tests and actual browser end-to-end verification remain incomplete. Production readiness is not claimed.

## Final verification update

Final backend command: node --test tests/advancedTelemetry.test.cjs tests/databaseInsights.test.cjs tests/universalDatabase.test.cjs — 12 passed, 0 failed, with localhost permission. Earlier fixture fetch failures and an analytics report initialization regression were resolved before this final run. Frontend node --test tests/databaseInsights.test.js — 3 passed. npm run build — passed with large-chunk warning; an earlier concurrent build failed with an output-file EBUSY collision. Backend parser, router and safe preload syntax checks passed. Seven live integration cases remain skipped and are not passes.

## Modified files

Backend: advanced-otlp-parser.cjs; database-insights.cjs; monitoring-api.cjs; examples/monitoring-node/monitoring-preload.cjs; examples/monitoring-node/package.json; supabase/migrations/20261201_monitoring_universal.sql; tests/universalDatabase.test.cjs; tools/universal-db-tests/package.json; tools/universal-db-tests/compose.yaml; tools/universal-db-tests/app.cjs; tools/universal-db-tests/integration.test.cjs; docs/universal-database-monitoring.md.

Frontend: src/pages/DatabaseInsights.jsx; src/lib/databaseInsights.js. Prior-turn MariaDB allowlist edits are also present in these paths and the backend parser/router.
