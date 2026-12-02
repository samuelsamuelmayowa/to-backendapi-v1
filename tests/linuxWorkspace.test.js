'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const express = require('express');
const http = require('node:http');
const { once } = require('node:events');
const { createLinuxWorkspaceService } = require('../services/linuxWorkspaceService');
const { createMongoWorkspaceStore } = require('../services/linuxWorkspaceStore');
const { createLinuxLabRouter } = require('../routes/linuxLab');

function memoryStore() {
  const rows = new Map();
  return {
    rows,
    async open(id, stateJson) { if (!rows.has(id)) rows.set(id, { _id: id, schemaVersion: 1, stateJson, revision: 0, recentRequests: [] }); return structuredClone(rows.get(id)); },
    async read(id) { return rows.has(id) ? structuredClone(rows.get(id)) : null; },
    async compareAndSave(id, revision, stateJson, recentRequests) {
      const row = rows.get(id); if (!row || row.revision !== revision) return false;
      rows.set(id, { ...row, stateJson, recentRequests, revision: revision + 1 }); return true;
    }
  };
}
async function run(service, owner, command, options = {}) {
  const { revision } = await service.open(owner);
  return service.command(owner, { command, revision, requestId: randomUUID(), ...options });
}

test('Files, folders and current directory survive a service restart and are private to each student', async () => {
  const store = memoryStore(), service = createLinuxWorkspaceService({ store });
  await run(service, 'student-a', 'mkdir -p ~/practice');
  await run(service, 'student-a', 'cd ~/practice');
  await run(service, 'student-a', 'printf "My saved work\\n" > notes.txt');
  const restarted = createLinuxWorkspaceService({ store });
  assert.equal((await restarted.open('student-a')).cwd, '/home/student/practice');
  assert.equal((await restarted.files('student-a', '/home/student/practice/notes.txt')).text, 'My saved work\n');
  assert.equal((await restarted.open('student-b')).cwd, '/home/student');
  await assert.rejects(restarted.files('student-b', '/home/student/practice/notes.txt'), /No such file/);
});
test('Lost command replies can be retried without appending twice, including after other commands', async () => {
  const service = createLinuxWorkspaceService({ store: memoryStore() });
  const request = { command: 'printf "once\\n" >> count.txt', revision: 0, requestId: randomUUID() };
  const first = await service.command('a', request);
  await run(service, 'a', 'mkdir another');
  const repeated = await service.command('a', request);
  assert.equal(repeated.revision, first.revision + 1);
  assert.equal((await service.files('a', '/home/student/count.txt')).text, 'once\n');
  for (let i = 0; i < 9; i++) await run(service, 'a', 'pwd');
  await assert.rejects(service.command('a', request), error => error.statusCode === 409);
  assert.equal((await service.files('a', '/home/student/count.txt')).text, 'once\n');
});
test('Concurrent tabs cannot silently overwrite files or run relative commands in a changed directory', async () => {
  const service = createLinuxWorkspaceService({ store: memoryStore() });
  await service.open('a');
  const responses = await Promise.allSettled([
    service.command('a', { command: 'touch one.txt', revision: 0, requestId: randomUUID() }),
    service.command('a', { command: 'touch two.txt', revision: 0, requestId: randomUUID() })
  ]);
  assert.equal(responses.filter(result => result.status === 'fulfilled').length, 1);
  assert.equal(responses.find(result => result.status === 'rejected').reason.statusCode, 409);
  assert.equal((await service.files('a')).entries.length, 1);
});
test('The built-in editor saves text and refuses to overwrite a file changed by another tab', async () => {
  const service = createLinuxWorkspaceService({ store: memoryStore() });
  const opened = await run(service, 'a', 'nano report.txt');
  const saved = await service.saveEditor('a', { ...opened.editor, text: 'My report\n', revision: opened.revision, requestId: randomUUID() });
  assert.equal(saved.error, false);
  assert.equal((await service.files('a', '/home/student/report.txt')).text, 'My report\n');
  const editor = await run(service, 'a', 'nano report.txt');
  await run(service, 'a', 'printf "Newer report\\n" > report.txt');
  const { revision } = await service.open('a');
  await assert.rejects(service.saveEditor('a', { ...editor.editor, text: 'Stale draft', revision, requestId: randomUUID() }), error => error.statusCode === 409);
  assert.equal((await service.files('a', '/home/student/report.txt')).text, 'Newer report\n');
});
test('Simulated system administration changes only that student’s saved state', async () => {
  const service = createLinuxWorkspaceService({ store: memoryStore() });
  await run(service, 'a', 'sudo apt install nginx curl');
  assert.match((await run(service, 'a', 'curl -I http://127.0.0.1')).output, /200 OK/);
  assert.equal((await run(service, 'b', 'curl -I http://127.0.0.1')).error, true);
  assert.equal((await run(service, 'a', 'node -e "process.exit()"')).error, true);
  assert.equal((await run(service, 'a', 'curl https://example.com')).error, true);
  await assert.rejects(service.files('a', '/../../.env'), /No such file/);
});
test('Quota failures and invalid requests preserve previously saved work', async () => {
  const store = memoryStore(), service = createLinuxWorkspaceService({ store });
  await run(service, 'a', 'printf "Keep me\\n" > saved.txt');
  const before = structuredClone(store.rows.get('a'));
  await assert.rejects(run(service, 'a', 'pwd\nrm saved.txt'), /one command/);
  await assert.rejects(service.command('a', { command: 'pwd', revision: before.revision, requestId: 'bad' }), /request ID/);
  const opened = await run(service, 'a', 'nano huge.txt');
  await assert.rejects(service.saveEditor('a', { ...opened.editor, text: 'x'.repeat(100001), revision: opened.revision, requestId: randomUUID() }), /100,000/);
  assert.equal((await service.files('a', '/home/student/saved.txt')).text, 'Keep me\n');
});
test('File browsing obeys virtual permissions and never resets corrupt workspaces', async () => {
  const store = memoryStore(), service = createLinuxWorkspaceService({ store });
  await run(service, 'a', 'sudo mkdir /private'); await run(service, 'a', 'sudo chmod 700 /private');
  await assert.rejects(service.files('a', '/private'), error => error.statusCode === 403);
  store.rows.get('a').stateJson = 'invalid saved data';
  await assert.rejects(service.open('a'), error => error.statusCode === 503);
  assert.equal(store.rows.get('a').stateJson, 'invalid saved data');
});
test('A failed database write is not acknowledged and keeps previously saved files', async () => {
  const store = memoryStore(), service = createLinuxWorkspaceService({ store });
  await run(service, 'a', 'printf "Saved before outage\\n" > keep.txt');
  const persist = store.compareAndSave;
  store.compareAndSave = async () => { throw new Error('Database unavailable'); };
  await assert.rejects(run(service, 'a', 'printf "Do not replace\\n" > keep.txt'), /Database unavailable/);
  store.compareAndSave = persist;
  assert.equal((await service.files('a', '/home/student/keep.txt')).text, 'Saved before outage\n');
});
test('Filling simulator storage fails the new save without losing existing files', async () => {
  const service = createLinuxWorkspaceService({ store: memoryStore() });
  let full = false;
  for (let index = 0; index < 9; index++) {
    const opened = await run(service, 'a', `nano file${index}.txt`);
    const result = await service.saveEditor('a', { ...opened.editor, text: 'x'.repeat(100000), revision: opened.revision, requestId: randomUUID() });
    if (result.error) { assert.match(result.output, /storage limit/); full = true; break; }
  }
  assert.equal(full, true);
  assert.equal((await service.files('a', '/home/student/file0.txt')).text.length, 64000);
  assert.equal((await service.files('a', '/home/student/file0.txt')).truncated, true);
});
test('Mongo repository scopes reads and compare-and-swap writes to the student ID and revision', async () => {
  const calls = [];
  const Model = {
    findById(id) { calls.push({ read: id }); return { lean: async () => ({ _id: id }) }; },
    findOneAndUpdate(filter, update, options) { calls.push({ filter, update, options }); return { lean: async () => ({ _id: filter._id }) }; },
    async updateOne(filter, update) { calls.push({ filter, update }); return { modifiedCount: 1 }; }
  };
  const store = createMongoWorkspaceStore({ Model });
  await store.open('student-a', '{}'); await store.read('student-a'); await store.compareAndSave('student-a', 3, '{"cwd":"/"}', []);
  assert.deepEqual(calls[0].filter, { _id: 'student-a' });
  assert.equal(calls[0].options.upsert, true);
  assert.deepEqual(calls[1], { read: 'student-a' });
  assert.deepEqual(calls[2].filter, { _id: 'student-a', revision: 3 });
  assert.deepEqual(calls[2].update.$inc, { revision: 1 });
});
test('Authenticated HTTP workflow ignores supplied workspace identities and preserves files on stop', async () => {
  const service = createLinuxWorkspaceService({ store: memoryStore() });
  const app = express(); app.use(express.json());
  app.use('/api/linux-lab', createLinuxLabRouter({ service,
    authenticate(req, res, next) { if (!['a', 'b'].includes(req.headers['x-test-student'])) return res.sendStatus(401); req.linuxStudent = { ownerId: req.headers['x-test-student'] }; next(); },
    limiter(req, res, next) { next(); }
  }));
  const server = http.createServer(app); server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}/api/linux-lab`;
  const request = (route, student, body) => fetch(base + route, { method: body ? 'POST' : 'GET', headers: { 'Content-Type': 'application/json', 'x-test-student': student }, body: body ? JSON.stringify(body) : undefined });
  try {
    assert.equal((await fetch(base + '/status')).status, 401);
    assert.equal((await (await request('/status', 'a')).json()).mode, 'simulator');
    await request('/connect', 'a', {});
    const response = await request('/command', 'a', { command: 'touch saved.txt', requestId: randomUUID(), revision: 0, ownerId: 'b', state: { fs: {} } });
    assert.equal(response.status, 200); assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.equal(response.headers.get('x-linux-lab-mode'), 'simulator');
    await request('/stop', 'a', {});
    assert.equal((await (await request('/files?path=/home/student/saved.txt', 'a')).json()).type, 'file');
    assert.equal((await request('/files?path=/home/student/saved.txt&ownerId=a', 'b')).status, 400);
  } finally { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
});
