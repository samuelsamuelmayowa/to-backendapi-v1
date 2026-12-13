'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { storageDiagnostic } = require('../monitoring-diagnostics.cjs');
const { checkSchema, checks } = require('../scripts/checkMonitoringSchema');
const { fixture, register } = require('./helpers/monitoringFixture');

test('storage errors distinguish schema, grants, connectivity and timeouts without leaking provider text', () => {
  for (const [code, expected] of [
    ['42883','monitoring_migration_required'], ['42P01','monitoring_migration_required'],
    ['PGRST202','monitoring_schema_mismatch'], ['PGRST204','monitoring_schema_mismatch'],
    ['42501','monitoring_storage_permission_denied'], ['PGRST301','monitoring_storage_authentication_failed'],
    ['08006','monitoring_database_unavailable'], ['PGRST003','monitoring_database_unavailable'],
    ['57014','monitoring_query_timeout'], ['unknown','monitoring_api_unavailable'],
  ]) {
    const result = storageDiagnostic({code,message:'PRIVATE_SQL_SECRET',details:'PRIVATE_SQL_SECRET',hint:'PRIVATE_SQL_SECRET'});
    assert.equal(result.code,expected);
    assert.ok(!JSON.stringify(result).includes('PRIVATE_SQL_SECRET'));
  }
});

test('historical APIs preserve owner checks and return actionable safe storage diagnostics', async t => {
  const f = await fixture(); t.after(f.close);
  const { project } = await register(f);
  let calls=0;
  f.supabase.rpc = () => ({abortSignal:async()=>{calls++;return {error:{code:'PGRST202',message:'PRIVATE_SCHEMA'}};}});
  for (const mode of ['performance','search']) {
    const path=`/api/monitoring/projects/${project.id}/${mode}`;
    assert.equal((await f.request(path,{user:null})).status,401);
    assert.equal((await f.request(path,{user:'other-owner'})).status,404);
    const response=await f.request(path);
    assert.equal(response.status,503);
    assert.equal(response.headers.get('retry-after'),null);
    const data=await response.json();assert.equal(data.code,'monitoring_schema_mismatch');
    assert.equal(data.retryable,false);assert.match(data.action,/cache/);
    assert.ok(!JSON.stringify(data).includes('PRIVATE_SCHEMA'));
  }
  assert.equal(calls,2);
  f.supabase.rpc=()=>({abortSignal:async()=>({error:{code:'08006',message:'PRIVATE_CONNECTION'}})});
  const transient=await f.request(`/api/monitoring/projects/${project.id}/search`);
  assert.equal(transient.headers.get('retry-after'),'30');
  assert.equal((await transient.json()).code,'monitoring_database_unavailable');
  f.supabase.rpc=()=>({abortSignal:async()=>({error:{code:'42501',status:403,message:'PRIVATE_GRANT_DETAILS'}})});
  const denied=await f.request(`/api/monitoring/projects/${project.id}/search`);
  assert.equal(denied.status,503);
  const permission=await denied.json();assert.equal(permission.code,'monitoring_storage_permission_denied');
  assert.ok(!JSON.stringify(permission).includes('PRIVATE_GRANT_DETAILS'));
});

function schemaClient(failures={}) {
  const calls=[];
  return {calls,
    from(table) {
      const query = {
        select(columns) { query.columns=columns; return query; },
        limit(n) { assert.equal(n,0); return query; },
        async abortSignal() {
          const key=query.columns.startsWith('parent_span_id')?'advanced.spans':query.columns.startsWith('db_namespace')?'universal.metadata':table;
          calls.push(key); return {error:failures[key]};
        },
      };
      return query;
    },
    rpc(name,args){calls.push(name);assert.equal(name,'monitoring_investigate_v1');assert.equal(args.p_project_id,'00000000-0000-0000-0000-000000000000');assert.deepEqual(args.p_filters,{});return {abortSignal:async()=>({error:failures.rpc,data:{error:'not_found'}})};},
  };
}
test('preflight checks the actual historical RPC and keeps universal metadata optional', async()=>{
  const client=schemaClient({'universal.metadata':{code:'42703'},rpc:{code:'PGRST202'}});
  const result=await checkSchema(client);
  assert.equal(result.length,checks.length);
  assert.equal(result.find(r=>r.name==='universal.metadata').optional,true);
  assert.equal(result.find(r=>r.name==='investigation.rpc').status,'monitoring_schema_mismatch');
  assert.ok(client.calls.includes('monitoring_investigate_v1'));
  assert.ok(result.slice(0,5).every(r=>r.status==='ready'));
});
test('preflight stops on connectivity failure rather than claiming missing migrations',async()=>{
  const client=schemaClient({monitoring_projects:{code:'08006'}});
  const result=await checkSchema(client);
  assert.equal(result.length,1);assert.equal(result[0].status,'monitoring_database_unavailable');
  assert.equal(client.calls.length,1);
});
