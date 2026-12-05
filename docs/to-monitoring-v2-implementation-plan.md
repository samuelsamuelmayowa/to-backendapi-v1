# T.O. Monitoring V2 implementation plan

## Milestone 1: performance foundation (current delivery)

1. Audit the active architecture and establish existing test/build baseline.
2. Preserve working registration, authentication, ingestion and legacy consumers.
3. Add bounded, authorized historical SQL search and complete-interval aggregates.
4. Add shared performance/endpoint/historical trace interfaces and grouped navigation.
5. Extend overview with actual application health evidence and independent availability semantics.
6. Improve existing trace detail with paged history, viewing modes, span selection, collapse and zoom.
7. Verify SQL on fresh local PostgreSQL, API isolation, frontend stores, render states and build.
8. Prepare reviewable migrations, deployment guide and explicit gaps; do not deploy.

## Remaining Phase 1 work

Browser end-to-end verification, responsive visual review, production-like index plans, full endpoint group pagination/rankings, dedicated endpoint detail route, persistent URL investigation filters, timestamp/microsecond waterfall precision, synchronized multirow zoom, P99/error/status trend charts and consolidated workspace-wide performance summaries remain. The existing `/workspace` route is preserved; new internal sections share state but do not have deep links yet. Dark mode and full desktop sidebar collapse are not delivered; categories and mobile navigation collapse.

## Phase 2: deep investigation

Complete actual-driver verification for MongoDB/Mongoose/PostgreSQL/MySQL/mysql2/MariaDB/Redis. Extend existing safe normalization, do not infer support. Add error grouping/workflow, observed service discovery and redacted structured log ingestion with correlation. Review privacy, quotas and RLS for each new storage surface. Retain source span evidence when deduplicating ORM/driver operations.

## Phase 3: proactive monitoring

Add authenticated deployment events and sufficient-sample before/after comparisons. Design SSRF-safe authorized uptime checks with DNS/IP pinning, redirect controls and bounded scheduling. Add transactional alert deduplication, cooldown/recovery and authenticated notifications. Requires isolated scheduler and security integration tests before activation.

## Phase 4: security and workspace

Build explicit security event ingestion/detections; HTTP errors alone are insufficient. Integrate private Splunk investigations only through supported project authorization. Reuse Linux runner; retain non-root execution, runsc, no networking, resource limits and separate storage. Do not mount production credentials or telemetry. Existing Linux infrastructure is outside this change.

## Phase 5: intelligence and education

Extend deterministic evidence rules from verified aggregates. Each finding must carry the application, metric/window/baseline, evidence classification, limitations and investigation action. Add structured investigation context and educational controls before any optional external AI integration. No external AI dependency is added now.

Each milestone requires tests and an updated progress/testing report. Future deployment and production migrations require explicit approval.
