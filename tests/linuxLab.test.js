'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const express = require('express');
const { PassThrough } = require('node:stream');
const { once } = require('node:events');
const { WebSocket } = require('ws');
const { createLinuxLabClient } = require('../services/linuxLabClient');
const { createLinuxLabRouter } = require('../routes/linuxLab');
const { createRunner } = require('../linux-runner/server');
const { containerConfig, createWorkspaceManager } = require('../linux-runner/workspaces');
const { createHomeStorage, quotaCommands } = require('../linux-runner/storage');

const id = 'a'.repeat(64), otherId = 'b'.repeat(64);
const env = { NODE_ENV: 'test', LINUX_RUNNER_URL: 'http://localhost:8090', LINUX_RUNNER_SECRET: 'r'.repeat(40), LINUX_TICKET_SECRET: 't'.repeat(40), LINUX_WORKSPACE_SECRET: 'w'.repeat(40), LINUX_RUNNER_PUBLIC_URL: 'http://localhost:8090', FRONTEND_ORIGINS: 'http://localhost:5173' };
async function listen(server) { server.listen(0, '127.0.0.1'); await once(server, 'listening'); return `http://127.0.0.1:${server.address().port}`; }
function close(server) { server.closeAllConnections?.(); return new Promise(resolve => server.close(resolve)); }

