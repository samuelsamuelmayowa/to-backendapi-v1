'use strict';
// Disposable Phase 2B stack: real PostgreSQL + real migrations + real HTTP
// routes + real instrumented services, all on 127.0.0.1. No .env is loaded and
// nothing contacts Supabase, Render or Vercel.
//
//   Tests:   const stack = await startStack(); ... await stack.close()
//   Browser: node tools/monitoring-db-tests/local-stack.cjs   (API on :8000)
//            add --with-releases for a synthetic release history
//            then start the frontend with the VITE_MONITORING_* flags on :5173
const fs = require('node:fs/promises');
const net = require('node:net');
const http = require('node:http');
const path = require('node:path');
const { randomBytes } = require('node:crypto');
const { spawn } = require('node:child_process');
const { Client } = require('pg');
const { stopDisposablePostgres } = require('./stop-disposable-postgres.cjs');
const { createPgSupabase } = require('./pg-supabase.cjs');
const { fixture, register } = require('../../tests/helpers/monitoringFixture');

const ROOT = path.resolve(__dirname, '../..');
const MIGRATIONS = path.join(ROOT, 'supabase/migrations');
const listen = server => new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
const stop = server => new Promise(resolve => { server.close(resolve); server.closeAllConnections?.(); });

async function freePort() {
  const server = net.createServer();
  const port = await listen(server);
  await stop(server);
  return port;
}

