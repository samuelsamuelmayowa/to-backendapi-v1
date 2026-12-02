'use strict';
const express = require('express');
const http = require('node:http');
const { randomUUID, timingSafeEqual } = require('node:crypto');
const jwt = require('jsonwebtoken');
const { WebSocketServer, WebSocket } = require('ws');
const { createDocker } = require('./docker');
const { createWorkspaceManager, validId } = require('./workspaces');

function safeEqual(left, right) { const a = Buffer.from(String(left || '')), b = Buffer.from(String(right || '')); return a.length === b.length && timingSafeEqual(a, b); }
function createRunner({ env = process.env, manager = createWorkspaceManager({ docker: createDocker(), env }) } = {}) {
  if (String(env.LINUX_RUNNER_SECRET || '').length < 32 || String(env.LINUX_TICKET_SECRET || '').length < 32) throw new Error('Runner and ticket secrets must each contain at least 32 characters.');
  const publicUrl = new URL(env.LINUX_RUNNER_PUBLIC_URL);
  if (publicUrl.protocol !== 'https:' && !(env.NODE_ENV !== 'production' && publicUrl.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(publicUrl.hostname))) throw new Error('The public runner URL must use HTTPS.');
  const origins = new Set(String(env.FRONTEND_ORIGINS || '').split(',').map(value => value.trim()).filter(Boolean));
  if (!origins.size) throw new Error('Set FRONTEND_ORIGINS to the exact allowed frontend origins.');
  const app = express(), server = http.createServer(app);
  const wss = new WebSocketServer({ noServer: true, maxPayload: 16384, perMessageDeflate: false });
  const clients = new Map(), tickets = new Map();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '2kb' }));
  app.get('/health', (req, res) => res.json({ service: 'linux-runner', ok: true }));
  app.use((req, res, next) => {
    res.set('Cache-Control', 'no-store');
    if (!safeEqual(req.get('Authorization'), `Bearer ${env.LINUX_RUNNER_SECRET}`)) return res.status(401).json({ message: 'Not authorized.' });
    next();
  });
  app.param('id', (req, res, next, id) => validId(id) ? next() : res.status(400).json({ message: 'Invalid workspace.' }));
  const action = fn => async (req, res, next) => { try { res.json(await fn(req)); } catch (error) { next(error); } };
  app.post('/workspaces/:id/connect', action(async req => {
    const workspace = await manager.ensure(req.params.id);
    const jti = randomUUID();
    const token = jwt.sign({ workspace: workspace.id }, env.LINUX_TICKET_SECRET, { algorithm: 'HS256', audience: 'linux-terminal', issuer: 'to-linux-runner', expiresIn: 30, jwtid: jti });
    // Short-lived, single-use ticket. No account cookie or runner secret goes to the browser.
    tickets.set(jti, Date.now() + 30000);
    const url = new URL('/terminal', publicUrl); url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'; url.searchParams.set('ticket', token);
    return { ...workspace, terminalUrl: url.href, connectionMinutes: 15, capabilities: { shell: true, savedHome: true, sudo: false, systemd: false, internet: false } };
  }));
  app.get('/workspaces/:id/files', action(req => {
    if (typeof req.query.path !== 'string' || req.query.path.length > 2048) throw Object.assign(new Error('Invalid path.'), { statusCode: 400 });
    return manager.files(req.params.id, req.query.path);
  }));
  app.post('/workspaces/:id/stop', action(async req => {
    clients.get(req.params.id)?.close(1000, 'Session stopped. Your home folder is saved.');
    return manager.stop(req.params.id);
  }));
  app.use((error, req, res, next) => { // No Docker details or host paths in responses.
    res.status([400, 404, 429].includes(error.statusCode) ? error.statusCode : 503).json({ message: error.statusCode === 400 ? error.message : 'Workspace operation unavailable.' });
  });
  server.on('upgrade', (request, socket, head) => {
    try {
      const url = new URL(request.url, 'http://localhost');
      if (url.pathname !== '/terminal' || !origins.has(request.headers.origin)) throw new Error('Invalid origin.');
      const claims = jwt.verify(url.searchParams.get('ticket'), env.LINUX_TICKET_SECRET, { algorithms: ['HS256'], audience: 'linux-terminal', issuer: 'to-linux-runner' });
      if (!validId(claims.workspace) || !tickets.has(claims.jti) || tickets.get(claims.jti) < Date.now()) throw new Error('Invalid ticket.');
      tickets.delete(claims.jti);
      wss.handleUpgrade(request, socket, head, client => wss.emit('connection', client, claims.workspace));
    } catch { socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n'); }
  });
  wss.on('connection', async (client, id) => {
    clients.get(id)?.close(1000, 'Connected from another tab.');
    clients.set(id, client);
    let terminal, alive = true, bytes = 0, windowStarted = Date.now();
    const expiry = setTimeout(() => client.close(1000, 'Reconnect to continue. Your files are saved.'), 15 * 60000);
    client.on('pong', () => { alive = true; });
    const heartbeat = setInterval(() => { if (!alive) return client.terminate(); alive = false; client.ping(); }, 30000);
    const cleanup = () => { clearTimeout(expiry); clearInterval(heartbeat); terminal?.socket.destroy(); if (clients.get(id) === client) clients.delete(id); };
    client.on('close', cleanup); client.on('error', cleanup);
    client.on('message', raw => {
      if (!terminal) return;
      if (Date.now() - windowStarted > 1000) { bytes = 0; windowStarted = Date.now(); }
      bytes += raw.length;
      if (bytes > 65536) return client.close(1008, 'Input rate exceeded.');
      try {
        const message = JSON.parse(raw.toString());
        if (message.type === 'input' && typeof message.data === 'string' && message.data.length <= 8192) {
          manager.touch(id); terminal.socket.write(message.data);
        } else if (message.type === 'resize' && Number.isInteger(message.cols) && Number.isInteger(message.rows) && message.cols >= 20 && message.cols <= 300 && message.rows >= 5 && message.rows <= 100) {
          terminal.resize(message.cols, message.rows).catch(() => {});
        }
      } catch { client.close(1008, 'Invalid terminal message.'); }
    });
    try {
      terminal = await manager.terminal(id, 100, 28);
      if (client.readyState !== WebSocket.OPEN) { cleanup(); return; }
      client.send(JSON.stringify({ type: 'ready' }));
      terminal.socket.on('data', data => {
        if (client.readyState !== WebSocket.OPEN) return;
        if (client.bufferedAmount > 1024 * 1024) return client.close(1008, 'Output limit exceeded.');
        client.send(data, { binary: true });
      });
      terminal.socket.on('end', () => client.close(1000, 'Terminal ended.'));
      terminal.socket.on('error', () => client.close(1011, 'Terminal connection ended.'));
      terminal.socket.resume();
    } catch { client.close(1011, 'Unable to start the terminal.'); }
  });
  const sweepTimer = setInterval(() => {
    for (const [jti, expires] of tickets) if (expires < Date.now()) tickets.delete(jti);
    manager.sweep().catch(() => console.error('Linux workspace cleanup unavailable.'));
  }, 60000);
  sweepTimer.unref();
  return { app, server, close: () => { clearInterval(sweepTimer); for (const client of wss.clients) client.terminate(); wss.close(); server.close(); } };
}
if (require.main === module) {
  const runner = createRunner();
  runner.server.listen(Number(process.env.PORT || 8090), '127.0.0.1', () => console.log('Linux sandbox runner listening behind the HTTPS proxy.'));
}
module.exports = { createRunner, safeEqual };
