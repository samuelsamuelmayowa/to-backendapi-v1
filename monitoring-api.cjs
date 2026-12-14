'use strict';
const express = require('express');
const { mountLogSearch, mountLogIngestion } = require('./monitoring-logs-api.cjs');
const { mountDeployments, mountDeploymentIngestion } = require('./monitoring-deployments.cjs');
const { randomBytes, createHash } = require('node:crypto');
const { parseOtlpHttpSpans } = require('./otlp-parser.cjs');
const { parseAdvancedSpans } = require('./advanced-otlp-parser.cjs');

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const hashKey = value => createHash('sha256').update(value).digest('hex');

function errorResponse(res, code, message) { return res.status(code).json({ error: message }); }
function assertSupabase(supabase) {
  if (!supabase || typeof supabase.from !== 'function' || typeof supabase.rpc !== 'function') {
    throw new Error('A trusted server-side Supabase client is required');
  }
}
function publicIngestUrl() {
  return process.env.MONITORING_PUBLIC_OTLP_TRACES_URL || 'https://to-backendapi-v1-kctb.onrender.com/otlp/v1/traces';
}

const MAP_SPAN_LIMIT = 5000;

// Supply resolveUserId(req), which MUST verify the user's existing authentication
// and return its stable user UID. Never read a user ID from a caller-controlled header.
function createManagementRouter({ supabase, resolveUserId, logExplorer, logIngestion, deployments, dependencyNames = process.env.MONITORING_DEPENDENCY_NAMES_ENABLED === 'true', serviceMap = process.env.MONITORING_SERVICE_MAP_ENABLED === 'true', advancedTraces = process.env.MONITORING_ADVANCED_TRACES_ENABLED === 'true' }) {
  assertSupabase(supabase);
  if (typeof resolveUserId !== 'function') throw new Error('resolveUserId(req) is mandatory');
  const router = express.Router();
  router.use((req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });
  router.use(express.json({ limit: '16kb' }));
  router.use(async (req, res, next) => {
    try {
      const userId = await resolveUserId(req);
      if (typeof userId !== 'string' || !userId.trim()) return errorResponse(res, 401, 'Authentication required');
      req.toMonitoringUserId = userId;
      next();
    } catch { return errorResponse(res, 401, 'Authentication required'); }
  });

  async function ownedProject(req, res) {
    if (!UUID.test(req.params.id || '')) { errorResponse(res, 400, 'Invalid project ID'); return null; }
    const { data, error } = await supabase.from('monitoring_projects')
      .select('id,name,runtime,environment,created_at,last_received_at')
      .eq('id', req.params.id).eq('owner_user_id', req.toMonitoringUserId).maybeSingle();
    if (error) throw error;
    if (!data) { errorResponse(res, 404, 'Project not found'); return null; }
    return data;
  }

  mountLogSearch(router, { supabase, ownedProject, enabled: logExplorer, receiverEnabled: logIngestion });
  mountDeployments(router, { supabase, ownedProject, enabled: deployments, logExplorer });

  for (const mode of ['search', 'performance']) router.get(`/projects/:id/${mode}`, async (req, res, next) => {
    try {
      if (!await ownedProject(req, res)) return;
      const { searchOptions, nextCursor } = require('./monitoring-search.cjs');
      const options = searchOptions(req.query, req.params.id, req.toMonitoringUserId);
      const { data, error } = await supabase.rpc('monitoring_investigate_v1', {
        p_project_id: req.params.id, p_owner_user_id: req.toMonitoringUserId,
        p_filters: options.filters, p_limit: options.limit, p_cursor: options.cursor, p_mode: mode,
      }).abortSignal(AbortSignal.timeout(12000));
      if (error) throw error;
      if (data?.error === 'not_found') return errorResponse(res, 404, 'Project not found');
      if (!data || typeof data !== 'object') throw new Error('Invalid monitoring search response');
      return res.json({ ...data, next_cursor: nextCursor(data.next_cursor, options.scope), window: options.filters,
        coverage: 'Stored telemetry only; sampling, instrumentation gaps and seven-day retention may omit requests. Availability is not measured.' });
    } catch (error) { next(error); }
  });

  router.get('/projects', async (req, res, next) => {
    try {
      const { data, error, count } = await supabase.from('monitoring_projects')
        .select('id,name,runtime,environment,created_at', { count: 'exact' })
        .eq('owner_user_id', req.toMonitoringUserId).order('created_at', { ascending: false }).limit(100);
      if (error) throw error;
      return res.json({ projects: (data || []).map(p => ({ ...p, ingest_url: publicIngestUrl() })), total: count });
    } catch (e) { next(e); }
  });

  router.post('/projects', async (req, res, next) => {
    try {
      const name = typeof req.body?.name === 'string' ? req.body.name.trim() : '';
      const environment = req.body?.environment;
      if (!req.body || Array.isArray(req.body) || Object.keys(req.body).some(key => !['name', 'runtime', 'environment'].includes(key))
          || !name || name.length > 80 || req.body?.runtime !== 'nodejs'
          || !['development','staging','production'].includes(environment)) {
        return errorResponse(res, 400, 'Valid Node.js application name and environment required');
      }
      const { data, error } = await supabase.from('monitoring_projects')
        .insert({ owner_user_id: req.toMonitoringUserId, name, environment, runtime: 'nodejs' })
        .select('id,name,runtime,environment,created_at').single();
      if (error) throw error;
      return res.status(201).json({ project: { ...data, ingest_url: publicIngestUrl() } });
    } catch (e) { next(e); }
  });

  router.post('/projects/:id/keys', async (req, res, next) => {
    try {
      if (!await ownedProject(req, res)) return;
      const secret = `to_live_${randomBytes(32).toString('base64url')}`;
      const { data, error } = await supabase.rpc('monitoring_create_project_key', {
        p_project_id: req.params.id, p_owner_user_id: req.toMonitoringUserId,
        p_key_hash: hashKey(secret), p_key_prefix: secret.slice(0, 16),
      });
      if (error) throw error;
      if (data?.error === 'key_limit') return errorResponse(res, 409, 'Maximum 3 active keys per project; revoke an unused key first');
      if (data?.error === 'not_found') return errorResponse(res, 404, 'Project not found');
      res.set('Cache-Control', 'no-store');
      return res.status(201).json({ secret, key: data }); // Only returned at creation time.
    } catch (e) { next(e); }
  });

  router.get('/projects/:id/keys', async (req, res, next) => {
    try {
      if (!await ownedProject(req, res)) return;
      const fields = 'id,key_prefix,created_at,last_used_at,revoked_at';
      // Always include active metadata, even when many newer revoked records
      // would push an older active key beyond the recent-history window.
      const { data: active, count, error: activeError } = await supabase.from('monitoring_project_keys')
        .select(fields, { count: 'exact' }).eq('project_id', req.params.id)
        .is('revoked_at', null).order('created_at', { ascending: false }).limit(3);
      if (activeError) throw activeError;
      const { data, error } = await supabase.from('monitoring_project_keys')
        .select(fields)
        .eq('project_id', req.params.id).order('created_at', { ascending:false }).limit(50);
      if (error) throw error;
      const keys = [...new Map([...(active || []), ...(data || [])].map(key => [key.id, key])).values()];
      return res.json({ keys, active_count: count, max_active_keys: 3 });
    } catch (e) { next(e); }
  });

  router.delete('/projects/:id/keys/:keyId', async (req, res, next) => {
    try {
      if (!await ownedProject(req, res)) return;
      if (!UUID.test(req.params.keyId || '')) return errorResponse(res, 400, 'Invalid key ID');
      const { data, error } = await supabase.from('monitoring_project_keys')
        .update({ revoked_at: new Date().toISOString() })
        .eq('project_id', req.params.id).eq('id', req.params.keyId).is('revoked_at', null)
        .select('id').maybeSingle();
      if (error) throw error;
      if (!data) return errorResponse(res, 404, 'Active key not found');
      return res.status(204).send();
    } catch (e) { next(e); }
  });

  router.get('/projects/:id/status', async (req, res, next) => {
    try {
      const project = await ownedProject(req, res);
      if (!project) return;
      let countQuery = supabase.from('monitoring_spans')
        .select('id', { count: 'exact', head: true }).eq('project_id', req.params.id);
      if (advancedTraces) countQuery = countQuery.eq('span_kind', 'SERVER');
      let httpQuery = supabase.from('monitoring_spans').select('received_at')
        .eq('project_id', req.params.id).not('http_method', 'is', null);
      if (advancedTraces) httpQuery = httpQuery.eq('span_kind', 'SERVER');
      const databaseQuery = advancedTraces ? supabase.from('monitoring_spans').select('received_at')
        .eq('project_id', req.params.id).eq('span_kind', 'CLIENT').not('db_system', 'is', null)
        .order('received_at', { ascending: false }).limit(1) : Promise.resolve({ data: [] });
      const [counts, http, database] = await Promise.all([countQuery,
        httpQuery.order('received_at', { ascending: false }).limit(1), databaseQuery]);
      const { count, error: countError } = counts;
      if (countError) throw countError;
      if (http.error) throw http.error;
      if (database.error) throw database.error;
      const last = http.data?.[0]?.received_at || null;
      const databaseLast = database.data?.[0]?.received_at || null;
      const now = Date.now();
      const recent = value => !!value && Number.isFinite(Date.parse(value))
        && now >= Date.parse(value) && now - Date.parse(value) < 10 * 60 * 1000;
      return res.json({ connected: recent(last), has_received: !!last, last_seen_at: last,
        http_last_seen_at: last, http_active: recent(last),
        database_last_seen_at: databaseLast, database_active: recent(databaseLast),
        telemetry_last_seen_at: project.last_received_at || null,
        availability: 'unknown', activity_window_seconds: 600,
        span_count: count || 0, retention_days: 7 });
    } catch (e) { next(e); }
  });

  router.get('/projects/:id/observability', async (req, res, next) => {
    try {
      if (!await ownedProject(req,res)) return;
      if (!advancedTraces || process.env.MONITORING_OBSERVABILITY_ENABLED !== 'true') return errorResponse(res,404,'Deep observability is not enabled on this backend');
      if(Object.keys(req.query).some(k=>!['range','environment','service','threshold'].includes(k) || typeof req.query[k]!=='string')) return errorResponse(res,400,'Unsupported observability filter');
      const range=req.query.range || '24h', hours={'15m':.25,'1h':1,'24h':24,'7d':168}[range],threshold=Number(req.query.threshold ?? 500);
      if(!hours || !Number.isFinite(threshold) || threshold<1 || threshold>86400000) return errorResponse(res,400,'Invalid range or slow threshold');
      if(req.query.environment && !['development','staging','production','test'].includes(req.query.environment)) return errorResponse(res,400,'Invalid environment');
      if(req.query.service && !/^[A-Za-z][A-Za-z0-9_.-]{0,99}$/.test(req.query.service)) return errorResponse(res,400,'Invalid service');
      const end=new Date(),start=new Date(end.getTime()-hours*3600000);
      const fields='project_id,started_at,duration_ms,span_error,trace_id,span_id,parent_span_id,span_kind,service_name,environment,service_version,http_method,http_route,http_status,db_system,db_operation,db_namespace,db_collection,db_layer,operation_status,error_type';
      let query=supabase.from('monitoring_spans').select(fields).eq('project_id',req.params.id).gte('started_at',start.toISOString()).lte('started_at',end.toISOString());
      if(req.query.environment) query=query.eq('environment',req.query.environment);
      // Apply service after loading context so cross-service parent chains can be verified.
      const {data,error}=await query.order('started_at',{ascending:false}).limit(1000).abortSignal(AbortSignal.timeout(12000));
      if(error) throw error;
      const rows=data || [],selected=req.query.service?rows.filter(r=>r.service_name===req.query.service):rows;
      const report=require('./observability.cjs').observabilityReport(selected,threshold,rows);
      return res.json({...report,start:start.toISOString(),end:end.toISOString(),threshold_ms:threshold,limit:1000,
        sampled_spans:rows.length,possibly_truncated:rows.length>=1000,
        scope:'Newest up to 1,000 captured spans across kinds in this application/window; aggregates describe this sample, not complete historical totals. Sampling, retention and missing instrumentation may omit operations.'});
    } catch(error) {next(error);}
  });

  router.get('/projects/:id/service-map', async (req, res, next) => {
    try {
      if (!await ownedProject(req, res)) return;
      if (!serviceMap || !advancedTraces) return errorResponse(res,404,'Service Map is disabled on this backend');
      if (Object.entries(req.query).some(([key,value]) => !['range','environment','service'].includes(key) || typeof value !== 'string')) {
        return errorResponse(res,400,'Unsupported service map filter');
      }
      const {searchOptions}=require('./monitoring-search.cjs');
      const {filters}=searchOptions(req.query,req.params.id,req.toMonitoringUserId);
      if(filters.service&&!/^[A-Za-z][A-Za-z0-9_.-]{0,99}$/.test(filters.service)) return errorResponse(res,400,'Invalid service');
      const fields='project_id,trace_id,span_id,parent_span_id,span_kind,started_at,duration_ms,service_name,http_method,http_route,http_status,db_system,db_operation,db_layer,operation_status,span_error';
      // Newest first, in pages: PostgREST returns at most 1,000 rows per request.
      const found=new Map(),signal=AbortSignal.timeout(12000);
      let full=true;
      for(let from=0;full&&from<MAP_SPAN_LIMIT;from+=1000){
        let query=supabase.from('monitoring_spans').select(fields+(dependencyNames?',peer_name':'')).eq('project_id',req.params.id)
          .gte('started_at',filters.start).lte('started_at',filters.end);
        if(filters.environment) query=query.eq('environment',filters.environment);
        const {data,error}=await query.order('started_at',{ascending:false}).order('id',{ascending:false}).range(from,from+999).abortSignal(signal);
        if(error) throw error;
        for(const row of data||[]) found.set(row.trace_id+row.span_id,row);
        full=data?.length===1000;
      }
      const rows=[...found.values()];
      const report=require('./monitoring-service-map.cjs').serviceMapReport(rows,filters.service);
      return res.json({...report,window:{start:filters.start,end:filters.end},sampled_spans:rows.length,possibly_truncated:full,
        span_limit:MAP_SPAN_LIMIT,dependency_names:dependencyNames});
    } catch(error){ next(error); }
  });

  router.get('/projects/:id/database-insights', async (req, res, next) => {
    try {
      if (!await ownedProject(req, res)) return;
      if (!advancedTraces || process.env.MONITORING_DATABASE_INSIGHTS_ENABLED !== 'true') return errorResponse(res, 404, 'Database insights are disabled');
      const hours = Number(req.query.hours ?? 24), threshold = Number(req.query.threshold ?? 500);
      if (![1,24,168].includes(hours) || !Number.isFinite(threshold) || threshold < 1 || threshold > 86400000) return errorResponse(res, 400, 'Invalid range or threshold');
      const system = req.query.system, service = req.query.service;
      const environment = req.query.environment;
      if (environment !== undefined && !['development','staging','production','test'].includes(environment)) return errorResponse(res,400,'Invalid environment');
      if (system !== undefined && !['mysql','postgresql','sqlite','redis','mongodb','mariadb'].includes(system)
        || service !== undefined && (typeof service !== 'string' || !/^[A-Za-z][A-Za-z0-9_.-]{0,99}$/.test(service))) return errorResponse(res, 400, 'Invalid database or service filter');
      const end = new Date(), start = new Date(end.getTime() - hours * 3600000);
      let query = supabase.from('monitoring_spans').select('project_id,started_at,duration_ms,span_error,trace_id,span_id,parent_span_id,span_kind,service_name,environment,db_system,db_operation,db_namespace,db_collection,db_layer,operation_status')
        .eq('project_id', req.params.id).eq('span_kind', 'CLIENT').not('db_system', 'is', null)
        .gte('started_at', start.toISOString()).lte('started_at', end.toISOString());
      if (system) query = query.eq('db_system', system);
      if (service) query = query.eq('service_name', service);
      if (environment) query = query.eq('environment', environment);
      // 1000 is also Supabase's default response cap. Never claim completeness at the cap.
      const { data, error } = await query.order('started_at', { ascending: false }).limit(1000);
      if (error) throw error;
      const rows = data || [], { aggregateDatabase } = require('./database-insights.cjs');
      const report = require('./database-insights.cjs').databaseReport(rows,threshold);
      const buckets = new Map();
      for (const row of report.physical) {
        const at = new Date(Math.floor(Date.parse(row.started_at) / 3600000) * 3600000).toISOString();
        if (!buckets.has(at)) buckets.set(at, []);
        buckets.get(at).push(row);
      }
      return res.json({ ...report, physical: undefined, start: start.toISOString(), end: end.toISOString(),
        threshold_ms: threshold, possibly_truncated: rows.length >= 1000, limit: 1000,
        scope: 'Newest up to 1000 stored database operations in the selected range; sampling and retention may omit operations. Unflagged outcomes are unknown. Recorded error rate is a lower bound.',
        trends: [...buckets].sort(([a],[b]) => a.localeCompare(b)).map(([at, values]) => ({ at, ...aggregateDatabase(values, threshold) })) });
    } catch (e) { next(e); }
  });

  router.get('/projects/:id/spans', async (req, res, next) => {
    try {
      if (!await ownedProject(req, res)) return;
      const n = Number(req.query.limit ?? 50);
      if (!Number.isInteger(n) || n < 1 || n > 100) return errorResponse(res, 400, 'limit must be 1–100');
      const trace = req.query.trace_id;
      if (trace !== undefined && (!advancedTraces || typeof trace !== 'string' || !/^[0-9a-f]{32}$/.test(trace) || /^0+$/.test(trace))) return errorResponse(res, 400, 'Valid trace_id requires advanced tracing');
      const fields = 'id,received_at,started_at,service_name,trace_id,span_id,http_method,http_route,http_status,duration_ms,span_error'
        + (advancedTraces ? ',parent_span_id,span_kind,span_name,environment,service_version,db_system,db_operation,error_type' : '');
      const universalFields = ',db_namespace,db_collection,db_layer,operation_status';
      function spanQuery(includeUniversal) {
        let query = supabase.from('monitoring_spans')
          .select(fields + (includeUniversal ? universalFields : ''))
          .eq('project_id', req.params.id);
        if (trace) query = query.eq('trace_id', trace);
        else if (advancedTraces) query = query.eq('span_kind', 'SERVER');
        return query.order(trace ? 'started_at' : 'received_at', { ascending: !!trace }).limit(n);
      }
      let result = await spanQuery(advancedTraces);
      // The universal metadata migration may follow the advanced tracing rollout.
      // Retry only for its optional columns; missing core schema still fails closed.
      if (advancedTraces && ['42703', 'PGRST204'].includes(result.error?.code)
          && /\b(db_namespace|db_collection|db_layer|operation_status)\b/.test(result.error.message || '')) {
        result = await spanQuery(false);
      }
      const { data, error } = result;
      if (error) throw error;
      return res.json({ spans: data || [], ...(advancedTraces ? { possibly_truncated: (data || []).length === n } : {}) });
    } catch (e) { next(e); }
  });

  return router;
}