test('Runner client derives a stable private workspace per authenticated student', async () => {
  const requests = [];
  const client = createLinuxLabClient({ env, fetchImpl: async (url, options) => { requests.push({ url, options }); return { ok: true, json: async () => ({ ok: true }) }; } });
  await client.connect('student-one'); await client.files('student-one', '/home/student/a b'); await client.connect('student-two');
  assert.equal(new URL(requests[0].url).pathname.split('/')[2], new URL(requests[1].url).pathname.split('/')[2]);
  assert.notEqual(new URL(requests[0].url).pathname.split('/')[2], new URL(requests[2].url).pathname.split('/')[2]);
  assert.ok(!requests[0].url.includes('student-one'));
  assert.equal(requests[0].options.headers.Authorization, `Bearer ${env.LINUX_RUNNER_SECRET}`);
  assert.equal(requests[0].options.redirect, 'error');
  assert.ok(requests[1].url.includes('%2Fhome%2Fstudent%2Fa%20b'));
});
test('Disabled and insecure production runner configurations fail closed', async () => {
  const missing = createLinuxLabClient({ env: {} });
  assert.equal(missing.configured(), false);
  await assert.rejects(missing.connect('student'), error => error.statusCode === 503);
  const insecure = createLinuxLabClient({ env: { ...env, NODE_ENV: 'production' } });
  await assert.rejects(insecure.connect('student'), /HTTPS/);
});
test('API ignores browser-supplied owner IDs and requires authentication', async () => {
  const calls = [], app = express(); app.use(express.json());
  app.use('/api/linux-lab', createLinuxLabRouter({
    authenticate(req, res, next) { if (req.headers.authorization !== 'Bearer test') return res.sendStatus(401); req.linuxStudent = { ownerId: 'trusted-student' }; next(); },
    limiter(req, res, next) { next(); },
    service: { open: async owner => { calls.push(owner); return { id }; }, files: async (owner, path) => { calls.push(owner); return { path }; } }
  }));
  const server = http.createServer(app), base = await listen(server);
  try {
    assert.equal((await fetch(`${base}/api/linux-lab/status`)).status, 401);
    const response = await fetch(`${base}/api/linux-lab/connect`, { method: 'POST', headers: { Authorization: 'Bearer test', 'Content-Type': 'application/json' }, body: JSON.stringify({ ownerId: 'victim', workspaceId: otherId }) });
    assert.equal(response.status, 200); assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.deepEqual(calls, ['trusted-student']);
    assert.equal((await fetch(`${base}/api/linux-lab/files?ownerId=victim&path=/home/student`, { headers: { Authorization: 'Bearer test' } })).status, 200);
    assert.deepEqual(calls, ['trusted-student', 'trusted-student']);
  } finally { await close(server); }
});
test('Sandbox has a saved home, no network, no host bind mounts, and resource limits', () => {
  const config = containerConfig(id, env);
  assert.equal(config.User, '1000:1000'); assert.equal(config.HostConfig.Runtime, 'runsc');
  assert.equal(config.HostConfig.NetworkMode, 'none'); assert.equal(config.HostConfig.ReadonlyRootfs, true);
  assert.equal(config.HostConfig.LogConfig.Config['max-file'], '2');
  assert.deepEqual(config.HostConfig.CapDrop, ['ALL']); assert.deepEqual(config.HostConfig.SecurityOpt, ['no-new-privileges:true']);
  assert.equal(config.HostConfig.Mounts.length, 1); assert.equal(config.HostConfig.Mounts[0].Type, 'volume');
  assert.equal(config.HostConfig.Mounts[0].Target, '/home/student'); assert.ok(config.HostConfig.Memory <= 512 * 1024 * 1024);
  assert.ok(config.Env.every(value => !value.includes('SECRET')));
  assert.throws(() => containerConfig('../host', env), /Invalid workspace/);
  assert.throws(() => containerConfig(id, { NODE_ENV: 'production', LINUX_SANDBOX_RUNTIME: 'runc' }), /runsc/);
});
test('Stopping a workspace keeps its home; restarting reuses the container and home', async () => {
  const calls = [], containers = [];
  const docker = { async request(method, path, body) {
    calls.push({ method, path, body });
    if (method === 'GET') return containers;
    if (path.startsWith('/containers/create')) containers.push({ State: 'created', Labels: { 'to.linux.workspace': id } });
    if (path.endsWith('/start')) containers[0].State = 'running';
    if (path.includes('/stop')) containers[0].State = 'exited';
    return {};
  } };
  const manager = createWorkspaceManager({ docker, env, prepareHome: async () => {} });
  await Promise.all([manager.ensure(id), manager.ensure(id)]);
  await manager.stop(id); await manager.ensure(id);
  assert.equal(calls.filter(call => call.path.startsWith('/containers/create')).length, 1);
  assert.equal(calls.filter(call => call.path.endsWith('/start')).length, 2);
  assert.ok(!calls.some(call => call.method === 'DELETE' || call.path.includes('/volumes/')));
});
test('Global capacity is enforced across concurrent students', async () => {
  const containers = [];
  const docker = { async request(method, path, body) {
    if (method === 'GET') return [...containers];
    if (path.startsWith('/containers/create')) containers.push({ State: 'created', Labels: body.Labels });
    if (path.endsWith('/start')) containers.at(-1).State = 'running';
    return {};
  } };
  const manager = createWorkspaceManager({ docker, env: { ...env, LINUX_MAX_RUNNING: '1' }, prepareHome: async () => {} });
  const results = await Promise.allSettled([manager.ensure(id), manager.ensure(otherId)]);
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
  assert.equal(results.find(result => result.status === 'rejected').reason.statusCode, 429);
});
test('Terminal tickets are short-lived, single-use and bound to the trusted frontend origin', async () => {
  let touched = false;
  const manager = { ensure: async workspace => ({ id: workspace, persistentHome: true }), files: async () => ({}), stop: async () => ({}), touch: () => { touched = true; }, sweep: async () => {}, terminal: async () => ({ socket: new PassThrough(), resize: async () => {} }) };
  const runner = createRunner({ env, manager }), base = await listen(runner.server);
  let client;
  try {
    assert.equal((await fetch(`${base}/workspaces/${id}/connect`, { method: 'POST' })).status, 401);
    const response = await fetch(`${base}/workspaces/${id}/connect`, { method: 'POST', headers: { Authorization: `Bearer ${env.LINUX_RUNNER_SECRET}` } });
    assert.equal(response.status, 200);
    const data = await response.json(), ticket = new URL(data.terminalUrl).search;
    const target = base.replace('http:', 'ws:') + '/terminal' + ticket;
    const rejected = new WebSocket(target, { origin: 'https://untrusted.example' }); rejected.on('error', () => {});
    const [badResponse] = await once(rejected, 'unexpected-response'); assert.ok(badResponse);
    client = new WebSocket(target, { origin: 'http://localhost:5173' });
    const [message] = await once(client, 'message'); assert.equal(JSON.parse(message).type, 'ready');
    const echoed = once(client, 'message'); client.send(JSON.stringify({ type: 'input', data: 'pwd\r' }));
    const [output] = await echoed; assert.equal(output.toString(), 'pwd\r'); assert.equal(touched, true);
    const replay = new WebSocket(target, { origin: 'http://localhost:5173' }); replay.on('error', () => {});
    await once(replay, 'unexpected-response');
    replay.terminate(); rejected.terminate();
  } finally { client?.terminate(); runner.close(); }
});
test('Saved homes fail closed without production disk quota configuration', async () => {
  assert.throws(() => createHomeStorage({ docker: {}, env: { NODE_ENV: 'production', LINUX_ALLOW_UNQUOTED_DEV: 'true' } }), /XFS/);
  assert.throws(() => quotaCommands('/safe;rm', 10000, 512), /Invalid/);
  assert.throws(() => quotaCommands('/safe', -1, 512), /Invalid/);
  assert.ok(quotaCommands('/safe', 10000, 512).includes('limit -p bsoft=512m bhard=512m isoft=20000 ihard=20000 10000'));
});
test('XFS home quotas verify enforcement, preserve project IDs and reject wrong filesystems', async () => {
  const volume = { Name: `to-linux-home-${id}`, Mountpoint: '/storage/homes/a', Labels: { 'to.linux.project': '10001' } }, calls = [];
  const docker = { request: async () => ({ Volumes: [volume] }) };
  const storageEnv = { NODE_ENV: 'production', LINUX_STORAGE_MOUNT: '/storage' };
  const filesystem = { realpath: async value => value, statfs: async () => ({ type: 0x58465342 }) };
  const prepare = createHomeStorage({ docker, env: storageEnv, filesystem, execFileImpl: async (file, args) => { calls.push({ file, args }); return { stdout: 'Accounting: ON\nEnforcement: ON', stderr: '' }; } });
  await prepare(id);
  assert.equal(calls.length, 2); assert.ok(calls[1].args.includes('project -s -p /storage/homes/a 10001'));
  const wrongFs = createHomeStorage({ docker, env: storageEnv, filesystem: { ...filesystem, statfs: async () => ({ type: 1 }) }, execFileImpl: async () => { throw new Error('Must not reach quota setup.'); } });
  await assert.rejects(wrongFs(id), /XFS/);
  const disabledQuota = createHomeStorage({ docker, env: storageEnv, filesystem, execFileImpl: async () => ({ stdout: 'Accounting: ON\nEnforcement: OFF' }) });
  await assert.rejects(disabledQuota(id), /enforcement/);
});

test('Configured runner connects the authenticated student to shell mode and routes files', async () => {
  const calls = [];
  const router = createLinuxLabRouter({
    authenticate(req, res, next) { next(); }, limiter(req, res, next) { next(); },
    runner: {
      configured: () => true,
      connect: async owner => { calls.push(owner); return { terminalUrl: 'wss://runner.example/terminal', persistentHome: true }; },
      files: async (owner, path) => { calls.push([owner, path]); return { path }; }
    }
  });
  async function invoke(path, req) {
    const route = router.stack.find(layer => layer.route?.path === path).route;
    let result;
    await route.stack[0].handle({ linuxStudent: { ownerId: 'trusted-student' }, ...req }, { json(value) { result = value; } }, error => { throw error; });
    return result;
  }
  assert.equal((await invoke('/connect', { body: { ownerId: 'victim' } })).mode, 'shell');
  assert.deepEqual(await invoke('/files', { query: { path: '/home/student' } }), { path: '/home/student' });
  assert.deepEqual(calls, ['trusted-student', ['trusted-student', '/home/student']]);
});
