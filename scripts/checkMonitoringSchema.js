'use strict';
// Read-only capability preflight. No mutation RPCs, stored rows, or secrets.
const { storageDiagnostic } = require('../monitoring-diagnostics.cjs');
const checks = [
  { name: 'core.projects', table: 'monitoring_projects', columns: 'id,owner_user_id,name,runtime,environment,created_at,last_received_at', migration: '20261124_monitoring_v1.sql' },
  { name: 'core.keys', table: 'monitoring_project_keys', columns: 'id,project_id,key_hash,key_prefix,created_at,last_used_at,revoked_at', migration: '20261124_monitoring_v1.sql' },
  { name: 'core.spans', table: 'monitoring_spans', columns: 'id,project_id,received_at,started_at,service_name,trace_id,span_id,http_method,http_route,http_status,duration_ms,span_error', migration: '20261124_monitoring_v1.sql' },
  { name: 'ingestion.quota', table: 'monitoring_ingest_buckets', columns: 'project_id,bucket_start,span_count', migration: '20261124_monitoring_v1.sql' },
  { name: 'advanced.spans', table: 'monitoring_spans', columns: 'parent_span_id,span_kind,span_name,environment,service_version,db_system,db_operation,error_type', migration: '20261126_monitoring_dependencies.sql' },
  { name: 'universal.metadata', table: 'monitoring_spans', columns: 'db_namespace,db_collection,db_layer,operation_status', migration: '20261201_monitoring_universal.sql', optional: true },
  { name: 'investigation.rpc', rpc: true, migration: '20261206_monitoring_investigation.sql' },
];
async function checkSchema(supabase, { timeoutMs = 8000 } = {}) {
  const results = [];
  for (const check of checks) {
    let error;
    try {
      const query = check.rpc
        ? supabase.rpc('monitoring_investigate_v1', {
          p_project_id: '00000000-0000-0000-0000-000000000000', p_owner_user_id: '__schema_preflight__',
          p_filters: {}, p_limit: 1, p_cursor: null, p_mode: 'search',
        })
        : supabase.from(check.table).select(check.columns).limit(0);
      const response = await query.abortSignal(AbortSignal.timeout(timeoutMs));
      error = response.error;
      if (check.rpc && !error && response.data?.error !== 'not_found') error = { code: 'unexpected_preflight_response' };
    } catch (failure) { error = failure; }
    const diagnostic = error ? storageDiagnostic(error) : null;
    results.push({ name: check.name, optional: !!check.optional, migration: check.migration,
      status: diagnostic?.code || 'ready' });
    if (diagnostic && ['monitoring_database_unavailable', 'monitoring_storage_authentication_failed', 'monitoring_query_timeout', 'monitoring_api_unavailable'].includes(diagnostic.code)) break;
  }
  return results;
}
async function main() {
  const local = process.argv.includes('--local');
  if (local) require('dotenv').config({ path: require('path').join(__dirname, '../.env'), quiet: true });
  console.log(`Schema audit scope: ${local ? 'local checkout configuration; NOT verified Render configuration' : 'current process configuration; run in Render Shell for deployed evidence'}`);
  if (!process.env.SUPABASE_URL || !process.env.SUPABASE_SERVICE_ROLE_KEY) {
    console.error('monitoring_configuration_missing: SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY must be present server-side. Use --local only to inspect local .env configuration.');
    process.exitCode = 1; return;
  }
  const results = await checkSchema(require('../config/supabaseAdmin'));
  for (const item of results) {
    const schemaMismatch = ['monitoring_migration_required', 'monitoring_schema_mismatch'].includes(item.status);
    console.log(`${item.name}: ${item.status}${item.optional ? ' (optional metadata)' : ''}${schemaMismatch ? `; review ${item.migration} only after confirming the diagnosis` : ''}`);
  }
  if (results.length !== checks.length || results.some(item => !item.optional && item.status !== 'ready')) process.exitCode = 1;
  console.log('Checks projections and the read-only investigation RPC, not RLS, indexes, ingestion/retention execution, or deployed versions. Review supabase/monitoring-preflight.sql separately.');
}
if (require.main === module) main().catch(() => { console.error('Schema check failed; verify backend configuration. No migration was executed.'); process.exitCode = 1; });
module.exports = { checkSchema, checks };
