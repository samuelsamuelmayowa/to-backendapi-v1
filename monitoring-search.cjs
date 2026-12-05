'use strict';
const { createHash } = require('node:crypto');
const jwt = require('jsonwebtoken');
const bad = message => Object.assign(new Error(message), { status: 400 });
const durations = { '15m': 900000, '1h': 3600000, '24h': 86400000, '7d': 604800000 };
function searchOptions(query, projectId, owner, now = Date.now()) {
  const allowed = ['range','start','end','service','endpoint','method','status','environment','min_duration','trace_id','span_id','limit','cursor'];
  if (Object.keys(query).some(key => !allowed.includes(key) || typeof query[key] !== 'string')) throw bad('Unsupported search parameter');
  const limit = Number(query.limit ?? 50);
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw bad('limit must be 1–100');
  const range = query.range || '24h';
  if (!durations[range]) throw bad('Invalid time range');
  const end = query.end ? Date.parse(query.end) : now;
  const start = query.start ? Date.parse(query.start) : end - durations[range];
  if (!Number.isFinite(start) || !Number.isFinite(end) || start >= end || end > now + 300000 || end - start > durations['7d'] || start < now - durations['7d'] - 60000) throw bad('Search must be within the seven-day retention window');
  const filters = { start: new Date(start).toISOString(), end: new Date(end).toISOString() };
  for (const name of ['service','endpoint','method','status','environment','trace_id','span_id']) {
    if (query[name] !== undefined && (!query[name].length || query[name].length > (name === 'endpoint' ? 180 : 100) || /[\x00-\x1f\x7f]/.test(query[name]))) throw bad(`Invalid ${name}`);
    if (query[name]) filters[name] = query[name];
  }
  if (filters.endpoint && (!filters.endpoint.startsWith('/') || /[?#]/.test(filters.endpoint))) throw bad('Use a normalized endpoint without query parameters');
  if (filters.method && !/^(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS|TRACE|CONNECT|_OTHER)$/.test(filters.method)) throw bad('Invalid method');
  if (filters.status && !/^(2xx|3xx|4xx|5xx|error|unknown)$/.test(filters.status)) throw bad('Invalid status');
  if (filters.environment && !['development','staging','production','test'].includes(filters.environment)) throw bad('Invalid environment');
  if (filters.trace_id && !/^(?!0{32}$)[0-9a-f]{32}$/.test(filters.trace_id)) throw bad('Invalid trace ID');
  if (filters.span_id && !/^(?!0{16}$)[0-9a-f]{16}$/.test(filters.span_id)) throw bad('Invalid span ID');
  if (query.min_duration !== undefined) {
    const value = Number(query.min_duration);
    if (!Number.isFinite(value) || value < 0 || value > 86400000) throw bad('Invalid minimum duration');
    filters.min_duration = value;
  }
  const scope = createHash('sha256').update(JSON.stringify({ projectId, owner, filters, limit })).digest('hex');
  let cursor = null;
  if (query.cursor) {
    try {
      if (query.cursor.length > 2048) throw bad('Invalid cursor');
      const value = jwt.verify(query.cursor, process.env.JWT_SECRET, { algorithms: ['HS256'], audience: 'monitoring-search' });
      if (value.scope !== scope || !Number.isFinite(Date.parse(value.at)) || !/^[0-9a-f-]{36}$/.test(value.id)) throw bad('Invalid cursor');
      cursor = { at: value.at, id: value.id };
    } catch { throw bad('Invalid or expired pagination cursor; restart the search'); }
  }
  return { filters, limit, cursor, scope };
}
function nextCursor(value, scope) {
  return value ? jwt.sign({ ...value, scope }, process.env.JWT_SECRET, { algorithm: 'HS256', audience: 'monitoring-search', expiresIn: '15m' }) : null;
}
module.exports = { searchOptions, nextCursor };
