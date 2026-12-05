# T.O. Monitoring V2 testing report

## Scope and baseline

No production data or credentials were used by tests. API tests use isolated in-memory adapters and localhost HTTP servers; PostgreSQL tests create a fresh local cluster and never load .env. This distinction matters: mock API tests do not verify hosted Supabase, and the real SQL test does not verify every OpenTelemetry driver.

Before V2 changes: targeted backend monitoring/advanced/database tests passed 20/20. Frontend baseline passed 39/40; a pre-existing render test failed because the trace truncation warning had been commented out. That warning was restored with explicit legacy-view wording. It is retained for compatibility while the new workspace uses historical search.

## Final automated results

| Check | Command / evidence | Result |
|---|---|---|
| Frontend all tests | `npm test` in to-monitoring; `v2-frontend-tests.log` | 48 passed, 0 failed, 0 skipped |
| Frontend production build | `npm run build`; `v2-build.log` | Passed; existing large-chunk warning, main JS about 2.52 MB / 707 KB gzip |
| Frontend lint | `npm run lint`; `v2-lint.log` | Exit 0, five warnings in existing App/AuthContext/DatabaseInsights code |
| Backend monitoring regressions | `node --test tests/monitoring.test.js tests/advancedTelemetry.test.cjs tests/monitoringActivity.test.cjs tests/monitoringSearch.test.cjs tests/databaseInsights.test.cjs` | 25 passed, 0 failed, 0 skipped; log in tools/monitoring-db-tests/.data/v2-backend-tests.log |
| New API + SQL initial validation | `node --test tests/monitoringSearch.test.cjs tools/monitoring-db-tests/investigation.test.cjs` | 3 passed, 0 failed; API tests overlap final backend count |
| Real PostgreSQL migration scope | `node --test tools/monitoring-db-tests/investigation.test.cjs` | Passed as part of previous command; fresh localhost PostgreSQL, 205 same-start rows, five cursor pages, second-owner canary |
| Diff whitespace | `git diff --check` in both repositories | No whitespace errors; Windows line-ending notices may appear |

## What the tests establish

API/auth tests exercise verified project ownership before RPC, anonymous/cross-owner denial, signed scoped/expired cursors, parameter limits, malformed multi-valued fields, retention bounds and safe response coverage. Existing tests retain key revocation, quotas, ingestion, optional-column compatibility and missing-core-schema failure behavior.

The real PostgreSQL test applies base, ingestion, dependency and investigation migrations without universal metadata; verifies exactly 205 unique rows over five pages despite identical timestamps; checks complete counts, P50/P95, error counts and empty null latency; denies another owner; confirms anon/authenticated/custom inherited-default-grant roles cannot execute the new function. It verifies SQL syntax and semantics against a real database, not a mocked query builder.

Frontend tests cover immutable cursor window, complete aggregates independent of pages, replacement of displayed page rather than accumulating the database, late cross-project responses, errors as unknown, preceding equal comparison windows, trace details beyond 100 spans including INTERNAL, metric/error/empty rendering, existing forest hierarchy and safe fields. Attribution tests verify nested deduplication, cross-category overlaps, exact elapsed-time partition, absent parents/cycles and unrelated traces.

## Browser verification: blocked

Created a dev-only React fixture under tests/fixtures that explicitly labels every record synthetic and is excluded from the production entry build. Started Vite on 127.0.0.1:5178. The browser tool first timed out attaching a webview; a background attempt reported localhost connection timeout. No browser interaction or screenshot validation passed. The fixture remains available to reproduce locally, and the temporary server is stopped after verification. This is not an authenticated or end-to-end production test.

## Not verified

Hosted Supabase/PostgREST behavior and production schema, production deployments, query plans under representative scale, effectiveness of function-level statement_timeout through the deployed PostgreSQL/PostgREST stack, concurrent arrival/retention performance, browser keyboard/mobile/accessibility checks, real OTLP drivers, later-phase error/log/service-map/uptime/alert/security/deployment workflows, and unrelated full Analytics/Linux backend suites were not run. No skipped real-driver tests are counted as passed. Browser and staging acceptance remain release gates.