async function startPostgres() {
  const { default: EmbeddedPostgres } = await import('embedded-postgres');
  const port = await freePort();
  const data = path.join(__dirname, '.data');
  await fs.mkdir(data, { recursive: true });
  const databaseDir = await fs.mkdtemp(path.join(data, 'stack-'));
  const password = randomBytes(24).toString('hex');
  const database = new EmbeddedPostgres({ databaseDir, user: 'postgres', password, port, persistent: true,
    initdbFlags: ['--encoding=UTF8', '--no-locale', '--no-sync'],
    postgresFlags: ['-h', '127.0.0.1', '-c', 'shared_buffers=32MB', '-c', 'max_connections=25'], onLog() {}, onError() {} });
  const config = { host: '127.0.0.1', port, user: 'postgres', password, database: 'postgres', connectionTimeoutMillis: 5000 };
  let started = false;
  const close = async () => {
    if (started) await stopDisposablePostgres(database);
    await fs.rm(databaseDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  };
  try {
    await database.initialise();
    await database.start();
    started = true;
    const admin = new Client(config);
    await admin.connect();
    // Supabase's default privileges grant new objects to browser roles. Reproduce
    // them so a migration that forgets to revoke access fails these tests.
    await admin.query(`create role anon; create role authenticated; create role service_role bypassrls;
      grant usage on schema public to anon, authenticated, service_role;
      alter default privileges in schema public grant all on tables to anon, authenticated, service_role;
      alter default privileges in schema public grant execute on functions to anon, authenticated, service_role;`);
    const applied = (await fs.readdir(MIGRATIONS)).filter(file => /_monitoring_.*\.sql$/.test(file)).sort();
    for (const file of applied) {
      try { await admin.query(await fs.readFile(path.join(MIGRATIONS, file), 'utf8')); }
      catch (error) { throw new Error(`Migration ${file} failed: ${error.message}`); }
    }
    return { admin, config, applied, close: async () => { await admin.end().catch(() => {}); await close(); } };
  } catch (error) { await close(); throw error; }
}

// Enough of the Redis protocol for GET/SET. Client instrumentation is real;
// the server is a stub because no Redis installation is available locally.
function createCacheStub() {
  const server = net.createServer(socket => {
    socket.on('error', () => {});
    socket.on('data', chunk => {
      const commands = String(chunk).match(/\*\d+\r\n(?:\$\d+\r\n[^\r]*\r\n)+/g) ?? [];
      socket.write(commands.map(command => /\r\nget\r\n/i.test(command) ? '$1\r\n1\r\n' : '+OK\r\n').join(''));
    });
  });
  server.closeAllConnections = () => {};
  return server;
}

async function startStack({ flags = {}, fixtureOptions = {} } = {}) {
  const enabled = { advancedTraces: true, advancedIngest: true, deepSpans: true, logExplorer: true, logIngestion: true,
    logMessages: false, serviceMap: true, dependencyNames: true, deployments: true, ...flags };
  process.env.MONITORING_OBSERVABILITY_ENABLED = 'true';
  const closers = [];
  const close = async () => { for (const closer of closers.reverse()) await closer(); closers.length = 0; };
  try {
    const postgres = await startPostgres();
    closers.push(postgres.close);
    const supabase = createPgSupabase(postgres.config);
    closers.push(supabase.close);
    const f = await fixture({ storage: supabase, ...enabled, ...fixtureOptions });
    closers.push(f.close);
    const payments = http.createServer((req, res) => setTimeout(() => res.end('controlled payment'), 15));
    const paymentsPort = await listen(payments);
    closers.push(() => stop(payments));
    const cache = createCacheStub(), sockets = new Set();
    cache.on('connection', socket => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)); });
    const cachePort = await listen(cache);
    closers.push(() => { for (const socket of sockets) socket.destroy(); return stop(cache); });

    async function startService(role, { secret, version, inventoryUrl, logs = true, env: extra = {} }) {
      const env = {};
      for (const key of ['PATH', 'Path', 'SystemRoot', 'COMSPEC', 'PATHEXT', 'WINDIR', 'TEMP', 'TMP', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA']) {
        if (process.env[key]) env[key] = process.env[key];
      }
      Object.assign(env, {
        DEMO_ROLE: role, DEMO_INVENTORY_URL: inventoryUrl ?? '', DEMO_PAYMENTS_URL: `http://localhost:${paymentsPort}`,
        DEMO_DB_PORT: String(postgres.config.port), DEMO_DB_PASSWORD: postgres.config.password, DEMO_CACHE_PORT: String(cachePort),
        MONITORING_DEEP_SPANS_ENABLED: 'true', MONITORING_DEPENDENCY_NAMES_ENABLED: 'true',
        OTEL_SERVICE_NAME: role, OTEL_DEPLOYMENT_ENVIRONMENT: 'test', MONITORING_SERVICE_VERSION: version ?? '',
        OTEL_TRACES_EXPORTER: 'otlp', OTEL_METRICS_EXPORTER: 'none', OTEL_LOGS_EXPORTER: 'none',
        OTEL_EXPORTER_OTLP_TRACES_PROTOCOL: 'http/json', OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: f.root + '/otlp/v1/traces',
        OTEL_EXPORTER_OTLP_TRACES_HEADERS: 'x-to-project-key=' + secret, OTEL_NODE_RESOURCE_DETECTORS: 'env',
        OTEL_NODE_ENABLED_INSTRUMENTATIONS: 'http,express,undici,pg,ioredis',
        MONITORING_LOGS_ENABLED: String(logs), MONITORING_LOGS_ENDPOINT: f.root + '/otlp/v1/logs', MONITORING_LOGS_KEY: secret,
        MONITORING_LOG_MESSAGES_ENABLED: 'true', ...extra,
      });
      const child = spawn(process.execPath, ['--require', path.join(ROOT, 'examples/monitoring-node/monitoring-preload.cjs'),
        path.join(__dirname, 'demo-service.cjs')], { cwd: ROOT, env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
      let errors = '';
      child.stderr.on('data', chunk => { errors = (errors + chunk).slice(-2000); });
      const exited = new Promise(resolve => child.once('exit', resolve));
      closers.push(async () => { if (child.exitCode === null && child.signalCode === null) { child.kill(); await exited; } });
      const port = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(role + ' did not start: ' + errors)), 90000);
        let output = '';
        child.stdout.on('data', chunk => {
          output += chunk;
          const ready = output.match(/demo port=(\d+)/);
          if (ready) { clearTimeout(timer); resolve(Number(ready[1])); }
        });
        child.once('exit', code => { clearTimeout(timer); reject(new Error(`${role} exited (${code}): ${errors}`)); });
      });
      return { url: 'http://127.0.0.1:' + port, stderr: () => errors,
        async drain() { child.stdin.end(); if (await exited !== 0) throw new Error(role + ' drain failed: ' + errors); } };
    }
    return { ...postgres, f, supabase, startService, register: () => register(f), close };
  } catch (error) { await close(); throw error; }
}

async function generateTraffic(url, rounds = 6) {
  for (let i = 0; i < rounds; i++) {
    for (const route of ['/products', '/checkout/7', '/checkout/8', i % 3 ? '/checkout/9' : '/checkout/13', '/account', '/unapproved']) {
      await (await fetch(url + route)).arrayBuffer();
    }
  }
}

