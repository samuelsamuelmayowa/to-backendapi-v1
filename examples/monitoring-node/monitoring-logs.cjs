'use strict';
// Standalone structured-log producer for T.O. Monitor. Copy this one file into a
// Node.js backend. It is independent of monitoring-preload.cjs: traces and logs
// are switched on separately, and a log only carries trace IDs while a trace is active.
//
// Nothing is captured automatically. Only events with an approved eventCode are
// mirrored, only the fields below leave the process, and console is never hooked.
const { randomUUID } = require('node:crypto');
const { context } = require('@opentelemetry/api');
const { LoggerProvider, BatchLogRecordProcessor } = require('@opentelemetry/sdk-logs');
const { resourceFromAttributes } = require('@opentelemetry/resources');
const { OTLPLogExporter } = require('@opentelemetry/exporter-logs-otlp-http');

// Keep aligned with the receiver's monitoring-logs.cjs. A parity test compares both.
const SERVICE = /^[A-Za-z][A-Za-z0-9_.-]{0,99}$/;
const EVENT = /^[a-z][a-z0-9_.-]{0,63}$/;
const VERSION = /^\d{1,5}\.\d{1,5}\.\d{1,5}$/;
const ENVIRONMENTS = ['development', 'staging', 'production', 'test'];
const METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS', 'TRACE', 'CONNECT']);
const TYPES = new Set(['Error', 'TypeError', 'RangeError', 'TimeoutError', 'AbortError', 'ValidationError']);
const LEVELS = new Map([['trace', 1], ['debug', 5], ['info', 9], ['warn', 13], ['warning', 13], ['error', 17], ['fatal', 21]]);
const PINO = new Map([[10, 'trace'], [20, 'debug'], [30, 'info'], [40, 'warn'], [50, 'error'], [60, 'fatal']]);
const WINSTON = new Map([['error', 'error'], ['warn', 'warn'], ['warning', 'warn'], ['info', 'info'], ['http', 'info'],
  ['verbose', 'debug'], ['debug', 'debug'], ['silly', 'trace']]);

const approved = value => typeof value === 'string' && EVENT.test(value);
const bounded = (value, max) => typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= max;

// Best effort only: pattern matching cannot recognise every secret or personal
// detail in free text. That is why messages are off unless explicitly enabled.
function sanitizeMessage(value) {
  if (typeof value !== 'string' || Buffer.byteLength(value) > 512) return null;
  const text = value.trim();
  if (!text || /[\x00-\x1f\x7f<>{}]/.test(text)
    || /(?:https?:\/\/|:\/\/|[?&]|bearer\b|authorization\b|password\b|secret\b|api[_ -]?key\b|token\b|cookie\b|session[_ -]?id\b|(?:request|response)[_ -]?body\b)/i.test(text)
    || /@|\b\d{3,}\b|[A-Za-z0-9_-]{24,}|[A-Za-z0-9]=\S/.test(text)) return null;
  return text;
}

