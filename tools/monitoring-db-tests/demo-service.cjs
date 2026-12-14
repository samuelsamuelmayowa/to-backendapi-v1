'use strict';
// Controlled loopback services for local acceptance. Never loads a .env file.
// "storefront" logs with Pino and calls "inventory"; "inventory" logs with
// Winston and uses PostgreSQL and a Redis-protocol cache.
const express = require('express');
const { createMonitoringLoggerFromEnv, pinoHook, winstonTransport } = require('../../examples/monitoring-node/monitoring-logs.cjs');

const role = process.env.DEMO_ROLE;
for (const key of ['DEMO_INVENTORY_URL', 'DEMO_PAYMENTS_URL']) {
  if (process.env[key] && !/^http:\/\/(?:localhost|127\.0\.0\.1):\d+$/.test(process.env[key])) throw new Error('Loopback dependencies only');
}
const monitor = createMonitoringLoggerFromEnv();
const app = express();
let cleanup = async () => {};

if (role === 'storefront') {
  const log = require('pino')({ level: 'debug', hooks: { logMethod: pinoHook(monitor) } }, { write() {} });
  app.get('/products', (req, res) => {
    log.info({ eventCode: 'catalog.viewed', route: '/products', method: 'GET', status: 200 }, 'Catalog viewed');
    res.json({ products: [] });
  });
  app.get('/checkout/:id', async (req, res) => {
    const started = performance.now();
    const stock = await fetch(process.env.DEMO_INVENTORY_URL + '/stock/' + (req.params.id === '13' ? 'unavailable' : req.params.id));
    await stock.arrayBuffer();
    const payment = await fetch(process.env.DEMO_PAYMENTS_URL + '/charge');
    await payment.arrayBuffer();
    const status = stock.ok && payment.ok ? 200 : 502;
    const fields = { route: '/checkout/:id', method: 'GET', status, durationMs: performance.now() - started };
    if (status === 200) log.info({ eventCode: 'checkout.completed', ...fields, password: 'PRIVATE_PASSWORD', customer: { email: 'PRIVATE_EMAIL' } }, 'Checkout completed');
    else log.error({ eventCode: 'checkout.failed', errorType: 'Error', ...fields }, 'Checkout failed');
    res.status(status).json({ controlled: true });
  });
  app.get('/account', (req, res) => {
    log.warn({ eventCode: 'account.signin_required', route: '/account', status: 401 }, 'Authorization: Bearer PRIVATE_TOKEN');
    res.status(401).json({ controlled: true });
  });
  // No eventCode: this application log must never leave the process.
  app.get('/unapproved', (req, res) => { log.error({ secret: 'PRIVATE_SECRET' }, 'PRIVATE_UNAPPROVED'); res.json({ controlled: true }); });
} else if (role === 'inventory') {
  const winston = require('winston');
  const { Pool } = require('pg');
  const Redis = require('ioredis');
  const log = winston.createLogger({ level: 'debug', transports: [winstonTransport(require('winston-transport'), monitor)] });
  const pool = new Pool({ host: '127.0.0.1', port: Number(process.env.DEMO_DB_PORT), user: 'postgres', password: process.env.DEMO_DB_PASSWORD, database: 'postgres', max: 2 });
  const cache = new Redis({ host: '127.0.0.1', port: Number(process.env.DEMO_CACHE_PORT), enableReadyCheck: false, maxRetriesPerRequest: 1 });
  cache.on('error', () => {});
  app.get('/stock/:id', async (req, res) => {
    await cache.get('stock');
    await pool.query('select $1::integer as available /* PRIVATE_QUERY */', [1]);
    if (req.params.id === 'unavailable') {
      log.error('Stock lookup failed', { eventCode: 'stock.lookup_failed', errorType: 'TimeoutError', route: '/stock/:id', attempt: 2 });
      return res.status(503).json({ controlled: true });
    }
    log.info('Stock checked', { eventCode: 'stock.checked', route: '/stock/:id', status: 200 });
    res.json({ available: 1 });
  });
  // Background work has no request, so its log has no trace context.
  log.info('Stock worker ready', { eventCode: 'stock.worker_ready', job: 'stock.refresh' });
  cleanup = async () => { cache.disconnect(); await pool.end(); };
} else throw new Error('DEMO_ROLE must be storefront or inventory');

const server = app.listen(Number(process.env.DEMO_PORT || 0), '127.0.0.1', () => console.log(`demo port=${server.address().port}`));
// The parent closes stdin to drain: flush logs, then let the trace preload's
// beforeExit hook flush spans once nothing else keeps the process alive.
process.stdin.once('end', async () => {
  server.close(); server.closeAllConnections();
  await cleanup(); await monitor.shutdown();
});
process.stdin.resume();
