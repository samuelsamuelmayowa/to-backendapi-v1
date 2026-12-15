'use strict';
// Load once BEFORE Express/drivers. Never combine with auto-instrumentations-node/register.
const { NodeSDK } = require('@opentelemetry/sdk-node');
const { BatchSpanProcessor } = require('@opentelemetry/sdk-trace');
const { OTLPTraceExporter } = require('@opentelemetry/exporter-trace-otlp-http');
const { resourceFromAttributes } = require('@opentelemetry/resources');
const { getNodeAutoInstrumentations } = require('@opentelemetry/auto-instrumentations-node');
const systems = new Set(['mysql', 'postgresql', 'sqlite', 'redis', 'mongodb', 'mariadb']);
const operations = new Set(['SELECT','INSERT','UPDATE','DELETE','CREATE','ALTER','DROP','BEGIN','COMMIT','ROLLBACK','GET','SET','DEL','FIND','FINDONE','AGGREGATE','COUNT','PING','EXECUTE']);
const deepOperations = new Set(['INSERTONE','INSERTMANY','UPDATEONE','UPDATEMANY','DELETEONE','DELETEMANY','REPLACEONE','COUNTDOCUMENTS','ESTIMATEDDOCUMENTCOUNT','HGET','HSET','LPUSH','LRANGE','EXPIRE','TTL','MGET','MSET']);
const errors = new Set(['Error','TypeError','RangeError','SyntaxError','ReferenceError','TimeoutError','AbortError','ECONNREFUSED','ECONNRESET','ETIMEDOUT','ENOTFOUND','timeout']);
const methods = new Set(['GET','POST','PUT','PATCH','DELETE','HEAD','OPTIONS','TRACE','CONNECT','_OTHER']);
const knownScopes = new Set(['express', 'http', 'undici', 'pg', 'mongodb', 'mongoose', 'mysql', 'mysql2', 'redis', 'redis-4', 'ioredis', 'koa', 'fastify']
  .map(name => '@opentelemetry/instrumentation-' + name));