function safeRoute(value) {
  if (typeof value !== 'string' || value.length > 180 || !/^\/[A-Za-z0-9_/:.*{}-]*$/.test(value)) return null;
  return value.split('/').map(segment => /^[:*{]/.test(segment) ? segment
    : /^v\d{1,2}$/i.test(segment) ? segment // API versions such as v1 are not identifiers
    : /\d/.test(segment) || segment.length > 32 ? ':id' : segment).join('/');
}

// The complete list of structured fields. Every other property is ignored.
function safeFields(input) {
  const fields = {};
  if (!input || typeof input !== 'object') return fields;
  const route = safeRoute(input.route);
  if (route) fields['http.route'] = route;
  if (METHODS.has(input.method)) fields['http.request.method'] = input.method;
  if (Number.isInteger(input.status) && input.status >= 100 && input.status <= 599) fields['http.response.status_code'] = input.status;
  if (bounded(input.durationMs, 86_400_000)) fields['monitoring.duration_ms'] = Math.round(input.durationMs);
  if (Number.isInteger(input.attempt) && bounded(input.attempt, 1000)) fields['monitoring.attempt'] = input.attempt;
  if (approved(input.job)) fields['monitoring.job'] = input.job;
  return fields;
}

function createMonitoringLogger({ url, key, service, environment, version, includeMessages = false }) {
  if (!/^to_live_[A-Za-z0-9_-]{40,80}$/.test(key ?? '')) throw new Error('Invalid Monitoring ingestion key');
  if (typeof service !== 'string' || !SERVICE.test(service)) throw new Error('An approved service name is required');
  const endpoint = new URL(url);
  if (endpoint.username || endpoint.password || endpoint.search || endpoint.hash
    || (endpoint.protocol !== 'https:' && !(endpoint.protocol === 'http:' && endpoint.hostname === '127.0.0.1'))
    || !endpoint.pathname.endsWith('/v1/logs')) throw new Error('Use an approved HTTPS OTLP logs endpoint');
  const exporter = new OTLPLogExporter({ url: endpoint.href, headers: { 'x-to-project-key': key } });
  const provider = new LoggerProvider({
    resource: resourceFromAttributes({
      'service.name': service,
      ...(ENVIRONMENTS.includes(environment) && { 'deployment.environment.name': environment }),
      ...(VERSION.test(version ?? '') && { 'service.version': version }),
    }),
    // The SDK default of one export per second would reach the receiver's
    // 60 requests/minute limit with a single busy process.
    processors: [new BatchLogRecordProcessor({ exporter, maxExportBatchSize: 100, maxQueueSize: 1000, scheduledDelayMillis: 5000 })],
  });
  const logger = provider.getLogger('to-monitoring-structured');
  return {
    enabled: true,
    emit({ eventCode, level, message, errorType, ...fields } = {}) {
      if (!approved(eventCode)) throw new Error('An approved event code is required');
      logger.emit({
        eventName: eventCode, context: context.active(),
        severityNumber: LEVELS.get(typeof level === 'string' ? level.toLowerCase() : '') ?? 0,
        attributes: {
          'event.name': eventCode, 'monitoring.event_id': randomUUID(),
          ...(TYPES.has(errorType) && { 'error.type': errorType }), ...safeFields(fields),
        },
        ...(includeMessages && { body: sanitizeMessage(message) ?? undefined }),
      });
    },
    flush: () => provider.forceFlush(),
    shutdown: () => provider.shutdown(),
  };
}

// Off unless MONITORING_LOGS_ENABLED is exactly "true". Trace settings never
// turn log collection on, and an unset switch creates no exporter at all.
function createMonitoringLoggerFromEnv(env = process.env) {
  if (env.MONITORING_LOGS_ENABLED !== 'true') {
    return { enabled: false, emit() {}, async flush() {}, async shutdown() {} };
  }
  return createMonitoringLogger({
    url: env.MONITORING_LOGS_ENDPOINT, key: env.MONITORING_LOGS_KEY, service: env.OTEL_SERVICE_NAME,
    environment: env.OTEL_DEPLOYMENT_ENVIRONMENT, version: env.MONITORING_SERVICE_VERSION,
    includeMessages: env.MONITORING_LOG_MESSAGES_ENABLED === 'true',
  });
}

const mirrored = (fields, level, message) => ({
  eventCode: fields.eventCode, errorType: fields.errorType, level, message,
  route: fields.route, method: fields.method, status: fields.status,
  durationMs: fields.durationMs, attempt: fields.attempt, job: fields.job,
});

// pino({ hooks: { logMethod: pinoHook(monitor) } })
// Pino runs this hook only for levels the logger has enabled.
function pinoHook(monitor) {
  return function logMethod(args, method, level) {
    const fields = args[0];
    if (approved(fields?.eventCode)) monitor.emit(mirrored(fields, PINO.get(level), args[1]));
    return method.apply(this, args);
  };
}

// logger.add(winstonTransport(require('winston-transport'), monitor))
function winstonTransport(Transport, monitor) {
  return new class extends Transport {
    log(info, callback) {
      if (approved(info.eventCode)) {
        // Formats such as colorize() rewrite info.level; winston keeps the original here.
        const level = info[Symbol.for('level')] ?? info.level;
        monitor.emit(mirrored(info, WINSTON.get(level), info.message));
      }
      this.emit('logged', info);
      callback();
    }
  }();
}

module.exports = { createMonitoringLogger, createMonitoringLoggerFromEnv, pinoHook, winstonTransport, sanitizeMessage, safeFields };
