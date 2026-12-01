'use strict';
const {test}=require('node:test');const assert=require('node:assert/strict');const {fork}=require('node:child_process');const {once}=require('node:events');
const {fixture,register}=require('../../tests/helpers/monitoringFixture');
for(const driver of ['mongodb','mongoose','mysql','mysql2','pg','mariadb','redis']) test(`real instrumented ${driver}`,{skip:process.env.RUN_DATABASE_INTEGRATION!=='true',timeout:60000},async t=>{
 process.env.MONITORING_DATABASE_INSIGHTS_ENABLED='true';const f=await fixture({advancedTraces:true});t.after(f.close);const registration=await register(f);
 // Local fixture uses the actual HTTP ingestion/auth/parser/router with in-memory storage.
 const key=registration.secret; assert.equal(typeof key,'string','fixture must provide a project key');
 const child=fork(require.resolve('./app.cjs'),{env:{...process.env,TEST_DRIVER:driver,OTEL_SERVICE_NAME:'integration-api',OTEL_EXPORTER_OTLP_TRACES_ENDPOINT:f.root+'/otlp/v1/traces',OTEL_EXPORTER_OTLP_HEADERS:`x-to-project-key=${key}`},silent:true});t.after(()=>child.kill());
 const [{port}]=await once(child,'message');const response=await fetch(`http://127.0.0.1:${port}/operations`);assert.equal(response.status,200);
 let rows=[];const deadline=Date.now()+15000;
 while(Date.now()<deadline){rows=f.supabase.rows.monitoring_spans.filter(r=>r.db_system);if(rows.length)break;await new Promise(r=>setTimeout(r,200));}
 assert.ok(rows.length,'database spans must reach ingestion');assert.ok(rows.every(r=>r.project_id===registration.project.id));
 assert.ok(!JSON.stringify(rows).includes('private-fixture'));assert.ok(!JSON.stringify(rows).includes('local-test-only'));
 const report=await(await f.request(`/api/monitoring/projects/${registration.project.id}/database-insights`)).json();assert.ok(report.count>0);assert.ok(report.count<=rows.length);
 const trace=await(await f.request(`/api/monitoring/projects/${registration.project.id}/spans?trace_id=${rows[0].trace_id}`)).json();assert.ok(trace.spans.some(s=>s.db_system));
 assert.equal((await f.request(`/api/monitoring/projects/${registration.project.id}/database-insights`,{user:'other'})).status,404);
});
