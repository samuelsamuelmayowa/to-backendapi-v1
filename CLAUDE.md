# Notes for coding agents

Backend for T.O. Analytics and T.O. Monitor. Besides monitoring it serves sign-in, courses and the Splunk and Linux labs: do not disturb those.

- Read the permanent monitoring rules first: `docs/to-monitor-understandable-observability.md`.
- Current state, APIs, switches and test commands: `docs/to-monitor-phase2b-report.md`.
- `release/phase2a` is pinned. Phase 2B work stays on `dev/phase2b-log-explorer` until its release is approved.
- Do not push to main, deploy, run hosted migrations or change hosted settings without explicit approval for that action.
- Use disposable local PostgreSQL for tests, never customer data.
- Do not discard or reset uncommitted work you find.
- After editing `examples/monitoring-node/monitoring-preload.cjs`, copy it to `tools/monitoring-integration-tests/` and `to-monitoring/public/`. `monitoring-logs.cjs` and `record-deployment.cjs` go to `to-monitoring/public/`.