// SYNTHETIC release history for the browser: real events and storage, but the
// before/after requests are generated rows, not recorded traffic.
async function seedReleases({ admin, f }, project, secret) {
  const ago = minutes => new Date(Date.now() - minutes * 60000).toISOString();
  const day = 1440;
  for (const [id, service, version, status, start, end] of [
    ['build-38', 'storefront', '1.3.0', 'succeeded', 12 * day, 12 * day - 4], ['build-39', 'inventory', '1.9.0', 'succeeded', 9 * day, 9 * day - 3],
    ['build-40', 'storefront', '1.3.1', 'failed', 6 * day, 6 * day - 6], ['build-41', 'inventory', '2.0.0', 'succeeded', 2 * day, 2 * day - 5],
    ['build-42', 'storefront', '1.4.0', 'succeeded', 100, 95], ['build-43', 'inventory', null, 'succeeded', 70, 68], ['build-44', 'storefront', '1.4.1', 'started', 2]]) {
    const response = await f.request('/otlp/v1/deployments', { method: 'POST', user: null, headers: { 'x-to-project-key': secret },
      body: { deployment_id: id, service, environment: 'production', status, ...(version && { version }), commit: 'abcdef' + id.slice(-2), source: 'ci', started_at: ago(start), ...(end && { finished_at: ago(end) }) } });
    if (!response.ok) throw new Error('Release fixture failed: ' + await response.text());
  }
  await admin.query(`insert into public.monitoring_spans(project_id,started_at,service_name,trace_id,span_id,http_method,http_route,http_status,duration_ms,span_error,span_kind,span_name,environment,service_version)
    select $1, now()-make_interval(mins=>side.minute,secs=>i*15), 'storefront', md5(side.name||i), substr(md5(i||side.name),1,16), 'GET',
      case when i%3=0 then '/products' else '/checkout/:id' end, case when side.name='after' and i%12=1 then 500 else 200 end,
      case when i%3=0 then 40 else side.duration end+i%25, side.name='after' and i%12=1, 'SERVER', 'HTTP SERVER GET', 'production', side.version
    from generate_series(1,180) i, (values('before',100,120,'1.3.1'),('after',36,460,'1.4.0')) side(name,minute,duration,version)`, [project.id]);
}

async function main() {
  const jwt = require('jsonwebtoken');
  const { issueSessionCookies, ensureCsrfCookie, requireSession } = require('../../middleware/sessionCookie');
  const user = { id: 'local-tester', name: 'Local tester', email: 'local@example.invalid' };
  const stack = await startStack({ fixtureOptions: { port: 8000, mount(app) {
    // Local sign-in stub for the browser only; production authentication is untouched.
    app.get('/api/session', (req, res) => {
      if (req.cookies?.to_session) return requireSession(req, res, () => res.json({ authenticated: true, user, csrfToken: ensureCsrfCookie(req, res) }));
      const token = jwt.sign({ userId: user.id, email: user.email }, process.env.JWT_SECRET, { expiresIn: '8h' });
      return res.json({ authenticated: true, user, csrfToken: issueSessionCookies(res, token) });
    });
  } } });
  const created = await stack.f.request('/api/monitoring/projects', { user: user.id, method: 'POST', body: { name: 'Demo shop', runtime: 'nodejs', environment: 'development' } });
  const { project } = await created.json();
  const { secret } = await (await stack.f.request(`/api/monitoring/projects/${project.id}/keys`, { user: user.id, method: 'POST' })).json();
  await stack.f.request('/api/monitoring/projects', { user: user.id, method: 'POST', body: { name: 'Empty app', runtime: 'nodejs', environment: 'development' } });
  if (!process.argv.includes('--logs-off')) {
    await stack.f.request(`/api/monitoring/projects/${project.id}/log-settings`, { user: user.id, method: 'PUT', body: { ingestion_enabled: true } });
  }
  const inventory = await stack.startService('inventory', { secret, version: '2.0.0' });
  const storefront = await stack.startService('storefront', { secret, version: '1.4.0', inventoryUrl: inventory.url });
  await generateTraffic(storefront.url, Number(process.env.DEMO_ROUNDS || 8));
  if (process.argv.includes('--with-releases')) await seedReleases(stack, project, secret);
  console.log(`Local stack ready: API ${stack.f.root}; storefront ${storefront.url}; project ${project.id}`);
  const shutdown = () => stack.close().finally(() => process.exit());
  process.once('SIGINT', shutdown); process.once('SIGTERM', shutdown);
  return { ...stack, project, secret, storefront, inventory };
}
if (require.main === module) main().catch(error => { console.error(error); process.exit(1); });

module.exports = { startStack, startPostgres, generateTraffic };
