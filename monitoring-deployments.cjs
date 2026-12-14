'use strict';
// Deployment events and before/after comparison. A comparison describes what was
// recorded on each side of a release; it never establishes that the release was the cause.
const express = require('express');
const jwt = require('jsonwebtoken');
const { createHash } = require('node:crypto');

const SERVICE = /^[A-Za-z][A-Za-z0-9_.-]{0,99}$/;
const ENVIRONMENTS = ['development', 'staging', 'production', 'test'];
const STATUSES = ['started', 'succeeded', 'failed', 'rolled_back'];
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const MINUTE = 60000, DAY = 86400000;
const WINDOWS = { '15m': 15 * MINUTE, '1h': 60 * MINUTE, '6h': 360 * MINUTE, '24h': DAY };
const RANGES = { '7d': 7 * DAY, '30d': 30 * DAY, '90d': 90 * DAY };
// Documented rules for calling a change notable. Returned with every comparison.
const THRESHOLDS = Object.freeze({
  minimum_requests: 30, minimum_requests_p95: 100, minimum_window_minutes: 5,
  latency_change_percent: 20, latency_change_ms: 20, volume_change_percent: 30,
  error_rate_change_points: 2, minimum_errors: 5,
});
const AUDIENCE = 'monitoring-deployments';
const invalid = message => Object.assign(new Error(message), { status: 400 });
const fail = (res, code, message) => res.status(code).json({ error: message });
const iso = value => new Date(value).toISOString();

function time(value, name) {
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d{1,9})?(Z|[+-]\d\d:\d\d)$/.test(value) || !Number.isFinite(Date.parse(value))) {
    throw invalid(`${name} must be an ISO 8601 time with a time zone`);
  }
  return Date.parse(value);
}

function parseDeployment(body, now = Date.now()) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw invalid('Expected a deployment object');
  const allowed = ['deployment_id', 'service', 'environment', 'status', 'version', 'commit', 'started_at', 'finished_at', 'source'];
  if (Object.keys(body).some(key => !allowed.includes(key))) throw invalid('Unsupported deployment field. Allowed: ' + allowed.join(', '));
  const text = (name, pattern, hint, required) => {
    const value = body[name];
    if (value === undefined || value === null || value === '') {
      if (required) throw invalid(`${name} is required: ${hint}`);
      return null;
    }
    if (typeof value !== 'string' || !pattern.test(value)) throw invalid(`Invalid ${name}: ${hint}`);
    return value;
  };
  const status = text('status', /^(started|succeeded|failed|rolled_back)$/, STATUSES.join(', '), true);
  const started = body.started_at == null ? now : time(body.started_at, 'started_at');
  const finished = status === 'started' ? null : body.finished_at == null ? Math.max(now, started) : time(body.finished_at, 'finished_at');
  if (started > now + 5 * MINUTE || started < now - 90 * DAY) throw invalid('started_at must be within the last 90 days');
  if (finished !== null && (finished < started || finished > now + 5 * MINUTE || finished - started > DAY)) {
    throw invalid('finished_at must follow started_at by at most 24 hours');
  }
  return {
    deployment_id: text('deployment_id', /^[A-Za-z0-9][A-Za-z0-9._:-]{0,79}$/, 'up to 80 letters, numbers, dots, colons or dashes', true),
    service: text('service', SERVICE, 'use the same name as OTEL_SERVICE_NAME', true),
    environment: text('environment', /^(development|staging|production|test)$/, ENVIRONMENTS.join(', '), true),
    version: text('version', /^v?\d{1,5}\.\d{1,5}\.\d{1,5}(-[A-Za-z0-9.]{1,20})?$/, 'use a version such as 1.4.0')?.replace(/^v/, '') ?? null,
    commit: text('commit', /^[0-9a-fA-F]{7,40}$/, '7 to 40 hexadecimal characters')?.toLowerCase() ?? null,
    source: text('source', /^[a-z][a-z0-9_-]{0,30}$/, 'a short lowercase label such as ci') ?? 'api',
    status, started_at: iso(started), finished_at: finished === null ? null : iso(finished),
  };
}

