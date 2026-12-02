'use strict';
const fs = require('node:fs');
const path = require('node:path');
const inspectScript = fs.readFileSync(path.join(__dirname, 'files.py'), 'utf8');
const { createHomeStorage } = require('./storage');
const validId = id => /^[a-f0-9]{64}$/.test(id);

function containerConfig(id, env) {
  if (!validId(id)) throw Object.assign(new Error('Invalid workspace.'), { statusCode: 400 });
  const runtime = env.LINUX_SANDBOX_RUNTIME || 'runsc';
  if (runtime !== 'runsc' && !(env.NODE_ENV !== 'production' && env.LINUX_ALLOW_RUNC_DEV === 'true' && runtime === 'runc')) {
    throw new Error('Production workspaces require the runsc sandbox runtime.');
  }
  return {
    Image: env.LINUX_WORKSPACE_IMAGE || 'to-linux-workspace:local', User: '1000:1000', WorkingDir: '/home/student',
    Env: ['HOME=/home/student', 'TERM=xterm-256color', 'LANG=C.UTF-8'],
    Labels: { 'to.linux.managed': 'true', 'to.linux.workspace': id },
    HostConfig: {
      Runtime: runtime, NetworkMode: 'none', ReadonlyRootfs: true, CapDrop: ['ALL'],
      SecurityOpt: ['no-new-privileges:true'], PidsLimit: 96, Memory: 512 * 1024 * 1024,
      MemorySwap: 512 * 1024 * 1024, NanoCpus: 500000000,
      Tmpfs: { '/tmp': 'rw,nosuid,nodev,size=64m,mode=1777', '/run': 'rw,nosuid,nodev,size=8m,mode=755' },
      Mounts: [{ Type: 'volume', Source: `to-linux-home-${id}`, Target: '/home/student' }],
      LogConfig: { Type: 'local', Config: { 'max-size': '1m', 'max-file': '1' } },
      Ulimits: [{ Name: 'nofile', Soft: 256, Hard: 256 }]
    }
  };
}

function createWorkspaceManager({ docker, env = process.env, now = Date.now, prepareHome = createHomeStorage({ docker, env }) } = {}) {
  const active = new Map(), locks = new Map();
  const maxRunning = Number(env.LINUX_MAX_RUNNING || 10);
  const maxHomes = Number(env.LINUX_MAX_HOMES || 100);
  const idleMs = Number(env.LINUX_IDLE_MINUTES || 20) * 60000;
  if (!Number.isInteger(maxRunning) || maxRunning < 1 || maxRunning > 100 || !Number.isInteger(maxHomes) || maxHomes < 1 || maxHomes > 10000 || !Number.isFinite(idleMs) || idleMs < 60000 || idleMs > 120 * 60000) throw new Error('Invalid workspace capacity or idle timeout.');
  const name = id => { if (!validId(id)) throw Object.assign(new Error('Invalid workspace.'), { statusCode: 400 }); return `to-linux-${id}`; };
  // Serialize provisioning globally so concurrent students cannot bypass capacity.
  let provisionQueue = Promise.resolve();
  async function ensure(id) {
    name(id);
    if (locks.has(id)) return locks.get(id);
    const operation = provisionQueue.then(async () => {
      const managed = await docker.request('GET', `/containers/json?all=true&filters=${encodeURIComponent(JSON.stringify({ label: ['to.linux.managed=true'] }))}`);
      const existing = managed.find(item => item.Labels?.['to.linux.workspace'] === id);
      if (existing?.State !== 'running' && managed.filter(item => item.State === 'running').length >= maxRunning) throw Object.assign(new Error('Sandbox capacity reached.'), { statusCode: 429 });
      await prepareHome(id);
      if (!existing) {
        if (managed.length >= maxHomes) throw Object.assign(new Error('Workspace capacity reached.'), { statusCode: 429 });
        await docker.request('POST', `/containers/create?name=${name(id)}`, containerConfig(id, env));
      }
      if (existing?.State !== 'running') await docker.request('POST', `/containers/${name(id)}/start`);
      active.set(id, now());
      return { id, home: '/home/student', persistentHome: true };
    });
    provisionQueue = operation.catch(() => {});
    locks.set(id, operation);
    try { return await operation; } finally { locks.delete(id); }
  }
  function touch(id) { if (active.has(id)) active.set(id, now()); }
  async function stop(id) {
    name(id);
    try { await docker.request('POST', `/containers/${name(id)}/stop?t=3`); } catch (error) { if (![304, 404].includes(error.statusCode)) throw error; }
    active.delete(id);
    return { stopped: true, persistentHome: true };
  }
  async function terminal(id, cols, rows) {
    await ensure(id);
    const exec = await docker.request('POST', `/containers/${name(id)}/exec`, {
      AttachStdin: true, AttachStdout: true, AttachStderr: true, Tty: true,
      User: '1000:1000', WorkingDir: '/home/student', Env: ['TERM=xterm-256color', 'HOME=/home/student'],
      Cmd: ['tmux', 'new-session', '-A', '-s', 'student']
    });
    const socket = await docker.attach(exec.Id);
    await docker.request('POST', `/exec/${exec.Id}/resize?h=${rows}&w=${cols}`);
    return { socket, resize: (width, height) => docker.request('POST', `/exec/${exec.Id}/resize?h=${height}&w=${width}`) };
  }
  async function files(id, target) {
    name(id);
    // Inspection cannot create or restart a workspace as a side effect.
    const output = await docker.capture(name(id), ['python3', '-c', inspectScript, target]);
    let data; try { data = JSON.parse(output); } catch { throw new Error('Unable to inspect the saved workspace.'); }
    if (data.error) throw Object.assign(new Error(data.error), { statusCode: 400 });
    return data;
  }
  async function sweep() {
    const containers = await docker.request('GET', `/containers/json?filters=${encodeURIComponent(JSON.stringify({ label: ['to.linux.managed=true'] }))}`);
    for (const container of containers) {
      const id = container.Labels?.['to.linux.workspace'];
      if (!validId(id)) continue;
      // On runner restart, start an idle deadline for pre-existing workspaces.
      if (!active.has(id)) active.set(id, now());
      else if (now() - active.get(id) > idleMs) await stop(id);
    }
  }
  return { ensure, stop, terminal, files, touch, sweep };
}
module.exports = { createWorkspaceManager, containerConfig, validId };
