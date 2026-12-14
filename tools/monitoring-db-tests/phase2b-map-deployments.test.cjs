'use strict';
// Phase 2B.2 and 2B.3 acceptance on disposable PostgreSQL with every migration.
// Service Map telemetry is real; the before/after telemetry is a labelled fixture.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const fs = require('node:fs/promises');
const path = require('node:path');
const { startStack, generateTraffic } = require('./local-stack.cjs');

test('Service Map and Deployments on real storage', { timeout: 420000 }, async t => {
  const stack = await startStack();
  t.after(stack.close);
  const { f, admin } = stack;
  const { project, secret } = await stack.register();
  const other = await stack.register();
  const base = `/api/monitoring/projects/${project.id}`;
  const read = async (url, options) => { const response = await f.request(base + url, options); return { status: response.status, body: await response.json() }; };
  const denied = async statements => {
    for (const role of ['anon', 'authenticated']) for (const sql of statements) {
      await admin.query('begin'); await admin.query('set local role ' + role);
      await assert.rejects(admin.query(sql), { code: '42501' }, role + ': ' + sql);
      await admin.query('rollback');
    }
  };

  const inventory = await stack.startService('inventory', { secret, version: '2.0.0' });
  const storefront = await stack.startService('storefront', { secret, version: '1.4.0', inventoryUrl: inventory.url });
  await generateTraffic(storefront.url, 3);
  await storefront.drain();
  await inventory.drain();

  await t.test('the map shows each observed dependency once, with its direction', async () => {
    const { body } = await read('/service-map?range=1h&environment=test');
    const edge = (from, to) => body.edges.find(item => item.from === from && item.to === to);
    const stock = edge('service:storefront', 'service:inventory');
    assert.deepEqual([stock.evidence, stock.count, stock.recorded_error_count, stock.client_error_count], ['paired_http', 9, 1, 0]);
    assert.equal(edge('service:inventory', 'service:storefront'), undefined);
    const payments = edge('service:storefront', 'external:localhost');
    assert.deepEqual([payments.evidence, payments.count, payments.recorded_error_count], ['named_http', 9, 0]);
    assert.equal(edge('service:inventory', 'db-system:postgresql').count, 9);
    assert.equal(edge('service:inventory', 'db-system:redis').count, 9);
    assert.equal(body.nodes.find(node => node.id === 'db-system:redis').kind, 'cache');
    assert.equal(body.edges.length, 4, JSON.stringify(body.edges.map(item => [item.from, item.to, item.count])));
    assert.equal(body.unidentified_http, 0);
    const shop = body.nodes.find(node => node.id === 'service:storefront').requests;
    assert.deepEqual([shop.count, shop.client_error_count, shop.recorded_error_count], [18, 3, 1], '401 answers are not failures');
    assert.equal(body.possibly_truncated, false);
    assert.ok(stock.traces.includes(stock.error_traces[0]));
  });

  await t.test('version labels arrive and addresses, URLs and paths do not', async () => {
    const rows = (await admin.query('select * from public.monitoring_spans where project_id=$1', [project.id])).rows;
    assert.deepEqual([...new Set(rows.map(row => row.service_version))].sort(), ['1.4.0', '2.0.0']);
    const stored = JSON.stringify(rows);
    for (const marker of ['127.0.0.1', 'http://', '/charge', 'PRIVATE_']) assert.ok(!stored.includes(marker), marker);
    await denied(["select public.monitoring_ingest_spans_v3('x','[]')"]);
    assert.equal((await read('/service-map', { user: 'owner-b' })).status, 404);
    assert.equal((await (await f.request(`/api/monitoring/projects/${other.project.id}/service-map`)).json()).nodes.length, 0);
  });

  await t.test('both Phase 2B preflights are read-only and confirm the restrictions', async () => {
    const root = path.resolve(__dirname, '../../supabase');
    for (const [file, functions] of [['monitoring-phase2b-logs-preflight.sql', 4], ['monitoring-phase2b-map-deployments-preflight.sql', 4]]) {
      const results = await admin.query(await fs.readFile(path.join(root, file), 'utf8'));
      const rows = results.flatMap(result => result.rows || []);
      const tables = rows.filter(row => 'relrowsecurity' in row), calls = rows.filter(row => 'signature' in row);
      assert.ok(tables.length && tables.every(row => row.relrowsecurity && !row.anon_read && !row.authenticated_read), file);
      assert.equal(calls.length, functions, file);
      assert.ok(calls.every(row => row.prosecdef && !row.anon_execute && !row.authenticated_execute && row.backend_execute), file);
    }
  });

  const send = (body, key = secret) => f.request('/otlp/v1/deployments', { method: 'POST', user: null, body, headers: { 'x-to-project-key': key } });
  const ago = minutes => new Date(Date.now() - minutes * 60000).toISOString();
  const release = { deployment_id: 'build-42', service: 'storefront', environment: 'production', version: '1.5.0', commit: 'abcdef1234' };

  await t.test('recording is idempotent, ordered and bound to the key', async () => {
    const result = async (body, key) => { const response = await send(body, key); return [response.status, (await response.json()).result]; };
    assert.deepEqual(await result({ ...release, status: 'started', started_at: ago(40) }), [201, 'recorded']);
    assert.deepEqual(await result({ ...release, status: 'started', started_at: ago(40) }), [200, 'unchanged']);
    assert.equal((await read(`/deployments/${(await read('/deployments')).body.rows[0].id}/comparison`)).body.reason, 'in_progress');
    const done = { ...release, status: 'succeeded', started_at: ago(40), finished_at: ago(30) };
    const parallel = await Promise.all([result(done), result(done), result(done)]);
    assert.deepEqual(parallel.map(item => item[1]).sort(), ['unchanged', 'unchanged', 'updated']);
    assert.deepEqual(await result({ ...release, status: 'started', started_at: ago(40) }), [200, 'unchanged'], 'late events never reopen a release');
    assert.equal((await send({ ...done, version: '9.9.9' })).status, 409);
    for (const bad of [{ ...done, project_id: other.project.id }, { ...done, message: 'PRIVATE' }, { ...done, started_at: 'yesterday' }, { ...done, environment: 'prod' }]) {
      assert.equal((await send(bad)).status, 400);
    }
    assert.equal((await send(done, 'to_live_' + 'x'.repeat(43))).status, 401);
    assert.deepEqual(await result(done, other.secret), [201, 'recorded'], 'another application can use the same identifier');
    assert.equal((await read('/deployments')).body.total, 1);
    assert.equal((await read('/deployments', { user: 'owner-b' })).status, 404);
    assert.equal((await read('/deployments', { user: null })).status, 401);
  });

  await t.test('the CI script records an event without packages', async () => {
    const output = await new Promise((resolve, reject) => execFile(process.execPath, [path.resolve(__dirname, '../../examples/monitoring-node/record-deployment.cjs'),
      '--id', 'build-43', '--service', 'inventory', '--environment', 'production', '--version', '2.1.0', '--started-at', ago(25), '--finished-at', ago(24), '--strict'],
    { env: { ...process.env, MONITORING_DEPLOYMENTS_ENDPOINT: f.root + '/otlp/v1/deployments', MONITORING_DEPLOYMENTS_KEY: secret } },
    (error, stdout, stderr) => error ? reject(new Error(stderr)) : resolve(stdout)));
    assert.match(output, /recorded/);
  });

  await t.test('comparison uses equal windows, real counts and flags overlaps', async () => {
    // Fixture: 120 requests each side; after the release they are slower and some fail.
    await admin.query(`insert into public.monitoring_spans(project_id,started_at,service_name,trace_id,span_id,http_method,http_route,http_status,duration_ms,span_error,span_kind,span_name,environment,service_version)
      select $1, now()-make_interval(mins=>side.minute,secs=>i), 'storefront', md5(side.name||i), substr(md5(i||side.name),1,16), 'GET', '/checkout/:id',
        case when side.name='after' and i<=12 then 500 else 200 end, side.duration+i%10, side.name='after' and i<=12, 'SERVER', 'HTTP SERVER GET', 'production',
        case side.name when 'after' then '1.5.0' else '1.4.0' end
      from generate_series(1,120) i, (values('before',42,100),('after',22,300)) side(name,minute,duration)`, [project.id]);
    const id = (await read('/deployments?service=storefront')).body.rows[0].id;
    const { body } = await read(`/deployments/${id}/comparison?window=15m`);
    assert.equal(body.comparable, true);
    const length = side => Date.parse(body.windows[side].end) - Date.parse(body.windows[side].start);
    assert.equal(length('before'), length('after'));
    assert.deepEqual(body.metrics.volume.samples, { before: 120, after: 120 });
    assert.deepEqual([body.metrics.volume.result, body.metrics.p95_ms.result, body.metrics.server_error_rate.result], ['similar', 'higher', 'higher']);
    assert.deepEqual(body.metrics.server_error_rate.errors, { before: 0, after: 12 });
    assert.deepEqual([body.endpoints.length, body.endpoints[0].endpoint, body.endpoints[0].presence], [1, '/checkout/:id', 'both']);
    assert.deepEqual(body.version_evidence, { sampled: 120, labelled: 120, matching: 120 });
    assert.deepEqual(body.overlapping.map(item => item.deployment_id), ['build-43']);
    assert.match(body.note, /does not establish a cause/);
    const quiet = (await read('/deployments?service=inventory')).body.rows[0].id;
    const sparse = (await read(`/deployments/${quiet}/comparison?window=15m`)).body;
    assert.equal(sparse.metrics.p95_ms.result, 'not_enough_data');
    assert.equal((await f.request(`/api/monitoring/projects/${other.project.id}/deployments/${id}/comparison`)).status, 404, 'ids from another application do not resolve');
    assert.equal((await read(`/deployments/${id}/comparison?window=15m`, { user: 'owner-b' })).status, 404);
  });

  await t.test('browser roles are refused, history pages and retention applies', async () => {
    await denied(['select 1 from public.monitoring_deployments', "select public.monitoring_record_deployment_v1('x','{}')",
      "select public.monitoring_deployments_v1(gen_random_uuid(),'x','{}')", 'select public.monitoring_prune_deployments_v1()']);
    const first = (await read('/deployments?limit=1')).body;
    const second = (await read('/deployments?limit=1&cursor=' + encodeURIComponent(first.next_cursor))).body;
    assert.notEqual(first.rows[0].id, second.rows[0].id);
    assert.equal(second.next_cursor, null);
    assert.equal((await read('/deployments?cursor=' + encodeURIComponent(first.next_cursor))).status, 400, 'a cursor belongs to one search');
    await admin.query("update public.monitoring_deployments set started_at=now()-interval '91 days',finished_at=now()-interval '91 days' where deployment_id='build-43'");
    assert.equal((await read('/deployments?range=90d')).body.total, 1);
    assert.equal((await stack.supabase.rpc('monitoring_prune_deployments_v1')).data, 1);
    await admin.query(`insert into public.monitoring_deployments(project_id,deployment_id,service_name,environment,status,started_at)
      select $1,'fill-'||i,'storefront','test','started',now() from generate_series(1,60) i`, [project.id]);
    assert.equal((await send({ ...release, deployment_id: 'one-too-many', status: 'succeeded' })).status, 429);
  });
});