// Equal windows either side of the rollout. The rollout itself is left out.
function comparisonWindows(deployment, requested, now = Date.now()) {
  if (deployment.status === 'started') return { reason: 'in_progress' };
  const start = Date.parse(deployment.started_at), finish = Date.parse(deployment.finished_at);
  const length = Math.min(requested, now - finish);
  if (length < THRESHOLDS.minimum_window_minutes * MINUTE) return { reason: 'too_recent' };
  if (start - length < now - 7 * DAY) return { reason: 'outside_retention' };
  return { shortened: length < requested, minutes: Math.round(length / MINUTE * 10) / 10,
    before: { start: iso(start - length), end: iso(start) }, after: { start: iso(finish), end: iso(finish + length) } };
}

const percent = (before, after) => before > 0 ? (after - before) / before * 100 : null;
function metric(before, after, { samples, enough, minimum, notable }) {
  const known = Number.isFinite(before) && Number.isFinite(after);
  return { before: before ?? null, after: after ?? null, change: known ? after - before : null, change_percent: known ? percent(before, after) : null,
    samples: { before: samples[0], after: samples[1] }, minimum_samples: minimum,
    result: !known || !enough ? 'not_enough_data' : !notable(before, after) ? 'similar' : after > before ? 'higher' : 'lower' };
}
const latencyNotable = (before, after) => Math.abs(after - before) >= THRESHOLDS.latency_change_ms
  && Math.abs(percent(before, after) ?? 100) >= THRESHOLDS.latency_change_percent;

function compareSummaries(before, after) {
  const T = THRESHOLDS, samples = [before.requests, after.requests];
  const both = minimum => ({ samples, minimum, enough: Math.min(...samples) >= minimum });
  const rate = side => side.requests > 0 ? side.server_errors / side.requests : null;
  return {
    // The count is itself the measurement, so one busy side is enough to compare.
    volume: metric(before.requests, after.requests, { samples, minimum: T.minimum_requests, enough: Math.max(...samples) >= T.minimum_requests,
      notable: (a, b) => Math.abs(percent(a, b) ?? 100) >= T.volume_change_percent }),
    average_ms: metric(before.average_ms, after.average_ms, { ...both(T.minimum_requests), notable: latencyNotable }),
    p95_ms: metric(before.p95_ms, after.p95_ms, { ...both(T.minimum_requests_p95), notable: latencyNotable }),
    server_error_rate: { errors: { before: before.server_errors, after: after.server_errors },
      ...metric(rate(before), rate(after), { ...both(T.minimum_requests),
        notable: (a, b) => Math.abs(b - a) * 100 >= T.error_rate_change_points && Math.max(before.server_errors, after.server_errors) >= T.minimum_errors }) },
  };
}

function compareEndpoints(before, after) {
  const key = row => JSON.stringify([row.http_method, row.http_route]);
  const none = { requests: 0, average_ms: null, p95_ms: null, server_errors: 0 };
  const old = new Map(before.map(row => [key(row), row])), recent = new Map(after.map(row => [key(row), row]));
  const weight = row => row.server_error_rate.result === 'higher' ? 2 : [row.p95_ms.result, row.average_ms.result].includes('higher') ? 1 : 0;
  return [...new Set([...old.keys(), ...recent.keys()])].map(id => {
    const source = recent.get(id) ?? old.get(id);
    return { method: source.http_method, endpoint: source.http_route,
      presence: !old.has(id) ? 'only_after' : !recent.has(id) ? 'only_before' : 'both',
      ...compareSummaries(old.get(id) ?? none, recent.get(id) ?? none) };
  }).sort((a, b) => weight(b) - weight(a) || b.volume.after + b.volume.before - a.volume.after - a.volume.before).slice(0, 25);
}

