'use strict';
// Phase 2B.1 acceptance: two instrumented processes -> OTLP/HTTP -> Express ->
// PostgreSQL -> search API. The sign-in token is the only stubbed component.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { startStack, generateTraffic } = require('./local-stack.cjs');

test('application logs travel from Pino and Winston to authorized search results', { timeout: 420000 }, async t => {
  const stack = await startStack({ flags: { logMessages: true } });
  t.after(stack.close);
  const { f, admin } = stack;
  const { project, secret } = await stack.register();
  const other = await stack.register();
  const base = `/api/monitoring/projects/${project.id}`;
  const read = async (path, options) => { const response = await f.request(base + path, options); return { status: response.status, body: await response.json() }; };
  const payload = record => ({ resourceLogs: [{ scopeLogs: [{ logRecords: [{ severityNumber: 9, eventName: 'probe.sent', ...record }] }] }] });
  const ingest = (body, key = secret) => f.request('/otlp/v1/logs', { method: 'POST', user: null, body, headers: { 'x-to-project-key': key } });

  await t.test('collection stays off until the owner turns it on', async () => {
    assert.equal((await ingest(payload({}))).status, 403);
    assert.deepEqual((await read('/log-settings')).body, { ingestion_enabled: false, retention_days: 7, messages_allowed: false, receiver_enabled: true });
    assert.equal((await read('/logs')).body.configured, false);
    assert.equal((await read('/log-settings', { method: 'PUT', body: { ingestion_enabled: true }, user: 'owner-b' })).status, 404);
    for (const body of [{}, { ingestion_enabled: 'yes' }, { retention_days: 30 }, { allow_messages: true }]) {
      assert.equal((await read('/log-settings', { method: 'PUT', body })).status, 400, JSON.stringify(body));
    }
    assert.equal((await read('/log-settings', { method: 'PUT', body: { ingestion_enabled: true } })).body.ingestion_enabled, true);
    assert.equal((await ingest(payload({}), other.secret)).status, 403, 'another application keeps its own switch');
  });

  await admin.query("update public.monitoring_log_settings set allow_messages=true, message_allowlist=array['Checkout failed'] where project_id=$1", [project.id]);
  const inventory = await stack.startService('inventory', { secret, version: '2.0.0' });
  const storefront = await stack.startService('storefront', { secret, version: '1.4.0', inventoryUrl: inventory.url });
  await generateTraffic(storefront.url, 3);
  await storefront.drain();
  await inventory.drain();

  const logs = (await read('/logs?range=1h&limit=100')).body;
  const spans = (await admin.query('select * from public.monitoring_spans where project_id=$1', [project.id])).rows;

  await t.test('both logging libraries are stored with structured fields and versions', () => {
    const count = event => logs.rows.filter(row => row.event_code === event).length;
    assert.equal(count('catalog.viewed'), 3);
    assert.equal(count('checkout.completed'), 8);
    assert.equal(count('checkout.failed'), 1);
    assert.equal(count('account.signin_required'), 3);
    assert.equal(count('stock.checked'), 8);
    assert.equal(count('stock.lookup_failed'), 1);
    const failed = logs.rows.find(row => row.event_code === 'checkout.failed');
    assert.deepEqual([failed.severity, failed.service_name, failed.environment, failed.service_version, failed.error_type, failed.message],
      ['ERROR', 'storefront', 'test', '1.4.0', 'Error', 'Checkout failed']);
    assert.equal(failed.attributes.route, '/checkout/:id');
    assert.equal(failed.attributes.status, 502);
    assert.ok(Number.isInteger(failed.attributes.duration_ms));
    assert.equal(logs.rows.find(row => row.event_code === 'stock.lookup_failed').attributes.attempt, 2);
  });

  await t.test('logs link to spans that were really recorded, across both services', async () => {
    const spanIds = new Set(spans.map(span => span.trace_id + span.span_id));
    for (const row of logs.rows.filter(row => row.event_code !== 'stock.worker_ready')) {
      assert.ok(spanIds.has(row.trace_id + row.span_id) || spans.some(span => span.trace_id === row.trace_id), row.event_code + ' has a retained trace');
    }
    const failed = logs.rows.find(row => row.event_code === 'checkout.failed');
    const related = (await read('/logs?range=1h&trace_id=' + failed.trace_id)).body;
    assert.deepEqual(related.rows.map(row => row.event_code).sort(), ['checkout.failed', 'stock.lookup_failed']);
    const worker = logs.rows.find(row => row.event_code === 'stock.worker_ready');
    assert.equal(worker.trace_id, null, 'background work has no invented trace');
    assert.equal(worker.attributes.job, 'stock.refresh');
  });

  await t.test('private values never reach storage and exporting logs creates no spans', async () => {
    const stored = JSON.stringify([(await admin.query('select * from public.monitoring_logs')).rows, spans]);
    for (const marker of ['PRIVATE_', 'unapproved_event', 'Catalog viewed', 'otlp']) assert.ok(!stored.includes(marker), marker);
    assert.equal(logs.rows.filter(row => row.message).length, 1, 'only the allowlisted literal is stored');
  });

  await t.test('filters, search, paging and history work together', async () => {
    const total = async query => (await read('/logs?range=1h&' + query)).body.summary.total;
    assert.equal(await total('service=inventory&severity=ERROR'), 1);
    assert.equal(await total('version=1.4.0&severity=WARN'), 3);
    assert.equal(await total('environment=production'), 0);
    assert.equal(await total('q=' + encodeURIComponent('/stock/:id')), 9);
    assert.equal(await total('q=' + encodeURIComponent('%')), 0, 'wildcards are literal text');
    const seen = [];
    for (let cursor = ''; cursor !== null;) {
      const page = (await read('/logs?range=1h&limit=7' + (cursor && '&cursor=' + encodeURIComponent(cursor)))).body;
      seen.push(...page.rows.map(row => row.id));
      cursor = page.next_cursor;
    }
    assert.equal(seen.length, logs.summary.total);
    assert.equal(new Set(seen).size, seen.length, 'pages never repeat a record');
    const twoDays = String(BigInt(Date.now() - 2 * 86400000) * 1000000n);
    assert.equal((await ingest(payload({ timeUnixNano: twoDays }))).status, 200);
    assert.equal(await total('event_code=probe.sent'), 0);
    assert.equal((await read('/logs?range=7d&event_code=probe.sent')).body.summary.total, 1);
  });

  await t.test('other accounts, other keys and browser database roles see nothing', async () => {
    assert.equal((await read('/logs', { user: 'owner-b' })).status, 404);
    assert.equal((await read('/logs', { user: null })).status, 401);
    assert.equal((await (await f.request(`/api/monitoring/projects/${other.project.id}/logs`)).json()).summary.total, 0);
    const claimed = payload({ attributes: [{ key: 'project_id', value: { stringValue: project.id } }] });
    await f.request(`/api/monitoring/projects/${other.project.id}/log-settings`, { method: 'PUT', body: { ingestion_enabled: true } });
    assert.equal((await ingest(claimed, other.secret)).status, 200);
    assert.deepEqual((await admin.query('select project_id from public.monitoring_logs where project_id=$1', [other.project.id])).rows, [{ project_id: other.project.id }]);
    for (const role of ['anon', 'authenticated']) {
      for (const sql of ['select 1 from public.monitoring_logs', 'select 1 from public.monitoring_log_settings',
        "select public.monitoring_search_logs_v1(gen_random_uuid(),'x','{}',1,null)", "select public.monitoring_ingest_logs_v1('x','[]')",
        "select public.monitoring_log_settings_v1(gen_random_uuid(),'x',true,1)", 'select public.monitoring_prune_logs_v1()']) {
        await admin.query('begin'); await admin.query('set local role ' + role);
        await assert.rejects(admin.query(sql), { code: '42501' }, role + ': ' + sql);
        await admin.query('rollback');
      }
    }
    await admin.query('begin'); await admin.query('set local role service_role');
    await assert.rejects(admin.query('select 1 from public.monitoring_logs'), { code: '42501' }, 'the backend role must use the RPCs');
    await admin.query('rollback');
  });

  await t.test('limits reject oversized input and retention removes expired logs', async () => {
    const record = payload({}).resourceLogs[0].scopeLogs[0].logRecords[0];
    const many = count => ({ resourceLogs: [{ scopeLogs: [{ logRecords: Array(count).fill(record) }] }] });
    assert.equal((await ingest(many(101))).status, 413);
    assert.equal((await ingest(payload({ body: { stringValue: 'x'.repeat(300000) } }))).status, 413);
    await assert.rejects(admin.query("insert into public.monitoring_logs(project_id,delivery_key,received_at,expires_at,occurred_at,service_name,severity_number,event_code,attributes) values($1,repeat('a',64),now(),now(),now(),'x',9,'x','{\"password\":\"x\"}')", [project.id]), { code: '23514' });
    await admin.query("update public.monitoring_logs set received_at=now()-interval '3 days', expires_at=now()+interval '4 days' where project_id=$1 and event_code='catalog.viewed'", [project.id]);
    assert.equal((await read('/log-settings', { method: 'PUT', body: { retention_days: 2 } })).body.retention_days, 2);
    assert.equal((await read('/logs?range=7d&event_code=catalog.viewed')).body.summary.total, 0, 'expired logs are hidden before cleanup');
    const pruned = await stack.supabase.rpc('monitoring_prune_logs_v1');
    assert.equal(pruned.data, 3);
    assert.equal((await read('/log-settings', { method: 'PUT', body: { ingestion_enabled: false } })).body.ingestion_enabled, false);
    assert.equal((await ingest(payload({}))).status, 403);
    assert.ok((await read('/logs?range=1h')).body.summary.total > 0, 'turning collection off keeps retained history');
  });
});

test('trace collection works with log collection switched off', { timeout: 300000 }, async t => {
  const stack = await startStack();
  t.after(stack.close);
  const { secret, project } = await stack.register();
  await stack.f.request(`/api/monitoring/projects/${project.id}/log-settings`, { method: 'PUT', body: { ingestion_enabled: true } });
  const inventory = await stack.startService('inventory', { secret, logs: false });
  await (await fetch(inventory.url + '/stock/1')).arrayBuffer();
  await inventory.drain();
  const count = async table => (await stack.admin.query(`select count(*)::integer count from public.${table}`)).rows[0].count;
  assert.ok(await count('monitoring_spans') > 0);
  assert.equal(await count('monitoring_logs'), 0);
});
