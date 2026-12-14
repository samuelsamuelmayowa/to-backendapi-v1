'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { parseDeployment, comparisonWindows, compareSummaries, compareEndpoints } = require('../monitoring-deployments.cjs');
const { readEvent, recordDeployment } = require('../examples/monitoring-node/record-deployment.cjs');
const { fixture, register } = require('./helpers/monitoringFixture');

const now = Date.parse('2026-12-14T12:00:00Z');
const event = { deployment_id: 'build-1', service: 'shop', environment: 'production', status: 'succeeded' };
const side = (requests, p95, errors = 0) => ({ requests, average_ms: p95 / 2, p95_ms: p95, server_errors: errors });

test('deployment events keep a fixed set of validated fields', () => {
  const parsed = parseDeployment({ ...event, version: 'v1.2.3', commit: 'ABCDEF1' }, now);
  assert.deepEqual([parsed.version, parsed.commit, parsed.source], ['1.2.3', 'abcdef1', 'api']);
  assert.equal(parsed.started_at, '2026-12-14T12:00:00.000Z');
  assert.equal(parseDeployment(event, now).version, null);
  for (const bad of [null, [], {}, { ...event, project_id: 'x' }, { ...event, message: 'released by someone' }, { ...event, commit: 'main' },
    { ...event, version: 'latest' }, { ...event, status: 'healthy' }, { ...event, started_at: '2026-12-14' }, { ...event, started_at: '2026-12-15T12:00:00Z' },
    { ...event, started_at: '2026-08-01T00:00:00Z' }, { ...event, started_at: '2026-12-14T11:00:00Z', finished_at: '2026-12-14T10:00:00Z' }]) {
    assert.throws(() => parseDeployment(bad, now), { status: 400 });
  }
});

test('windows are equal, exclude the rollout and refuse unusable periods', () => {
  const release = (started, finished, status = 'succeeded') => ({ status, started_at: new Date(now - started * 60000).toISOString(), finished_at: finished === null ? null : new Date(now - finished * 60000).toISOString() });
  const full = comparisonWindows(release(130, 120), 3600000, now);
  assert.deepEqual([full.minutes, full.shortened], [60, false]);
  assert.equal(full.before.end, release(130, 120).started_at);
  assert.equal(full.after.start, release(130, 120).finished_at);
  const short = comparisonWindows(release(30, 20), 3600000, now);
  assert.deepEqual([short.minutes, short.shortened], [20, true]);
  assert.equal(Date.parse(short.before.end) - Date.parse(short.before.start), 20 * 60000);
  assert.equal(comparisonWindows(release(5, null, 'started'), 3600000, now).reason, 'in_progress');
  assert.equal(comparisonWindows(release(5, 2), 3600000, now).reason, 'too_recent');
  assert.equal(comparisonWindows(release(7 * 1440 - 30, 7 * 1440 - 31), 3600000, now).reason, 'outside_retention');
});

test('a change is only named when it passes the documented thresholds', () => {
  const result = (before, after, name) => compareSummaries(before, after)[name].result;
  assert.equal(result(side(500, 100), side(500, 300), 'p95_ms'), 'higher');
  assert.equal(result(side(500, 300), side(500, 100), 'p95_ms'), 'lower');
  assert.equal(result(side(500, 10), side(500, 20), 'p95_ms'), 'similar', 'double, but only 10 ms');
  assert.equal(result(side(500, 1000), side(500, 1100), 'p95_ms'), 'similar', '100 ms, but only 10%');
  assert.equal(result(side(99, 100), side(500, 900), 'p95_ms'), 'not_enough_data');
  assert.equal(result(side(0, null), side(0, null), 'volume'), 'not_enough_data');
  assert.equal(result(side(200, 1), side(0, null), 'volume'), 'lower');
  assert.equal(result(side(50, 1), side(50, 1, 4), 'server_error_rate'), 'similar', 'fewer than five errors');
  assert.equal(result(side(50, 1), side(50, 1, 5), 'server_error_rate'), 'higher');
});

test('endpoint changes rank failures first and label one-sided endpoints', () => {
  const row = (route, ...args) => ({ http_method: 'GET', http_route: route, ...side(...args) });
  const rows = compareEndpoints([row('/a', 900, 10), row('/b', 40, 10), row('/old', 5, 10)], [row('/a', 900, 10), row('/b', 40, 10, 20), row('/new', 5, 10)]);
  assert.equal(rows[0].endpoint, '/b');
  assert.deepEqual(Object.fromEntries(rows.map(item => [item.endpoint, item.presence])), { '/a': 'both', '/b': 'both', '/old': 'only_before', '/new': 'only_after' });
});

test('Deployments default off and require sign-in or a key', async t => {
  const off = await fixture(); t.after(off.close);
  const { project, secret } = await register(off);
  const path = `/api/monitoring/projects/${project.id}/deployments`;
  assert.equal((await off.request(path)).status, 404);
  assert.equal((await off.request(path, { user: null })).status, 401);
  const post = (f, headers, body = event) => f.request('/otlp/v1/deployments', { method: 'POST', user: null, headers, body });
  assert.equal((await post(off, { 'x-to-project-key': secret })).status, 501);
  const on = await fixture({ deployments: true }); t.after(on.close);
  assert.equal((await post(on, {})).status, 401);
  const key = { 'x-to-project-key': 'to_live_' + 'k'.repeat(43) };
  assert.equal((await post(on, key, { ...event, source: 'x'.repeat(5000) })).status, 413);
  assert.equal((await post(on, key, { ...event, token: 'PRIVATE' })).status, 400);
});

test('the CI script retries temporary failures, keeps the key private and refuses plain HTTP', async t => {
  let calls = 0;
  const server = http.createServer((req, res) => { calls++; res.writeHead(calls < 3 ? 503 : 201, { 'content-type': 'application/json' }); res.end('{"result":"recorded"}'); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve)); t.after(() => server.close());
  const options = { endpoint: `http://127.0.0.1:${server.address().port}/otlp/v1/deployments`, key: 'PRIVATE_KEY', wait: 1 };
  assert.equal((await recordDeployment(event, options)).result, 'recorded');
  assert.equal(calls, 3);
  await assert.rejects(recordDeployment(event, { ...options, endpoint: 'http://example.invalid/' }), error => /HTTPS/.test(error.message) && !error.message.includes('PRIVATE'));
  assert.deepEqual(readEvent(['--id', '9', '--strict'], { OTEL_SERVICE_NAME: 'shop', OTEL_DEPLOYMENT_ENVIRONMENT: 'test' }),
    { deployment_id: '9', service: 'shop', environment: 'test', status: 'succeeded', source: 'ci' });
  assert.throws(() => readEvent(['--password', 'x'], {}), /Unknown/);
});
