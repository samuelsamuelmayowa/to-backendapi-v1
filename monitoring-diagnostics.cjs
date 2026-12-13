'use strict';

// Never expose SQL, provider details, credentials, or relation names.
function storageDiagnostic(error = {}) {
  const code = String(error.code || error.cause?.code || '');
  if (['42P01', '42703', '42883'].includes(code)) return {
    code: 'monitoring_migration_required', retryable: false,
    error: 'The monitoring database schema does not match this backend version.',
    action: 'Ask an administrator to run the read-only monitoring schema check and review the missing migration before applying it.',
  };
  if (['PGRST202', 'PGRST203', 'PGRST204', 'PGRST205'].includes(code)) return {
    code: 'monitoring_schema_mismatch', retryable: false,
    error: 'The monitoring API cannot resolve a required database function, column, or table.',
    action: 'An administrator must compare the deployed backend, migration state, and Supabase schema cache. A cache error alone does not prove a migration is missing.',
  };
  if (code === '42501') return {
    code: 'monitoring_storage_permission_denied', retryable: false,
    error: 'The backend does not have the required monitoring database permissions.',
    action: 'Ask an administrator to verify the backend service-role configuration and monitoring table/function grants. Do not grant public access or disable row-level security.',
  };
  if (['PGRST301', 'PGRST302', 'PGRST303', '28P01', '28000'].includes(code)) return {
    code: 'monitoring_storage_authentication_failed', retryable: false,
    error: 'The backend could not authenticate with monitoring storage.',
    action: 'An administrator must verify the server-side Supabase credentials and target project. Keep credentials out of the browser.',
  };
  if (code === '57014' || error.name === 'TimeoutError' || error.name === 'AbortError') return {
    code: 'monitoring_query_timeout', retryable: true,
    error: 'The monitoring query exceeded its time limit.',
    action: 'Retry with a shorter time range or narrower filters. If this persists, ask an administrator to review query plans and database load.',
  };
  if (/^08/.test(code) || ['PGRST000', 'PGRST001', 'PGRST002', 'PGRST003', '53300', '57P01', '57P02', '57P03', 'ECONNREFUSED', 'ECONNRESET', 'ENOTFOUND', 'EAI_AGAIN', 'ETIMEDOUT'].includes(code)) return {
    code: 'monitoring_database_unavailable', retryable: true,
    error: 'The backend cannot currently reach monitoring storage.',
    action: 'Retry shortly. An administrator should check Supabase availability, connectivity, and the configured database project.',
  };
  return {
    code: 'monitoring_api_unavailable', retryable: true,
    error: 'Monitoring could not complete this request.',
    action: 'Retry shortly. If the problem persists, ask an administrator to inspect backend diagnostics. Application availability is unknown.',
  };
}
module.exports = { storageDiagnostic };