function createOtlpIngestRouter({ supabase, logIngestion, logMessages, deployments, advancedTraces = process.env.MONITORING_ADVANCED_TRACES_ENABLED === 'true',
  advancedIngest = advancedTraces && process.env.MONITORING_ADVANCED_TRACES_INGEST_ENABLED !== 'false',
  deepSpans = process.env.MONITORING_DEEP_SPANS_ENABLED === 'true',
  dependencyNames = process.env.MONITORING_DEPENDENCY_NAMES_ENABLED === 'true' }) {
  assertSupabase(supabase);
  const router = express.Router();
  router.post('/v1/traces', express.json({ type: 'application/json', limit: '256kb' }), async (req, res, next) => {
    try {
      if (!req.is('application/json')) return errorResponse(res, 415, 'Only OTLP/HTTP JSON supported in v1');
      const secret = req.get('x-to-project-key') || '';
      if (!/^to_live_[A-Za-z0-9_-]{40,80}$/.test(secret)) {
        return errorResponse(res, 401, 'Invalid project ingestion key');
      }
      const { data: key, error: keyError } = await supabase.from('monitoring_project_keys')
        .select('id,project_id').eq('key_hash', hashKey(secret)).is('revoked_at', null).maybeSingle();
      if (keyError) throw keyError;
      if (!key) return errorResponse(res, 401, 'Invalid project ingestion key');
      const spans = (advancedTraces && advancedIngest ? parseAdvancedSpans : parseOtlpHttpSpans)(req.body, key.project_id, Date.now(), {allowDatabaseNames: process.env.MONITORING_DATABASE_NAMES_ENABLED === 'true', allowInternal: deepSpans, allowPeerNames: dependencyNames});
      // Revalidate the key, enforce quota, persist spans, and update project status
      // in one transaction. Client-supplied project IDs are never trusted.
      const { data, error } = await supabase.rpc(advancedTraces && advancedIngest ? dependencyNames ? 'monitoring_ingest_spans_v3' : 'monitoring_ingest_spans_v2' : 'monitoring_ingest_spans', {
        p_key_hash: hashKey(secret), p_spans: spans,
      });
      if (error) throw error;
      if (data?.error === 'invalid_key') return errorResponse(res, 401, 'Invalid project ingestion key');
      if (data?.error === 'quota_exceeded') {
        res.set('Retry-After', '60');
        return errorResponse(res, 429, 'Project trace quota exceeded');
      }
      res.set('X-TO-Stored-Spans', String(data?.stored || 0));
      // Valid OTLP/JSON success response. 0 stored means duplicates/no eligible spans.
      return res.status(200).json({});
    } catch (e) {
      if (e.status) return errorResponse(res, e.status, e.message);
      next(e);
    }
  });
  mountLogIngestion(router, { supabase, hashKey, enabled: logIngestion, allowMessages: logMessages });
  mountDeploymentIngestion(router, { supabase, hashKey, enabled: deployments });
  router.post('/v1/metrics', (req, res) => errorResponse(res, 501, 'metrics ingestion not enabled in v1'));
  return router;
}
module.exports = { createManagementRouter, createOtlpIngestRouter };
