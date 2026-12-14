'use strict';

const { createHash } = require('node:crypto');
const { safeRoute } = require('./advanced-otlp-parser.cjs');

const SERVICE = /^[A-Za-z][A-Za-z0-9_.-]{0,99}$/;
const EVENT = /^[a-z][a-z0-9_.-]{0,63}$/;
const VERSION = /^\d{1,5}\.\d{1,5}\.\d{1,5}$/;
const TRACE = /^(?!0{32}$)[a-f0-9]{32}$/i;
const SPAN = /^(?!0{16}$)[a-f0-9]{16}$/i;
const ENVIRONMENTS = ['development', 'staging', 'production', 'test'];
const ERROR_TYPES = new Set(['Error', 'TypeError', 'RangeError', 'TimeoutError', 'AbortError', 'ValidationError']);
const SEVERITIES = ['UNKNOWN', 'TRACE', 'DEBUG', 'INFO', 'WARN', 'ERROR', 'FATAL'];
const METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS', 'TRACE', 'CONNECT']);
const DAY = 86_400_000;
const invalid = (message, status = 400) => Object.assign(new Error(message), { status });
const match = (regex, input) => typeof input === 'string' && regex.test(input) ? input : null;

function boundedArray(value, max, label) {
  if (!Array.isArray(value)) throw invalid('Invalid ' + label);
  if (value.length > max) throw invalid('Too many ' + label, 413);
  return value;
}

function scalar(value) {
  if (!value || typeof value !== 'object') return undefined;
  if (typeof value.stringValue === 'string') return value.stringValue;
  // OTLP/JSON encodes int64 as a string; some exporters send a JSON number.
  const number = value.intValue ?? value.doubleValue;
  return number == null || number === '' ? undefined : Number(number);
}

function readAttributes(attributes = []) {
  const result = new Map();
  for (const attr of boundedArray(attributes, 64, 'attributes')) {
    if (!attr || typeof attr.key !== 'string' || attr.key.length > 128 || result.has(attr.key)) {
      throw invalid('Invalid or duplicate attribute key');
    }
    result.set(attr.key, scalar(attr.value));
  }
  return result;
}

function time(value, now) {
  if (value == null || value === '0') return null;
  if (!match(/^[1-9]\d{0,19}$/, value)) throw invalid('Invalid log timestamp');
  const millis = Number(BigInt(value) / 1_000_000n);
  if (millis < now - 7 * DAY || millis > now + 300_000) throw invalid('Log timestamp outside collection window');
  return new Date(millis).toISOString();
}

function sanitizeMessage(value) {
  if (typeof value !== 'string' || Buffer.byteLength(value) > 512) return null;
  const text = value.trim();
  // Drop the entire field when a common secret/PII pattern is found.
  if (!text || /[\x00-\x1f\x7f<>{}]/.test(text)
    || /(?:https?:\/\/|:\/\/|[?&]|bearer\b|authorization\b|password\b|secret\b|api[_ -]?key\b|token\b|cookie\b|session[_ -]?id\b|(?:request|response)[_ -]?body\b)/i.test(text)
    || /@|\b\d{3,}\b|[A-Za-z0-9_-]{24,}|[A-Za-z0-9]=\S/.test(text)) return null;
  return text;
}

// The complete structured-field allowlist. Unknown attributes are never stored,
// and an approved field with an unexpected type or range is dropped.
function projectFields(source) {
  const fields = {};
  const within = (value, min, max) => Number.isFinite(value) && value >= min && value <= max;
  const route = safeRoute(source.get('http.route'));
  const method = source.get('http.request.method');
  const status = source.get('http.response.status_code');
  const duration = source.get('monitoring.duration_ms');
  const attempt = source.get('monitoring.attempt');
  const job = match(EVENT, source.get('monitoring.job'));
  if (route) fields.route = route;
  if (METHODS.has(method)) fields.method = method;
  if (Number.isInteger(status) && within(status, 100, 599)) fields.status = status;
  if (within(duration, 0, DAY)) fields.duration_ms = Math.round(duration);
  if (Number.isInteger(attempt) && within(attempt, 0, 1000)) fields.attempt = attempt;
  if (job) fields.job = job;
  return fields;
}

function parseOtlpLogs(body, { now = Date.now(), allowMessages = false } = {}) {
  const projected = [];
  for (const resource of boundedArray(body?.resourceLogs, 10, 'resourceLogs')) {
    const attrs = readAttributes(resource?.resource?.attributes);
    const service = match(SERVICE, attrs.get('service.name')) || 'unknown-service';
    const environment = attrs.get('deployment.environment.name') ?? attrs.get('deployment.environment');
    const version = match(VERSION, attrs.get('service.version'));
    for (const scope of boundedArray(resource?.scopeLogs, 25, 'scopeLogs')) {
      for (const record of boundedArray(scope?.logRecords, 100, 'logRecords')) {
        if (!record || typeof record !== 'object' || Array.isArray(record)) throw invalid('Invalid log record');
        if (projected.length === 100) throw invalid('Too many logRecords', 413);
        const fields = readAttributes(record.attributes);
        const observedAt = time(record.observedTimeUnixNano, now);
        const occurredAt = time(record.timeUnixNano, now) || observedAt || new Date(now).toISOString();
        const trace = match(TRACE, record.traceId)?.toLowerCase() ?? null;
        const span = match(SPAN, record.spanId)?.toLowerCase() ?? null;
        if ((record.traceId && !trace) || (record.spanId && (!span || !trace))) throw invalid('Invalid trace context');
        if (record.severityNumber != null && (!Number.isInteger(record.severityNumber) || record.severityNumber < 0 || record.severityNumber > 24)) {
          throw invalid('Invalid log severity');
        }
        const number = record.severityNumber ?? 0;
        const eventCode = match(EVENT, record.eventName ?? fields.get('event.name')) || 'log.recorded';
        const errorType = ERROR_TYPES.has(fields.get('error.type')) ? fields.get('error.type') : null;
        const row = {
          occurred_at: occurredAt, observed_at: observedAt,
          service_name: service, environment: ENVIRONMENTS.includes(environment) ? environment : null,
          service_version: version, severity_number: number, severity: SEVERITIES[Math.ceil(number / 4)],
          event_code: eventCode, error_type: errorType, trace_id: trace, span_id: span, attributes: projectFields(fields),
          message: allowMessages ? sanitizeMessage(record.body?.stringValue) : null,
        };
        // A producer ID or original nanosecond timestamp prevents same-ms events
        // from collapsing. The identity hashes only normalized metadata.
        const delivery = match(/^[a-f0-9-]{36}$/i, fields.get('monitoring.event_id'));
        const key = createHash('sha256').update(JSON.stringify([
          { ...row, message: null, occurred_at: null }, delivery,
          record.timeUnixNano || record.observedTimeUnixNano || (delivery ? null : occurredAt),
        ])).digest('hex');
        projected.push({ ...row, delivery_key: key });
      }
    }
  }
  return projected;
}

module.exports = { parseOtlpLogs, sanitizeMessage, invalid, SERVICE, EVENT, VERSION, TRACE, ENVIRONMENTS, SEVERITIES };