function mountDeployments(router, { supabase, ownedProject, logExplorer = process.env.MONITORING_LOG_EXPLORER_ENABLED === 'true',
  enabled = process.env.MONITORING_DEPLOYMENTS_ENABLED === 'true' }) {
  async function history(req, filters, limit, cursor = null) {
    const { data, error } = await supabase.rpc('monitoring_deployments_v1', { p_project_id: req.params.id,
      p_owner: req.toMonitoringUserId, p_filters: filters, p_limit: limit, p_cursor: cursor }).abortSignal(AbortSignal.timeout(10000));
    if (error) throw error;
    if (data?.error === 'not_found') throw Object.assign(new Error('Project not found'), { status: 404 });
    if (!Array.isArray(data?.rows)) throw new Error('Invalid deployment storage response');
    return data;
  }
  const guarded = handler => async (req, res, next) => {
    try {
      if (!await ownedProject(req, res)) return;
      if (!enabled) return fail(res, 404, 'Deployment Monitoring is disabled on this backend');
      return await handler(req, res);
    } catch (error) { return [400, 404].includes(error.status) ? fail(res, error.status, error.message) : next(error); }
  };

  router.get('/projects/:id/deployments', guarded(async (req, res) => {
    const query = req.query, range = query.range ?? '30d', limit = Number(query.limit ?? 50);
    if (Object.entries(query).some(([key, value]) => !['range', 'service', 'environment', 'status', 'limit', 'cursor'].includes(key) || typeof value !== 'string')) throw invalid('Unsupported deployment filter');
    if (!Object.hasOwn(RANGES, range) || !Number.isInteger(limit) || limit < 1 || limit > 100) throw invalid('Invalid range or page size');
    if (query.service && !SERVICE.test(query.service) || query.environment && !ENVIRONMENTS.includes(query.environment)
      || query.status && !STATUSES.includes(query.status)) throw invalid('Invalid deployment filter');
    const filters = {};
    for (const name of ['service', 'environment', 'status']) if (query[name]) filters[name] = query[name];
    const scope = createHash('sha256').update(JSON.stringify([req.params.id, req.toMonitoringUserId, range, limit, filters])).digest('hex');
    let cursor = null, end = Date.now();
    if (query.cursor) {
      try {
        if (query.cursor.length > 2048) throw new Error();
        const value = jwt.verify(query.cursor, process.env.JWT_SECRET, { algorithms: ['HS256'], audience: AUDIENCE });
        if (value.scope !== scope || !UUID.test(value.id) || !Number.isFinite(Date.parse(value.at)) || !Number.isFinite(value.end)) throw new Error();
        cursor = { at: value.at, id: value.id }; end = value.end;
      } catch { throw invalid('Invalid or expired deployment cursor; refresh the list'); }
    }
    const data = await history(req, { ...filters, start: iso(end - RANGES[range]) }, limit, cursor);
    return res.json({ ...data, retention_days: 90, next_cursor: data.next_cursor && jwt.sign({ ...data.next_cursor, end, scope },
      process.env.JWT_SECRET, { algorithm: 'HS256', audience: AUDIENCE, expiresIn: '15m' }) });
  }));

  router.get('/projects/:id/deployments/:deployment/comparison', guarded(async (req, res) => {
    if (!UUID.test(req.params.deployment)) throw invalid('Invalid deployment');
    const name = req.query.window ?? '1h';
    if (Object.keys(req.query).some(key => key !== 'window') || !Object.hasOwn(WINDOWS, name)) throw invalid('Invalid comparison window');
    const deployment = (await history(req, { id: req.params.deployment }, 1)).rows[0];
    if (!deployment) return fail(res, 404, 'Deployment not found');
    const windows = comparisonWindows(deployment, WINDOWS[name]);
    const base = { deployment, thresholds: THRESHOLDS,
      note: 'Recorded differences around a deployment. Traffic, other releases and outside dependencies can change at the same time, so this does not establish a cause.' };
    if (windows.reason) return res.json({ ...base, comparable: false, reason: windows.reason });

    const shared = { service: deployment.service_name, environment: deployment.environment };
    const performance = async window => {
      const { data, error } = await supabase.rpc('monitoring_investigate_v1', { p_project_id: req.params.id, p_owner_user_id: req.toMonitoringUserId,
        p_filters: { ...window, ...shared }, p_limit: 1, p_cursor: null, p_mode: 'performance' }).abortSignal(AbortSignal.timeout(12000));
      if (error) throw error;
      if (!data?.summary) throw new Error('Invalid monitoring search response');
      return data;
    };
    const logCounts = async window => {
      if (!logExplorer) return null;
      const { data, error } = await supabase.rpc('monitoring_search_logs_v1', { p_project_id: req.params.id, p_owner: req.toMonitoringUserId,
        p_filters: { ...window, ...shared, terms: [] }, p_limit: 1, p_cursor: null }).abortSignal(AbortSignal.timeout(10000));
      if (error) throw error;
      return data?.configured ? { total: data.summary.total, errors: data.summary.errors } : null;
    };
    const versionEvidence = async () => {
      if (!deployment.version) return null;
      const { data, error } = await supabase.from('monitoring_spans').select('service_version').eq('project_id', req.params.id)
        .eq('service_name', deployment.service_name).eq('environment', deployment.environment).eq('span_kind', 'SERVER')
        .gte('started_at', windows.after.start).lte('started_at', windows.after.end).order('started_at', { ascending: false }).limit(200);
      if (error) throw error;
      return { sampled: data.length, labelled: data.filter(row => row.service_version).length,
        matching: data.filter(row => row.service_version === deployment.version).length };
    };
    const [before, after, logsBefore, logsAfter, nearby, versions] = await Promise.all([
      performance(windows.before), performance(windows.after), logCounts(windows.before), logCounts(windows.after),
      history(req, { environment: deployment.environment, start: windows.before.start, end: windows.after.end }, 20), versionEvidence(),
    ]);
    return res.json({ ...base, comparable: true, windows, metrics: compareSummaries(before.summary, after.summary),
      endpoints: compareEndpoints(before.endpoints, after.endpoints), logs: logsBefore && logsAfter ? { before: logsBefore, after: logsAfter } : null,
      version_evidence: versions, overlapping: nearby.rows.filter(row => row.id !== deployment.id) });
  }));
}

