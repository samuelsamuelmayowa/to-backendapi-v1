'use strict';
// Endpoint names: API versions stay readable, values that could identify a record do not.
const { test } = require('node:test');
const assert = require('node:assert/strict');

const cases = [
  ['/api/v1/conversations', '/api/v1/conversations'],
  ['/api/V2/users/42', '/api/V2/users/:id'],
  ['/v10/orders', '/v10/orders'],
  ['/api/v123/orders', '/api/:id/orders'],
  ['/api/v1x/orders', '/api/:id/orders'],
  ['/users/42/orders', '/users/:id/orders'],
  ['/files/abc123', '/files/:id'],
];

test('the receiver keeps API versions and hides identifiers', () => {
  const { safeRoute } = require('../advanced-otlp-parser.cjs');
  for (const [input, expected] of cases) assert.equal(safeRoute(input), expected, input);
  assert.equal(safeRoute('/users/:userId/orders'), '/users/:userId/orders');
});

test('the downloadable setup file applies the same rule before anything is sent', () => {
  const previous = process.env.OTEL_SDK_DISABLED;
  process.env.OTEL_SDK_DISABLED = 'true';
  try {
    const { sanitizeSpan } = require('../examples/monitoring-node/monitoring-preload.cjs');
    const route = input => sanitizeSpan({
      resource: { attributes: { 'service.name': 'api' } },
      instrumentationScope: { name: '@opentelemetry/instrumentation-http' },
      attributes: { 'http.method': 'GET', 'http.route': input, 'http.status_code': 200 },
      spanContext: () => ({ traceId: 'a'.repeat(32), spanId: 'b'.repeat(16), traceFlags: 1 }),
      kind: 1, status: { code: 0 }, events: [], links: [],
    }).attributes['http.route'];
    for (const [input, expected] of cases) assert.equal(route(input), expected, input);
    assert.equal(route('/users/:userId/orders'), '/users/:id/orders', 'parameter names stay generic');
  } finally {
    if (previous === undefined) delete process.env.OTEL_SDK_DISABLED; else process.env.OTEL_SDK_DISABLED = previous;
  }
});

test('the log producer applies the same rule', () => {
  const { safeFields } = require('../examples/monitoring-node/monitoring-logs.cjs');
  for (const [input, expected] of cases) assert.equal(safeFields({ route: input })['http.route'], expected, input);
});
