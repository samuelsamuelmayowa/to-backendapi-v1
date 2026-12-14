'use strict';

const express = require('express');
const jwt = require('jsonwebtoken');
const { createHash } = require('node:crypto');
const { parseOtlpLogs, invalid, SERVICE, EVENT, VERSION, TRACE, ENVIRONMENTS, SEVERITIES } = require('./monitoring-logs.cjs');

const WINDOWS = new Map([['15m', 900000], ['1h', 3600000], ['24h', 86400000], ['7d', 604800000]]);
const FILTERS = {
  service: v => SERVICE.test(v), event_code: v => EVENT.test(v), version: v => VERSION.test(v),
  trace_id: v => TRACE.test(v), severity: v => SEVERITIES.includes(v), environment: v => ENVIRONMENTS.includes(v),
  error_type: v => /^(Error|TypeError|RangeError|TimeoutError|AbortError|ValidationError)$/.test(v),
};
const AUDIENCE = 'monitoring-log-search';
const deliverError = (res, code, message) => res.status(code).json({ error: message });

function searchInput(query, project, owner, now = Date.now()) {
  if (Object.entries(query).some(([k, v]) => !['range','q','cursor','limit',...Object.keys(FILTERS)].includes(k) || typeof v !== 'string')) {
    throw invalid('Unsupported log search parameter');
  }
  const window = WINDOWS.get(query.range ?? '24h');
  const limit = Number(query.limit ?? 50);
  if (!window || !Number.isInteger(limit) || limit < 1 || limit > 100) throw invalid('Invalid range or page size');
  let after;
  if (query.cursor) {
    try {
      if (query.cursor.length > 2048) throw new Error();
      after = jwt.verify(query.cursor, process.env.JWT_SECRET, { algorithms:['HS256'], audience:AUDIENCE });
      if (!Number.isFinite(after.end) || !Number.isFinite(Date.parse(after.at)) || !/^[a-f0-9-]{36}$/i.test(after.id)) throw new Error();
    } catch { throw invalid('Invalid or expired log cursor; refresh the search'); }
  }
  const end = after?.end ?? now;
  const filters = { start: new Date(end - window).toISOString(), end: new Date(end).toISOString() };
  for (const [key, validate] of Object.entries(FILTERS)) {
    if (query[key] == null || query[key] === '') continue;
    if (!validate(query[key])) throw invalid('Invalid ' + key);
    filters[key] = key === 'trace_id' ? query[key].toLowerCase() : query[key];
  }
  const search = (query.q ?? '').trim();
  if (search.length > 120 || /[\x00-\x1f\x7f]/.test(search)) throw invalid('Invalid log search text');
  const tokens = search.match(/"[^"]+"|[^\s"]+/g) ?? [];
  if (tokens.length > 6 || (search.match(/"/g)?.length ?? 0) % 2) throw invalid('Use up to six terms or quoted phrases');
  filters.terms = tokens.map(token => token.replace(/^"|"$/g, ''));
  const scope = createHash('sha256').update(JSON.stringify([project,owner,limit,filters])).digest('hex');
  if (after && after.scope !== scope) throw invalid('Log cursor belongs to a different search');
  return { filters, limit, end, scope, cursor:after ? { at:after.at, id:after.id } : null };
}

function mountLogSearch(router, { supabase, ownedProject, enabled = process.env.MONITORING_LOG_EXPLORER_ENABLED === 'true',
  receiverEnabled = process.env.MONITORING_LOG_INGESTION_ENABLED === 'true' }) {
  router.get('/projects/:id/logs', async (req, res, next) => {
    try {
      if (!await ownedProject(req, res)) return;
      if (!enabled) return deliverError(res,404,'Log Explorer is disabled on this backend');
      const options = searchInput(req.query, req.params.id, req.toMonitoringUserId);
      const { data, error } = await supabase.rpc('monitoring_search_logs_v1', {
        p_project_id:req.params.id, p_owner:req.toMonitoringUserId, p_filters:options.filters,
        p_limit:options.limit, p_cursor:options.cursor,
      }).abortSignal(AbortSignal.timeout(10000));
      if (error) throw error;
      if (data?.error === 'not_found') return deliverError(res,404,'Project not found');
      if (!data || !Array.isArray(data.rows)) throw new Error('Invalid log storage response');
      const cursor = data.next_cursor && jwt.sign({ ...data.next_cursor, end:options.end, scope:options.scope },
        process.env.JWT_SECRET, { algorithm:'HS256', audience:AUDIENCE, expiresIn:'10m' });
      return res.json({ ...data, next_cursor:cursor, window:{start:options.filters.start,end:options.filters.end} });
    } catch (error) { next(error); }
  });

  // One switch per application, owned by its user. The database function
  // rechecks ownership for both reading and changing it.
  async function settings(req, res, changes = {}) {
    if (!await ownedProject(req, res)) return;
    if (!enabled) return deliverError(res,404,'Log Explorer is disabled on this backend');
    const { data, error } = await supabase.rpc('monitoring_log_settings_v1', {
      p_project_id:req.params.id, p_owner:req.toMonitoringUserId,
      p_enabled:changes.ingestion_enabled ?? null, p_retention_days:changes.retention_days ?? null,
    });
    if (error) throw error;
    if (data?.error === 'not_found') return deliverError(res,404,'Project not found');
    if (typeof data?.ingestion_enabled !== 'boolean') throw new Error('Invalid log settings response');
    return res.json({ ...data, receiver_enabled:receiverEnabled });
  }
  router.get('/projects/:id/log-settings', (req, res, next) => settings(req,res).catch(next));
  router.put('/projects/:id/log-settings', (req, res, next) => {
    const body = req.body;
    const valid = body && typeof body === 'object' && !Array.isArray(body) && Object.keys(body).length > 0
      && Object.keys(body).every(key => ['ingestion_enabled','retention_days'].includes(key))
      && (body.ingestion_enabled === undefined || typeof body.ingestion_enabled === 'boolean')
      && (body.retention_days === undefined || Number.isInteger(body.retention_days) && body.retention_days >= 1 && body.retention_days <= 7);
    if (!valid) return deliverError(res,400,'Use ingestion_enabled (true or false) and retention_days (1–7)');
    return settings(req,res,body).catch(next);
  });
}

function mountLogIngestion(router, { supabase, hashKey, enabled = process.env.MONITORING_LOG_INGESTION_ENABLED === 'true',
  allowMessages = process.env.MONITORING_LOG_FREE_TEXT_ENABLED === 'true' }) {
  router.post('/v1/logs', (req, res, next) => {
    res.set('Cache-Control','no-store');
    if (!enabled) return deliverError(res,501,'Log ingestion is disabled on this backend');
    if (!req.is('application/json')) return deliverError(res,415,'Use OTLP/HTTP JSON for logs');
    const key = req.get('x-to-project-key') || '';
    if (!/^to_live_[A-Za-z0-9_-]{40,80}$/.test(key)) return deliverError(res,401,'Invalid project ingestion key');
    req.monitoringLogKeyHash = hashKey(key);
    next();
  }, express.json({ type:'application/json', limit:'256kb', inflate:false }), async (req, res, next) => {
    try {
      const records = parseOtlpLogs(req.body,{ allowMessages });
      const { data, error } = await supabase.rpc('monitoring_ingest_logs_v1', {
        p_key_hash:req.monitoringLogKeyHash, p_logs:records,
      });
      if (error) throw error;
      if (data?.error === 'invalid_key') return deliverError(res,401,'Invalid project ingestion key');
      if (data?.error === 'logs_disabled') return deliverError(res,403,'Log ingestion is disabled for this application');
      if (data?.error === 'rate_exceeded' || data?.error === 'storage_exceeded') {
        res.set('Retry-After',data.error === 'rate_exceeded' ? '60' : '120');
        return deliverError(res,429,'Application log budget exceeded');
      }
      if (!Number.isInteger(data?.stored) || !Number.isInteger(data?.duplicates)) throw new Error('Invalid log receipt');
      res.set('X-TO-Stored-Logs',String(data.stored));
      res.set('X-TO-Duplicate-Logs',String(data.duplicates));
      return res.json({});
    } catch (error) { next(error); }
  });
}

module.exports = { mountLogSearch, mountLogIngestion, searchInput };
