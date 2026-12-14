'use strict';
const { test }=require('node:test');
const assert=require('node:assert/strict');
const { serviceMapReport }=require('../monitoring-service-map.cjs');
const { fixture, register }=require('./helpers/monitoringFixture');
const t=(row)=>({project_id:'p',trace_id:'a'.repeat(32),service_name:'gateway',
  started_at:'2026-12-14T00:05:00Z',duration_ms:42,span_error:false,...row});

const spans=[
  t({span_id:'http-root',span_kind:'SERVER',http_method:'GET',http_route:'/checkout'}),
  t({span_id:'out',parent_span_id:'http-root',span_kind:'CLIENT',http_method:'GET',http_status:200}),
  t({span_id:'in',parent_span_id:'out',span_kind:'SERVER',service_name:'inventory',http_method:'GET',http_route:'/inventory/:id',http_status:503}),
  t({span_id:'db-wrapper',parent_span_id:'in',span_kind:'INTERNAL',service_name:'inventory',db_system:'postgresql',db_layer:'logical'}),
  t({span_id:'db-leaf',parent_span_id:'db-wrapper',span_kind:'CLIENT',service_name:'inventory',db_system:'postgresql',db_layer:'physical',db_operation:'SELECT'}),
  t({span_id:'elsewhere',parent_span_id:'absent',span_kind:'CLIENT',http_method:'GET'}),
  t({span_id:'different-project',project_id:'unrelated',parent_span_id:'elsewhere',service_name:'outside',span_kind:'SERVER',http_method:'GET'}),
];
test('paired HTTP counts once, physical DB leaf counts once and outside-project spans never resolve endpoints',()=>{
  const result=serviceMapReport(spans);
  assert.equal(result.edges.length,3);
  const http=result.edges.find(edge=>edge.evidence==='paired_http');
  assert.equal(http.from,'service:gateway');
  assert.equal(http.to,'service:inventory');
  assert.equal(http.count,1);
  assert.equal(http.recorded_error_count,1);
  assert.deepEqual(http.endpoints,['/inventory/:id']);
  const db=result.edges.find(edge=>edge.evidence==='db_client');
  assert.equal(db.count,1);
  assert.deepEqual(db.operations,['SELECT']);
  assert.equal(result.unidentified_http,1);
  assert.equal(result.missing_parents,2);
  assert.equal(serviceMapReport(spans,'inventory').edges.length,2);
});
test('ambiguous child matches do not invent a target',()=>{
  const result=serviceMapReport(spans.concat(t({span_id:'another-child',parent_span_id:'out',span_kind:'SERVER',service_name:'other',http_method:'GET'})));
  assert.equal(result.ambiguous_http,1);
  assert.ok(result.edges.every(edge=>edge.evidence!=='paired_http'));
});
test('rejected requests are not failures and nested client spans count once',()=>{
  const result=serviceMapReport([
    t({span_id:'root',span_kind:'SERVER',http_method:'GET',http_route:'/login',http_status:401,span_error:true}),
    t({span_id:'wrapper',parent_span_id:'root',span_kind:'CLIENT',http_method:'GET',http_status:404,span_error:true}),
    t({span_id:'leaf',parent_span_id:'wrapper',span_kind:'CLIENT',http_method:'GET',http_status:404,span_error:true,peer_name:'api.example.com'}),
    t({span_id:'refused',parent_span_id:'root',span_kind:'CLIENT',http_method:'GET',span_error:true,peer_name:'api.example.com'}),
  ]);
  assert.equal(result.edges.length,1);
  const [edge]=result.edges;
  assert.deepEqual([edge.to,edge.evidence,edge.count,edge.client_error_count,edge.recorded_error_count],['external:api.example.com','named_http',2,1,1]);
  const {requests}=result.nodes.find(node=>node.id==='service:gateway');
  assert.deepEqual([requests.count,requests.client_error_count,requests.recorded_error_count],[1,1,0]);
  assert.equal(result.unidentified_http,0);
});
test('dependency names are opt-in and never keep addresses or identifiers',()=>{
  const {parseAdvancedSpans,safePeer}=require('../advanced-otlp-parser.cjs');
  for(const value of ['10.0.0.1','::1','customer-1234567.example.com','https://x.com/a','a'.repeat(40)+'.com',undefined]) assert.equal(safePeer(value),null,String(value));
  assert.equal(safePeer('API.Example.com'),'api.example.com');
  const start=String(BigInt(Date.now())*1000000n);
  const body={resourceSpans:[{scopeSpans:[{spans:[{kind:3,traceId:'a'.repeat(32),spanId:'b'.repeat(16),startTimeUnixNano:start,endTimeUnixNano:start,
    attributes:[{key:'http.request.method',value:{stringValue:'GET'}},{key:'server.address',value:{stringValue:'api.example.com'}}]}]}]}]};
  assert.ok(!('peer_name' in parseAdvancedSpans(body,'p')[0]));
  assert.equal(parseAdvancedSpans(body,'p',Date.now(),{allowPeerNames:true})[0].peer_name,'api.example.com');
});
test('Service Map defaults off and only reads an authorized project',async tctx=>{
  const off=await fixture({advancedTraces:true});tctx.after(off.close);
  const disabled=await register(off);
  assert.equal((await off.request('/api/monitoring/projects/'+disabled.project.id+'/service-map')).status,404);
  const f=await fixture({advancedTraces:true,serviceMap:true});tctx.after(f.close);
  const {project}=await register(f);
  const other=await register(f);
  for(const row of spans.slice(0,6)) f.supabase.rows.monitoring_spans.push({...row,project_id:project.id,started_at:new Date().toISOString(),environment:'test'});
  f.supabase.rows.monitoring_spans.push({...spans[3],project_id:other.project.id,service_name:'unrelated',started_at:new Date().toISOString(),environment:'test'});
  const endpoint='/api/monitoring/projects/'+project.id+'/service-map?environment=test';
  assert.equal((await f.request(endpoint,{user:'different-owner'})).status,404);
  assert.equal((await f.request(endpoint,{user:null})).status,401);
  const response=await f.request(endpoint);assert.equal(response.status,200);
  const body=await response.json();
  assert.equal(body.sampled_spans,6);
  assert.equal(body.edges.length,3);
  assert.ok(!JSON.stringify(body).includes('unrelated'));
  assert.equal((await f.request(endpoint+'&unknown=x')).status,400);
});
