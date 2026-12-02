'use strict';
const { createHmac } = require('node:crypto');

function createLinuxLabClient({ env = process.env, fetchImpl = globalThis.fetch } = {}) {
  const configured = () => Boolean(env.LINUX_RUNNER_URL && env.LINUX_RUNNER_SECRET?.length >= 32 && env.LINUX_WORKSPACE_SECRET?.length >= 32);
  function workspaceId(ownerId) {
    if (!ownerId) throw Object.assign(new Error('A student identity is required.'), { statusCode: 401 });
    return createHmac('sha256', env.LINUX_WORKSPACE_SECRET).update(String(ownerId)).digest('hex');
  }
  async function request(ownerId, suffix, { method = 'GET', body } = {}) {
    if (!configured()) throw Object.assign(new Error('Online Linux sessions are not enabled yet. Your administrator must configure the sandbox runner.'), { statusCode: 503 });
    const base = new URL(env.LINUX_RUNNER_URL);
    if (base.protocol !== 'https:' && !(env.NODE_ENV !== 'production' && ['localhost', '127.0.0.1'].includes(base.hostname) && base.protocol === 'http:')) {
      throw Object.assign(new Error('The Linux runner must use HTTPS.'), { statusCode: 503 });
    }
    const response = await fetchImpl(`${base.href.replace(/\/$/, '')}/workspaces/${workspaceId(ownerId)}${suffix}`, {
      method, headers: { Authorization: `Bearer ${env.LINUX_RUNNER_SECRET}`, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(30000), redirect: 'error'
    });
    const data = await response.json();
    if (!response.ok) throw Object.assign(new Error(response.status === 429 ? 'The Linux lab is at capacity. Please try again shortly.' : response.status === 404 ? 'Start your Linux session first.' : 'The Linux workspace is temporarily unavailable.'), { statusCode: [404, 429].includes(response.status) ? response.status : 503 });
    return data;
  }
  return {
    configured,
    connect: ownerId => request(ownerId, '/connect', { method: 'POST' }),
    files: (ownerId, path) => request(ownerId, `/files?path=${encodeURIComponent(path || '/home/student')}`),
    stop: ownerId => request(ownerId, '/stop', { method: 'POST' })
  };
}
module.exports = { createLinuxLabClient };