function sanitizedResource(span, resources) {
  const attributes = span.resource?.attributes ?? {};
  const inputService = attributes['service.name'] ?? process.env.OTEL_SERVICE_NAME;
  const inputEnvironment = attributes['deployment.environment.name'] ?? attributes['deployment.environment'] ?? process.env.OTEL_DEPLOYMENT_ENVIRONMENT;
  const inputVersion = attributes['service.version'] ?? process.env.MONITORING_SERVICE_VERSION;
  const service = typeof inputService === 'string' && /^[A-Za-z][A-Za-z0-9_.-]{0,99}$/.test(inputService) ? inputService : 'node-service';
  const environment = ['development','staging','production','test'].includes(inputEnvironment) ? inputEnvironment : null;
  const version = typeof inputVersion === 'string' && /^\d{1,5}\.\d{1,5}\.\d{1,5}$/.test(inputVersion) ? inputVersion : null;
  const key = JSON.stringify([service, environment, version]);
  if (!resources.has(key)) {
    resources.set(key, resourceFromAttributes({
      'service.name': service,
      ...(environment && {'deployment.environment.name': environment}),
      ...(version && {'service.version': version}),
    }));
  }
  return resources.get(key);
}
function safeRoute(value) {
  if (typeof value !== 'string' || value.length > 180 || !/^\/[A-Za-z0-9_/:.*{}-]*$/.test(value)) return undefined;
  // API versions such as v1 are kept: they name an interface, not a record.
  return value.split('/').map(s => /^[:*{]/.test(s) ? ':id' : /^v\d{1,2}$/i.test(s) ? s : /\d/.test(s) || s.length > 32 ? ':id' : s).join('/');
}
function safePeer(value) {
  // Names only: IP addresses and labels that look like identifiers are dropped.
  if (typeof value !== 'string' || value.length > 100) return undefined;
  const name = value.toLowerCase();
  return /^[a-z0-9-]{1,24}(\.[a-z0-9-]{1,24}){0,7}$/.test(name) && !/\d{5,}|^[\d.]+$/.test(name) ? name : undefined;
}
function sanitizeSpan(span, resources = new Map()) {
  const input = span.attributes, attributes = {};
  const method = input['http.request.method'] ?? input['http.method'];
  const rawSystem = input['db.system.name'] ?? input['db.system'];
  const system = rawSystem === 'postgres' ? 'postgresql' : rawSystem === 'mongo' ? 'mongodb' : rawSystem;
  const logical = span.instrumentationScope?.name === '@opentelemetry/instrumentation-mongoose';
  const database = (span.kind === 2 || logical && span.kind === 0) && systems.has(system) && !methods.has(method);
  const internal = span.kind === 0 && !database && process.env.MONITORING_DEEP_SPANS_ENABLED === 'true';
  if (!internal && (!logical && span.kind !== 1 && span.kind !== 2 || !database && !methods.has(method))) return null;
  if (database) {
    attributes['db.system.name'] = system;
    if (process.env.MONITORING_DATABASE_NAMES_ENABLED === 'true') {
      for (const [key,value] of [['db.namespace',input['db.namespace'] ?? input['db.name']],['db.collection.name',input['db.collection.name'] ?? input['db.mongodb.collection'] ?? input['db.sql.table']]]) {
        if (typeof value === 'string' && /^[A-Za-z_][A-Za-z0-9_.-]{0,62}$/.test(value)) attributes[key]=value;
      }
    }
    const operation = input['db.operation.name'] ?? input['db.operation'];
    if (typeof operation === 'string' && (operations.has(operation.toUpperCase()) || process.env.MONITORING_DEEP_SPANS_ENABLED === 'true' && deepOperations.has(operation.toUpperCase()))) attributes['db.operation.name'] = operation.toUpperCase();
  } else if (!internal) {
    attributes['http.request.method'] = method;
    const status = Number(input['http.response.status_code'] ?? input['http.status_code']);
    if (Number.isInteger(status) && status >= 100 && status <= 599) attributes['http.response.status_code'] = status;
    const route = span.kind === 1 ? safeRoute(input['http.route']) : undefined;
    if (route) attributes['http.route'] = route;
    // Opt-in: the host name of the API this service called, never its URL.
    const peer = span.kind === 2 && process.env.MONITORING_DEPENDENCY_NAMES_ENABLED === 'true' ? safePeer(input['server.address'] ?? input['net.peer.name']) : undefined;
    if (peer) attributes['server.address'] = peer;
  }
  const error = input['error.type'] ?? span.events?.find(e => e.name === 'exception')?.attributes?.['exception.type'];
  if (typeof error === 'string' && error) attributes['error.type'] = errors.has(error) ? error : 'Error';
  const context = value => value && ({ traceId:value.traceId, spanId:value.spanId, traceFlags:value.traceFlags });
  // Build a fresh projection: no original resource, events, query, status message,
  // connection string, table/collection name, URL, headers, links or span name escapes.
  return {
    name: database ? `${system} ${attributes['db.operation.name'] || 'query'}` : internal ? 'Internal operation' : `HTTP ${method}`,
    kind: span.kind, spanContext: () => context(span.spanContext()), parentSpanContext: context(span.parentSpanContext),
    startTime: span.startTime, endTime: span.endTime, duration: span.duration, ended: span.ended,
    status: { code: span.status.code }, attributes, events: [], links: [],
    // Reuse the safe resource so OTLP groups the batch into one resourceSpans.
    resource: sanitizedResource(span, resources),
    instrumentationScope: { name: knownScopes.has(span.instrumentationScope?.name) ? span.instrumentationScope.name : 'to-monitoring-safe-export' },
    droppedAttributesCount: 0, droppedEventsCount: 0, droppedLinksCount: 0,
  };
}
function partitionSpans(spans) {
  const resources = new Map();
  const batches = [];
  let batch = [], batchResources = new Set();
  for (const span of spans) {
    const safe = sanitizeSpan(span, resources);
    if (!safe) continue;
    if (batch.length === 100 || batchResources.size === 10 && !batchResources.has(safe.resource)) {
      batches.push(batch);
      batch = [];
      batchResources = new Set();
    }
    batchResources.add(safe.resource);
    batch.push(safe);
  }
  if (batch.length) batches.push(batch);
  return batches;
}
function createSafeExporter(exporter) {
  return {
    export(spans, callback) {
      const batches = partitionSpans(spans);
      // The OTLP transport owns bounded retries. A failed partition must not
      // prevent independent partitions from being sent or replay successful ones.
      let failure;
      const send = index => {
        if (index === batches.length) return callback(failure ?? { code: 0 });
        exporter.export(batches[index], result => {
          if (result.code !== 0) {
            failure ??= result;
            console.warn('T.O. Monitor trace export failed after transport handling (%d spans)', batches[index].length);
          }
          send(index + 1);
        });
      };
      send(0);
    },
    shutdown: () => exporter.shutdown(),
  };
}
if (process.env.OTEL_SDK_DISABLED !== 'true') {
  const safeExporter = createSafeExporter(new OTLPTraceExporter());
  const sdk = new NodeSDK({
    autoDetectResources: false,
    resource: resourceFromAttributes({ 'service.name': process.env.OTEL_SERVICE_NAME || 'node-service' }),
    spanProcessors: [new BatchSpanProcessor({ exporter: safeExporter, maxExportBatchSize: 100, maxQueueSize: 1000, scheduledDelayMillis: 1000 })],
    instrumentations: [getNodeAutoInstrumentations({
      '@opentelemetry/instrumentation-mongodb': { enhancedDatabaseReporting: false, dbStatementSerializer: () => '' },
      '@opentelemetry/instrumentation-mysql2': { maskStatement: true, maskStatementHook: () => '', addSqlCommenterCommentToQueries: false },
      // Taking a pooled connection is not a database operation; counting it doubles query totals.
      '@opentelemetry/instrumentation-pg': { ignoreConnectSpans: true },
      '@opentelemetry/instrumentation-mongoose': { enabled: true, dbStatementSerializer: () => '' },
    })],
  });
  sdk.start();
  process.once('SIGTERM', () => { void sdk.shutdown(); });
  process.once('beforeExit', () => { void sdk.shutdown(); });
}
module.exports = { sanitizeSpan, partitionSpans, createSafeExporter };
