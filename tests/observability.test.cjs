'use strict';
const {test}=require('node:test');const assert=require('node:assert/strict');
const {observabilityReport,errorReport}=require('../observability.cjs');
const {parseAdvancedSpans}=require('../advanced-otlp-parser.cjs');
const {fixture,register,payload}=require('./helpers/monitoringFixture');
const base={project_id:'p',trace_id:'a'.repeat(32),span_id:'1'.repeat(16),started_at:new Date().toISOString(),service_name:'api',duration_ms:10,span_error:false};

test('general INTERNAL spans are explicit opt-in, sanitized and preserve parent IDs',()=>{
  const body=payload();const server=body.resourceSpans[0].scopeSpans[0].spans[0];
  body.resourceSpans[0].scopeSpans[0].spans.push({...server,kind:1,name:'PRIVATE_INTERNAL_NAME',spanId:'b'.repeat(16),parentSpanId:server.spanId,attributes:[],events:[{name:'exception',attributes:[{key:'exception.type',value:{stringValue:'TypeError'}},{key:'exception.message',value:{stringValue:'PRIVATE_EXCEPTION'}}]}]});
  assert.equal(parseAdvancedSpans(body,'p').length,1);
  const rows=parseAdvancedSpans(body,'p',Date.now(),{allowInternal:true});assert.equal(rows.length,2);
  assert.equal(rows[1].span_kind,'INTERNAL');assert.equal(rows[1].span_name,'Internal operation');assert.equal(rows[1].error_type,'TypeError');assert.equal(rows[1].parent_span_id,server.spanId);
  assert.ok(!JSON.stringify(rows).includes('PRIVATE'));
});
test('database leaf counting traverses internal parents and only proves complete HTTP parent chains',()=>{
  const server={...base,span_kind:'SERVER',http_method:'GET',http_route:'/orders/:id',http_status:200};
  const internal={...base,span_kind:'INTERNAL',span_id:'2'.repeat(16),parent_span_id:server.span_id};
  const logical={...internal,span_id:'3'.repeat(16),parent_span_id:internal.span_id,db_system:'mongodb',db_layer:'logical'};
  const physical={...base,span_kind:'CLIENT',span_id:'4'.repeat(16),parent_span_id:logical.span_id,db_system:'mongodb',db_operation:'FIND',operation_status:'ok'};
  const report=observabilityReport([server,internal,logical,physical]);assert.equal(report.database.count,1);assert.equal(report.database.logical_count,1);
  assert.equal(report.database.endpoints[0].name,'GET /orders/:id');assert.equal(report.database.slowest[0].correlation,'verified_parent_chain');
  assert.equal(observabilityReport([server,physical]).database.endpoints.length,0);
  const other={...internal,project_id:'another'};assert.equal(observabilityReport([server,other,logical,physical]).database.endpoints.length,0);
});
test('error fingerprints separate HTTP categories and preserve counts/timestamps without 304 errors or invented messages',()=>{
  const statuses=[200,304,401,403,404,500,500];const rows=statuses.map((http_status,i)=>({...base,span_id:String(i+1).repeat(16),span_kind:'SERVER',http_method:'GET',http_route:'/orders/:id',http_status,started_at:new Date(Date.now()-i*1000).toISOString()}));
  const report=errorReport(rows);assert.equal(report.occurrences,5);assert.equal(report.groups.length,4);
  const server=report.groups.find(g=>g.category==='http_server_error');assert.equal(server.count,2);assert.ok(server.first_seen_at<server.last_seen_at);assert.equal(report.messages_available,false);assert.equal(report.stacks_available,false);
  assert.equal(errorReport([...rows].reverse()).groups.find(g=>g.category==='http_server_error').fingerprint,server.fingerprint);
  assert.equal(errorReport([{...base,span_kind:'INTERNAL',error_type:'TypeError'}]).groups[0].category,'recorded_exception');
  assert.equal(errorReport([{...base,span_kind:'CLIENT',http_method:'GET',http_status:503}]).groups[0].category,'dependency_failure');
});
test('new read API enforces owner scope, flags, filtering, caps and safe metadata',async t=>{
  const previous=process.env.MONITORING_OBSERVABILITY_ENABLED;process.env.MONITORING_OBSERVABILITY_ENABLED='true';t.after(()=>{if(previous===undefined)delete process.env.MONITORING_OBSERVABILITY_ENABLED;else process.env.MONITORING_OBSERVABILITY_ENABLED=previous});
  const f=await fixture({advancedTraces:true});t.after(f.close);const {project}=await register(f);
  const row={...base,project_id:project.id,span_kind:'SERVER',http_method:'GET',http_route:'/orders',http_status:401,environment:'test',private:'PRIVATE_VALUE'};
  f.supabase.rows.monitoring_spans.push(row,{...row,project_id:'other'},{...row,started_at:new Date(Date.now()-8*86400000).toISOString()});
  const path=`/api/monitoring/projects/${project.id}/observability`;
  assert.equal((await f.request(path,{user:null})).status,401);assert.equal((await f.request(path,{user:'other'})).status,404);
  const result=await(await f.request(path+'?environment=test')).json();assert.equal(result.errors.occurrences,1);assert.ok(!JSON.stringify(result).includes('PRIVATE_VALUE'));
  assert.equal((await(await f.request(path+'?environment=production')).json()).errors.occurrences,0);
  for(const query of ['range=all','service=a&service=b','threshold=NaN','sql=select','environment=other'])assert.equal((await f.request(path+'?'+query)).status,400);
  f.supabase.rows.monitoring_spans.push(...Array.from({length:1000},()=>row));const capped=await(await f.request(path)).json();assert.equal(capped.possibly_truncated,true);
  f.supabase.unavailable=true;assert.equal((await f.request(path)).status,503);f.supabase.unavailable=false;
  delete process.env.MONITORING_OBSERVABILITY_ENABLED;assert.equal((await f.request(path)).status,404);
});
