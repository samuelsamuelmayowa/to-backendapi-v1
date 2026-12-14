#!/usr/bin/env node
'use strict';
// Records one deployment event in T.O. Monitor. No packages needed (Node.js 18+).
//   node record-deployment.cjs --id build-42 --status succeeded --version 1.4.0 --commit 0123abc
// Settings: MONITORING_DEPLOYMENTS_ENDPOINT, MONITORING_DEPLOYMENTS_KEY,
// OTEL_SERVICE_NAME, OTEL_DEPLOYMENT_ENVIRONMENT. Keep the key in your CI secret store.
// A monitoring problem never fails your release unless you add --strict.
const options = ['id', 'status', 'service', 'environment', 'version', 'commit', 'started-at', 'finished-at', 'source'];

function readEvent(args, env = process.env) {
  const given = {};
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--strict') continue;
    const name = args[i].replace(/^--/, '');
    if (!args[i].startsWith('--') || !options.includes(name) || args[i + 1] === undefined) {
      throw new Error('Unknown or incomplete option. Allowed: --' + options.join(', --') + ', --strict');
    }
    given[name] = args[++i];
  }
  const event = {
    deployment_id: given.id || env.MONITORING_DEPLOYMENT_ID,
    service: given.service || env.OTEL_SERVICE_NAME,
    environment: given.environment || env.OTEL_DEPLOYMENT_ENVIRONMENT,
    status: given.status || 'succeeded',
    version: given.version || env.MONITORING_SERVICE_VERSION,
    commit: given.commit || env.MONITORING_DEPLOYMENT_COMMIT,
    started_at: given['started-at'], finished_at: given['finished-at'], source: given.source || 'ci',
  };
  for (const [name, option] of [['deployment_id', '--id'], ['service', '--service'], ['environment', '--environment']]) {
    if (!event[name]) throw new Error(`Missing ${name}; pass ${option}`);
  }
  return Object.fromEntries(Object.entries(event).filter(([, value]) => value));
}

async function recordDeployment(event, { endpoint = process.env.MONITORING_DEPLOYMENTS_ENDPOINT,
  key = process.env.MONITORING_DEPLOYMENTS_KEY, attempts = 3, wait = 1000 } = {}) {
  if (!endpoint || !key) throw new Error('Set MONITORING_DEPLOYMENTS_ENDPOINT and MONITORING_DEPLOYMENTS_KEY');
  const url = new URL(endpoint);
  if (url.protocol !== 'https:' && !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) throw new Error('The deployment endpoint must use HTTPS');
  for (let attempt = 1; ; attempt++) {
    let status = 0, body = {};
    try {
      const response = await fetch(url, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10000),
        headers: { 'content-type': 'application/json', 'x-to-project-key': key }, body: JSON.stringify(event) });
      status = response.status;
      body = await response.json().catch(() => ({}));
      if (response.ok) return body;
    } catch { /* Network failure: retrying is safe because recording is idempotent. */ }
    if (attempt >= attempts || status >= 400 && status < 500) {
      throw new Error(`Deployment was not recorded (${status || 'network error'})${body.error ? ': ' + body.error : ''}`);
    }
    await new Promise(resolve => setTimeout(resolve, wait * attempt));
  }
}

if (require.main === module) {
  const args = process.argv.slice(2);
  Promise.resolve().then(() => recordDeployment(readEvent(args)))
    .then(result => console.log(`T.O. Monitor deployment ${result.result}`))
    .catch(error => { console.warn('T.O. Monitor: ' + error.message); process.exitCode = args.includes('--strict') ? 1 : 0; });
}
module.exports = { readEvent, recordDeployment };
