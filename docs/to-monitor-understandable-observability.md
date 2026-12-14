# Understandable Observability: permanent requirements

These rules apply to every T.O. Monitor screen, in both repositories, for anyone (Claude Code, Codex or a person) who changes monitoring.

## Three views

Every monitoring screen offers the same picker. The data never changes, only how much is shown.

- **Simple View** (default): plain words, findings and the next step. Never hide a failure, an unknown result or a coverage limit here.
- **Engineering View**: identifiers, percentiles, sample counts, limits and the rules behind each finding.
- **Learning View**: Simple View plus short explanations and links to T.O. Analytics courses. Check that a course route exists before linking to it.

## Findings

Findings are fixed rules over stored data, not generated text. Each one states what happened, where, when, the evidence with sample counts, why it matters, what is not known, and the next step.

- Keep thresholds in one documented place: `to-monitoring/src/lib/findings.js`, and `THRESHOLDS` in `monitoring-deployments.cjs`.
- Never state a root cause. Name possible factors separately from facts.
- Never say an application is healthy because no errors were recorded.
- A 4xx answer is not automatically a defect.
- Below the minimum sample size, say there is not enough data.
- A change after a deployment is not proof that the deployment caused it.

## States

Keep these distinct: feature switched off, nothing recorded, recorded zero, partial data, access denied, storage or network failure.

## Investigations

Links between screens keep the application, environment, service, time range, endpoint and trace when the target supports them. Show a link only when its screen is available. Never take authorization from a project ID sent by a client.

## Reuse

| Need | Use (in `to-monitoring/src`) |
|---|---|
| View picker, findings, states, filters | `components/MonitoringInvestigation.jsx` |
| Terms and lessons | `lib/glossary.js`, `components/MonitoringGlossary.jsx` |
| Side panel | `components/InvestigationPanel.jsx` |
| Links between screens | `components/InvestigationNav.jsx` |
| Code samples | `components/Snippet.jsx` |

## Privacy

- Collect nothing that was not explicitly configured. Never hook `console` globally.
- Never store credentials, tokens, cookies, authorization headers, payment data, personal data, or request and response bodies.
- Pattern matching on free text is best effort. Never claim it removes everything.
- Browser roles get no direct access to monitoring tables. The service-role key never reaches the frontend.
- Never show customer telemetry on the learning platform.
- Claim compatibility only with libraries and platforms that a test has exercised.