function mountDeploymentIngestion(router, { supabase, hashKey, enabled = process.env.MONITORING_DEPLOYMENTS_ENABLED === 'true' }) {
  router.post('/v1/deployments', (req, res, next) => {
    res.set('Cache-Control', 'no-store');
    if (!enabled) return fail(res, 501, 'Deployment recording is disabled on this backend');
    if (!req.is('application/json')) return fail(res, 415, 'Use JSON for deployment events');
    if (!/^to_live_[A-Za-z0-9_-]{40,80}$/.test(req.get('x-to-project-key') || '')) return fail(res, 401, 'Invalid project ingestion key');
    next();
  }, express.json({ type: 'application/json', limit: '4kb', inflate: false }), async (req, res, next) => {
    try {
      const event = parseDeployment(req.body);
      const { data, error } = await supabase.rpc('monitoring_record_deployment_v1', { p_key_hash: hashKey(req.get('x-to-project-key')), p_event: event });
      if (error) throw error;
      if (data?.error === 'invalid_key') return fail(res, 401, 'Invalid project ingestion key');
      if (data?.error === 'conflict') return fail(res, 409, 'This deployment_id was already recorded with a different version or commit');
      if (data?.error === 'quota_exceeded') {
        res.set('Retry-After', '3600');
        return fail(res, 429, 'Deployment event limit reached for this application');
      }
      if (!['recorded', 'updated', 'unchanged'].includes(data?.result)) throw new Error('Invalid deployment receipt');
      return res.status(data.result === 'recorded' ? 201 : 200).json({ result: data.result, id: data.id });
    } catch (error) { return error.status === 400 ? fail(res, 400, error.message) : next(error); }
  });
}

module.exports = { mountDeployments, mountDeploymentIngestion, parseDeployment, comparisonWindows, compareSummaries, compareEndpoints, THRESHOLDS };
