'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const producer = require('../examples/monitoring-node/monitoring-logs.cjs');
const receiver = require('../monitoring-logs.cjs');
const { searchInput } = require('../monitoring-logs-api.cjs');
const { fixture, register } = require('./helpers/monitoringFixture');

const SAMPLES = ['Worker ready', 'Job could not finish', 'Authorization: Bearer x', 'password reset sent', 'api_key rotated', 'token expired',
  'user a@example.com', 'card 4111 1111 1111 1111', 'id=42', 'https://example.com', '<b>', 'line\nbreak', 'x'.repeat(600),
  'abcdefghijklmnopqrstuvwxyz123', '', null, 7, 'session id missing', 'request body invalid'];
const encode = fields => Object.entries(fields).map(([key, value]) => ({ key, value: typeof value === 'number' ? { intValue: value } : { stringValue: value } }));
const parse = attributes => receiver.parseOtlpLogs({ resourceLogs: [{ scopeLogs: [{ logRecords: [{ attributes }] }] }] })[0].attributes;

test('the standalone producer and the receiver apply the same message policy', () => {
  for (const sample of SAMPLES) assert.equal(producer.sanitizeMessage(sample), receiver.sanitizeMessage(sample), String(sample));
  assert.equal(producer.sanitizeMessage('Worker ready'), 'Worker ready');
});

test('only approved structured fields survive, on both sides', () => {
  const sent = producer.safeFields({ route: '/orders/123/items', method: 'GET', status: 201, durationMs: 12.6, attempt: 3, job: 'orders.sync',
    password: 'x', headers: { cookie: 'x' }, body: 'x', email: 'a@example.com' });
  assert.deepEqual(parse(encode(sent)), { route: '/orders/:id/items', method: 'GET', status: 201, duration_ms: 13, attempt: 3, job: 'orders.sync' });
  assert.deepEqual(producer.safeFields({ route: 'https://example.com/?token=x', method: 'STEAL', status: '200', durationMs: -1, attempt: 1.5, job: 'Not Approved' }), {});
  // A hostile client can skip the producer, so the receiver must not trust it.
  assert.deepEqual(parse(encode({ 'http.route': '/a?token=x', 'http.request.method': 'STEAL', 'http.response.status_code': 9999,
    'monitoring.duration_ms': -5, 'monitoring.attempt': 5000, 'monitoring.job': 'DROP TABLE', 'user.email': 'a@example.com' })), {});
  assert.deepEqual(parse([{ key: 'http.response.status_code', value: { intValue: '503' } }]), { status: 503 }, 'OTLP int64 strings are accepted');
});

test('producer collection is off by default and independent of trace settings', async () => {
  const monitor = producer.createMonitoringLoggerFromEnv({ OTEL_TRACES_EXPORTER: 'otlp', OTEL_SERVICE_NAME: 'api' });
  assert.equal(monitor.enabled, false);
  monitor.emit({ eventCode: 'ignored.event' });
  await monitor.flush(); await monitor.shutdown();
  assert.throws(() => producer.createMonitoringLoggerFromEnv({ MONITORING_LOGS_ENABLED: 'true', OTEL_SERVICE_NAME: 'api' }), /ingestion key/);
  const key = 'to_live_' + 'a'.repeat(43);
  for (const url of ['http://example.com/otlp/v1/logs', 'https://user:pass@example.com/otlp/v1/logs', 'https://example.com/otlp/v1/traces']) {
    assert.throws(() => producer.createMonitoringLogger({ url, key, service: 'api' }), /approved HTTPS/, url);
  }
});

test('the downloadable producer is the tested source', t => {
  const copy = path.join(__dirname, '../../to-monitoring/public/monitoring-logs.cjs');
  if (!fs.existsSync(copy)) return t.skip('frontend repository is not checked out beside the backend');
  const read = file => fs.readFileSync(file, 'utf8').replaceAll('\r\n', '\n');
  assert.equal(read(copy), read(path.join(__dirname, '../examples/monitoring-node/monitoring-logs.cjs')));
});

test('log routes are disabled by default and reject unsupported searches', async t => {
  const f = await fixture();
  t.after(f.close);
  const { project, secret } = await register(f);
  const base = '/api/monitoring/projects/' + project.id;
  assert.equal((await f.request(base + '/logs')).status, 404);
  assert.equal((await f.request(base + '/log-settings')).status, 404);
  assert.equal((await f.request('/otlp/v1/logs', { method: 'POST', user: null, body: {}, headers: { 'x-to-project-key': secret } })).status, 501);
  const now = Date.now();
  for (const query of [{ project_id: project.id }, { range: '30d' }, { limit: '101' }, { severity: 'error' }, { trace_id: 'abc' },
    { q: '"open' }, { q: 'a b c d e f g' }, { environment: 'prod' }, { cursor: 'x' }, { service: ['a', 'b'] }]) {
    assert.throws(() => searchInput(query, project.id, 'owner-a', now), { status: 400 }, JSON.stringify(query));
  }
});
